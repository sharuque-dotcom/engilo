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
const urls = (row) => ({ video: L.RAW + row.file, cover: row.cover ? L.coverUrl(row) : '' });

async function uploadRow(row, publishAt) {
  const meta = L.readMeta(row); const u = urls(row);
  if (!(await L.urlOk(u.video))) throw new Error(`${row.file} is not on engilo main (HTTP check failed)`);
  if (u.cover && !(await L.urlOk(u.cover))) { problems.push(`Cover ${row.cover} is missing on engilo; uploaded without it.`); u.cover = ''; }
  if (DRY) { say(`would upload row ${row.order} "${meta.title}" ${publishAt ? 'private until ' + publishAt : 'public now'}`); return { id: 'DRYRUN00000', cover: !!u.cover }; }
  // never double-post: if this title is already on the channel (public, private or scheduled), stop and report
  let mine = [];
  // a fresh APPROVED row (no video id yet) was never uploaded, so a failed channel listing must not block it
  try { mine = await YT.listMine(); } catch (e) { if (row.videoId) throw e; problems.push(`Row ${row.order}: duplicate check skipped (${YT.redact(e.message).slice(0, 300)})`); }
  const twin = mine.find((v) => YT.sameTitle(v.title, meta.title));
  if (twin) { const e = new Error(`"${meta.title}" is already on the channel as ${twin.id}; not uploading it again. Put that id in the queue row.`); e.safeToRetry = false; e.duplicate = twin.id; throw e; }
  // lock the row first so the Claude task (or a second run) can't upload it too
  L.setStatus(q, row, `UPLOADING by GitHub Actions ${now.toISOString().slice(0, 16)}Z: publish ${L.fmtDay(row.date || today)} ${row.date ? L.fmtTime(row) : '6 pm Dubai'}`); save(`Queue row ${row.order}: uploading`);
  const id = await YT.upload({ videoUrl: u.video, meta, publishAt });
  say(`row ${row.order}: uploaded ${id}`);
  let cover = false;
  if (u.cover) { try { await YT.setCover(id, u.cover); cover = true; } catch (e) { problems.push(`Cover for ${id} failed (will retry at 6:30 pm): ${e.message.slice(0, 200)}`); } }
  return { id, cover, meta };
}

async function schedule() {
  if (!q.rows.some((r) => r.kind === 'APPROVED')) return say('No APPROVED rows to schedule.');
  if (!DRY) await YT.connect(); // a bad secret stops here, before any row is locked
  // soonest slot first, so a same-day extra post never waits behind later rows (upload quota is ~4 a day)
  for (const row of q.rows.filter((r) => r.kind === 'APPROVED').sort((x, y) => (x.date && y.date ? L.slotAt(x) - L.slotAt(y) : 0))) {
    if (!row.date) { problems.push(`Row ${row.order} is APPROVED but has no "publish <day> <Mon>" date.`); continue; }
    const slot = L.slotAt(row); // 6 pm Dubai, or the row's own extra-post time
    const late = slot.getTime() - now.getTime() < 15 * 60e3; // too close to (or past) 6 pm
    // Owner (5 Dec): posts only go out at 6 pm Dubai. A late row may go public only on its own day between 6 pm and 10 pm Dubai;
    // any other time it waits and an issue is opened (GitHub runs scheduled jobs hours late, which caused 2 am / 4 pm posts).
    if (late && !(L.sameDay(row.date, today) && now.getTime() < slot.getTime() + 4 * 3600e3)) {
      problems.push(`Row ${row.order} (${L.fmtDay(row.date)} slot) is APPROVED but its 6 pm Dubai slot has passed; not posting at a random time. Give it a new date in queue.md.`);
      continue;
    }
    try {
      const r = await uploadRow(row, late ? null : L.slotISO(row.date, row.hourUTC));
      const d = L.fmtDay(row.date), tt = L.fmtTime(row);
      if (late && r.meta?.pinnedComment && !DRY) { try { await YT.postComment(r.id, r.meta.pinnedComment); } catch (e) { problems.push(`Question comment on ${r.id} failed: ${e.message.slice(0, 200)}`); } }
      L.setStatus(q, row, late
        ? `PUBLISHED ${L.fmtDay(today)} by GitHub Actions (${r.id}, public, cover ${r.cover ? 'set' : 'PENDING'})`
        : `SCHEDULED on YouTube (${r.id}, private until ${d} ${tt}, cover ${r.cover ? 'set' : 'PENDING'}; uploaded ${L.fmtDay(today)} by GitHub Actions): publish ${d} ${tt}`);
      if (late && !DRY) logPublished(row, r.id, 'posted late by GitHub Actions');
      save(`Queue row ${row.order}: ${late ? 'published' : 'scheduled'} (${r.id})`);
    } catch (e) {
      // the upload never started (or Zapier refused it): unlock the row so the next run tries again
      if (e.safeToRetry && /UPLOADING/.test(row.kind)) { L.setStatus(q, row, `APPROVED: publish ${L.fmtDay(row.date)} ${L.fmtTime(row)}`); save(`Queue row ${row.order}: upload failed, back to APPROVED`); }
      problems.push(`Row ${row.order} (${row.file}) upload failed${e.safeToRetry ? ' (row unlocked, will retry)' : ' (row left UPLOADING: check YouTube Studio before retrying)'}: ${YT.redact(e.message).slice(0, 400)}`);
    }
  }
}

