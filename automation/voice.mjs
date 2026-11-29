// ElevenLabs voiceover for one episode, in one take, then split into per-line clips with word timings.
//   node automation/voice.mjs <pipeline>/episodes/ml-xxx
// Writes <ep>/raw/voice.mp3, <ep>/voice/main-N.wav and <ep>/align.js (word start times) like the hand-made episodes.
// House rules: model eleven_v4, voice Namitha (YC7kIECPG5vM2RiP22Rd), one take, no [playful]/[gasping]/[whispering] tags.
// The character timings that ElevenLabs returns give exact line cuts; if that endpoint is unavailable for the model,
// the take is split at its pauses instead (pipeline/split_voice.py, then align_pauses.py after tts.py).
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { run, log } from './lib.mjs';

const ep = path.resolve(process.argv[2]);
const PIPE = path.resolve(ep, '../..'); // the pipeline checkout this episode lives in
const KEY = process.env.ELEVENLABS_API_KEY;
const spec = JSON.parse(readFileSync(path.join(ep, 'narration.json'), 'utf8'));
const auto = existsSync(path.join(ep, 'auto.json')) ? JSON.parse(readFileSync(path.join(ep, 'auto.json'), 'utf8')) : {};
const VOICE = auto.voiceId || process.env.ELEVENLABS_VOICE_ID || 'YC7kIECPG5vM2RiP22Rd';
const MODEL = auto.modelId || process.env.ELEVENLABS_MODEL_ID || 'eleven_v4';
const lines = spec.scenes[0].lines.map((l) => (typeof l === 'string' ? l : l.say || l.text));
for (const l of lines) if (/\[(playful|gasping|whisper\w*)\]/i.test(l)) throw new Error(`Banned voice tag in: ${l}`);
const text = lines.join('\n');
mkdirSync(path.join(ep, 'raw'), { recursive: true });
const mp3 = path.join(ep, 'raw', 'voice.mp3');
const body = JSON.stringify({ text, model_id: MODEL, ...(auto.voiceSettings ? { voice_settings: auto.voiceSettings } : {}) });
const hdr = { 'xi-api-key': KEY, 'content-type': 'application/json' };
const base = `https://api.elevenlabs.io/v1/text-to-speech/${VOICE}`;
log(`ElevenLabs: ${lines.length} lines, ${text.split(/\s+/).length} words, model ${MODEL}, voice ${VOICE}`);

// One take only: if a take already exists (e.g. a split failed after generating), reuse it and never pay twice.
const alignFile = path.join(ep, 'raw', 'alignment.json');
let r = { ok: existsSync(alignFile) && existsSync(mp3) }, d;
if (r.ok) { log('Reusing the existing take'); d = JSON.parse(readFileSync(alignFile, 'utf8')); }
else if (existsSync(mp3)) { log('Reusing the existing take (no timings)'); r = null; }
else if (!KEY) throw new Error('ELEVENLABS_API_KEY secret is not set');
else r = await fetch(`${base}/with-timestamps?output_format=mp3_44100_128`, { method: 'POST', headers: hdr, body });
if (r && r.ok) {
  if (!d) {
    d = await r.json();
    writeFileSync(mp3, Buffer.from(d.audio_base64, 'base64'));
    delete d.audio_base64; writeFileSync(alignFile, JSON.stringify(d));
  }
  const a = d.alignment || d.normalized_alignment;
  // characters -> words (split on whitespace), with start/end times
  const words = []; let cur = null;
  a.characters.forEach((ch, i) => {
    if (/\s/.test(ch)) { if (cur) words.push(cur); cur = null; return; }
    if (!cur) cur = { w: '', s: a.character_start_times_seconds[i] };
    cur.w += ch; cur.e = a.character_end_times_seconds[i];
  });
  if (cur) words.push(cur);
  const per = lines.map((l) => l.split(/\s+/).filter(Boolean).length);
  const total = per.reduce((x, y) => x + y, 0);
  if (words.length === total) {
    const wf = path.join(ep, 'raw', 'words.txt');
    writeFileSync(wf, words.map((x) => `${x.w} ${x.s.toFixed(3)} ${x.e.toFixed(3)}`).join('\n') + '\n');
    const starts = []; let k = 0; for (const n of per) { starts.push(words[k].s.toFixed(3)); k += n; }
    run('python3', [path.join(PIPE, 'pipeline/split_by_words.py'), ep, 'raw/voice.mp3', wf, '0', starts.join(',')]);
    writeFileSync(path.join(ep, 'raw', 'voice.json'), JSON.stringify({ model: MODEL, voice: VOICE, split: 'timestamps', made: new Date().toISOString() }, null, 1));
    process.exit(0);
  }
  log(`Timestamps gave ${words.length} words for ${total} script words; splitting at pauses instead.`);
} else if (r) {
  const t = await r.text();
  if (r.status === 401 || r.status === 402 || /quota|credits/i.test(t)) throw new Error(`ElevenLabs refused: ${r.status} ${t.slice(0, 300)}`);
  log(`with-timestamps unavailable (${r.status} ${t.slice(0, 160)}); using plain text-to-speech`);
  r = await fetch(`${base}?output_format=mp3_44100_128`, { method: 'POST', headers: hdr, body });
  if (!r.ok) throw new Error(`ElevenLabs TTS failed: ${r.status} ${(await r.text()).slice(0, 300)}`);
  writeFileSync(mp3, Buffer.from(await r.arrayBuffer()));
}
run('python3', [path.join(PIPE, 'pipeline/split_voice.py'), ep, 'raw/voice.mp3']);
writeFileSync(path.join(ep, 'raw', 'voice.json'), JSON.stringify({ model: MODEL, voice: VOICE, split: 'pauses', made: new Date().toISOString() }, null, 1));
