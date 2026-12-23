// Uploads a finished long-form video to YouTube as a scheduled (private + publish_at) video. Not part of the Shorts
// queue. Env: VIDEO_URL (public URL of the mp4, e.g. a release asset), META (path to the episode's youtube.json),
// PUBLISH_AT (ISO time; falls back to youtube.json publishAt), COVER_URL (optional public JPEG for the thumbnail).
import { readFileSync } from 'node:fs';
import * as YT from './youtube.mjs';
import { log } from './lib.mjs';
const meta = JSON.parse(readFileSync(process.env.META, 'utf8'));
const publishAt = process.env.PUBLISH_AT || meta.publishAt;
if (!publishAt || new Date(publishAt) < new Date(Date.now() + 15 * 60e3)) throw new Error(`publish time ${publishAt} is missing or too soon`);
await YT.connect();
const id = await YT.upload({ videoUrl: process.env.VIDEO_URL, meta, publishAt });
log(`Uploaded https://youtu.be/${id} (private, goes public ${publishAt})`);
// note the id on the release, so cleanup.mjs can delete the mp4 once YouTube has processed it; never fails the job (a re-run would post twice)
try {
  const [, repo, tag] = process.env.VIDEO_URL.match(/github\.com\/([^/]+\/[^/]+)\/releases\/download\/([^/]+)\//) || [];
  if (tag && process.env.GH_TOKEN) {
    const api = async (method, route, body) => { const r = await fetch(`https://api.github.com/repos/${repo}/releases/${route}`, { method, headers: { authorization: `Bearer ${process.env.GH_TOKEN}`, accept: 'application/vnd.github+json' }, body: body && JSON.stringify(body) }); if (!r.ok) throw new Error(`GitHub ${r.status}`); return r.json(); };
    const rel = await api('GET', `tags/${tag}`);
    await api('PATCH', rel.id, { body: `${rel.body || ''}\n\nhttps://youtu.be/${id}`.trim() });
  }
} catch (e) { log('Could not note the video id on the release:', YT.redact(e.message)); }
if (process.env.COVER_URL) {
  try { await YT.setCover(id, process.env.COVER_URL); log('Cover set'); }
  catch (e) { log('Cover failed (set it again later):', YT.redact(e.message)); }
}