function logPublished(row, id, note) {
  const day = new Date(today).toISOString().slice(0, 10);
  appendFileSync(L.PUBLISHED, `${readFileSync(L.PUBLISHED, 'utf8').endsWith('\n') ? '' : '\n'}| ${day} | ${row.epDir} (${row.file.replace('.mp4', '')}) | https://youtube.com/shorts/${id} (${note}) |\n`);
}

async function check() {
  // GitHub fires scheduled runs up to hours late. Only act between 6:05 pm and midnight Dubai of the slot day.
  const slotToday = today.getTime() + L.SLOT_UTC_HOUR * 3600e3;
  if (now.getTime() < slotToday + 5 * 60e3 || now.getTime() >= slotToday + 6 * 3600e3) return say(`check: outside the 6:05 pm-midnight Dubai window (${now.toISOString()}); doing nothing.`);
  if (!DRY) await YT.connect();
  const due = q.rows.filter((r) => L.sameDay(r.date, today) && !/PUBLISHED/.test(r.kind));
  const done = q.rows.filter((r) => L.sameDay(r.date, today) && /PUBLISHED/.test(r.kind));
  if (!due.length && !done.length) problems.push(`No Short is queued for today (${L.fmtDay(today)}).`);
  for (const row of due) {
    if (L.slotAt(row).getTime() > now.getTime()) { say(`row ${row.order}: its ${L.fmtTime(row)} slot is still ahead; leaving it.`); continue; }
    try {
      let id = row.videoId, v = id && !DRY ? await YT.getVideo(id) : null;
      if (id && !v && !DRY) {
        // never re-upload: a failed lookup once made the bot post Vault B and Vasco twice
        problems.push(`Could not find video ${id} for row ${row.order} on YouTube. Not uploading again; check YouTube Studio.`); continue;
      } else if (row.kind === 'APPROVED') {
        id = (await uploadRow(row, null)).id; v = null;
      } else if (v && v.privacy !== 'public' && !DRY) {
        say(`row ${row.order}: ${id} is still ${v.privacy}; making it public`);
        await YT.makePublic(id);
      } else if (!id) { problems.push(`Row ${row.order} is "${row.kind}" for today but has no video id: ${row.status.slice(0, 120)}`); continue; }
      const meta = L.readMeta(row); let cover = false, cmt = false;
      if (row.cover && !DRY) { try { await YT.setCover(id, L.coverUrl(row)); cover = true; } catch (e) { problems.push(`Cover re-set for ${id} failed: ${e.message.slice(0, 200)}`); } }
      if (meta.pinnedComment && !DRY) { try { await YT.postComment(id, meta.pinnedComment); cmt = true; } catch (e) { problems.push(`Question comment on ${id} failed: ${e.message.slice(0, 200)}`); } }
      L.setStatus(q, row, `PUBLISHED ${L.fmtDay(today)} ${L.fmtTime(row)} (${id}, public, cover ${cover ? 're-set' : 'PENDING'}${cmt ? ', question comment posted (pin it in Studio)' : ''}; checked by GitHub Actions)`);
      if (!DRY) logPublished(row, id, `public 6 pm Dubai; cover ${cover ? 'set' : 'pending'}; checked by GitHub Actions`);
      save(`Queue row ${row.order}: published ${L.fmtDay(today)} (${id})`);
    } catch (e) { problems.push(`Today's Short (row ${row.order}, ${row.file}) is NOT confirmed live: ${e.message.slice(0, 400)}`); }
  }
  // covers YouTube refused earlier (429) get another try
  for (const row of q.rows.filter((r) => r.videoId && r.cover && /cover PENDING/i.test(r.status))) {
    if (DRY) { say(`would retry cover for ${row.videoId}`); continue; }
    try { await YT.setCover(row.videoId, L.coverUrl(row)); L.setStatus(q, row, row.status.replace(/cover PENDING( \([^)]*\))?/i, 'cover set')); save(`Queue row ${row.order}: cover set`); }
    catch (e) { say(`cover retry ${row.videoId}: ${e.message.slice(0, 120)}`); }
  }
}

