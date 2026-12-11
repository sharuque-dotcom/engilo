// Shared helpers for the Engilo GitHub Actions automation: the publish queue (content/malayalam/queue.md in the
// private pipeline repo), Dubai dates, git and GitHub calls.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';

export const PIPE = path.resolve(process.env.PIPELINE_DIR || 'pipeline'); // checkout of sharuque-dotcom/youtube-animation
export const ENGILO = path.resolve(process.env.ENGILO_DIR || '.'); // checkout of sharuque-dotcom/engilo
export const QUEUE = path.join(PIPE, 'content/malayalam/queue.md');
export const PUBLISHED = path.join(PIPE, 'content/malayalam/published.md');
export const RAW = 'https://raw.githubusercontent.com/sharuque-dotcom/engilo/main/';
export const coverUrl = (row) => (/^https?:\/\//.test(row.cover) ? row.cover : RAW + row.cover); // a full URL is allowed too
export const SLOT_UTC_HOUR = 14; // 6 pm Dubai (UTC+4, no daylight saving)

export const sh = (cmd, args, opts = {}) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], ...opts }).trim();
export const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: 'inherit', ...opts });
export const git = (dir, ...args) => sh('git', ['-C', dir, ...args]);
export const log = (...a) => console.log('[engilo]', ...a);

// ---------- dates (all slots are 6 pm Dubai = 14:00 UTC) ----------
const MON = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
export const dubaiToday = (now = new Date()) => new Date(Date.UTC(...ymd(new Date(now.getTime() + 4 * 3600e3))));
function ymd(d) { return [d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()]; }
// "9 Dec" -> Date (UTC midnight). The year is the one that puts the date nearest to today.
export function parseDay(day, month, now = new Date()) {
  const m = MON.indexOf(month.slice(0, 3).toLowerCase()); if (m < 0) return null;
  const y0 = now.getUTCFullYear();
  const c = [y0 - 1, y0, y0 + 1].map((y) => new Date(Date.UTC(y, m, Number(day))));
  return c.sort((a, b) => Math.abs(a - now) - Math.abs(b - now))[0];
}
export const fmtDay = (d) => `${d.getUTCDate()} ${MON[d.getUTCMonth()][0].toUpperCase()}${MON[d.getUTCMonth()].slice(1)}`;
export const slotISO = (d, hourUTC = SLOT_UTC_HOUR) => new Date(d.getTime() + hourUTC * 3600e3).toISOString().replace('.000Z', 'Z');
export const slotAt = (row) => new Date(row.date.getTime() + (row.hourUTC ?? SLOT_UTC_HOUR) * 3600e3);
export const fmtTime = (row) => { const h = (row.hourUTC ?? SLOT_UTC_HOUR) + 4, hh = Math.floor(h), mm = Math.round((h - hh) * 60); return `${hh % 12 || 12}${mm ? ':' + String(mm).padStart(2, '0') : ''} ${hh >= 12 ? 'pm' : 'am'} Dubai`; };
export const sameDay = (a, b) => a && b && a.getTime() === b.getTime();

// ---------- queue.md ----------
// | Order | Episode | Video file (engilo repo) | Cover (engilo repo, optional) | Status |
export function readQueue() {
  const text = readFileSync(QUEUE, 'utf8');
  const lines = text.split('\n');
  const rows = [];
  lines.forEach((line, i) => {
    const m = line.match(/^\|\s*(\d+)\s*\|(.*)\|\s*$/); if (!m) return;
    const cells = m[2].split('|').map((s) => s.trim());
    if (cells.length < 4) return;
    const [episode, file, cover, ...st] = cells;
    const status = st.join('|');
    rows.push({ line: i, order: Number(m[1]), episode, file, cover: /^none$/i.test(cover) ? '' : cover, status, ...parseStatus(status), ...parseEpisode(episode) });
  });
  return { lines, rows };
}
export function parseEpisode(cell) {
  return { epDir: (cell.match(/episodes\/[\w.-]+/) || [])[0] || '', branch: (cell.match(/code on branch ([\w./-]+)/) || [])[1] || '' };
}
export function parseStatus(s) {
  const kind = (s.match(/^(APPROVED|SCHEDULED|PUBLISHED|REVIEW|RENDERING|UPLOADING|FAILED)/i) || [])[1]?.toUpperCase() || '';
  const pub = s.match(/publish(?:ed)? (\d{1,2}) ([A-Za-z]{3})/i) || s.match(/PUBLISHED (\d{1,2}) ([A-Za-z]{3})/i) || s.match(/until (\d{1,2}) ([A-Za-z]{3})/i);
  const id = (s.match(/\(([\w-]{11})[,)]/) || [])[1] || '';
  // optional extra-post time after the date, e.g. "publish 11 Dec 1 pm Dubai" or "1:30 pm Dubai"; default 6 pm
  const tm = s.match(/publish(?:ed)? \d{1,2} [A-Za-z]{3}\w* (\d{1,2})(?::(\d{2}))? ?(am|pm) Dubai/i);
  let hourUTC = SLOT_UTC_HOUR;
  if (tm) { let h = Number(tm[1]) % 12 + (/pm/i.test(tm[3]) ? 12 : 0); hourUTC = h - 4 + Number(tm[2] || 0) / 60; }
  return { kind, date: pub ? parseDay(pub[1], pub[2]) : null, videoId: id, hourUTC };
}
export function setStatus(q, row, status) {
  const cells = q.lines[row.line].split('|');
  // cells: ['', ' n ', ' episode ', ' file ', ' cover ', ' status ', '']
  cells[cells.length - 2] = ` ${status} `;
  q.lines[row.line] = cells.join('|');
  row.status = status; Object.assign(row, parseStatus(status));
}
export function addRow(q, { episode, file, cover, status }) {
  const order = Math.max(0, ...q.rows.map((r) => r.order)) + 1;
  const last = q.rows.length ? q.rows[q.rows.length - 1].line : q.lines.findIndex((l) => /^\|---/.test(l));
  const line = `| ${order} | ${episode} | ${file} | ${cover || 'none'} | ${status} |`;
  q.lines.splice(last + 1, 0, line);
  const row = { line: last + 1, order, episode, file, cover, status, ...parseStatus(status), ...parseEpisode(episode) };
  q.rows.push(row);
  return row;
}
export const writeQueue = (q) => writeFileSync(QUEUE, q.lines.join('\n'));
// The next free 6 pm slot: the day after the latest date any row holds, and never today or earlier.
export function nextFreeDay(q, now = new Date()) {
  const today = dubaiToday(now);
  const taken = q.rows.filter((r) => r.date && /APPROVED|SCHEDULED|PUBLISHED|RENDERING|UPLOADING/.test(r.kind)).map((r) => r.date.getTime());
  let d = new Date(Math.max(today.getTime(), ...taken) + 86400e3);
  return d;
}

