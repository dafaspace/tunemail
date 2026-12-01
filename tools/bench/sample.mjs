// Draws the accuracy benchmark's sample from MusicBrainz and ListenBrainz.
// The rules are docs/bench/PROTOCOL.md, section 2; this file only carries them out.
//
//   node tools/bench/sample.mjs
//
// Writes docs/bench/sample.csv and docs/bench/draws.log. Every draw is logged,
// kept or not, so the list can be checked for hand-picking.

import { writeFileSync, appendFileSync } from 'node:fs';

const SEED = 20261201;
const UA = 'Tunemail-bench/1.0 (hello@dafaspace.com)';
const MB = 'https://musicbrainz.org/ws/2';
const LB = 'https://api.listenbrainz.org/1/stats/sitewide/recordings';
const OUT = new URL('../../docs/bench/', import.meta.url);
const VARIOUS = '89ad4ac3-39f7-470e-963a-56509c546377';
const SPOKEN = new Set(['spoken word', 'interview', 'audiobook', 'audio drama']);
const SEARCH_EXCL = ' AND NOT video:true AND NOT secondarytype:"spoken word" AND NOT secondarytype:interview'
  + ' AND NOT secondarytype:audiobook AND NOT secondarytype:"audio drama"';

const GROUPS = [
  { group: 'remaster', n: 20, query: 'comment:remaster* AND isrc:*' },
  { group: 'live', n: 15, query: 'secondarytype:live AND status:official AND isrc:*' },
  { group: 'cover', n: 15, query: 'tag:cover AND isrc:*' },
  { group: 'classical', n: 15, query: 'tag:classical AND isrc:*' },
  { group: 'explicit-clean', sub: 'explicit', n: 5, query: 'comment:explicit AND isrc:*' },
  { group: 'explicit-clean', sub: 'clean', n: 5, query: 'comment:clean AND isrc:*' },
  { group: 'bandcamp', n: 10, urlQuery: 'url:*bandcamp.com/track/*' },
  { group: 'control', n: 15, listenbrainz: true },
];

