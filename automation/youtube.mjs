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
// ZAPIER_MCP_URL may hold either the full server URL or just the API key Zapier shows (base64 "server-id:secret").
// For a key, the standard endpoint is tried with it as a Bearer token, then the older URL form with the key inside.
const SECRETS = [E.ZAPIER_MCP_URL, E.ZAPIER_MCP_TOKEN, E.YT_CLIENT_SECRET, E.YT_REFRESH_TOKEN].filter((x) => x && x.trim().length > 8)
  .flatMap((x) => [x, x.trim(), encodeURIComponent(x.trim())]).sort((a, b) => b.length - a.length);
export const redact = (msg) => SECRETS.reduce((m, x) => m.split(x).join('***'), String(msg));
const raw = (E.ZAPIER_MCP_URL || '').trim();
const endpoints = /^https?:\/\//i.test(raw)
  ? [{ url: raw, token: E.ZAPIER_MCP_TOKEN }]
  : raw ? [{ url: 'https://mcp.zapier.com/api/mcp/mcp', token: raw }, { url: `https://mcp.zapier.com/api/mcp/s/${encodeURIComponent(raw)}/mcp`, token: E.ZAPIER_MCP_TOKEN }] : [];
let zs = null; // { url, token, session, tools }
async function rpc(method, params, ep = zs, id = Math.floor(Math.random() * 1e9)) {
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  if (ep.token) headers.authorization = `Bearer ${ep.token}`;
  if (ep.session) headers['mcp-session-id'] = ep.session;
  const body = JSON.stringify(id == null ? { jsonrpc: '2.0', method, params } : { jsonrpc: '2.0', id, method, params });
  let r; try { r = await fetch(ep.url, { method: 'POST', headers, body }); } catch (e) { throw new Error(redact(`Zapier MCP ${method}: ${e.message}`)); }
  const session = r.headers.get('mcp-session-id');
  const text = await r.text();
  if (!r.ok) throw new Error(redact(`Zapier MCP ${method}: HTTP ${r.status} ${text.slice(0, 300)}`));
  if (id == null) return {};
  // Streamable HTTP answers either with JSON or with server-sent events; take the message that carries our id.
  const msgs = (r.headers.get('content-type') || '').includes('event-stream')
    ? text.split('\n').filter((l) => l.startsWith('data:')).map((l) => { try { return JSON.parse(l.slice(5)); } catch { return null; } }).filter(Boolean)
    : text ? [JSON.parse(text)] : [];
  const msg = msgs.find((m) => m.id === id) || msgs[msgs.length - 1] || {};
  if (msg.error) throw new Error(redact(`Zapier MCP ${method}: ${JSON.stringify(msg.error).slice(0, 300)}`));
  return { result: msg.result, session };
}
// Opens the Zapier connection (call before touching the queue, so a bad secret never locks a row).
export async function connect() {
  if (backend !== 'zapier' || zs) return;
  if (!endpoints.length) throw new Error('ZAPIER_MCP_URL secret is empty');
  const errs = [];
  for (const ep of endpoints) {
    try {
      const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'engilo-actions', version: '1.0' } }, ep);
      const z = { ...ep, session: init.session };
      try { await rpc('notifications/initialized', {}, z, null); } catch {}
      const list = await rpc('tools/list', {}, z);
      z.tools = list.result?.tools || [];
      if (!z.tools.length) throw new Error('the server lists no tools');
      zs = z;
      log(`Zapier connected (${ep.url.includes('/s/') ? 'key in URL' : ep.token ? 'key as Bearer token' : 'server URL'}); tools:`, z.tools.map((t) => t.name).join(', '));
      return;
    } catch (e) { errs.push(redact(e.message)); }
  }
  throw new Error(`Could not connect to Zapier MCP with the ZAPIER_MCP_URL secret (${errs.join(' | ')})`);
}
async function zapier() { await connect(); return zs; }
// Calls one Zapier YouTube action. Works with both kinds of Zapier MCP server: the meta-tool kind
// (execute_zapier_write_action / execute_zapier_read_action) and the one-tool-per-action kind (youtube_upload_video ...).
async function zap(kind, action, toolName, params) {
  const z = await zapier();
  const meta = z.tools.find((t) => t.name === (kind === 'read' ? 'execute_zapier_read_action' : 'execute_zapier_write_action'));
  let name, args;
  if (meta) { name = meta.name; args = { selected_api: 'YouTubeV4CLIAPI', action, tool_name: toolName, params }; } /* tool_name: _zap_raw_request is both a GET and a mutating tool */ else {
    const t = z.tools.find((x) => x.name === toolName) || z.tools.find((x) => x.name.endsWith(toolName.replace(/^youtube_/, '')) && /youtube/i.test(x.name));
    if (!t) throw new Error(`Zapier MCP server has no ${toolName} tool. Add the YouTube action "${action}" to the server in Zapier.`);
    name = t.name; args = { ...params };
    if (t.inputSchema?.properties?.instructions) args.instructions = `Run ${action} with exactly the given fields. Do not change any value.`;
  }
  const { result } = await rpc('tools/call', { name, arguments: args });
  const text = (result?.content || []).map((c) => c.text || '').join('\n');
  // Zapier reported the action failed, so nothing was created and the row can safely be tried again
  if (result?.isError) { const e = new Error(redact(`Zapier ${action}: ${text.slice(0, 500)}`)); e.safeToRetry = true; throw e; }
  let data; try { data = JSON.parse(text); } catch { data = parseLoose(text); }
  return data;
}
// Digs a value out of whatever shape Zapier returns (results arrays, nested objects, JSON strings).
// Zapier now appends a line such as "Action run ID: run_x." after the JSON: parse up to the last closing brace
function parseLoose(text) { const k = text.lastIndexOf('}'); if (k < 0) return text; try { return JSON.parse(text.slice(text.indexOf('{'), k + 1)); } catch { return text; } }
function find(obj, test) {
  const seen = new Set(); const stack = [obj];
  while (stack.length) {
    let o = stack.pop();
    if (typeof o === 'string') { const p = parseLoose(o); if (typeof p === 'string') continue; o = p; }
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
    const id = find(res, (o) => (typeof o.id === 'string' && /^[\w-]{11}$/.test(o.id) ? o.id : typeof o.video_id === 'string' ? o.video_id : typeof o.videoId === 'string' ? o.videoId : undefined));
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

// -> { id, privacy, publishAt, uploadStatus, title, publishedAt, mine } or null when the video does not exist
export async function getVideo(videoId) {
  const url = `https://www.googleapis.com/youtube/v3/videos`;
  let d;
  if (backend === 'zapier') {
    const res = await zap('read', '_zap_raw_request', 'youtube_make_api_get_request', { url, querystring: { part: 'status,snippet', id: videoId }, fail_on_errors: 'true' });
    d = find(res, (o) => (Array.isArray(o.items) ? o : undefined)) || { items: [] };
  } else d = await gapi('GET', `${url}?part=status,snippet&id=${videoId}`);
  const v = d.items?.[0]; if (!v) return null;
  return { id: v.id, privacy: v.status?.privacyStatus, publishAt: v.status?.publishAt, uploadStatus: v.status?.uploadStatus, title: v.snippet?.title, publishedAt: v.snippet?.publishedAt, mine: v.snippet?.channelId === CHANNEL };
}

// Every video on the channel, private and scheduled ones included: [{ id, title }]
export async function listMine() {
  const url = 'https://www.googleapis.com/youtube/v3/search';
  const qs = { part: 'snippet', forMine: 'true', type: 'video', order: 'date', maxResults: '50' };
  let d;
  if (backend === 'zapier') {
    const res = await zap('read', '_zap_raw_request', 'youtube_make_api_get_request', { url, querystring: qs, fail_on_errors: 'true' });
    d = find(res, (o) => (Array.isArray(o.items) ? o : undefined));
    if (!d) throw new Error('Channel video list came back empty or unreadable: ' + redact(JSON.stringify(res)).slice(0, 400));
  } else d = await gapi('GET', `${url}?${new URLSearchParams(qs)}`);
  return (d.items || []).map((v) => ({ id: v.id?.videoId, title: v.snippet?.title }));
}
const norm = (t) => String(t || '').normalize('NFC').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&').trim();
export const sameTitle = (a, b) => norm(a) === norm(b);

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
