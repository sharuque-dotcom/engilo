// Removes a Short's mp4 from engilo main once YouTube has it (public or scheduled). Run by .github/workflows/cleanup.yml.
// Only the mp4 goes: the queue row, meta/, covers/ and the episode source stay, and the file stays in git history.
// It never uploads anything and never edits the queue. A file is kept unless all of these hold:
//   - every queue row that names it is SCHEDULED or PUBLISHED and has a video id
//   - that video exists on our channel and YouTube has finished processing it
//   - the file has not changed since the upload (a newer file may be a replacement waiting to go up)
// New-look videos and long-forms are not on main: they are uploaded from a GitHub release. For those, the mp4 is deleted from
// the release under the same checks (permanent; the owner approved this on 23 Dec 2026). The release itself and its cover stay,
// so a second "Schedule cine video" run for the same render finds no video and fails instead of posting it twice.
// Renders and joins never read releases, only Actions artifacts.
// DRY_RUN=1 prints what would be removed.
import * as L from './lib.mjs';
import * as YT from './youtube.mjs';

const DRY = !!process.env.DRY_RUN;
const REPO = process.env.GITHUB_REPOSITORY || 'sharuque-dotcom/engilo';
const E = L.ENGILO;
const gitc = (...a) => L.git(E, '-c', 'user.name=engilo-bot', '-c', 'user.email=engilo-bot@users.noreply.github.com', ...a);

const { rows } = L.readQueue();
const onMain = L.git(E, 'ls-tree', '--name-only', 'HEAD').split('\n').filter((f) => f.endsWith('.mp4'));
const candidates = onMain.map((file) => ({ file, rows: rows.filter((r) => r.file === file) }))
  .filter((c) => c.rows.length && c.rows.every((r) => /^(SCHEDULED|PUBLISHED)$/.test(r.kind) && r.videoId));

// '' when every id is safely on YouTube and the file (last changed at `changed`) is older than the upload, else why to keep it
async function whyKeep(ids, changed) {
  for (const id of ids) {
    const v = await YT.getVideo(id);
    if (!v?.mine) return `${id} was not found on the channel`;
    if (v.uploadStatus !== 'processed') return `${id} is still "${v.uploadStatus}"`;
    if (!(changed < Date.parse(v.publishedAt))) return `the file changed after ${id} was uploaded`;
  }
  return '';
}

const remove = [];
for (const { file, rows: rs } of candidates) {
  try {
    const [last] = await L.gh('GET', `/repos/${REPO}/commits?path=${encodeURIComponent(file)}&per_page=1`);
    const keep = await whyKeep(rs.map((r) => r.videoId), Date.parse(last?.commit?.committer?.date));
    if (keep) L.log(`keeping ${file}: ${keep}`); else remove.push(file);
  } catch (e) { L.log(`keeping ${file}: check failed (${YT.redact(e.message).slice(0, 200)})`); }
}
if (!remove.length) L.log('Nothing to remove.');
else if (DRY) L.log('(dry run) would remove', remove.join(', '));
else {
  L.git(E, 'rm', '-q', '--cached', '--sparse', '--', ...remove);
  gitc('commit', '-q', '-m', `[auto] Remove ${remove.length === 1 ? remove[0] : `${remove.length} videos`} (already on YouTube)`);
  const got = L.git(E, 'show', '--name-status', '--format=', 'HEAD').split('\n').sort().join('\n');
  if (got !== remove.map((f) => `D\t${f}`).sort().join('\n')) throw new Error('commit would change more than the uploaded videos; refusing:\n' + got);
  for (let i = 0; ; i++) {
    try { L.git(E, 'push', '-q', 'origin', 'HEAD:main'); break; } catch (e) { if (i === 3) throw e; gitc('pull', '-q', '--rebase', 'origin', 'main'); }
  }
  L.log('removed', remove.join(', '));
}

// ---------- release files ----------
// Which video a release belongs to: the id longform-upload.mjs wrote in its notes, else the queue row of the same episode.
const KNOWN = { 'longform-ml-travancore-long-46424064553': 'gj7lvHeWmkE' }; // uploaded before ids were written down
function releaseVideo(rel) {
  const noted = (rel.body || '').match(/youtu\.be\/([\w-]{11})/)?.[1] || KNOWN[rel.tag_name];
  if (noted) return noted;
  const ep = rel.tag_name.match(/^(?:cine|longform)-(.+)-\d+$/)?.[1];
  const rs = ep ? rows.filter((r) => r.epDir === `episodes/${ep}` && /^(SCHEDULED|PUBLISHED)$/.test(r.kind) && r.videoId) : [];
  return rs.length === 1 ? rs[0].videoId : '';
}
const releases = [];
for (let page = 1; ; page++) {
  const got = await L.gh('GET', `/repos/${REPO}/releases?per_page=100&page=${page}`);
  releases.push(...got); if (got.length < 100) break;
}
for (const rel of releases) for (const a of (rel.assets || []).filter((x) => x.name.endsWith('.mp4'))) {
  const what = `${rel.tag_name}/${a.name} (${Math.round(a.size / 1e6)} MB)`;
  try {
    const id = releaseVideo(rel);
    const keep = id ? await whyKeep([id], Date.parse(a.updated_at)) : 'no YouTube id known for it';
    if (keep) L.log(`keeping ${what}: ${keep}`);
    else if (DRY) L.log(`(dry run) would delete ${what}, on YouTube as ${id}`);
    else { await L.gh('DELETE', `/repos/${REPO}/releases/assets/${a.id}`); L.log(`deleted ${what}, on YouTube as ${id}`); }
  } catch (e) { L.log(`keeping ${what}: ${YT.redact(e.message).slice(0, 200)}`); }
}