// ---------- episode metadata ----------
// youtube.json: meta/<video>.json in engilo (written when Actions renders), else the episode folder on its branch.
export function readMeta(row) {
  const local = path.join(ENGILO, 'meta', row.file.replace(/\.mp4$/, '.json'));
  if (existsSync(local)) return JSON.parse(readFileSync(local, 'utf8'));
  const inTree = path.join(PIPE, row.epDir, 'youtube.json');
  if (existsSync(inTree)) return JSON.parse(readFileSync(inTree, 'utf8'));
  if (row.branch) {
    try { git(PIPE, 'fetch', '-q', '--depth', '1', 'origin', `${row.branch}:refs/remotes/origin/${row.branch}`); } catch {}
    return JSON.parse(git(PIPE, 'show', `origin/${row.branch}:${row.epDir}/youtube.json`));
  }
  throw new Error(`No youtube.json for row ${row.order} (${row.epDir})`);
}

export async function urlOk(url) {
  try { const r = await fetch(url, { method: 'HEAD' }); return r.ok; } catch { return false; }
}

// Commit pipeline-repo changes (queue/published) and push, retrying on a race with another writer.
export function commitPipeline(files, message, branch = process.env.PIPELINE_DEFAULT_BRANCH) {
  git(PIPE, 'add', ...files);
  if (!git(PIPE, 'status', '--porcelain', '--', ...files)) return log('nothing to commit');
  git(PIPE, '-c', 'user.name=engilo-bot', '-c', 'user.email=engilo-bot@users.noreply.github.com', 'commit', '-q', '-m', `[auto] ${message}`);
  for (let i = 0; i < 4; i++) {
    try { git(PIPE, 'push', '-q', 'origin', `HEAD:${branch}`); return; } catch (e) {
      log('push rejected, rebasing', e.message);
      git(PIPE, 'fetch', '-q', '--depth', '20', 'origin', branch);
      git(PIPE, 'rebase', '-q', `origin/${branch}`);
    }
  }
  throw new Error('Could not push to the pipeline repo');
}

// GitHub REST (issues in engilo). Uses GITHUB_TOKEN from the workflow.
export async function gh(method, route, body) {
  if (process.env.GH_FAKE) { log('(fake GitHub)', method, route); return method === 'GET' ? [] : { number: 1 }; }
  const r = await fetch(`https://api.github.com${route}`, { method, headers: { authorization: `Bearer ${process.env.GITHUB_TOKEN}`, accept: 'application/vnd.github+json', 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
  const t = await r.text(); if (!r.ok) throw new Error(`GitHub ${method} ${route}: ${r.status} ${t.slice(0, 300)}`);
  return t ? JSON.parse(t) : {};
}
const REPO = process.env.GITHUB_REPOSITORY || 'sharuque-dotcom/engilo';
export async function openIssue(title, body, labels = []) {
  const found = await gh('GET', `/repos/${REPO}/issues?state=open&per_page=50`);
  const same = found.find((i) => i.title === title);
  if (same) { await gh('POST', `/repos/${REPO}/issues/${same.number}/comments`, { body }); return same; }
  return gh('POST', `/repos/${REPO}/issues`, { title, body, labels, assignees: ['sharuque-dotcom'] });
}
export const comment = (n, body) => gh('POST', `/repos/${REPO}/issues/${n}/comments`, { body });
export const closeIssue = (n) => gh('PATCH', `/repos/${REPO}/issues/${n}`, { state: 'closed' });