// finish: rows that already have a video id but still say "cover PENDING" / "comment PENDING" (any time of day; used after an extra post)
async function finish() {
  const rows = q.rows.filter((r) => r.videoId && /cover PENDING|comment PENDING/i.test(r.status)); if (!rows.length) return say('finish: nothing pending.');
  if (!DRY) await YT.connect();
  for (const row of rows) {
    if (DRY) { say(`would finish row ${row.order} (${row.videoId})`); continue; }
    let st = row.status;
    if (/cover PENDING/i.test(st) && row.cover) { try { await YT.setCover(row.videoId, L.coverUrl(row)); st = st.replace(/cover PENDING/i, 'cover set'); } catch (e) { problems.push(`Cover for ${row.videoId}: ${e.message.slice(0, 200)}`); } }
    if (/comment PENDING/i.test(st)) { try { const meta = L.readMeta(row); if (meta.pinnedComment) await YT.postComment(row.videoId, meta.pinnedComment); st = st.replace(/comment PENDING/i, 'question comment posted (pin it in Studio)'); } catch (e) { problems.push(`Comment on ${row.videoId}: ${e.message.slice(0, 200)}`); } }
    if (st !== row.status) { L.setStatus(q, row, st); save(`Queue row ${row.order}: ${st.slice(0, 60)}`); }
  }
}
try { await (mode === 'check' ? check() : mode === 'finish' ? finish() : schedule()); } catch (e) { problems.push(`${YT.redact(e.message).slice(0, 500)}. Nothing was uploaded and no row was changed. Fix: engilo → Settings → Secrets → Actions → ZAPIER_MCP_URL (see actions-setup.md).`); }
if (problems.length) {
  console.log('\nPROBLEMS:\n- ' + problems.map(YT.redact).join('\n- '));
  problems.forEach((p, i) => { problems[i] = YT.redact(p); });
  if (!DRY && process.env.GITHUB_TOKEN) await L.openIssue(`Publishing needs attention (${L.fmtDay(today)})`,
    `The ${mode} run found:\n\n- ${problems.join('\n- ')}\n\nRun log: ${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`, ['publish']);
  if (mode === 'check' && problems.some((p) => /NOT confirmed live|No Short|Could not connect/.test(p))) process.exitCode = 1;
}
