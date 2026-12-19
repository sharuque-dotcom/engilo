// Engilo production, run by .github/workflows/produce.yml whenever an episode branch of the pipeline repo is pushed.
// For every episode folder with an auto.json it moves the episode one or more steps along, and commits the results
// back to that branch with an "[auto]" message:
//   1. voice   narration.json -> ElevenLabs take -> voice/main-N.wav + align.js           (when voice/main-1.wav is missing)
//   2. plates  plates.json -> painted backdrops in plates/                                (when a plate is missing)
//   3. render  only once auto.json says "render": true (Claude has written the scenes and checked stills):
//              full render, cover, push video + cover + metadata to engilo main, add a REVIEW row to the queue,
//              and open a review issue for the owner. Commenting "approve" on the issue queues it (approve.mjs).
//              Changing the episode after that re-renders it and asks for review again (until it is scheduled).
// auto.json: { "render": false, "publish": "3 Jan" (daily auto run: skip review, queue APPROVED for that day), "coverFile": "thumb.jpg", "slug": "porotta", "cover": { "t": 3.2, "l1": "...", "l2": "...", "big": "?", "l3": "..." },
//              "plateProvider": "gemini" | "cloudflare", "workers": 3 }
import { readFileSync, writeFileSync, existsSync, readdirSync, copyFileSync, mkdirSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import * as L from './lib.mjs';

const EPREPO = path.resolve(process.env.EPISODE_REPO_DIR || 'episode-src'); // the pushed branch
const BRANCH = process.env.EPISODE_BRANCH;
const only = process.env.EPISODE ? [process.env.EPISODE] : null;
const HERE = path.dirname(new URL(import.meta.url).pathname);
const gitc = (dir, ...a) => L.git(dir, '-c', 'user.name=engilo-bot', '-c', 'user.email=engilo-bot@users.noreply.github.com', ...a);
const problems = [];

function commitEpisode(ep, msg) {
  const rel = path.relative(EPREPO, ep);
  L.git(EPREPO, 'add', '-A', '--', rel);
  if (!L.git(EPREPO, 'status', '--porcelain', '--', rel)) return;
  gitc(EPREPO, 'commit', '-q', '-m', `[auto] ${path.basename(ep)}: ${msg}`);
  for (let i = 0; i < 4; i++) {
    try { L.git(EPREPO, 'push', '-q', 'origin', `HEAD:${BRANCH}`); return; } catch {
      L.git(EPREPO, 'fetch', '-q', '--depth', '20', 'origin', BRANCH); L.git(EPREPO, 'rebase', '-q', `origin/${BRANCH}`);
    }
  }
  throw new Error('push to the episode branch failed');
}

// hash of everything that shapes the picture or sound (episode folder minus our own outputs)
function inputsHash(ep) {
  const h = createHash('sha1');
  const walk = (d) => readdirSync(d).sort().forEach((f) => {
    const p = path.join(d, f), rel = path.relative(ep, p);
    if (/^(auto\.state\.json|raw)$/.test(rel)) return;
    if (statSync(p).isDirectory()) return walk(p);
    h.update(rel); h.update(readFileSync(p));
  });
  walk(ep);
  return h.digest('hex').slice(0, 12);
}

const usesAssets = (ep) => readdirSync(ep).filter((f) => f.endsWith('.js')).some((f) => /content\/assets|assets\.js/.test(readFileSync(path.join(ep, f), 'utf8')));

async function produce(ep) {
  const name = path.basename(ep);
  const auto = JSON.parse(readFileSync(path.join(ep, 'auto.json'), 'utf8'));
  const stFile = path.join(ep, 'auto.state.json');
  const st = existsSync(stFile) ? JSON.parse(readFileSync(stFile, 'utf8')) : {};
  const saveState = () => writeFileSync(stFile, JSON.stringify(st, null, 1) + '\n');

  // 1. voice
  if (auto.voice !== false && !existsSync(path.join(ep, 'voice', 'main-1.wav'))) {
    L.log(name, ': voice');
    try { L.run('node', [path.join(HERE, 'voice.mjs'), ep]); }
    finally { commitEpisode(ep, 'ElevenLabs voice take, line clips and word timings'); } // keep the take even if splitting failed
  }
  // 2. plates
  if (existsSync(path.join(ep, 'plates.json'))) {
    const cfg = JSON.parse(readFileSync(path.join(ep, 'plates.json'), 'utf8'));
    if (cfg.plates.some((p) => !existsSync(path.join(ep, 'plates', `${p.id}.png`)))) {
      L.log(name, ': plates');
      const env = { ...process.env, ...(auto.plateProvider ? { PLATE_PROVIDER: auto.plateProvider } : {}) };
      try { L.run('node', [path.join(EPREPO, 'pipeline/plates.mjs'), ep], { cwd: EPREPO, env }); }
      catch (e) { problems.push(`${name}: some backdrops failed (${e.message.slice(0, 120)})`); }
      commitEpisode(ep, 'painted backdrop plates');
    }
  }
  if (auto.render !== true) return L.log(name, ': waiting for "render": true in auto.json (scenes + still check)');

  // 3. render
  const hash = inputsHash(ep);
  if (st.rendered?.hash === hash) return L.log(name, ': already rendered at', hash);
  const q = L.readQueue();
  let row = st.rendered && q.rows.find((r) => r.order === st.rendered.order);
  if (row && /SCHEDULED|PUBLISHED|UPLOADING/.test(row.kind)) return L.log(name, `: row ${row.order} is ${row.kind}; not re-rendering`);

  L.log(name, ': voice track + timeline');
  L.run('python3', ['pipeline/tts.py', path.relative(EPREPO, ep)], { cwd: EPREPO });
  if (!existsSync(path.join(ep, 'align.js'))) L.run('python3', ['pipeline/align_pauses.py', path.relative(EPREPO, ep)], { cwd: EPREPO });
  if (usesAssets(ep)) {
    L.log(name, ': fetching CC0 3D assets');
    L.run('python3', ['pipeline/fetch-assets.py'], { cwd: EPREPO });
    if (existsSync(path.join(EPREPO, 'content/assets/kenney'))) for (const kit of readdirSync(path.join(EPREPO, 'content/assets/kenney'))) {
      if (statSync(path.join(EPREPO, 'content/assets/kenney', kit)).isDirectory()) L.run('node', ['pipeline/fetch-kenney.cjs', kit], { cwd: EPREPO });
    }
  }
  const plates = existsSync(path.join(ep, 'plates')) ? ['--plates'] : [];
  const rel = path.relative(EPREPO, ep);
  L.log(name, ': full render');
  const until = process.env.RENDER_UNTIL; // smoke tests only: render the first N seconds
  L.run('node', ['pipeline/render.mjs', rel, '--workers', String(auto.workers || 3), ...plates, ...(until ? ['--until', until] : [])], { cwd: EPREPO });
  const video = path.join(EPREPO, 'build', name, until ? `video-first${until}s.mp4` : 'video.mp4');

  // cover: a clean frame + the Engilo headline layout (pipeline/cover.html)
  let coverPng = null;
  if (auto.coverFile && existsSync(path.join(ep, auto.coverFile))) {
    // a ready-made cover (the daily auto run makes one with a Gemini image model); YouTube wants a JPEG under 2 MB
    coverPng = path.join(EPREPO, 'build', name, 'cover.jpg'); mkdirSync(path.dirname(coverPng), { recursive: true });
    L.run('ffmpeg', ['-y', '-v', 'error', '-i', path.join(ep, auto.coverFile), '-vf', "scale='min(1080,iw*1920/ih)':-2", '-q:v', '3', coverPng]);
  } else if (auto.cover?.l1) {
    const t = auto.cover.t ?? 2;
    L.run('node', ['pipeline/render.mjs', rel, '--stills', String(t), '--clean', ...plates], { cwd: EPREPO });
    coverPng = path.join(EPREPO, 'build', name, 'cover.png');
    L.run('node', ['pipeline/cover.mjs', coverPng, JSON.stringify({ ...auto.cover, bg: `/build/${name}/stills/t${t}-clean.jpg` })], { cwd: EPREPO });
    // YouTube takes covers up to 2 MB; the PNG is ~2.5 MB, a high-quality JPEG ~300 KB
    const jpg = coverPng.replace(/\.png$/, '.jpg'); L.run('ffmpeg', ['-y', '-v', 'error', '-i', coverPng, '-q:v', '2', jpg]); coverPng = jpg;
  } else problems.push(`${name}: no cover in auto.json, so it went up without one`);

  // names in engilo: epNN-slug.mp4 and covers/(NN-1)-slug.png, NN = the queue row
  const meta = JSON.parse(readFileSync(path.join(ep, 'youtube.json'), 'utf8'));
  const slug = auto.slug || name.replace(/^ml-/, '');
  const order = row ? row.order : Math.max(0, ...q.rows.map((r) => r.order)) + 1;
  const file = row ? row.file : `ep${String(order).padStart(2, '0')}-${slug}.mp4`;
  const cover = coverPng ? (row?.cover || `covers/${String(order - 1).padStart(2, '0')}-${slug}.jpg`) : '';

  // push to engilo main (sparse checkout: never touch the other videos)
  const E = L.ENGILO;
  copyFileSync(video, path.join(E, file));
  const add = [file, `meta/${file.replace('.mp4', '.json')}`];
  mkdirSync(path.join(E, 'meta'), { recursive: true });
  writeFileSync(path.join(E, add[1]), JSON.stringify(meta, null, 2) + '\n');
  if (cover) { mkdirSync(path.join(E, 'covers'), { recursive: true }); copyFileSync(coverPng, path.join(E, cover)); add.push(cover); }
  L.git(E, 'add', '--sparse', '--', ...add);
  gitc(E, 'commit', '-q', '-m', `[auto] ${row ? 'Re-render' : 'Add'} ${file} (${name})`);
  const stat = L.git(E, 'show', '--name-status', '--format=', 'HEAD');
  if (stat.split('\n').some((l) => /^D/.test(l))) throw new Error('engilo commit would delete files; refusing:\n' + stat);
  for (let i = 0; i < 4; i++) { try { L.git(E, 'push', '-q', 'origin', 'HEAD:main'); break; } catch { L.git(E, 'pull', '-q', '--rebase', 'origin', 'main'); } }

  // daily auto run: the owner handed the channel over (19 Dec 2026), so the episode carries its own slot and skips review
  if (auto.publish && (!row || st.rendered?.auto)) {
    const status = `APPROVED: publish ${auto.publish} 6 pm Dubai (made by the daily auto run)`;
    if (row) L.setStatus(q, row, status); else row = L.addRow(q, { episode: `${rel} (${meta.title.replace(/\|/g, '/')}; youtube.json in that folder, code on branch ${BRANCH})`, file, cover, status });
    L.writeQueue(q);
    L.commitPipeline(['content/malayalam/queue.md'], `Queue row ${row.order}: ${file} auto-approved for ${auto.publish}`);
    st.rendered = { hash, order: row.order, file, cover, auto: true, at: new Date().toISOString() };
    saveState(); commitEpisode(ep, `rendered ${file}, queued for ${auto.publish}`);
    return;
  }

  // review issue + queue row
  const blob = `https://github.com/sharuque-dotcom/engilo/blob/main/${file}`;
  const body = [`**${meta.title}**`, '', `▶️ Watch: ${L.RAW}${file}`, `(or on GitHub: ${blob})`, '',
    cover ? `![cover](${L.RAW}${cover}?v=${hash})` : '_No cover._', '',
    '**Description**', '', meta.description, '',
    `Reply **approve** to put it in the next free 6 pm Dubai slot. Anything else: tell Claude in the project what to change.`,
    '', `_Episode \`${rel}\` on branch \`${BRANCH}\`, inputs ${hash}._`].join('\n');
  let issue = st.rendered?.issue;
  if (issue) { await L.comment(issue, `Re-rendered after changes.\n\n${body}`); await L.gh('PATCH', `/repos/${process.env.GITHUB_REPOSITORY}/issues/${issue}`, { state: 'open' }); }
  else issue = (await L.openIssue(`Review: ${meta.title}`, body, ['review'])).number;
  const status = `REVIEW: rendered by GitHub Actions, approve on engilo issue #${issue}`;
  if (row) L.setStatus(q, row, status);
  else row = L.addRow(q, { episode: `${rel} (${meta.title.replace(/\|/g, '/')}; youtube.json in that folder, code on branch ${BRANCH})`, file, cover, status });
  L.writeQueue(q);
  L.commitPipeline(['content/malayalam/queue.md'], `Queue row ${row.order}: ${file} ready for review (#${issue})`);

  st.rendered = { hash, order: row.order, file, cover, issue, at: new Date().toISOString() };
  saveState(); commitEpisode(ep, `rendered ${file}, review issue #${issue}`);
}

const eps = (only || readdirSync(path.join(EPREPO, 'episodes')).map((d) => `episodes/${d}`))
  .map((d) => path.join(EPREPO, d)).filter((d) => existsSync(path.join(d, 'auto.json')));
if (!eps.length) L.log('No episode with auto.json on this branch.');
for (const ep of eps) {
  try { await produce(ep); } catch (e) { problems.push(`${path.basename(ep)}: ${e.message.slice(0, 600)}`); console.error(e); }
}
if (problems.length) {
  console.log('\nPROBLEMS:\n- ' + problems.join('\n- '));
  await L.openIssue(`Production needs attention (${BRANCH})`, `- ${problems.join('\n- ')}\n\nRun log: ${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`, ['produce']).catch((e) => console.error(e.message));
  process.exitCode = 1;
}
