// YouTube calls for the Engilo automation, through one of two backends:
//  - Zapier (default when ZAPIER_MCP_URL is set): the same Zapier YouTube actions the Claude publish task used,
//    called directly over Zapier's MCP endpoint, so no Claude tokens are spent. Zapier's YouTube app is verified,
//    so uploads can go public.
//  - Google (YT_CLIENT_ID + YT_CLIENT_SECRET + YT_REFRESH_TOKEN): the YouTube Data API with the owner's own OAuth app.
//    Note: Google locks videos uploaded by an unaudited API project to private, so use it for uploads only after
//    the project passes YouTube's API audit. Reads, covers and comments work without the audit.
import { readFileSync } from 'node:fs';
import { log } from './lib.mjs';

const E = process.env;
export const backend = E.YT_BACKEND || (E.ZAPIER_MCP_URL ? 'zapier' : E.YT_REFRESH_TOKEN ? 'google' : '');
export const ready = () => !!backend;
const CHANNEL = 'UCqIf5JWztv5T1CSNQMGBa_A';

// ---------------- Zapier MCP ----------------
let zs = null; // { session, tools }
async function rpc(method, params, id = Math.floor(Math.random() * 1e9)) {
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  if (E.ZAPIER_MCP_TOKEN) headers.authorization = `Bearer ${E.ZAPIER_MCP_TOKEN}`;
  if (zs?.session) headers['mcp-session-id'] = zs.session;
  const r = await fetch(E.ZAPIER_MCP_URL, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id, method, params }) });
  const session = r.headers.get('mcp-session-id');
  const text = await r.text();
  if (!r.ok) throw new Error(`Zapier MCP ${method}: HTTP ${r.status} ${text.slice(0, 300)}`);
  // Streamable HTTP answers either with JSON or with server-sent events; take the message that carries our id.
  const msgs = (r.headers.get('content-type') || '').includes('event-stream')
    ? text.split('\n').filter((l) => l.startsWith('data:')).map((l) => { try { return JSON.parse(l.slice(5)); } catch { return null; } }).filter(Boolean)
    : text ? [JSON.parse(text)] : [];
  const msg = msgs.find((m) => m.id === id) || msgs[msgs.length - 1] || {};
  if (msg.error) throw new Error(`Zapier MCP ${method}: ${JSON.stringify(msg.error).slice(0, 300)}`);
  return { result: msg.result, session };
}
async function zapier() {
  if (zs) return zs;
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'engilo-actions', version: '1.0' } });
  zs = { session: init.session };
  try { await fetch(E.ZAPIER_MCP_URL, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(zs.session ? { 'mcp-session-id': zs.session } : {}), ...(E.ZAPIER_MCP_TOKEN ? { authorization: `Bearer ${E.ZAPIER_MCP_TOKEN}` } : {}) }, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) }); } catch {}
  const list = await rpc('tools/list', {});
  zs.tools = list.result?.tools || [];
  log('Zapier tools:', zs.tools.map((t) => t.name).join(', '));
  return zs;
}
// Calls one Zapier YouTube action. Works with both kinds of Zapier MCP server: the meta-tool kind
// (execute_zapier_write_action / execute_zapier_read_action) and the one-tool-per-action kind (youtube_upload_video ...).
async function zap(kind, action, toolName, params) {
  const z = await zapier();
  const meta = z.tools.find((t) => t.name === (kind === 'read' ? 'execute_zapier_read_action' : 'execute_zapier_write_action'));
  let name, args;
  if (meta) { name = meta.name; args = { selected_api: 'YouTubeV4CLIAPI', action, params }; } else {
    const t = z.tools.find((x) => x.name === toolName) || z.tools.find((x) => x.name.endsWith(toolName.replace(/^youtube_/, '')) && /youtube/i.test(x.name));
    if (!t) throw new Error(`Zapier MCP server has no ${toolName} tool. Add the YouTube action "${action}" to the server in Zapier.`);
    name = t.name; args = { ...params };
    if (t.inputSchema?.properties?.instructions) args.instructions = `Run ${action} with exactly the given fields. Do not change any value.`;
  }
  const { result } = await rpc('tools/call', { name, arguments: args });
  const text = (result?.content || []).map((c) => c.text || '').join('\n');
  if (result?.isError) throw new Error(`Zapier ${action}: ${text.slice(0, 500)}`);
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return data;
}
// Digs a value out of whatever shape Zapier returns (results arrays, nested objects, JSON strings).
function find(obj, test) {
  const seen = new Set(); const stack = [obj];
  while (stack.length) {
    let o = stack.pop();
    if (typeof o === 'string') { try { o = JSON.parse(o); } catch { continue; } }
    if (!o || typeof o !== 'object' || seen.has(o)) continue; seen.add(o);
    const hit = test(o); if (hit !== undefined) return hit;
    stack.push(...Object.values(o));
  }
}