// mulberry32: small, well known, and the same in every language, so anyone can
// reproduce the draws from the seed.
function mulberry32(a) {
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = mulberry32(SEED);
const HEX = '0123456789abcdef';
const prefix = (len) => Array.from({ length: len }, () => HEX[Math.floor(rand() * 16)]).join('');

const log = (line) => {
  const s = `${new Date().toISOString()} ${line}`;
  console.log(s);
  appendFileSync(new URL('draws.log', OUT), s + '\n');
};

// MusicBrainz asks for one request a second, and answers "busy" often enough
// that a busy answer is waited out rather than treated as a result. The first
// run on 1 Dec gave up after eight busy answers in a row (2.5 minutes), so the
// wait now goes on for up to half an hour per request. Waiting changes no draw:
// the random numbers depend on the seed alone.
let last = 0;
async function get(url) {
  for (let attempt = 0; attempt < 40; attempt++) {
    const wait = last + 1500 - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    last = Date.now();
    let res, text;
    try {
      res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' } });
      text = await res.text();
    } catch { res = { status: 0 }; text = ''; }
    if (res.status === 0 || res.status === 503 || text.includes('currently busy')) {
      await new Promise((r) => setTimeout(r, Math.min(60000, 5000 * (attempt + 1))));
      continue;
    }
    if (!res.ok) throw new Error(`${res.status} ${url}\n${text.slice(0, 200)}`);
    return JSON.parse(text);
  }
  throw new Error(`still busy after 40 tries: ${url}`);
}

const search = (entity, query, offset) =>
  get(`${MB}/${entity}?fmt=json&limit=1&offset=${offset}&query=${encodeURIComponent(query)}`);

const lookupRecording = (id) =>
  get(`${MB}/recording/${id}?fmt=json&inc=isrcs+artist-credits+releases+release-groups`);

// Slice size target: small enough to list, large enough that most draws land.
function plan(count) {
  let len = 0;
  while (count / 16 ** len > 120) len++;
  const mean = count / 16 ** len;
  const m = Math.min(500, Math.ceil(mean * 2) + 20);
  return { len, m };
}

const taken = new Set();
const rows = [];

function check(rec, g) {
  if (!rec?.id) return 'no recording';
  if (taken.has(rec.id)) return 'already in sample';
  if (rec.video) return 'video';
  if (!rec.length) return 'no length';
  const isrcs = rec.isrcs || [];
  if (g.group === 'bandcamp' ? isrcs.length : !isrcs.length) return g.group === 'bandcamp' ? 'has an ISRC' : 'no ISRC';
  const credit = rec['artist-credit'] || [];
  if (credit.some((c) => c.artist?.id === VARIOUS)) return 'Various Artists';
  const spoken = (rec.releases || []).some((r) =>
    (r['release-group']?.['secondary-types'] || []).some((t) => SPOKEN.has(t.toLowerCase())));
  if (spoken) return 'on a spoken-word release';
  return null;
}

function keep(rec, g, source = '') {
  taken.add(rec.id);
  const artist = (rec['artist-credit'] || []).map((c) => c.name + (c.joinphrase || '')).join('').trim();
  rows.push({
    group: g.group, sub: g.sub || '', mbid: rec.id, artist, title: rec.title,
    length_ms: rec.length, isrcs: (rec.isrcs || []).join(';'), source,
  });
}

// A slice of the group by random ID prefix, then a random index in [0, m).
// An index past the slice's end is redrawn, which keeps every recording in the
// group equally likely. A slice bigger than m is logged and redrawn, never cut.
async function drawFromSearch(g, entity, query, idField) {
  const full = query + (entity === 'recording' ? SEARCH_EXCL : '');
  const { count } = await search(entity, full, 0);
  const { len, m } = plan(count);
  log(`GROUP ${g.group}${g.sub ? '/' + g.sub : ''} count=${count} prefix_len=${len} M=${m} query=${full}`);
  let kept = 0;
  while (kept < g.n) {
    const p = prefix(len);
    const i = Math.floor(rand() * m);
    const q = len ? `${full} AND ${idField}:${p}*` : full;
    const res = await search(entity, q, i);
    const list = res.recordings || res.urls || [];
    if (res.count > m) { log(`  draw prefix=${p} i=${i} slice=${res.count} REDRAW slice over M`); continue; }
    if (i >= res.count || !list.length) { log(`  draw prefix=${p} i=${i} slice=${res.count} REDRAW past end`); continue; }
    const hit = list[0];
    let rec, source = '';
    if (entity === 'url') {
      source = hit.resource;
      const u = await get(`${MB}/url/${hit.id}?fmt=json&inc=recording-rels+release-rels`);
      const recRel = (u.relations || []).find((x) => x['target-type'] === 'recording');
      let recId = recRel?.recording?.id;
      if (!recId) {
        const relRel = (u.relations || []).find((x) => x['target-type'] === 'release');
        if (relRel) {
          const rel = await get(`${MB}/release/${relRel.release.id}?fmt=json&inc=recordings`);
          const tracks = (rel.media || []).flatMap((md) => md.tracks || []);
          if (tracks.length === 1) recId = tracks[0].recording?.id;
          else { log(`  draw prefix=${p} i=${i} slice=${res.count} url=${source} EXCLUDED release has ${tracks.length} tracks`); continue; }
        }
      }
      if (!recId) { log(`  draw prefix=${p} i=${i} slice=${res.count} url=${source} EXCLUDED no recording or release`); continue; }
      rec = await lookupRecording(recId);
    } else {
      rec = await lookupRecording(hit.id);
    }
    const why = check(rec, g);
    if (why) { log(`  draw prefix=${p} i=${i} slice=${res.count} ${rec?.id || ''} EXCLUDED ${why}`); continue; }
    keep(rec, g, source);
    kept++;
    log(`  draw prefix=${p} i=${i} slice=${res.count} ${rec.id} KEPT ${kept}/${g.n} ${rows.at(-1).artist} - ${rec.title}`);
  }
}

async function drawControls(g) {
  const top = [];
  for (let off = 0; off < 1000; off += 100) {
    const d = await get(`${LB}?count=100&offset=${off}&range=all_time`);
    top.push(...(d.payload?.recordings || []));
  }
  log(`GROUP control ListenBrainz site-wide all time, ${top.length} recordings listed`);
  let kept = 0;
  while (kept < g.n) {
    const i = Math.floor(rand() * top.length);
    const t = top[i];
    if (!t?.recording_mbid) { log(`  draw i=${i} EXCLUDED no recording id (${t?.artist_name} - ${t?.track_name})`); continue; }
    const rec = await lookupRecording(t.recording_mbid).catch(() => null);
    const why = check(rec, g);
    if (why) { log(`  draw i=${i} ${t.recording_mbid} EXCLUDED ${why}`); continue; }
    keep(rec, g);
    kept++;
    log(`  draw i=${i} ${rec.id} KEPT ${kept}/${g.n} ${rows.at(-1).artist} - ${rec.title}`);
  }
}

// The log is appended, never cleared: a run that stopped part-way stays on
// record, and the next run from the same seed repeats its draws exactly.
log(`START seed=${SEED} prng=mulberry32 protocol=docs/bench/PROTOCOL.md`);
for (const g of GROUPS) {
  if (g.listenbrainz) await drawControls(g);
  else if (g.urlQuery) await drawFromSearch(g, 'url', g.urlQuery, 'uid');
  else await drawFromSearch(g, 'recording', g.query, 'rid');
}

const esc = (v) => /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v);
const cols = ['group', 'sub', 'mbid', 'artist', 'title', 'length_ms', 'isrcs', 'source'];
writeFileSync(new URL('sample.csv', OUT),
  [cols.join(','), ...rows.map((r) => cols.map((c) => esc(r[c])).join(','))].join('\n') + '\n');
log(`DONE ${rows.length} recordings`);
