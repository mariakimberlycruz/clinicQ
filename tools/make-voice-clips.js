#!/usr/bin/env node
'use strict';
// Makes the neural voice clips the TV board plays, using Azure Speech. Run once on your own computer:
//   AZURE_SPEECH_KEY=xxxx AZURE_SPEECH_REGION=southeastasia node make-voice-clips.js
// Optional: SERVER=http://localhost:3000  EN_VOICE=en-PH-RosaNeural  FIL_VOICE=fil-PH-BlessicaNeural  --force (redo existing)
// It reads your configured announcement wording and room names from the running server, so clips match your setup.
// Re-run it after you add a room or change the wording. The key is read from the environment and never written anywhere.
const fs = require('node:fs'); const path = require('node:path');
const KEY = process.env.AZURE_SPEECH_KEY, REGION = process.env.AZURE_SPEECH_REGION, SERVER = process.env.SERVER || 'http://localhost:3000';
const URL_ = process.env.AZURE_SPEECH_URL || `https://${REGION}.tts.speech.microsoft.com/cognitiveservices/v1`;
const VOICES = { en: process.env.EN_VOICE || 'en-PH-RosaNeural', fil: process.env.FIL_VOICE || 'fil-PH-BlessicaNeural' };
const LANGTAG = { en: 'en-PH', fil: 'fil-PH' }; const FORCE = process.argv.includes('--force');
const OUT = process.env.OUT || path.join(__dirname, '..', 'tv', 'voice-clips');
if (!KEY || (!REGION && !process.env.AZURE_SPEECH_URL)) { console.error('Set AZURE_SPEECH_KEY and AZURE_SPEECH_REGION first (see docs/05-Neural-Voice-Setup.md).'); process.exit(1); }

const slug = s => String(s).toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');   // same rule as tv/voice.js
const esc = s => s.replace(/[<>&"']/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));
const ssml = (lang, inner) => `<speak version='1.0' xml:lang='${LANGTAG[lang]}'><voice name='${VOICES[lang]}'>${inner}</voice></speak>`;

async function synth(lang, inner) {
  for (let attempt = 1; attempt <= 5; attempt++) {
    const r = await fetch(URL_, { method: 'POST', headers: { 'Ocp-Apim-Subscription-Key': KEY, 'Content-Type': 'application/ssml+xml', 'X-Microsoft-OutputFormat': 'audio-24khz-48kbitrate-mono-mp3', 'User-Agent': 'ClinicQ-voice-clips' }, body: ssml(lang, inner) });
    if (r.ok) return Buffer.from(await r.arrayBuffer());
    if ((r.status === 429 || r.status >= 500) && attempt < 5) { await new Promise(x => setTimeout(x, 1000 * attempt)); continue; }
    throw new Error(`Azure said ${r.status}: ${(await r.text()).slice(0, 200)}${r.status === 401 || r.status === 403 ? ' (check the key and region)' : ''}`);
  }
}

(async () => {
  const get = async p => { const r = await fetch(SERVER + p); if (!r.ok) throw new Error(`${SERVER}${p} -> ${r.status}`); return r.json(); };
  const voice = await get('/api/public/voice'); const cfg = await get('/api/config');
  const langs = voice.languages || ['en', 'fil']; const templates = { en: 'Number {no}, please proceed to {room}.', fil: 'Numero {no}, pumunta po sa {room}.', ...(voice.templates || {}) };
  const recall = { en: 'Calling again. Number {no}, {room}.', fil: 'Muli pong tinatawag. Numero {no}, {room}.', ...(voice.recallTemplates || {}) };
  const rooms = [...new Set((cfg.rooms || []).map(r => r.name))];
  const jobs = []; const add = (lang, file, inner, label) => jobs.push({ lang, file, inner, label });
  for (const lang of langs) {
    for (const t of [templates[lang], recall[lang]]) for (const part of t.split(/\{no\}|\{room\}/)) { const txt = part.replace(/[.,;:!?]+/g, ' ').trim(); if (txt) add(lang, 't_' + slug(txt), esc(txt), txt); }
    for (const ch of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789') add(lang, 'c_' + ch, `<say-as interpret-as="characters">${ch}</say-as>`, ch);
    for (const r of rooms) add(lang, 'r_' + slug(r), esc(r), r);
  }
  const seen = new Set(); const todo = jobs.filter(j => { const k = j.lang + j.file; if (seen.has(k)) return false; seen.add(k); return true; });
  const chars = todo.reduce((n, j) => n + j.label.length, 0);
  console.log(`${todo.length} clips (about ${chars} characters). Voices: ${VOICES.en}, ${VOICES.fil}. Rooms: ${rooms.join(', ') || '(none set up yet)'}`);
  let made = 0, skipped = 0;
  const queue = [...todo]; const worker = async () => { for (let j; (j = queue.shift());) { const dir = path.join(OUT, j.lang); fs.mkdirSync(dir, { recursive: true }); const f = path.join(dir, j.file + '.mp3');
    if (!FORCE && fs.existsSync(f)) { skipped++; continue; } fs.writeFileSync(f, await synth(j.lang, j.inner)); made++; } };
  await Promise.all([worker(), worker(), worker()]);
  const manifest = {}; for (const lang of langs) manifest[lang] = fs.existsSync(path.join(OUT, lang)) ? fs.readdirSync(path.join(OUT, lang)).filter(f => f.endsWith('.mp3')).map(f => f.slice(0, -4)).sort() : [];
  fs.writeFileSync(path.join(OUT, 'manifest.json'), JSON.stringify({ voices: VOICES, made: new Date().toISOString(), clips: manifest }, null, 1));
  console.log(`Done: ${made} made, ${skipped} already there. Files are in ${OUT}. Reload the TV board.`);
})().catch(e => { console.error('Failed:', e.message); process.exit(1); });
