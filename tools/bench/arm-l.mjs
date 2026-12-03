// Arm L's input: the Spotify track for each sampled recording (PROTOCOL.md, section 3).
// Not a contestant's answer. It is the link every contestant in arm L is given.
//
//   node tools/bench/arm-l.mjs
//
// Asks the deployed worker's /spotify?isrc= with the recording's ISRCs in order and stops
// at the first one Spotify has. The Bandcamp group is not in arm L. Every answer is kept
// as it came, with its time (docs/bench/raw/arm-l-input.jsonl); the list the contestants
// get is docs/bench/arm-l.csv.

import { readFileSync, writeFileSync, appendFileSync, mkdirSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const W = 'https://music-night-worker.dafa4me.workers.dev';
const UA = 'Tunemail-bench/1.0 (hello@dafaspace.com)';
const DIR = new URL('../../docs/bench/', import.meta.url);
const RAW = new URL('raw/arm-l-input.jsonl', DIR);
const GAP_MS = 1200;

export function parseCsv(text) {
  const rows = [];
  let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else if (c !== '\r') cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  const [head, ...body] = rows;
  return body.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ''])));
}

export const csvCell = (v) => (/[",\n]/.test(String(v)) ? `"${String(v).replaceAll('"', '""')}"` : String(v));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function ask(isrc) {
  for (let tries = 1; ; tries++) {
    const at = new Date().toISOString();
    const res = await fetch(`${W}/spotify?isrc=${encodeURIComponent(isrc)}`, { headers: { 'User-Agent': UA } });
    const body = await res.text();
    appendFileSync(RAW, JSON.stringify({ at, isrc, status: res.status, body }) + '\n');
    if (res.ok) return JSON.parse(body);
    if (tries >= 10) throw new Error(`${isrc}: ${res.status} after ${tries} tries`);
    await sleep(Math.min(60000, 2000 * 2 ** tries));
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  mkdirSync(new URL('raw/', DIR), { recursive: true });
  const sample = parseCsv(readFileSync(new URL('sample.csv', DIR), 'utf8'));
  const out = [['group', 'sub', 'mbid', 'artist', 'title', 'length_ms', 'isrc_used', 'spotify', 'spotify_title', 'spotify_ms']];
  let found = 0, missing = 0;
  for (const s of sample) {
    if (s.group === 'bandcamp') continue;
    let hit = null, used = '';
    for (const isrc of s.isrcs.split(';').filter(Boolean)) {
      const d = await ask(isrc);
      await sleep(GAP_MS);
      if (d.found && /^https:\/\/open\.spotify\.com\/track\/[A-Za-z0-9]{22}$/.test(d.spotify)) { hit = d; used = isrc; break; }
    }
    hit ? found++ : missing++;
    out.push([s.group, s.sub, s.mbid, s.artist, s.title, s.length_ms, used,
      hit?.spotify || '', hit ? `${hit.artist} - ${hit.title}` : '', hit?.durationMs ?? '']);
    console.log(`${hit ? 'found  ' : 'missing'} ${s.group.padEnd(14)} ${s.artist} - ${s.title}`);
  }
  writeFileSync(new URL('arm-l.csv', DIR), out.map((r) => r.map(csvCell).join(',')).join('\n') + '\n');
  console.log(`\narm L: ${found} with a Spotify track, ${missing} without`);
}
