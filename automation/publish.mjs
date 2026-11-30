// Engilo publishing, run by .github/workflows/publish.yml. No Claude involved.
//   node automation/publish.mjs schedule  -> every APPROVED row: upload private with publish_at = its 6 pm Dubai slot, set the cover
//   node automation/publish.mjs check     -> today's Short: make sure it is public, re-set its cover, post the question comment,
//                                            mark it PUBLISHED; retry covers that are still PENDING; open an issue if anything is wrong
// DRY_RUN=1 prints what would happen without calling YouTube or pushing.
import { appendFileSync, readFileSync } from 'node:fs';
import * as L from './lib.mjs';
import * as YT from './youtube.mjs';

const mode = process.argv[2] || 'schedule';
const DRY = !!process.env.DRY_RUN;
const now = new Date();
const today = L.dubaiToday(now);
const problems = [];
const say = (...a) => L.log(DRY ? '(dry run)' : '', ...a);

if (!YT.ready() && !DRY) { say('No YouTube backend configured yet (ZAPIER_MCP_URL or YT_* secrets). Nothing to do.'); process.exit(0); }

const q = L.readQueue();
const save = (msg) => { if (DRY) return say('would commit:', msg); L.writeQueue(q); L.commitPipeline(['content/malayalam/queue.md', 'content/malayalam/published.md'], msg); };
const urls = (row) => ({ video: L.RAW + row.file, cover: row.cover ? L.RAW + row.cover : '' });

async function uploadRow(row, publishAt) {
  const meta = L.readMeta(row); const u = urls(row);
  if (!(await L.urlOk(u.video))) throw new Error(`${row.file} is not on engilo main (HTTP check failed)`);
  if (u.cover && !(await L.urlOk(u.cover))) { problems.push(`Cover ${row.cover} is missing on engilo; uploaded without it.`); u.cover = ''; }
  if (DRY) { say(`would upload row ${row.order} "${meta.title}" ${publishAt ? 'private until ' + publishAt : 'public now'}`); return { id: 'DRYRUN00000', cover: !!u.cover }; }
  // lock the row first so the Claude task (or a second run) can't upload it too
  L.setStatus(q, row, `UPLOADING by GitHub Actions ${now.toISOString().slice(0, 16)}Z: publish ${L.fmtDay(row.date || today)} 6 pm Dubai`); save(`Queue row ${row.order}: uploading`);
  const id = await YT.upload({ videoUrl: u.video, meta, publishAt });
  say(`row ${row.order}: uploaded ${id}`);
  let cover = false;
  if (u.cover) { try { await YT.setCover(id, u.cover); cover = true; } catch (e) { problems.push(`Cover for ${id} failed (will retry at 6:30 pm): ${e.message.slice(0, 200)}`); } }
  return { id, cover, meta };
}

async function schedule() {
  if (!q.rows.some((r) => r.kind === 'APPROVED')) return say('No APPROVED rows to schedule.');
  if (!DRY) await YT.connect(); // a bad secret stops here, before any row is locked
  for (const row of q.rows.filter((r) => r.kind === 'APPROVED')) {
    if (!row.date) { problems.push(`Row ${row.order} is APPROVED but has no "publish <day> <Mon>" date.`); continue; }
    const slot = new Date(row.date.getTime() + L.SLOT_UTC_HOUR * 3600e3);
    const late = slot.getTime() - now.getTime() < 15 * 60e3; // too close to (or past) 6 pm: go public right away
    if (row.date < today) problems.push(`Row ${row.order} was due ${L.fmtDay(row.date)} and never went up; posting it now.`);
    try {
      const r = await uploadRow(row, late ? null : L.slotISO(row.date));
      const d = L.fmtDay(row.date);
      L.setStatus(q, row, late
        ? `PUBLISHED ${L.fmtDay(today)} by GitHub Actions (${r.id}, public, cover ${r.cover ? 'set' : 'PENDING'})`
        : `SCHEDULED on YouTube (${r.id}, private until ${d} 6 pm Dubai, cover ${r.cover ? 'set' : 'PENDING'}; uploaded ${L.fmtDay(today)} by GitHub Actions): publish ${d} 6 pm Dubai`);
      if (late && !DRY) logPublished(row, r.id, 'posted late by GitHub Actions');
      save(`Queue row ${row.order}: ${late ? 'published' : 'scheduled'} (${r.id})`);
    } catch (e) {
      // the upload never started (or Zapier refused it): unlock the row so the next run tries again
      if (e.safeToRetry && /UPLOADING/.test(row.kind)) { L.setStatus(q, row, `APPROVED: publish ${L.fmtDay(row.date)} 6 pm Dubai`); save(`Queue row ${row.order}: upload failed, back to APPROVED`); }
      problems.push(`Row ${row.order} (${row.file}) upload failed${e.safeToRetry ? ' (row unlocked, will retry)' : ' (row left UPLOADING: check YouTube Studio before retrying)'}: ${YT.redact(e.message).slice(0, 400)}`);
    }
  }
}