// ---------------- Google (YouTube Data API) ----------------
let tok = null;
async function gtoken() {
  if (tok) return tok;
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', body: new URLSearchParams({ client_id: E.YT_CLIENT_ID, client_secret: E.YT_CLIENT_SECRET, refresh_token: E.YT_REFRESH_TOKEN, grant_type: 'refresh_token' }) });
  const d = await r.json(); if (!d.access_token) throw new Error('Google token refresh failed: ' + JSON.stringify(d).slice(0, 200));
  return (tok = d.access_token);
}
async function gapi(method, url, body, headers = {}) {
  const r = await fetch(url, { method, headers: { authorization: `Bearer ${await gtoken()}`, ...(body && !(body instanceof Uint8Array) ? { 'content-type': 'application/json' } : {}), ...headers }, body: body instanceof Uint8Array ? body : body && JSON.stringify(body) });
  const t = await r.text(); if (!r.ok) { const e = new Error(`YouTube ${method} ${url.split('?')[0]}: ${r.status} ${t.slice(0, 300)}`); e.status = r.status; throw e; }
  return t ? JSON.parse(t) : {};
}

// ---------------- the four things the automation needs ----------------
// meta = youtube.json ({ title, description, tags }); publishAt = ISO time or null (null = public now).
export async function upload({ videoUrl, videoFile, meta, publishAt, coverUrl }) {
  const status = publishAt ? 'private' : 'public';
  if (backend === 'zapier') {
    const params = { title: meta.title, description: meta.description, tags: meta.tags || [], video: videoUrl, privacy_status: status,
      category_id: '27', made_for_kids: 'false', default_language: 'ml', default_audio_language: 'ml', notify_subscribers: 'true', embeddable: 'true', license: 'youtube' };
    if (publishAt) params.publish_at = publishAt;
    const res = await zap('write', 'upload_video', 'youtube_upload_video', params);
    const id = find(res, (o) => (typeof o.id === 'string' && /^[\w-]{11}$/.test(o.id) ? o.id : typeof o.video_id === 'string' ? o.video_id : undefined));
    if (!id) throw new Error('Upload returned no video id: ' + JSON.stringify(res).slice(0, 500));
    return id;
  }
  const bytes = new Uint8Array(videoFile ? readFileSync(videoFile) : await (await fetch(videoUrl)).arrayBuffer());
  const r = await fetch('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status', {
    method: 'POST', headers: { authorization: `Bearer ${await gtoken()}`, 'content-type': 'application/json', 'x-upload-content-type': 'video/mp4', 'x-upload-content-length': String(bytes.length) },
    body: JSON.stringify({ snippet: { title: meta.title, description: meta.description, tags: meta.tags || [], categoryId: '27', defaultLanguage: 'ml', defaultAudioLanguage: 'ml' },
      status: { privacyStatus: status, ...(publishAt ? { publishAt } : {}), selfDeclaredMadeForKids: false, embeddable: true, license: 'youtube' } }) });
  if (!r.ok) throw new Error('Upload start failed: ' + r.status + ' ' + (await r.text()).slice(0, 300));
  const put = await fetch(r.headers.get('location'), { method: 'PUT', headers: { 'content-type': 'video/mp4' }, body: bytes });
  const d = await put.json(); if (!d.id) throw new Error('Upload failed: ' + JSON.stringify(d).slice(0, 300));
  return d.id;
}

export async function setCover(videoId, coverUrl) {
  if (backend === 'zapier') return zap('write', 'upload_video_thumbnail', 'youtube_update_video_thumbnail', { video_id: videoId, thumbnail: coverUrl });
  const img = new Uint8Array(await (await fetch(coverUrl)).arrayBuffer());
  return gapi('POST', `https://www.googleapis.com/upload/youtube/v3/thumbnails/set?videoId=${videoId}&uploadType=media`, img, { 'content-type': coverUrl.endsWith('.png') ? 'image/png' : 'image/jpeg' });
}

// -> { id, privacy, publishAt, uploadStatus, thumb } or null when the video does not exist
export async function getVideo(videoId) {
  const url = `https://www.googleapis.com/youtube/v3/videos`;
  let d;
  if (backend === 'zapier') {
    const res = await zap('read', '_zap_raw_request', 'youtube_make_api_get_request', { url, querystring: { part: 'status,snippet', id: videoId }, fail_on_errors: 'true' });
    d = find(res, (o) => (Array.isArray(o.items) ? o : undefined)) || { items: [] };
  } else d = await gapi('GET', `${url}?part=status,snippet&id=${videoId}`);
  const v = d.items?.[0]; if (!v) return null;
  return { id: v.id, privacy: v.status?.privacyStatus, publishAt: v.status?.publishAt, uploadStatus: v.status?.uploadStatus, title: v.snippet?.title };
}

export async function postComment(videoId, text) {
  const body = { snippet: { videoId, channelId: CHANNEL, topLevelComment: { snippet: { textOriginal: text } } } };
  const url = 'https://www.googleapis.com/youtube/v3/commentThreads';
  if (backend === 'zapier') return zap('write', '_zap_raw_request', 'youtube_make_api_mutating_request', { url, method: 'POST', querystring: { part: 'snippet' }, body: JSON.stringify(body), fail_on_errors: 'true' });
  return gapi('POST', `${url}?part=snippet`, body);
}

export async function makePublic(videoId) {
  const url = 'https://www.googleapis.com/youtube/v3/videos';
  const body = { id: videoId, status: { privacyStatus: 'public', selfDeclaredMadeForKids: false } };
  if (backend === 'zapier') return zap('write', '_zap_raw_request', 'youtube_make_api_mutating_request', { url, method: 'PUT', querystring: { part: 'status' }, body: JSON.stringify(body), fail_on_errors: 'true' });
  return gapi('PUT', `${url}?part=status`, body);
}
