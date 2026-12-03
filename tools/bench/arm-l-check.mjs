// Checks arm L's input before any contestant sees it: does each Spotify link carry one of
// the sampled recording's ISRCs? The worker's /spotify asks Spotify's search for
// "isrc:X" and takes the first result without reading its ISRC back, so the link is read
// again through /link (Spotify's /v1/tracks/{id}, external_ids.isrc).
//
//   node tools/bench/arm-l-check.mjs
//
// Raw answers: docs/bench/raw/arm-l-check.jsonl. Adds spotify_isrc and input_ok to arm-l.csv.

import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { parseCsv, csvCell } from './arm-l.mjs';

const W = 'https://music-night-worker.dafa4me.workers.dev';
const UA = 'Tunemail-bench/1.0 (hello@dafaspace.com)';
const DIR = new URL('../../docs/bench/', import.meta.url);
const RAW = new URL('raw/arm-l-check.jsonl', DIR);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const sample = new Map(parseCsv(readFileSync(new URL('sample.csv', DIR), 'utf8')).map((s) => [s.mbid, s]));
const rows = parseCsv(readFileSync(new URL('arm-l.csv', DIR), 'utf8'));
let ok = 0, bad = 0;
for (const r of rows) {
  r.spotify_isrc = ''; r.input_ok = '';
  if (!r.spotify) continue;
  let d;
  for (let tries = 1; ; tries++) {
    const at = new Date().toISOString();
    const res = await fetch(`${W}/link?url=${encodeURIComponent(r.spotify)}`, { headers: { 'User-Agent': UA } });
    const body = await res.text();
    appendFileSync(RAW, JSON.stringify({ at, url: r.spotify, status: res.status, body }) + '\n');
    if (res.ok) { d = JSON.parse(body); break; }
    if (tries >= 10) throw new Error(`${r.spotify}: ${res.status}`);
    await sleep(Math.min(60000, 2000 * 2 ** tries));
  }
  await sleep(1200);
  const set = sample.get(r.mbid).isrcs.split(';');
  r.spotify_isrc = d.isrc || '';
  r.input_ok = set.includes(String(d.isrc || '').toUpperCase()) ? 'yes' : 'no';
  r.input_ok === 'yes' ? ok++ : bad++;
  if (r.input_ok === 'no') console.log(`MISMATCH ${r.group} ${r.artist} - ${r.title}: asked ${r.isrc_used}, link has ${d.isrc}`);
}
const head = Object.keys(rows[0]);
writeFileSync(new URL('arm-l.csv', DIR), [head, ...rows.map((r) => head.map((h) => r[h]))].map((x) => x.map(csvCell).join(',')).join('\n') + '\n');
console.log(`input checked: ${ok} carry the recording's ISRC, ${bad} do not`);
