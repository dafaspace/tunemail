// Tunemail as a contestant (PROTOCOL.md, section 3): the app's own functions, in the app's
// own page, against the deployed worker. Nothing here re-implements a lookup.
//
// How it is run: the app is served from this repo on http://localhost:3000 (an origin the
// worker allows), and this file is added to that page as a classic script, so it shares
// the app's globals. Before adding it, set window.__benchArm to 'L' or 'N' (or 'dryL',
// 'dryN': the first two recordings, written outside the repo, to test the harness).
//
//   arm L  readPastedLink + fillExactLinks: exactly what the Paste a link button runs.
//   arm N  enrichTrack + mergeExactLinks: a track known by artist, title and length only.
//
// Every request the app makes while a recording is processed is kept with its status, time
// and body, and posted with the links the app ended with to the bench server.
(() => {
  const BENCH = 'http://127.0.0.1:3100';
  const arm = window.__benchArm;
  if (!['L', 'N', 'dryL', 'dryN'].includes(arm)) throw new Error('set window.__benchArm first');
  const kind = arm.endsWith('N') ? 'N' : 'L';
  const GAP = kind === 'N' ? 4000 : 3000;
  const state = window.__bench = { arm, done: 0, total: 0, retries: 0, error: null, finished: false };

  // The app's requests, recorded as they leave and as they come back.
  const realFetch = window.fetch.bind(window);
  let log = null;
  window.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.url;
    const at = new Date().toISOString();
    try {
      const res = await realFetch(input, init);
      if (log && !url.startsWith(BENCH)) {
        const body = await res.clone().text().catch(() => '');
        log.push({ at, url, status: res.status, body: body.slice(0, 4000) });
      }
      return res;
    } catch (e) {
      if (log && !url.startsWith(BENCH)) log.push({ at, url, status: 0, error: String(e.message || e) });
      throw e;
    }
  };

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const parseCsv = (text) => {
    const out = []; let row = [], cell = '', q = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (q) { if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') q = false; else cell += c; }
      else if (c === '"') q = true; else if (c === ',') { row.push(cell); cell = ''; }
      else if (c === '\n') { row.push(cell); out.push(row); row = []; cell = ''; } else if (c !== '\r') cell += c;
    }
    if (cell || row.length) { row.push(cell); out.push(row); }
    const [h, ...b] = out;
    return b.map((r) => Object.fromEntries(h.map((k, i) => [k, r[i] ?? ''])));
  };
  // A throttle or an outage is not an answer: the recording is run again after a pause.
  const troubled = () => log.some((e) => e.status === 0 || e.status === 429 || e.status >= 500);

  async function runL(row) {
    pendingIsrc = null;
    const r = await readPastedLink(row.spotify);
    if (lookupFailed(r) || !r?.found) return { read: r, links: null, isrc: null };
    const links = { ...(r.links || {}) };
    pendingDirectUrls = links;
    const seq = ++pasteSeq;
    await fillExactLinks(seq, r, links);
    return { read: r, links, isrc: pendingIsrc, guessed: !r.isrc && !!pendingIsrc };
  }

  async function runN(row) {
    const t = { artist: row.artist, track_name: row.title, duration_ms: Number(row.length_ms) || null, isrc: null };
    const enriched = await enrichTrack(t);
    if (lookupFailed(enriched)) return { enriched: 'LOOKUP_FAILED', links: null };
    return { enriched, links: mergeExactLinks(t, enriched), guessed: !!enriched?.isrcGuessed };
  }

  (async () => {
    try {
      const csv = kind === 'N' ? 'sample.csv' : 'arm-l.csv';
      let rows = parseCsv(await (await realFetch(`${BENCH}/${csv}`)).text());
      if (kind === 'L') rows = rows.filter((r) => r.spotify && r.input_ok === 'yes');
      if (arm.startsWith('dry')) rows = rows.slice(0, 2);
      state.total = rows.length;
      for (const row of rows) {
        let result;
        for (let attempt = 1; ; attempt++) {
          log = [];
          const at = new Date().toISOString();
          result = { arm, mbid: row.mbid, group: row.group, at, attempt, ...(kind === 'N' ? await runN(row) : await runL(row)) };
          result.requests = log;
          result.final = !troubled() || attempt >= 6;
          log = null;
          const res = await realFetch(`${BENCH}/tm-save?arm=${arm}`, { method: 'POST', body: JSON.stringify(result) });
          if (!res.ok) throw new Error(`save: ${res.status}`);
          if (result.final) break;
          state.retries++;
          await sleep(30000 * attempt);
        }
        state.done++;
        await sleep(GAP);
      }
      state.finished = true;
    } catch (e) {
      state.error = String(e.stack || e);
    }
  })();
})();
