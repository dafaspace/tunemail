// The benchmark's local pages, on this Mac only (127.0.0.1:3100).
//
//   node tools/bench/serve.mjs
//
//   /            song.link answers, entered by hand (PROTOCOL.md, section 9, amendment 1)
//   POST /save   appends one answer, with the server's time, to docs/bench/raw/songlink.jsonl
//   GET /saved   the last answer for each recording, so a reload loses nothing
//   POST /tm-save?arm=L|N   one of Tunemail's answers, from run-tunemail.js (dryL, dryN: a
//                test of the harness, written to the temp folder, never to the repo)
//
// Nothing here reads song.link. The page only stores what Dafa copies from the pages he
// opens himself.

import { createServer } from 'node:http';
import { readFileSync, appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const PORT = 3100;
const HERE = new URL('./', import.meta.url);
const DOCS = new URL('../../docs/bench/', import.meta.url);
const LOG = new URL('raw/songlink.jsonl', DOCS);
mkdirSync(new URL('raw/', DOCS), { recursive: true });

const send = (res, status, type, body) => {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(body);
};

function saved() {
  if (!existsSync(LOG)) return {};
  const last = {};
  for (const line of readFileSync(LOG, 'utf8').split('\n')) {
    if (!line) continue;
    const e = JSON.parse(line);
    last[e.mbid] = e;
  }
  return last;
}

// Tunemail's run posts here from the app's own page on localhost:3000 (run-tunemail.js).
const APP_ORIGIN = 'http://localhost:3000';
const TM_LOG = {
  L: new URL('raw/tunemail-L.jsonl', DOCS),
  N: new URL('raw/tunemail-N.jsonl', DOCS),
  dryL: pathToFileURL(join(tmpdir(), 'tunemail-dryL.jsonl')),
  dryN: pathToFileURL(join(tmpdir(), 'tunemail-dryN.jsonl')),
};

createServer((req, res) => {
  const { pathname, searchParams } = new URL(req.url, `http://127.0.0.1:${PORT}`);
  if (req.headers.origin === APP_ORIGIN) res.setHeader('Access-Control-Allow-Origin', APP_ORIGIN);
  if (req.method === 'OPTIONS') { res.setHeader('Access-Control-Allow-Methods', 'GET, POST'); return send(res, 204, 'text/plain', ''); }
  if (req.method === 'GET' && pathname === '/') return send(res, 200, 'text/html; charset=utf-8', readFileSync(new URL('songlink.html', HERE)));
  if (req.method === 'GET' && pathname === '/arm-l.csv') return send(res, 200, 'text/csv; charset=utf-8', readFileSync(new URL('arm-l.csv', DOCS)));
  if (req.method === 'GET' && pathname === '/sample.csv') return send(res, 200, 'text/csv; charset=utf-8', readFileSync(new URL('sample.csv', DOCS)));
  if (req.method === 'GET' && pathname === '/run-tunemail.js') return send(res, 200, 'text/javascript; charset=utf-8', readFileSync(new URL('run-tunemail.js', HERE)));
  if (req.method === 'POST' && pathname === '/tm-save' && TM_LOG[searchParams.get('arm')]) {
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 2e7) req.destroy(); });
    req.on('end', () => {
      try { JSON.parse(body); } catch { return send(res, 400, 'text/plain', 'bad json'); }
      appendFileSync(TM_LOG[searchParams.get('arm')], body.replace(/\n/g, ' ') + '\n');
      send(res, 200, 'text/plain', 'ok');
    });
    return;
  }
  if (req.method === 'GET' && pathname === '/saved') return send(res, 200, 'application/json', JSON.stringify(saved()));
  if (req.method === 'POST' && pathname === '/save') {
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 1e6) req.destroy(); });
    req.on('end', () => {
      let e;
      try { e = JSON.parse(body); } catch { return send(res, 400, 'text/plain', 'bad json'); }
      if (!/^[0-9a-f-]{36}$/.test(e.mbid || '')) return send(res, 400, 'text/plain', 'bad mbid');
      const entry = { at: new Date().toISOString(), ...e };
      appendFileSync(LOG, JSON.stringify(entry) + '\n');
      send(res, 200, 'application/json', JSON.stringify(entry));
    });
    return;
  }
  send(res, 404, 'text/plain', 'not found');
}).listen(PORT, '127.0.0.1', () => console.log(`bench pages on http://127.0.0.1:${PORT}/`));
