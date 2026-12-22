// Removes a Short's mp4 from engilo main once YouTube has it (public or scheduled). Run by .github/workflows/cleanup.yml.
// Only the mp4 goes: the queue row, meta/, covers/ and the episode source stay, and the file stays in git history.
// It never uploads anything and never edits the queue. A file is kept unless all of these hold:
//   - every queue row that names it is SCHEDULED or PUBLISHED and has a video id
//   - that video exists on our channel and YouTube has finished processing it
//   - the file has not changed since the upload (a newer file may be a replacement waiting to go up)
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

const remove = [];
for (const { file, rows: rs } of candidates) {
  try {
    const [last] = await L.gh('GET', `/repos/${REPO}/commits?path=${encodeURIComponent(file)}&per_page=1`);
    const changed = Date.parse(last?.commit?.committer?.date);
    let keep = '';
    for (const r of rs) {
      const v = await YT.getVideo(r.videoId);
      if (!v?.mine) keep = `${r.videoId} was not found on the channel`;
      else if (v.uploadStatus !== 'processed') keep = `${r.videoId} is still "${v.uploadStatus}"`;
      else if (!(changed < Date.parse(v.publishedAt))) keep = `the file changed after ${r.videoId} was uploaded`;
      if (keep) break;
    }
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
