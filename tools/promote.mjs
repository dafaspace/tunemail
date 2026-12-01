// The test build lives at tunemail.app/test/, the way Cinemail's lives at /test-1/.
// test/ is where the next version is made and checked on a phone; production at
// the root is generated from it, never edited by hand while a test is open.
//
//   node tools/promote.mjs --make-test   root -> test/  (once, to open a test)
//   node tools/promote.mjs               test/ -> root  (promote, after the checks)
//
// Only paths change. test/ reaches the shared files (fonts, icons, vendor, the
// manifest) one level up, so nothing is copied twice; its service worker keeps
// its own cache name, because production's deletes every "tunemail-" cache but
// its own and the two would wipe each other on every visit.

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';

const ROOT = new URL('../', import.meta.url);
const TEST = new URL('../test/', import.meta.url);
const SHARED = ['fonts', 'icons', 'vendor'];
const NOINDEX = '<meta name="robots" content="noindex">';

const toTest = {
  'index.html': (s) => {
    for (const d of SHARED) s = s.replaceAll(`"${d}/`, `"../${d}/`).replaceAll(`'${d}/`, `'../${d}/`);
    s = s.replace('href="manifest.json"', 'href="../manifest.json"');
    s = s.replace(/<title>/, '<title>TEST · ');
    return s.replace('<head>', `<head>\n${NOINDEX}`);
  },
  'privacy.html': (s) => {
    for (const d of SHARED) s = s.replaceAll(`"${d}/`, `"../${d}/`);
    s = s.replaceAll('href="/"', 'href="./"');
    return s.replace('<head>', `<head>\n${NOINDEX}`);
  },
  'sw.js': (s) => {
    for (const d of SHARED) s = s.replaceAll(`'./${d}/`, `'../${d}/`);
    s = s.replace("'./manifest.json'", "'../manifest.json'");
    s = s.replace('const CACHE_NAME = `tunemail-${CACHE_VERSION}`;', 'const CACHE_NAME = `tmtest-${CACHE_VERSION}`;');
    return s.replace(
      ".filter((n) => (n.startsWith('music-night-') || n.startsWith('tunemail-')) && n !== CACHE_NAME)",
      ".filter((n) => n.startsWith('tmtest-') && n !== CACHE_NAME)",
    );
  },
};

const toRoot = {
  'index.html': (s) => {
    for (const d of SHARED) s = s.replaceAll(`"../${d}/`, `"${d}/`).replaceAll(`'../${d}/`, `'${d}/`);
    s = s.replace('href="../manifest.json"', 'href="manifest.json"');
    s = s.replace('<title>TEST · ', '<title>');
    return s.replace(`<head>\n${NOINDEX}`, '<head>');
  },
  'privacy.html': (s) => {
    for (const d of SHARED) s = s.replaceAll(`"../${d}/`, `"${d}/`);
    s = s.replaceAll('href="./"', 'href="/"');
    return s.replace(`<head>\n${NOINDEX}`, '<head>');
  },
  'sw.js': (s) => {
    for (const d of SHARED) s = s.replaceAll(`'../${d}/`, `'./${d}/`);
    s = s.replace("'../manifest.json'", "'./manifest.json'");
    s = s.replace('const CACHE_NAME = `tmtest-${CACHE_VERSION}`;', 'const CACHE_NAME = `tunemail-${CACHE_VERSION}`;');
    return s.replace(
      ".filter((n) => n.startsWith('tmtest-') && n !== CACHE_NAME)",
      ".filter((n) => (n.startsWith('music-night-') || n.startsWith('tunemail-')) && n !== CACHE_NAME)",
    );
  },
};

const makeTest = process.argv.includes('--make-test');
const [from, to, map] = makeTest ? [ROOT, TEST, toTest] : [TEST, ROOT, toRoot];
mkdirSync(to, { recursive: true });
for (const [file, rewrite] of Object.entries(map)) {
  const src = readFileSync(new URL(file, from), 'utf8');
  const out = rewrite(src);
  // A rewrite that changed nothing means the file no longer looks the way this
  // script expects, and a silently unchanged copy is the failure to catch.
  if (out === src) throw new Error(`${file}: no path rewritten`);
  writeFileSync(new URL(file, to), out);
  console.log(`${file}: ${from.pathname.split('/').at(-2)} -> ${to.pathname.split('/').at(-2)}`);
}