function logPublished(row, id, note) {
  const day = new Date(today).toISOString().slice(0, 10);
  appendFileSync(L.PUBLISHED, `${readFileSync(L.PUBLISHED, 'utf8').endsWith('\n') ? '' : '\n'}| ${day} | ${row.epDir} (${row.file.replace('.mp4', '')}) | https://youtube.com/shorts/${id} (${note}) |\n`);
}

async function check() {
  if (!DRY) await YT.connect();
  const due = q.rows.filter((r) => L.sameDay(r.date, today) && !/PUBLISHED/.test(r.kind));
  const done = q.rows.filter((r) => L.sameDay(r.date, today) && /PUBLISHED/.test(r.kind));
  if (!due.length && !done.length) problems.push(`No Short is queued for today (${L.fmtDay(today)}).`);
  for (const row of due) {
    try {
      let id = row.videoId, v = id && !DRY ? await YT.getVideo(id) : null;
      if (row.kind === 'APPROVED' || (id && !v && !DRY)) {
        if (id) problems.push(`Video ${id} for row ${row.order} has disappeared from YouTube; uploading it again.`);
        id = (await uploadRow(row, null)).id; v = null;
      } else if (v && v.privacy !== 'public' && !DRY) {
        say(`row ${row.order}: ${id} is still ${v.privacy}; making it public`);
        await YT.makePublic(id);
      } else if (!id) { problems.push(`Row ${row.order} is "${row.kind}" for today but has no video id: ${row.status.slice(0, 120)}`); continue; }
      const meta = L.readMeta(row); let cover = false, cmt = false;
      if (row.cover && !DRY) { try { await YT.setCover(id, L.RAW + row.cover); cover = true; } catch (e) { problems.push(`Cover re-set for ${id} failed: ${e.message.slice(0, 200)}`); } }
      if (meta.pinnedComment && !DRY) { try { await YT.postComment(id, meta.pinnedComment); cmt = true; } catch (e) { problems.push(`Question comment on ${id} failed: ${e.message.slice(0, 200)}`); } }
      L.setStatus(q, row, `PUBLISHED ${L.fmtDay(today)} 6 pm Dubai (${id}, public, cover ${cover ? 're-set' : 'PENDING'}${cmt ? ', question comment posted (pin it in Studio)' : ''}; checked by GitHub Actions)`);
      if (!DRY) logPublished(row, id, `public 6 pm Dubai; cover ${cover ? 'set' : 'pending'}; checked by GitHub Actions`);
      save(`Queue row ${row.order}: published ${L.fmtDay(today)} (${id})`);
    } catch (e) { problems.push(`Today's Short (row ${row.order}, ${row.file}) is NOT confirmed live: ${e.message.slice(0, 400)}`); }
  }
  // covers YouTube refused earlier (429) get another try
  for (const row of q.rows.filter((r) => r.videoId && r.cover && /cover PENDING/i.test(r.status))) {
    if (DRY) { say(`would retry cover for ${row.videoId}`); continue; }
    try { await YT.setCover(row.videoId, L.RAW + row.cover); L.setStatus(q, row, row.status.replace(/cover PENDING( \([^)]*\))?/i, 'cover set')); save(`Queue row ${row.order}: cover set`); }
    catch (e) { say(`cover retry ${row.videoId}: ${e.message.slice(0, 120)}`); }
  }
}

try { await (mode === 'check' ? check() : schedule()); } catch (e) { problems.push(`${YT.redact(e.message).slice(0, 500)}. Nothing was uploaded and no row was changed. Fix: engilo → Settings → Secrets → Actions → ZAPIER_MCP_URL (see actions-setup.md).`); }
if (problems.length) {
  console.log('\nPROBLEMS:\n- ' + problems.map(YT.redact).join('\n- '));
  problems.forEach((p, i) => { problems[i] = YT.redact(p); });
  if (!DRY && process.env.GITHUB_TOKEN) await L.openIssue(`Publishing needs attention (${L.fmtDay(today)})`,
    `The ${mode} run found:\n\n- ${problems.join('\n- ')}\n\nRun log: ${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`, ['publish']);
  if (mode === 'check' && problems.some((p) => /NOT confirmed live|No Short|Could not connect/.test(p))) process.exitCode = 1;
}
