// The owner replied "approve" on a review issue (approve.yml checks it is the owner).
// Moves that queue row to APPROVED for the next free 6 pm Dubai slot, then publish.mjs schedules it.
import * as L from './lib.mjs';

const n = Number(process.env.ISSUE_NUMBER);
const q = L.readQueue();
const row = q.rows.find((r) => new RegExp(`issue #${n}\\b`).test(r.status));
if (!row) { await L.comment(n, `I couldn't find a queue row for this issue, so nothing was scheduled. Ask Claude in the project to check queue.md.`); process.exit(1); }
if (row.kind !== 'REVIEW') { await L.comment(n, `Row ${row.order} is already ${row.kind}; nothing changed.`); process.exit(0); }
const day = L.nextFreeDay(q);
L.setStatus(q, row, `APPROVED by owner on engilo issue #${n}: publish ${L.fmtDay(day)} 6 pm Dubai`);
L.writeQueue(q);
L.commitPipeline(['content/malayalam/queue.md'], `Queue row ${row.order}: APPROVED by owner (#${n}), publish ${L.fmtDay(day)}`);
await L.comment(n, `✅ Approved. It goes out on **${L.fmtDay(day)} at 6 pm Dubai** (queue row ${row.order}). Scheduling it on YouTube now.`);
await L.closeIssue(n);
