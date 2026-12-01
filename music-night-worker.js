const SUPABASE_URL = 'https://rqruaqoecvpythbvnozf.supabase.co';

// The anon key is public by design - it is already in index.html, and RLS is
// what actually guards the data. Inlining it keeps token verification off the
// service-role key, which used to be its fallback: one missing setting and the
// most powerful secret ended up on the busiest route.
const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InJxcnVhcW9lY3ZweXRoYnZub3pmIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzYyOTY4OTEsImV4cCI6MjA5MTg3Mjg5MX0.3yw1LEN2mvZMg1PXA_IvE0DmNbh4TXNP2uyWRFFJNQo';

// Only our own front ends talk to this worker. Note that CORS is a browser-side
// control and stops nothing outside a browser, so every route that costs money
// or writes data checks a bearer as well.
//
// MEASURED on a real simulator build, 14 Sep 2026: the Capacitor webview's
// origin is `capacitor://localhost` on iOS and `https://localhost` on Android,
// NOT the site address. With a single hard-coded value here, every worker call
// from the shipping app failed with "Load failed" - both a plain GET and a
// preflighted one - which silently took out account deletion, feedback and ISRC
// lookup on device while everything kept working in the browser. Account
// deletion is required by App Store 5.1.1(v), so this was a rejection waiting
// to happen that no amount of testing on the web would have found.
const ALLOWED_ORIGIN = 'https://tunemail.app';
const ALLOWED_ORIGINS = new Set([
  ALLOWED_ORIGIN,
  'capacitor://localhost',   // iOS build
  'https://localhost',       // Android build
  'http://localhost:3000',   // the local server used while developing
]);

// An allowlist, never a reflection of whatever arrived: echoing an unknown
// Origin back would let any page on the internet read these responses.
const allowedOrigin = (request) => {
  const o = request && request.headers ? request.headers.get("Origin") : null;
  return ALLOWED_ORIGINS.has(o) ? o : ALLOWED_ORIGIN;
};

// AudD rejects anything larger, and there is no point paying to find out.
const MAX_AUDIO_BYTES = 10 * 1024 * 1024;

// One alarm per key per window, so a fault that repeats every ten minutes does
// not repeat in the chat every ten minutes. Uses the edge cache rather than a
// KV namespace because this has to work with nothing new to set up, and an
// alarm that is occasionally allowed twice is harmless - the point is to stop
// fourteen, not to be exact.
async function alarmAllowed(key, seconds) {
  const url = `https://cache.tunemail/alarm/${key}`;
  const cache = caches.default;
  try {
    if (await cache.match(new Request(url))) return false;
    await cache.put(
      new Request(url),
      new Response("1", { headers: { "Cache-Control": `max-age=${seconds}` } })
    );
  } catch {
    // If the cache is unavailable, speak rather than stay silent: a missed
    // alarm is worse than a duplicate one.
    return true;
  }
  return true;
}

// A signed-in user may spend this many recognitions per hour. Sign-up is open,
// so a valid token proves only that somebody made an account - without a cap,
// one throwaway account can drain the paid quota.
const RECOGNIZE_PER_HOUR = 20;

const cors = (origin = ALLOWED_ORIGIN) => ({
  "Access-Control-Allow-Origin": origin,
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Vary": "Origin",
});

const json = (data, status, headers) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { ...headers, "Content-Type": "application/json" },
  });

// Telegram escapes nothing for us. Anything a user typed has to be neutralised
// before it lands in a Markdown payload, or a stray bracket turns into a live
// link and a stray backtick makes Telegram reject the whole message.
function escapeMarkdown(value) {
  return String(value ?? "").replace(/[_*[\]()~`>#+\-=|{}.!\\]/g, "\\$&");
}

// Returns the Supabase user for a bearer token, or null if it is not valid.
async function verifyUser(request, env) {
  const auth = request.headers.get('Authorization') || '';
  if (!auth.startsWith('Bearer ')) return null;

  const res = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: {
      apikey: SUPABASE_ANON_KEY,
      Authorization: auth,
    },
  });
  if (!res.ok) return null;

  const user = await res.json().catch(() => null);
  return user && user.id ? user : null;
}

// Per-user hourly counter. RECOGNIZE_KV is optional: when the namespace is not
// bound the worker still works, it just cannot rate-limit.
// One limiter for every route that costs money or reaches a third party.
//
// KV when the namespace is bound, the edge cache when it is not. Be clear about
// what the fallback is worth: caches.default is per-colo and read-then-write is
// not atomic, so a determined attacker spreading requests across regions gets
// more than `limit`. It stops the accidental flood and the casual abuse, which
// is most of what actually happens, and it is enormously better than the
// nothing that was here. Bind a KV namespace to make it exact.
//
// Fixed windows: the window's number is part of the key. Every request used to
// rewrite the counter with a fresh TTL, so a window under steady use never
// ended - a person browsing playlists for a few minutes at a normal pace was
// eventually refused, and the guest feedback ceiling of 50 a day hardly ever
// reset (findings 96, 87).
async function overLimit(env, rawKey, limit, seconds) {
  const key = `${rawKey}:${Math.floor(Date.now() / 1000 / seconds)}`;
  if (env.RECOGNIZE_KV) {
    const used = parseInt((await env.RECOGNIZE_KV.get(key)) || '0', 10);
    if (used >= limit) return true;
    await env.RECOGNIZE_KV.put(key, String(used + 1), { expirationTtl: seconds });
    return false;
  }
  const url = `https://cache.tunemail/rl/${encodeURIComponent(key)}`;
  const cache = caches.default;
  try {
    const hit = await cache.match(new Request(url));
    const used = hit ? parseInt(await hit.text(), 10) || 0 : 0;
    if (used >= limit) return true;
    await cache.put(
      new Request(url),
      new Response(String(used + 1), { headers: { "Cache-Control": `max-age=${seconds}` } })
    );
    return false;
  } catch {
    // An unavailable cache must not become an open door on a route that spends
    // money. Refusing is the safe direction here, unlike the alarm cooldown
    // above, where staying silent is the dangerous one.
    return true;
  }
}

// The paid route keeps its own named wrapper, because the number is a policy
// and belongs next to the comment that explains it.
async function overRecognizeLimit(env, userId) {
  return overLimit(env, `recognize:${userId}`, RECOGNIZE_PER_HOUR, 3600);
}

// The anonymous lookup routes. These are reachable without an account because a
// public playlist page must work for a stranger, so the control is per address
// rather than per user. Generous enough for a 41-track playlist enriching six
// at a time, tight enough that nobody walks our Deezer and Apple quota away.
const LOOKUP_PER_MINUTE = 120;
// An IPv6 address counts by its /64: one subscriber is handed a whole /64, so
// counting single addresses let one phone walk through millions of fresh ones
// (finding 97).
const clientIp = (request) => {
  const ip = request.headers.get("CF-Connecting-IP") || request.headers.get("X-Forwarded-For") || "unknown";
  if (!ip.includes(":")) return ip;
  const full = ip.includes("::")
    ? (() => { const [a, b] = ip.split("::"); const l = a ? a.split(":") : [], r = b ? b.split(":") : [];
               return [...l, ...Array(8 - l.length - r.length).fill("0"), ...r]; })()
    : ip.split(":");
  return full.slice(0, 4).join(":") + "::/64";
};


// ── Spotify and Tidal by ISRC, with no user involved ─────────────────────────
//
// Both use the client-credentials grant: the app proves who IT is and asks the
// public catalogue a question. No listener authorises anything, so neither
// carries a per-user cap. That matters because Spotify's development mode
// serves FIVE authorised users and lifting it needs a registered company with
// 250,000 monthly listeners - a wall that has nothing to do with this request,
// because this request has no user in it.
//
// Measured before writing a line of it: openapi.tidal.com answers 401
// UNAUTHORIZED rather than 404 for filter[isrc], so the route and the filter
// are real and only the credential is missing.
//
// Both routes answer "not configured" when their secrets are absent, so the
// worker can be deployed before the keys exist without breaking anything.

// One app token per provider, kept in module scope with its expiry. It belongs
// to the app rather than to any person, so sharing it across requests inside an
// isolate is correct rather than a leak - unlike anything user-scoped, which
// must never live here.
const appTokens = { spotify: null, tidal: null };

// Why this reports instead of returning null: it failed for BOTH providers at
// once and swallowed the reason, which left nothing to act on but guesses. The
// detail never reaches an ordinary caller - only a request carrying the webhook
// secret sees it - and it never contains the credential itself, only its shape.
let lastTokenError = { spotify: null, tidal: null };

async function appToken(kind, env) {
  const now = Date.now();
  const held = appTokens[kind];
  // Sixty seconds of headroom: a token that expires mid-flight reads as an
  // authentication bug and is miserable to find.
  if (held && held.value && held.expires > now + 60000) return held.value;

  // Trimmed, because a secret pasted into a dashboard field very often carries
  // a trailing newline, and Basic auth built from it fails with a message about
  // the client rather than about whitespace.
  const clean = (v) => (typeof v === "string" ? v.trim() : v);
  const conf = kind === "spotify"
    ? { url: "https://accounts.spotify.com/api/token", id: clean(env.SPOTIFY_CLIENT_ID), secret: clean(env.SPOTIFY_CLIENT_SECRET) }
    : { url: "https://auth.tidal.com/v1/oauth2/token", id: clean(env.TIDAL_CLIENT_ID), secret: clean(env.TIDAL_CLIENT_SECRET) };

  if (!conf.id || !conf.secret) {
    lastTokenError[kind] = { stage: "missing", hasId: !!conf.id, hasSecret: !!conf.secret };
    return null;
  }

  let res;
  try {
    res = await fetch(conf.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization: `Basic ${btoa(`${conf.id}:${conf.secret}`)}`,
      },
      body: new URLSearchParams({ grant_type: "client_credentials" }),
    });
  } catch (e) {
    lastTokenError[kind] = { stage: "unreachable", detail: String(e).slice(0, 200), url: conf.url };
    return null;
  }

  const text = await res.text();
  if (!res.ok) {
    lastTokenError[kind] = {
      stage: "refused",
      status: res.status,
      // The provider's own words. They say "invalid_client" or "unsupported
      // grant type", which is the difference between a wrong secret and a wrong
      // endpoint, and guessing between those two cost a deploy already.
      body: text.slice(0, 300),
      url: conf.url,
      idLength: conf.id.length,
      secretLength: conf.secret.length,
    };
    return null;
  }

  let j = null;
  try { j = JSON.parse(text); } catch { /* handled below */ }
  if (!j?.access_token) {
    lastTokenError[kind] = { stage: "no-token", body: text.slice(0, 300), url: conf.url };
    return null;
  }

  lastTokenError[kind] = null;
  appTokens[kind] = {
    value: j.access_token,
    expires: now + (Number(j.expires_in) || 3600) * 1000,
  };
  return j.access_token;
}

async function lookupByIsrc(kind, isrc, env, ctx, debugKey) {
  // An error is never cached. Tidal answers 429 to a page asking for forty
  // tracks at once (measured 1 Dec on JAZZ), and with max-age=86400 on the 502
  // the browser kept "no Tidal link" for those tracks for a day (finding 93's
  // class, fixed for Deezer only).
  const j = (data, status = 200) => new Response(JSON.stringify(data), {
    status,
    headers: { ...cors(), "Content-Type": "application/json", "Cache-Control": status >= 400 ? "no-store" : "public, max-age=86400" },
  });

  if (!/^[A-Z0-9]{12}$/i.test(isrc)) return j({ error: "bad isrc" }, 400);

  const cacheKey = new Request(`https://cache.tunemail/${kind}/${isrc}`);
  const cache = caches.default;
  const hit = await cache.match(cacheKey);
  if (hit) return hit;

  const token = await appToken(kind, env);
  if (!token) {
    // Gated on DEBUG_KEY, a value the owner sets himself and deletes afterwards.
    //
    // It was gated on TELEGRAM_WEBHOOK_SECRET first, which was useless: a
    // Cloudflare secret cannot be read back, so the only person entitled to the
    // diagnostic was the one person who could not produce the key. Same trap
    // this file already warns about for the AudD token, walked into anyway.
    //
    // No DEBUG_KEY set means no diagnostic, so leaving it unset is the safe
    // resting state and deleting it afterwards restores that.
    const maySee = !!env.DEBUG_KEY && debugKey === env.DEBUG_KEY;
    return j(maySee ? { error: "not configured", why: lastTokenError[kind] } : { error: "not configured" }, 503);
  }

  const url = kind === "spotify"
    ? `https://api.spotify.com/v1/search?q=${encodeURIComponent(`isrc:${isrc}`)}&type=track&limit=1`
    : `https://openapi.tidal.com/v2/tracks?countryCode=US&filter%5Bisrc%5D=${encodeURIComponent(isrc)}`;

  let res;
  try {
    res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: kind === "tidal" ? "application/vnd.api+json" : "application/json",
      },
    });
  } catch {
    return j({ error: "unreachable" }, 502);
  }

  // A token can be revoked or rotated under us. One retry with a fresh one,
  // never a loop.
  if (res.status === 401) {
    appTokens[kind] = null;
    const fresh = await appToken(kind, env);
    if (!fresh) return j({ error: "not configured" }, 503);
    try {
      res = await fetch(url, {
        headers: {
          Authorization: `Bearer ${fresh}`,
          Accept: kind === "tidal" ? "application/vnd.api+json" : "application/json",
        },
      });
    } catch {
      return j({ error: "unreachable" }, 502);
    }
  }

  if (!res.ok) return j({ error: `${kind} ${res.status}` }, 502);
  const data = await res.json().catch(() => null);

  let out = { found: false };
  if (kind === "spotify") {
    const t = data?.tracks?.items?.[0];
    if (t?.external_urls?.spotify) {
      out = {
        found: true,
        isrc,
        spotify: t.external_urls.spotify,
        artist: t.artists?.[0]?.name || null,
        title: t.name || null,
        durationMs: t.duration_ms ?? null,
      };
    }
  } else {
    const t = data?.data?.[0];
    if (t?.id) {
      out = {
        found: true,
        isrc,
        tidal: `https://tidal.com/browse/track/${t.id}`,
        title: t.attributes?.title || null,
        durationMs: null,
      };
    }
  }

  const response = j(out);
  // A miss is cached too, and for a shorter time: a recording absent from a
  // catalogue today may be added tomorrow, and asking again every day is
  // cheaper than being wrong for a year.
  if (ctx) {
    const keep = out.found ? 86400 : 21600;
    const stored = new Response(JSON.stringify(out), {
      headers: { ...cors(), "Content-Type": "application/json", "Cache-Control": `public, max-age=${keep}` },
    });
    ctx.waitUntil(cache.put(cacheKey, stored.clone()));
  }
  return response;
}

// ── GET /p/{slug} - the card a chat app renders ──────────────────────────────
// GitHub Pages serves one static file to every URL, and no messenger runs
// JavaScript, so a shared link unfurls as a blank card no matter what the app
// does after it loads. Everything built into the share page is invisible at the
// moment a person decides whether to tap. So the card is rendered here.
const esc = (v) => String(v ?? "")
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
  .replace(/"/g, "&quot;").replace(/'/g, "&#39;");

// null means Supabase did not answer; [] means it answered "nothing there".
// ttl 0 for anything whose visibility can change: the playlist lookup was held
// for five minutes, so a playlist made private still showed in cards, and one
// shared the moment it was created read "Not found" until the copy expired
// (finding 70).
async function sb(path, ttl = 300) {
  try {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
      headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${SUPABASE_ANON_KEY}` },
      ...(ttl ? { cf: { cacheTtl: ttl, cacheEverything: true } } : {}),
    });
    return r.ok ? r.json() : null;
  } catch { return null; }
}


// An attempt to warm the artwork cache from here was removed after measuring:
// iTunes answers 429 to every request from a Worker. Apple limits by IP and
// Cloudflare's egress addresses are shared with an enormous amount of other
// traffic, so the budget is spent before we arrive. No header or retry fixes
// that. The cache is filled from the owner's browser instead, which has its own
// address and demonstrably works.


// ── GET /resolve?isrc=... - the exact record, by code rather than by name ────
// Search cannot find some recordings at all: "Dave Brubeck 40 Days" returns
// eight results without 40 Days among them, the same way "radiohead creep"
// misses Pablo Honey. An ISRC identifies the recording itself, so this finds
// what no amount of matching heuristics can.
//
// This lives on the Worker, unlike the iTunes calls that had to move to the
// browser: the Apple Music API authenticates with a developer token, so its
// limits count per token rather than per address. An authenticated API is safe
// to call from shared infrastructure; an anonymous one is not.
async function resolveIsrc(isrc, env, ctx) {
  // An error is never cached (see lookupByIsrc).
  const j = (data, status = 200) => new Response(JSON.stringify(data), {
    status,
    headers: { ...cors(), "Content-Type": "application/json", "Cache-Control": status >= 400 ? "no-store" : "public, max-age=86400" },
  });

  if (!/^[A-Z0-9]{12}$/i.test(isrc)) return j({ error: "bad isrc" }, 400);
  if (!env.APPLE_DEV_TOKEN) return j({ error: "not configured" }, 503);

  // Apple's answer for an ISRC does not change, so a repeat costs nothing.
  const cacheKey = new Request(`https://cache.tunemail/isrc/${isrc}`);
  const cache = caches.default;
  const hit = await cache.match(cacheKey);
  if (hit) return hit;

  let res;
  try {
    res = await fetch(
      `https://api.music.apple.com/v1/catalog/us/songs?filter[isrc]=${encodeURIComponent(isrc)}`,
      { headers: { Authorization: `Bearer ${env.APPLE_DEV_TOKEN}` } }
    );
  } catch (e) {
    return j({ error: "unreachable" }, 502);
  }
  if (!res.ok) {
    // 401 means the token expired - they last six months - and that should be
    // legible rather than showing up as "no match".
    return j({ error: res.status === 401 ? "token expired" : `apple ${res.status}` }, 502);
  }

  const body = await res.json().catch(() => null);
  const song = body?.data?.[0];
  if (!song) {
    const miss = j({ found: false });
    if (ctx) ctx.waitUntil(cache.put(cacheKey, miss.clone()));
    return miss;
  }

  const a = song.attributes || {};
  const out = j({
    found: true,
    isrc,
    artist: a.artistName || null,
    title: a.name || null,
    album: a.albumName || null,
    year: (a.releaseDate || "").slice(0, 4) || null,
    appleUrl: a.url || null,
    preview: a.previews?.[0]?.url || null,
    artwork: a.artwork?.url ? a.artwork.url.replace("{w}", "600").replace("{h}", "600") : null,
  });
  if (ctx) ctx.waitUntil(cache.put(cacheKey, out.clone()));
  return out;
}


// ── GET /apple-search?term=... - songs by name, from Apple Music's catalogue ──
// The page's own search is the iTunes Store, which is not the catalogue: there
// "Radiohead Creep" returns the acoustic EP and covers, and Pablo Honey's Creep
// is not among the first 200 results in any storefront tried (us, gb, de, ge;
// 8 Nov 2026), while Apple Music has it, ISRC included. With the ISRC in the
// answer, the recording a person picks needs no guessing by duration.
// Shaped like an iTunes result, so the page reads both the same way.
async function appleSearch(term, env, ctx) {
  // An error is never cached (see lookupByIsrc).
  const j = (data, status = 200) => new Response(JSON.stringify(data), {
    status,
    headers: { ...cors(), "Content-Type": "application/json", "Cache-Control": status >= 400 ? "no-store" : "public, max-age=86400" },
  });

  term = String(term || "").slice(0, 200).trim();
  if (!term) return j({ error: "term required" }, 400);
  if (!env.APPLE_DEV_TOKEN) return j({ error: "not configured" }, 503);

  const cacheKey = new Request(`https://cache.tunemail/asearch/${encodeURIComponent(term.toLowerCase())}`);
  const cache = caches.default;
  const hit = await cache.match(cacheKey);
  if (hit) return hit;

  let res;
  try {
    res = await fetch(
      `https://api.music.apple.com/v1/catalog/us/search?types=songs&limit=25&term=${encodeURIComponent(term)}`,
      { headers: { Authorization: `Bearer ${env.APPLE_DEV_TOKEN}` } }
    );
  } catch (e) {
    return j({ error: "unreachable" }, 502);
  }
  if (!res.ok) return j({ error: res.status === 401 ? "token expired" : `apple ${res.status}` }, 502);

  const body = await res.json().catch(() => null);
  const results = (body?.results?.songs?.data || []).map(s => {
    const a = s.attributes || {};
    return {
      wrapperType: "track",
      trackId: s.id,
      artistName: a.artistName || null,
      trackName: a.name || null,
      collectionName: a.albumName || null,
      releaseDate: a.releaseDate || null,
      trackTimeMillis: a.durationInMillis || null,
      artworkUrl100: a.artwork?.url ? a.artwork.url.replace("{w}", "100").replace("{h}", "100") : null,
      trackViewUrl: a.url || null,
      previewUrl: a.previews?.[0]?.url || null,
      isrc: a.isrc || null,
    };
  });
  const out = j({ results });
  if (ctx) ctx.waitUntil(cache.put(cacheKey, out.clone()));
  return out;
}


// ── Bandcamp, by name, accepted only from the artist's own page ─────────────
//
// GET /bandcamp?artist=...&title=...
//
// Bandcamp has no ISRC, so the only question it can answer is "artist and
// title", and that question has wrong answers. Measured 12 Oct on five songs
// recognised on a real phone: "Radiohead - Creep" came back, among others, as
// a track titled "Creep" whose band name is literally "Radiohead", uploaded by
// an account called filthyhare. Matching names would have sent a listener to a
// stranger's cover, which for an app whose claim is the exact recording is
// worse than a search.
//
// So a hit counts only when the track lives on the artist's own subdomain
// (jukkaeskola.bandcamp.com for Jukka Eskola) and both the title and the band
// name are equal after folding case, accents and punctuation. Covers, edits,
// label pages and custom domains all stay a search, marked as one. The same
// five songs under this rule: three found on the artist's page (Jukka Eskola,
// YIN YIN, Syl Johnson), two correctly refused (the Creep cover, and a fan
// edit that was the only James Blake result).
//
// Also why it is worth having: on an iPhone with iOS 16 the search link opened
// Bandcamp's empty search page with the query gone, so for most people the
// search was not even a search.
//
// The endpoint is the one Bandcamp's own search box calls; it is not a
// published API. If it changes shape the answer is found:false and the app
// keeps the search link it had before - a quiet failure, and a safe one.
const fold = (s) => String(s || "")
  .normalize("NFKD").replace(/\p{M}/gu, "")
  .toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9]/g, "");

async function bandcampFind(artistRaw, titleRaw, ctx) {
  const j = (data, status = 200, maxAge = 0) => new Response(JSON.stringify(data), {
    status,
    headers: { ...cors(), "Content-Type": "application/json", "Cache-Control": `public, max-age=${maxAge}` },
  });
  const artist = String(artistRaw || "").trim().slice(0, 200);
  const title = String(titleRaw || "").trim().slice(0, 200);
  const want = fold(artist), wantTitle = fold(title);
  if (!want || !wantTitle) return j({ error: "artist and title required" }, 400);

  const cacheKey = new Request(`https://cache.tunemail/bandcamp/${want}/${wantTitle}`);
  const cache = caches.default;
  const hit = await cache.match(cacheKey);
  if (hit) return hit;

  let res;
  try {
    res = await fetch("https://bandcamp.com/api/bcsearch_public_api/1/autocomplete_elastic", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "Mozilla/5.0 (compatible; tunemail/1.0; +https://tunemail.app)",
      },
      body: JSON.stringify({ search_text: `${artist} ${title}`, search_filter: "t", full_page: false, fan_id: null }),
    });
  } catch {
    return j({ error: "unreachable" }, 502);
  }
  // Failures are said as failures and never cached, here or by the app: a
  // refusal is not an absence.
  if (!res.ok) return j({ error: `bandcamp ${res.status}` }, 502);
  const data = await res.json().catch(() => null);
  if (!data) return j({ error: "bandcamp answered something that is not JSON" }, 502);

  // "The Cinematic Orchestra" may live at cinematicorchestra.bandcamp.com.
  const owners = new Set([want, want.replace(/^the(?=.)/, "")]);
  const results = Array.isArray(data?.auto?.results) ? data.auto.results : [];
  const found = results.find((r) => {
    if (r?.type !== "t") return false;
    let u;
    try { u = new URL(r.item_url_path); } catch { return false; }
    const m = u.protocol === "https:" && u.hostname.match(/^([a-z0-9-]+)\.bandcamp\.com$/i);
    return !!m && owners.has(fold(m[1])) &&
      fold(r.band_name) === want && fold(r.name) === wantTitle &&
      /^\/track\/[\w-]+\/?$/.test(u.pathname);
  });

  // A find is kept for a month; a miss for a day, because a release can appear.
  const response = found
    ? j({ found: true, bandcamp: found.item_url_path, album: found.album_name || null }, 200, 86400 * 30)
    : j({ found: false }, 200, 86400);
  ctx.waitUntil(cache.put(cacheKey, response.clone()));
  return response;
}

// ── A pasted link, read back into artist, title and ISRC ────────────────────
//
// GET /link?url=...
//
// "Paste a link" used to call movie-night-proxy's /meta and Odesli through it.
// Both answer 404 and 405 now, so in production the field did nothing at all
// and said "Could not parse link" about every link. This replaces both.
//
// What comes back is what the source itself says about the recording: Spotify,
// Deezer and Tidal give the ISRC, which is what turns every other platform's
// link exact. YouTube and SoundCloud give only a title and an uploader, so they
// come back with no ISRC and the app does not guess one: a name match with no
// duration to check it against is exactly how wrong recordings got in before.
//
// Apple Music is not here. iTunes answers 429 to Workers (it counts by address
// and Cloudflare's egress is shared), and the page can call its lookup
// directly, so the app reads Apple links itself.

// Hosts a pasted link may be on, and the only hosts a short link may lead to.
// Nothing else is ever fetched, so this cannot be pointed somewhere else.
const LINK_HOST = /^(open\.spotify\.com|spotify\.link|(www\.)?deezer\.com|deezer\.page\.link|link\.deezer\.com|(listen\.)?tidal\.com|(www\.|m\.|music\.)?youtube\.com|youtu\.be|(www\.|m\.)?soundcloud\.com|on\.soundcloud\.com)$/i;
const SHORT_HOST = /^(spotify\.link|deezer\.page\.link|link\.deezer\.com|on\.soundcloud\.com)$/i;

function parseMusicUrl(u) {
  const h = u.hostname.toLowerCase().replace(/^(www|m)\./, "");
  const p = u.pathname;
  let m;
  if (h === "open.spotify.com") {
    if ((m = p.match(/^\/(?:intl-[a-z]{2}(?:-[a-z]{2})?\/)?track\/([A-Za-z0-9]{22})/))) return { kind: "spotify", id: m[1] };
    if (/\/(album|playlist|artist|show|episode)\//.test(p)) return { kind: "notTrack" };
  }
  if (h === "deezer.com") {
    if ((m = p.match(/^\/(?:[a-z]{2}\/)?track\/(\d{1,12})/))) return { kind: "deezer", id: m[1] };
    if (/\/(album|playlist|artist)\//.test(p)) return { kind: "notTrack" };
  }
  if (h === "tidal.com" || h === "listen.tidal.com") {
    if ((m = p.match(/^\/(?:browse\/)?track\/(\d{1,12})/))) return { kind: "tidal", id: m[1] };
    if (/\/(album|playlist|artist|mix)\//.test(p)) return { kind: "notTrack" };
  }
  if (h === "youtu.be" && (m = p.match(/^\/([\w-]{11})/))) return { kind: "youtube", id: m[1] };
  if (h === "youtube.com" || h === "music.youtube.com") {
    const v = u.searchParams.get("v") || (p.match(/^\/shorts\/([\w-]{11})/) || [])[1];
    if (v && /^[\w-]{11}$/.test(v)) return { kind: "youtube", id: v };
    if (u.searchParams.get("list")) return { kind: "notTrack" };
  }
  if (h === "soundcloud.com" && (m = p.match(/^\/([\w-]+)\/([\w-]+)\/?$/))) {
    const reserved = ["sets", "likes", "tracks", "albums", "reposts", "followers", "following", "popular-tracks", "comments"];
    if (!reserved.includes(m[2])) return { kind: "soundcloud", url: `https://soundcloud.com/${m[1]}/${m[2]}` };
    return { kind: "notTrack" };
  }
  if (h === "soundcloud.com" && /^\/[\w-]+\/sets\//.test(p)) return { kind: "notTrack" };
  return null;
}

// Short links answer with a redirect, or with a page that carries the target.
// Up to three hops, and every hop must land on a host we already accept.
async function expandShortLink(u) {
  for (let i = 0; i < 3 && SHORT_HOST.test(u.hostname); i++) {
    let r;
    try {
      r = await fetch(u.href, { redirect: "manual", headers: { "User-Agent": "Mozilla/5.0 (compatible; tunemail/1.0; +https://tunemail.app)" } });
    } catch { return null; }
    let next = null;
    const loc = r.headers.get("Location");
    if (loc) {
      try { next = new URL(loc, u); } catch { return null; }
    } else if (r.ok) {
      const html = (await r.text()).slice(0, 200000);
      const m = html.match(/https:\/\/(?:open\.spotify\.com|www\.deezer\.com|deezer\.com|soundcloud\.com)\/[^"'\s<>]+/);
      if (m) { try { next = new URL(m[0].replace(/&amp;/g, "&")); } catch { return null; } }
    }
    if (!next || !LINK_HOST.test(next.hostname)) return null;
    u = next;
  }
  return u;
}

// "Radiohead - Creep (Official Video)" by the channel "Radiohead".
function fromVideoTitle(title, author) {
  const noise = /\s*[([](?:official|music|lyric|lyrics|audio|video|visuali[sz]er|hd|hq|4k)\b[^)\]]*[)\]]/gi;
  const t = String(title || "").replace(noise, "").trim();
  const a = String(author || "").trim();
  if (/ - Topic$/.test(a)) return { artist: a.replace(/ - Topic$/, ""), title: t };
  const dash = t.match(/^(.+?)\s+[-\u2013\u2014]\s+(.+)$/);   // hyphen, en or em dash
  if (dash) return { artist: dash[1].trim(), title: dash[2].trim() };
  return { artist: a.replace(/VEVO$/i, "").replace(/\s*official$/i, "").trim(), title: t };
}

const isoDurationMs = (s) => {
  const m = String(s || "").match(/^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$/);
  return m ? ((+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0)) * 1000 : null;
};

async function readLink(raw, env, ctx) {
  const j = (data, status = 200, maxAge = 0) => new Response(JSON.stringify(data), {
    status,
    headers: { ...cors(), "Content-Type": "application/json", "Cache-Control": `public, max-age=${maxAge}` },
  });

  let u;
  try { u = new URL(String(raw || "").trim().slice(0, 2000)); } catch { return j({ found: false, reason: "not a link" }); }
  if (u.protocol === "spotify:") {
    const m = u.pathname.match(/^track:([A-Za-z0-9]{22})$/);
    if (!m) return j({ found: false, reason: "not a song" });
    u = new URL(`https://open.spotify.com/track/${m[1]}`);
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return j({ found: false, reason: "not a link" });
  if (!LINK_HOST.test(u.hostname)) return j({ found: false, reason: "unsupported" });
  if (SHORT_HOST.test(u.hostname)) {
    const long = await expandShortLink(u);
    if (!long) return j({ found: false, reason: "short link did not resolve" });
    u = long;
  }

  const src = parseMusicUrl(u);
  if (!src) return j({ found: false, reason: "unsupported" });
  if (src.kind === "notTrack") return j({ found: false, reason: "not a song" });

  const cacheKey = new Request(`https://cache.tunemail/link/${src.kind}/${encodeURIComponent(src.id || src.url)}`);
  const cache = caches.default;
  const hit = await cache.match(cacheKey);
  if (hit) return hit;

  let out = null;
  if (src.kind === "spotify" || src.kind === "tidal") {
    const token = await appToken(src.kind, env);
    if (!token) return j({ error: "not configured" }, 503);
    const url = src.kind === "spotify"
      ? `https://api.spotify.com/v1/tracks/${src.id}`
      : `https://openapi.tidal.com/v2/tracks/${src.id}?countryCode=US&include=artists`;
    let r;
    try {
      r = await fetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: src.kind === "tidal" ? "application/vnd.api+json" : "application/json" } });
    } catch { return j({ error: "unreachable" }, 502); }
    if (r.status === 404 || r.status === 400) return j({ found: false, reason: "no such song" }, 200, 3600);
    if (!r.ok) return j({ error: `${src.kind} ${r.status}` }, 502);
    const d = await r.json().catch(() => null);
    if (src.kind === "spotify" && d?.id) {
      out = {
        artist: (d.artists || []).map((a) => a.name).filter(Boolean).join(", "),
        title: d.name || "",
        isrc: d.external_ids?.isrc || null,
        durationMs: d.duration_ms ?? null,
        artwork: d.album?.images?.[0]?.url || null,
        links: { spotify: `https://open.spotify.com/track/${d.id}` },
      };
    } else if (src.kind === "tidal" && d?.data?.id) {
      const ids = new Set((d.data.relationships?.artists?.data || []).map((a) => a.id));
      const names = (d.included || [])
        .filter((x) => x.type === "artists" && (!ids.size || ids.has(x.id)))
        .map((x) => x.attributes?.name).filter(Boolean);
      out = {
        artist: names.join(", "),
        title: d.data.attributes?.title || "",
        isrc: d.data.attributes?.isrc || null,
        durationMs: isoDurationMs(d.data.attributes?.duration),
        artwork: null,
        links: { tidal: `https://tidal.com/browse/track/${d.data.id}` },
      };
    }
  } else if (src.kind === "deezer") {
    const d = await deezerGet(`track/${src.id}`);
    if (d?.__status) return j({ error: `deezer ${d.__status}` }, 502);
    if (d?.id) out = {
      artist: d.artist?.name || "",
      title: d.title || "",
      isrc: d.isrc || null,
      durationMs: d.duration ? d.duration * 1000 : null,
      artwork: d.album?.cover_xl || null,
      links: { deezer: `https://www.deezer.com/track/${d.id}` },
    };
  } else {
    const page = src.kind === "youtube" ? `https://www.youtube.com/watch?v=${src.id}` : src.url;
    const oembed = src.kind === "youtube"
      ? `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(page)}`
      : `https://soundcloud.com/oembed?format=json&url=${encodeURIComponent(page)}`;
    let r;
    try { r = await fetch(oembed); } catch { return j({ error: "unreachable" }, 502); }
    if (r.status === 404 || r.status === 401 || r.status === 403) return j({ found: false, reason: "no such song" }, 200, 3600);
    if (!r.ok) return j({ error: `${src.kind} ${r.status}` }, 502);
    const d = await r.json().catch(() => null);
    if (d?.title) {
      const guess = src.kind === "youtube"
        ? fromVideoTitle(d.title, d.author_name)
        : { artist: d.author_name || "", title: String(d.title).replace(new RegExp(`\\s+by\\s+${(d.author_name || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i"), "") };
      out = {
        artist: guess.artist, title: guess.title, isrc: null, durationMs: null,
        artwork: d.thumbnail_url || null,
        links: src.kind === "youtube"
          ? { youtubeMusic: `https://music.youtube.com/watch?v=${src.id}` }
          : { soundcloud: src.url },
      };
    }
  }

  if (!out || !out.artist || !out.title) return j({ found: false, reason: "no such song" }, 200, 3600);
  const response = j({ found: true, source: src.kind, ...out }, 200, 86400);
  ctx.waitUntil(cache.put(cacheKey, response.clone()));
  return response;
}

// ── Deezer, which a browser cannot call at all ───────────────────────────────
// api.deezer.com sends no Access-Control-Allow-Origin, so every fetch to it
// from the page fails with "TypeError: Failed to fetch" before it reaches the
// network. The app had been calling it directly since the beginning and the
// failure was invisible: the call sat inside a try/catch that returned null,
// which is indistinguishable from "this track is not on Deezer". Measured in
// the live page: 3 of 3 endpoints failed, including the one used for every
// exact Deezer link on every playlist.
//
// So it moves here. Unlike iTunes - which answers 429 to anything from a
// Worker, because Apple counts by address and Cloudflare's egress is shared -
// Deezer's behaviour from here is not something to assume. Every failure
// below returns its real status instead of an empty answer, so if Deezer does
// throttle this it says so rather than looking like an empty catalogue.

// An error is never cached: a 502 sent with max-age=86400 let a browser keep
// "Deezer is down" for a day (finding 93). An answer carrying a preview lives
// ten minutes, because Deezer signs the preview URL for about fifteen (measured
// 8 Nov: a cached answer 34 minutes old held a preview that answered 403),
// so a day-long copy was a dead preview 23 hours in 24 (finding 92).
const deezerJson = (data, status = 200) => new Response(JSON.stringify(data), {
  status,
  headers: {
    ...cors(), "Content-Type": "application/json",
    "Cache-Control": status >= 400 ? "no-store"
      : data && data.preview ? "public, max-age=600" : "public, max-age=86400",
  },
});

async function deezerGet(path) {
  const r = await fetch(`https://api.deezer.com/${path}`, {
    headers: { "User-Agent": "tunemail/1.0 (+https://tunemail.app)" },
  });
  if (!r.ok) return { __status: r.status };
  const j = await r.json().catch(() => null);
  // Deezer answers 200 with {"error":{...}} for a quota breach, so the status
  // alone does not tell you whether it worked. Code 800 is "no data": the
  // record does not exist, which is an answer and not a throttle - reading it
  // as one meant a bad ISRC was retried forever and never cached as a miss
  // (finding 91).
  if (j && j.error) {
    if (j.error.code === 800) return {};
    return { __status: 429, __detail: j.error.type || "error" };
  }
  return j;
}

// GET /deezer?isrc=... - the exact Deezer track for a code.
async function deezerByIsrc(isrc, ctx) {
  if (!/^[A-Z0-9]{12}$/i.test(isrc)) return deezerJson({ error: "bad isrc" }, 400);

  const cacheKey = new Request(`https://cache.tunemail/dz/${isrc}`);
  const cache = caches.default;
  const hit = await cache.match(cacheKey);
  if (hit) return hit;

  const d = await deezerGet(`track/isrc:${encodeURIComponent(isrc)}`);
  if (d?.__status) {
    // Not cached: a throttle is temporary and must not be remembered as a miss.
    return deezerJson({ error: `deezer ${d.__status}`, detail: d.__detail || null }, 502);
  }
  const out = d?.link
    ? deezerJson({
        found: true, isrc,
        deezer: d.link,
        artwork: d.album?.cover_big || d.album?.cover_medium || null,
        preview: d.preview || null,
        durationMs: d.duration ? d.duration * 1000 : null,
      })
    : deezerJson({ found: false });
  if (ctx) ctx.waitUntil(cache.put(cacheKey, out.clone()));
  return out;
}

// GET /deezer?id=... - what a Deezer track link actually points at.
// Used to check a link somebody typed in, which is the difference between
// trusting a stranger and checking their claim.
async function deezerById(id, ctx) {
  if (!/^\d{1,12}$/.test(id)) return deezerJson({ error: "bad id" }, 400);

  const cacheKey = new Request(`https://cache.tunemail/dzid/${id}`);
  const cache = caches.default;
  const hit = await cache.match(cacheKey);
  if (hit) return hit;

  const d = await deezerGet(`track/${id}`);
  if (d?.__status) return deezerJson({ error: `deezer ${d.__status}` }, 502);
  const out = d?.id
    ? deezerJson({ found: true, artist: d.artist?.name || null, title: d.title || null, isrc: d.isrc || null })
    : deezerJson({ found: false });
  if (ctx) ctx.waitUntil(cache.put(cacheKey, out.clone()));
  return out;
}

// GET /isrc-find?artist=&title=&ms= - the code for a recording that has none.
//
// Name matching alone is not enough. A standard exists in many takes, and a
// wrong ISRC is worse than no ISRC: it produces a link that carries the
// exact-match tick and opens a different record. Duration is the separator.
// Measured across 35 tracks: name matching alone accepted 5 wrong recordings,
// among them a My Favorite Things fifteen minutes from the one asked for; the
// 12s gate rejected all 5 and kept 33.
async function isrcFind(params, ctx) {
  const artist = (params.get("artist") || "").slice(0, 200).trim();
  const title = (params.get("title") || "").slice(0, 200).trim();
  const ms = parseInt(params.get("ms") || "0", 10) || 0;
  if (!artist || !title) return deezerJson({ error: "artist and title required" }, 400);
  // No duration, no answer. Without one, drift was 0 for every candidate and
  // the first name match won outright: Keith Jarrett's Autumn Leaves came back
  // as the 17-minute medley "Autumn Leaves / Up For It", Layla as an Argentine
  // compilation (finding 89, reproduced 8 Nov against live Deezer).
  if (!ms) return deezerJson({ found: false, reason: "no-duration" });

  // find3: answers cached before the rules below (both-way variants, whole
  // titles, no duration-free guesses) may name the wrong recording.
  const cacheKey = new Request(
    `https://cache.tunemail/find3/${encodeURIComponent(artist)}/${encodeURIComponent(title)}/${ms}`
  );
  const cache = caches.default;
  const hit = await cache.match(cacheKey);
  if (hit) return hit;

  // A trailing "- Take 8" or "- Remastered" qualifies the same tune; Deezer
  // files it under the bare title. Artists arrive semicolon-separated from
  // Spotify and comma-separated from CSV; the first is the filing name.
  const bare = (s) => s.split(/\s+-\s+/)[0].trim();
  const lead = artist.split(/[;,]/)[0].trim();
  const short = bare(title);

  // Letters of every script survive: [^a-z0-9] made a Cyrillic or Japanese
  // title an empty string, and an empty title "started" every title.
  const norm = (s) => String(s || "").toLowerCase().normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "").replace(/[’'`´]/g, "'")
    .replace(/\s*[\(\[].*?[\)\]]\s*/g, " ")
    .replace(/[^\p{L}\p{N}' ]/gu, " ").replace(/\s+/g, " ").trim();

  // norm drops whatever is in brackets, so "Lords of the Boards (Live)" compared
  // equal to the studio title and then won on duration: on 7 Nov 2026 a 2000
  // Amsterdam take, 3 s off, was returned for the 1997 original, whose own
  // track was not in the first 25 results. A live take, a remix and the like
  // are candidates only when the title asked for one. Only the qualifier counts,
  // the part in brackets or after " - ", so Live Forever is still a title.
  //
  // Both ways (finding 90): a title that asks for "(Live)" takes only a live
  // recording - the studio one with the same bare title won on duration
  // otherwise, the mirror of 7 Nov. Alternate takes and outtakes are other
  // recordings too.
  const VARIANT = /\b(live|remix|mix|acoustic|instrumental|karaoke|demo|edit|version|cover|tribute|unplugged|rehearsal|alternate|outtake)\b/i;
  const qualifier = (s) => [...String(s || "").matchAll(/[\(\[]([^\)\]]*)[\)\]]/g)].map(m => m[1])
    .concat(String(s || "").split(/\s+-\s+/).slice(1)).join(" ");
  const wantsVariant = VARIANT.test(qualifier(title));

  let best = null, bestDrift = Infinity, throttled = null;
  for (const q of [`artist:"${lead}" track:"${short}"`, `${lead} ${short}`]) {
    const s = await deezerGet(`search?q=${encodeURIComponent(q)}&limit=25`);
    if (s?.__status) { throttled = s.__status; continue; }
    for (const c of (s?.data || [])) {
      if (VARIANT.test(`${qualifier(c.title)} ${c.title_version || ""}`) !== wantsVariant) continue;
      // The whole title, not its beginning: startsWith let "Autumn Leaves / Up
      // For It" stand in for Autumn Leaves.
      const ct = norm(bare(String(c.title || ""))), want = norm(short);
      if (!want || ct !== want) continue;
      // The artist by whole words: "radiohead" is in "radiohead tribute band".
      const ca = norm(c.artist?.name), wa = norm(lead);
      if (!ca || !wa || !(` ${ca} `.includes(` ${wa} `) || ` ${wa} `.includes(` ${ca} `))) continue;
      if (/\btribute\b|\bkaraoke\b/.test(ca)) continue;
      const drift = ms ? Math.abs(ms - c.duration * 1000) : 0;
      if (drift < bestDrift) { bestDrift = drift; best = c; }
    }
    if (best && bestDrift <= 4000) break;
  }

  // Nothing was actually asked, so nothing may be concluded - and nothing cached.
  if (!best && throttled) return deezerJson({ error: `deezer ${throttled}` }, 502);

  // A miss is remembered only when every query was actually answered: with one
  // of the two throttled, the recording may have been in the one that was not
  // asked (finding 95).
  if (!best || bestDrift > 12000) {
    const miss = deezerJson({ found: false, reason: best ? "duration" : "name" });
    if (ctx && !throttled) ctx.waitUntil(cache.put(cacheKey, miss.clone()));
    return miss;
  }

  const full = await deezerGet(`track/${best.id}`);
  if (full?.__status) return deezerJson({ error: `deezer ${full.__status}` }, 502);
  const out = full?.isrc
    ? deezerJson({
        found: true, isrc: full.isrc, deezer: full.link || null,
        driftMs: bestDrift,
        artwork: full.album?.cover_big || null, preview: full.preview || null,
      })
    : deezerJson({ found: false, reason: "no-isrc" });
  if (ctx && (!throttled || bestDrift <= 4000)) ctx.waitUntil(cache.put(cacheKey, out.clone()));
  return out;
}


// A signed URL for one screenshot, long enough to still open when the report is
// read days later. Thirty days rather than an hour: this lands in the owner's
// own Telegram, and a bug report whose picture has expired by the time anyone
// looks at it is a bug report without a picture.
async function signScreenshot(path, env) {
  if (!env.SUPABASE_KEY) return null;
  try {
    const r = await fetch(
      `${SUPABASE_URL}/storage/v1/object/sign/feedback-screenshots/${path.split("/").map(encodeURIComponent).join("/")}`,
      {
        method: "POST",
        headers: {
          apikey: env.SUPABASE_KEY,
          Authorization: `Bearer ${env.SUPABASE_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ expiresIn: 60 * 60 * 24 * 30 }),
      }
    );
    if (!r.ok) return null;
    const j = await r.json().catch(() => null);
    // The API returns a path beginning with /object/sign/...
    return j?.signedURL ? `${SUPABASE_URL}/storage/v1${j.signedURL}` : null;
  } catch {
    return null;
  }
}


// ── POST /delete-account - required by App Store rule 5.1.1(v) ───────────────
// Deleting an auth user needs the service key, which cannot live in the page, so
// it happens here. The id is never taken from the request: whoever holds a valid
// token deletes themselves and nobody else. Accepting an id from the body would
// turn one leaked token into a way to erase any account.
// Removes every file this account uploaded to the feedback bucket. The upload
// path is `${uid}/${timestamp}.${ext}`, so one prefix covers all of them - which
// is the reason the path was shaped that way rather than being flat.
//
// Done through the Storage API rather than a SQL delete on storage.objects: the
// row and the stored object are two different things, and removing the row can
// leave the file behind.
async function deleteUserScreenshots(uid, env) {
  const h = {
    apikey: env.SUPABASE_KEY,
    Authorization: `Bearer ${env.SUPABASE_KEY}`,
    "Content-Type": "application/json",
  };
  const names = [];

  // A person can send a lot of feedback over a lifetime, so this pages rather
  // than assuming one listing covers it.
  for (let offset = 0; offset < 1000; offset += 100) {
    let page;
    try {
      const r = await fetch(`${SUPABASE_URL}/storage/v1/object/list/feedback-screenshots`, {
        method: "POST",
        headers: h,
        body: JSON.stringify({ prefix: `${uid}/`, limit: 100, offset }),
      });
      if (!r.ok) return { error: `list ${r.status}` };
      page = await r.json();
    } catch {
      return { error: "list unreachable" };
    }
    if (!Array.isArray(page) || !page.length) break;
    for (const o of page) if (o?.name) names.push(`${uid}/${o.name}`);
    if (page.length < 100) break;
  }

  if (!names.length) return { removed: 0 };

  try {
    const r = await fetch(`${SUPABASE_URL}/storage/v1/object/feedback-screenshots`, {
      method: "DELETE",
      headers: h,
      body: JSON.stringify({ prefixes: names }),
    });
    if (!r.ok) return { error: `remove ${r.status}` };
  } catch {
    return { error: "remove unreachable" };
  }
  return { removed: names.length };
}

async function deleteAccount(request, env) {
  const j = (data, status) => json(data, status, cors());

  const user = await verifyUser(request, env);
  if (!user) return j({ error: "Sign in first" }, 401);
  if (!env.SUPABASE_KEY) return j({ error: "Not configured" }, 503);

  // Uploaded files first. storage.objects has no foreign key to auth.users, so
  // no cascade reaches them: deleting the account would leave every screenshot
  // sitting in a public bucket, still served, with the row that pointed at it
  // gone. The privacy policy says everything goes, so everything has to go.
  //
  // This runs BEFORE the auth delete on purpose. If it fails, the account still
  // exists and the whole thing can be retried; the other order would leave
  // orphans nobody can find the owner of.
  const shots = await deleteUserScreenshots(user.id, env);
  if (shots.error) {
    return j({ error: "Could not delete your uploaded files", detail: shots.error }, 502);
  }

  const res = await fetch(`${SUPABASE_URL}/auth/v1/admin/users/${user.id}`, {
    method: "DELETE",
    headers: {
      apikey: env.SUPABASE_KEY,
      Authorization: `Bearer ${env.SUPABASE_KEY}`,
    },
  });

  if (!res.ok) {
    const detail = (await res.text()).slice(0, 160);
    // A foreign key still pointing at auth.users shows up here rather than as a
    // half-deleted account, which is why the cascades are a migration and not a
    // sequence of deletes from the client.
    return j({ error: "Could not delete the account", status: res.status, detail }, 502);
  }

  return j({ deleted: true }, 200);
}

async function sharePage(slug, url) {
  const pls = await sb(`music_playlists?public_slug=eq.${encodeURIComponent(slug)}&is_public=eq.true&select=id,name,description,user_id&limit=1`, 0);
  // A database that did not answer is not a playlist that does not exist: a
  // messenger that fetched the card then showed "Not found" for a live link,
  // and kept it (finding 66). 503 with Retry-After asks it to come back.
  if (pls === null) return new Response("Try again shortly", { status: 503, headers: { "Retry-After": "30" } });
  const pl = pls[0];
  if (!pl) return new Response("Not found", { status: 404 });

  // Four for the preview, and the real total separately. The page used to say
  // "4+ tracks" for a playlist of 41, because the count it had was the length
  // of the preview. That undersells the thing somebody is deciding whether to
  // open, which is the one number on the page doing persuasive work.
  const [profiles, tracks, countRes] = await Promise.all([
    sb(`profiles?id=eq.${pl.user_id}&select=display_name,username&limit=1`),
    sb(`playlist_tracks?playlist_id=eq.${pl.id}&select=artist,track_name&order=position&limit=4`),
    fetch(`${SUPABASE_URL}/rest/v1/playlist_tracks?playlist_id=eq.${pl.id}&select=id`, {
      headers: {
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
        // Ask for the count in a header rather than dragging every row across.
        Prefer: "count=exact",
        Range: "0-0",
      },
      cf: { cacheTtl: 300, cacheEverything: true },
    }).then((r) => {
      const m = (r.headers.get("content-range") || "").match(/\/(\d+)$/);
      return m ? parseInt(m[1], 10) : null;
    }).catch(() => null),
  ]);

  // The sender's name comes from their id, never from the URL. Taking it from a
  // query parameter would let anyone mint "<trusted name> recommends this",
  // which turns a share link into a phishing tool.
  const who = profiles && profiles[0];
  const fromName = who?.display_name || "";
  const list = tracks || [];

  // Cover art for the card: the first of the four tracks that has one in the
  // shared cache - not only the first track (finding 71) - and only from the
  // platforms' own image hosts. The cache was writable by any account until
  // migration 014, and whoever wrote artwork_url chose the picture under
  // "<friend> sent you this", and in iMessage learned the sender's address
  // from the preview fetch (finding 62).
  const ART_HOST = /^https:\/\/([a-z0-9-]+\.)*(mzstatic\.com|dzcdn\.net|scdn\.co|bcbits\.com)\//;
  let art = "";
  const key = (v) => String(v || "").toLowerCase().trim();
  for (const t of list) {
    const rows = await sb(
      `track_links?artist=eq.${encodeURIComponent(key(t.artist))}` +
      `&track_name=eq.${encodeURIComponent(key(t.track_name))}` +
      `&select=artwork_url&limit=1`
    );
    const a = (rows && rows[0] && rows[0].artwork_url) || "";
    if (ART_HOST.test(a)) { art = a; break; }
  }

  const appUrl = `https://tunemail.app/?p=${encodeURIComponent(slug)}`;
  const title = pl.name || "A playlist";
  const summary = list.length
    ? list.map((t) => `${t.artist} - ${t.track_name}`).join(" · ")
    : "Open it in whatever you already listen with.";
  // The sender's note is what the messenger card says, when there is one.
  // Found 23 Oct: the note was fetched (description, above) and then dropped,
  // so the card showed only the track list - and "with your note on why it is
  // worth hearing" is half of what Tunemail promises. Dafa's channel posts a
  // weekly track as one of these links, so the note is the post.
  const note = String(pl.description || "").replace(/\s+/g, " ").trim();
  const clip = (s) => s.length > 200 ? s.slice(0, 200).replace(/\s+\S*$/, "") + "…" : s;
  const desc = clip(note || summary);

  const html = `<!doctype html><html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · Tunemail</title>
<meta name="description" content="${esc(desc)}">
<meta property="og:type" content="music.playlist">
<meta property="og:site_name" content="Tunemail">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(desc)}">
<meta property="og:url" content="${esc(url.href)}">
${art ? `<meta property="og:image" content="${esc(art)}"><meta property="og:image:width" content="600"><meta property="og:image:height" content="600">` : ""}
<meta name="twitter:card" content="${art ? "summary_large_image" : "summary"}">
<meta name="twitter:title" content="${esc(title)}">
<meta name="twitter:description" content="${esc(desc)}">
${art ? `<meta name="twitter:image" content="${esc(art)}">` : ""}
<style>
*{box-sizing:border-box}
/* Was centred vertically, which on a phone meant the first third of the screen
   was empty and the sender's name began below it. Content starts at the top
   now, and only centres when there is room to spare. */
body{margin:0;background:#0d0d1a;color:#f0f0f0;line-height:1.6;padding:32px 24px 40px;
     font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;
     display:flex;min-height:100vh;align-items:flex-start;justify-content:center}
@media (min-height:760px){body{align-items:center}}
.card{max-width:420px;width:100%}
.brand{font-size:12px;letter-spacing:.18em;text-transform:uppercase;color:#7c3aed;font-weight:700;margin-bottom:14px}
.from{font-size:15px;margin:0 0 14px}.from b{color:#a78bfa}
.row{display:flex;gap:16px;align-items:center}
img{width:104px;height:104px;border-radius:10px;flex-shrink:0;object-fit:cover;background:#1a1a2e}
h1{font-size:24px;line-height:1.2;letter-spacing:-.01em;margin:0 0 6px;text-wrap:balance}
.meta{color:#9a9aa6;font-size:14px;margin:0}
ul{margin:18px 0 0;padding:0;list-style:none;color:#b6b6c2;font-size:14px}
.note{margin:18px 0 0;font-size:15.5px;line-height:1.55;color:#f0f0f0;white-space:pre-line;
      border-left:2px solid #7c3aed;padding-left:12px}
li{padding:3px 0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cta{display:block;margin-top:22px;background:#7c3aed;color:#fff;text-align:center;
     text-decoration:none;font-weight:600;padding:15px;border-radius:12px;font-size:16.5px}
.sub{color:#9a9aa6;font-size:13px;text-align:center;margin-top:12px}
/* The loop had no return leg. This page is put in front of somebody who has
   never heard of Tunemail every single time it is used, and it ended with one
   button that sends them to Spotify and nothing that brings them back.
   Deliberately quiet and below the fold of attention: the visitor came to hear
   what a friend sent, not to be sold to, and pushing here would cost the thing
   that makes the page work. */
.own{margin-top:34px;padding-top:20px;border-top:1px solid rgba(255,255,255,.08);text-align:center}
.own-line{color:#9a9aa6;font-size:13.5px;margin:0 0 12px;line-height:1.5}
.own-cta{display:inline-block;color:#b69bff;text-decoration:none;font-size:14px;
         font-weight:600;padding:12px 18px;border:1px solid rgba(182,155,255,.3);border-radius:10px}
</style></head><body><div class="card">
<div class="brand">Tunemail</div>
${fromName ? `<p class="from"><b>${esc(fromName)}</b> sent you this</p>` : ""}
<div class="row">
  ${art ? `<img src="${esc(art)}" alt="">` : ""}
  <div>
    <h1>${esc(title)}</h1>
    <p class="meta">${(() => {
      const n = typeof countRes === "number" && countRes > 0 ? countRes : list.length;
      return n ? `${n} track${n === 1 ? "" : "s"}` : "Playlist";
    })()}</p>
  </div>
</div>
${note ? `<p class="note">${esc(String(pl.description).trim().slice(0, 2000))}</p>` : ""}
${list.length ? `<ul>${list.map((t) => `<li>${esc(t.artist)} - ${esc(t.track_name)}</li>`).join("")}</ul>` : ""}
<a class="cta" href="${esc(appUrl)}">Listen &rarr;</a>
<p class="sub">Opens in whatever you already use. No app, no account.</p>
<div class="own">
  <p class="own-line">Send music back, to anyone, whatever they listen with.</p>
  <a class="own-cta" href="https://tunemail.app/">Make your own &rarr;</a>
</div>
</div></body></html>`;

  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "public, max-age=600",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

// ── Telegram webhook: check it, and put it back ─────────────────────────────
// Feedback replies stopped arriving. Cloudflare's log shows POST
// /telegram-webhook on 27 August and nothing since, so the code that handles a
// reply was never reached - Telegram had stopped delivering.
//
// A webhook registration is a piece of state living on Telegram's servers,
// which nothing in this repo deploys and nothing here can see. It can be
// cleared by deleting and recreating the bot, by another setWebhook call, or by
// Telegram itself after enough consecutive failures. Whatever removed it, the
// symptom is silence, and silence looks exactly like "nobody replied".
//
// So the cron checks it. Registration is idempotent, the check costs one API
// call every ten minutes, and the worst case is that the webhook can now only
// be missing for ten minutes rather than for a week nobody noticed.
const WEBHOOK_URL = "https://music-night-worker.dafa4me.workers.dev/telegram-webhook";

async function telegramWebhookInfo(env) {
  if (!env.TELEGRAM_TOKEN) return { ok: false, detail: "no bot token" };
  try {
    const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/getWebhookInfo`);
    const j = await r.json().catch(() => null);
    if (!r.ok || !j?.ok) return { ok: false, detail: j?.description || `telegram ${r.status}` };
    return { ok: true, info: j.result };
  } catch {
    return { ok: false, detail: "unreachable" };
  }
}

async function setTelegramWebhook(env) {
  if (!env.TELEGRAM_TOKEN || !env.TELEGRAM_WEBHOOK_SECRET) {
    return { ok: false, detail: "not configured" };
  }
  try {
    const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/setWebhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        url: WEBHOOK_URL,
        secret_token: env.TELEGRAM_WEBHOOK_SECRET,
        // Only what this bot actually acts on. Asking for everything means
        // Telegram queues updates nobody reads.
        allowed_updates: ["message"],
      }),
    });
    const j = await r.json().catch(() => null);
    if (!r.ok || !j?.ok) return { ok: false, detail: j?.description || `telegram ${r.status}` };
    return { ok: true };
  } catch {
    return { ok: false, detail: "unreachable" };
  }
}

// Returns what it found and whether it had to act, so the caller can report it.
async function ensureTelegramWebhook(env) {
  const cur = await telegramWebhookInfo(env);
  if (!cur.ok) return { checked: false, detail: cur.detail };

  const url = cur.info?.url || "";
  const healthy = url === WEBHOOK_URL;
  if (healthy) {
    return {
      checked: true,
      repaired: false,
      pending: cur.info?.pending_update_count ?? 0,
      lastError: cur.info?.last_error_message || null,
      lastErrorAt: cur.info?.last_error_date ? cur.info.last_error_date * 1000 : null,
    };
  }

  const fix = await setTelegramWebhook(env);
  return {
    checked: true,
    repaired: fix.ok,
    was: url || "(none)",
    detail: fix.detail || null,
  };
}


// A WRITE, not a read.
//
// The previous version read one row and the project was threatened with a
// pause anyway, with the cron demonstrably firing: Cloudflare's logs show four
// scheduled runs across the 7 days before the warning, all successful. So the
// trigger was never the problem and neither was the request failing. The only
// assumption left was that Supabase counts a read as activity, and that is not
// something observable from out here.
//
// A row update is a transaction in the database. There is no definition of
// "activity" that excludes one, so this stops depending on their definition.
//
// It needs the service key: the table has RLS on and no policies, because
// nothing else has any business touching it.
async function pingSupabase(env, opts = {}) {
  if (!env.SUPABASE_KEY) return { ok: false, detail: "no service key" };

  // Read the existing value before overwriting it. Checking by hand used to
  // destroy the very evidence it was checking: the call writes, so lastPing
  // always came back as the timestamp of the call itself, and "did the cron
  // run" was unanswerable from the one endpoint built to answer it.
  let previous = null;
  if (opts.reportPrevious) {
    try {
      const g = await fetch(`${SUPABASE_URL}/rest/v1/keepalive?id=eq.1&select=last_ping,source`, {
        headers: {
          apikey: env.SUPABASE_KEY,
          Authorization: `Bearer ${env.SUPABASE_KEY}`,
        },
      });
      if (g.ok) {
        const rows = await g.json().catch(() => null);
        if (Array.isArray(rows) && rows.length) previous = rows[0];
      }
    } catch { /* the write below is what matters; this is only for the report */ }
  }

  // Three attempts, backing off. A 504 from Supabase is its gateway having a
  // bad second, not the project being gone: retrying 5 and then 15 seconds
  // later clears almost all of them. Without this, one bad second in six
  // hundred produced an alarm claiming the project was about to be paused.
  let r = null, lastDetail = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await new Promise((res) => setTimeout(res, attempt * 10000 - 5000));
    try {
      r = await fetch(`${SUPABASE_URL}/rest/v1/keepalive?id=eq.1`, {
        method: "PATCH",
        headers: {
          apikey: env.SUPABASE_KEY,
          Authorization: `Bearer ${env.SUPABASE_KEY}`,
          "Content-Type": "application/json",
          // Ask for the row back, so a PATCH that matched nothing is visible.
          // PostgREST answers 204 either way, which reads as success.
          Prefer: "return=representation",
        },
        // The caller says who it is. This stamped "cron" unconditionally, so a
        // manual check wrote a row indistinguishable from a scheduled one - and
        // then the next manual check read that row back and reported the cron as
        // alive. The field built to tell the two apart was recording neither.
        body: JSON.stringify({
          last_ping: new Date().toISOString(),
          source: opts.source || "manual",
        }),
      });
      if (r.ok) break;
      lastDetail = `supabase ${r.status}`;
      // Only a gateway or overload is worth retrying. A 401 or a 404 will say
      // the same thing three times and delay the report that matters.
      if (![429, 500, 502, 503, 504].includes(r.status)) break;
    } catch {
      lastDetail = "unreachable";
    }
  }

  try {
    if (!r || !r.ok) return { ok: false, detail: lastDetail || "unreachable", attempts: 3 };
    const rows = await r.json().catch(() => null);
    if (!Array.isArray(rows) || !rows.length) {
      return { ok: false, detail: "keepalive row missing - run migration 010" };
    }
    return { ok: true, lastPing: rows[0].last_ping, previous };
  } catch (e) {
    return { ok: false, detail: "unreachable" };
  }
}

export default {
  // Supabase pauses a free project after a week without API activity and drops
  // its DNS record with it - the whole app dies until someone restores it by
  // hand. A cron trigger here keeps the counter at zero whether or not anybody
  // opened the app.
  //
  // IMPORTANT: this handler existing is not the same as it running. The
  // schedule is a separate setting in the Cloudflare dashboard - Settings,
  // Trigger Events, Cron Triggers - and pasting new code into the editor does
  // NOT create or preserve it. Deploy the worker and the handler is there;
  // forget the trigger and it is never called, silently, for as long as it
  // takes somebody to notice the project being threatened with a pause.
  //
  // Check it is armed with: GET /keepalive?check=1
  async scheduled(event, env, ctx) {
    ctx.waitUntil((async () => {
      const res = await pingSupabase(env, { source: "cron" });
      if (!res.ok) {
        // This alarm shares a chat with user feedback, so a false one does more
        // than annoy: it buries the bug report underneath it. Two guards.
        //
        // First, three attempts already happened inside pingSupabase, so
        // arriving here means Supabase was unreachable for about twenty
        // seconds rather than for one request.
        //
        // Second, a cooldown. The failure that matters is a project that has
        // paused, and that does not un-pause on its own - one message says it
        // as well as fourteen. Yesterday's 504s produced a message every ten
        // minutes, each claiming a pause that was not happening.
        if (await alarmAllowed("keepalive", 6 * 3600)) {
          await notifyOps(
            env,
            `Keep-alive could not reach Supabase: ${res.detail}, after 3 tries. ` +
            `Silent for 6h. If the project is paused, un-pause it in the dashboard; ` +
            `a 5xx usually clears on its own.`
          );
        }
      }
      // No KV binding needed: the write records its own timestamp, so the
      // question "when did this last run" is answered by the thing it does
      // rather than by a second system that also has to be set up.

      // And while we are here anyway, make sure Telegram still knows where to
      // deliver. Only says anything when it had to act - a message every ten
      // minutes saying "still fine" is a message nobody reads.
      const tg = await ensureTelegramWebhook(env);
      if (tg.repaired) {
        await notifyOps(env, `Telegram webhook was missing (was: ${tg.was}) and has been re-registered.`);
      } else if (tg.checked === true && tg.repaired === false && tg.was !== undefined) {
        // The worst case, and it used to fall between the two branches and be
        // reported NOWHERE: the webhook is gone and re-registering it failed.
        // Feedback stops arriving and nothing says so. Same six-hour cooldown,
        // its own key, because this must not be silenced by the other two.
        if (await alarmAllowed("telegram-broken", 6 * 3600)) {
          await notifyOps(
            env,
            `Telegram webhook is MISSING (was: ${tg.was}) and re-registering FAILED: ${tg.detail || "no detail"}. ` +
            `User feedback is not reaching this chat. Silent for 6h.`
          );
        }
      } else if (tg.checked && !tg.repaired && tg.was === undefined &&
                 ((tg.lastErrorAt && Date.now() - tg.lastErrorAt < 3600e3) || tg.pending >= 20)) {
        // Registered here and still not delivering: a stale secret or a crash
        // refuses every update while the URL looks perfectly healthy. Both
        // numbers were collected and then thrown away (finding 104).
        if (await alarmAllowed("telegram-errors", 6 * 3600)) {
          await notifyOps(env, `Telegram is failing to deliver here: ${tg.lastError || "no error text"}, ` +
            `${tg.pending} update(s) waiting. Try GET /telegram-status?force=1&key=... . Silent for 6h.`);
        }
      } else if (tg.checked === false) {
        // Same cooldown as the keepalive, and for the same reason: if Telegram
        // itself is unreachable this fires on every tick, and it fires into
        // Telegram, so the one case where it has something to say is the case
        // where it cannot say it. Six hours, separate key, so a Supabase alarm
        // never silences a Telegram one.
        if (await alarmAllowed("telegram-check", 6 * 3600)) {
          await notifyOps(env, `Could not check the Telegram webhook: ${tg.detail}. Silent for 6h.`);
        }
      }

      await catchUpFeedback(env);
    })());
  },

  // Every response leaves through here so the Allow-Origin header is decided
  // once, from the request that actually arrived, rather than at each of the
  // seventeen places a response is built. Those all call cors() with no
  // argument and always will; this is what makes that harmless.
  async fetch(request, env, ctx) {
    // route() is wrapped because an exception thrown inside it never reached
    // the header rewriting below - it became Cloudflare's own error page, with
    // no Access-Control-Allow-Origin on it, so in a browser the failure arrived
    // as an opaque CORS error rather than as a 500 anyone could read.
    let res;
    try {
      res = await route(request, env, ctx);
    } catch (err) {
      res = new Response(JSON.stringify({ error: "Something went wrong" }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      });
      // The detail goes to the log, never to the caller: an exception message
      // can carry a query, a path or a token fragment.
      console.error("unhandled:", err && err.stack ? err.stack : String(err));
    }
    const origin = allowedOrigin(request);
    if (res.headers.get("Access-Control-Allow-Origin") === origin) return res;
    const headers = new Headers(res.headers);
    headers.set("Access-Control-Allow-Origin", origin);
    headers.set("Vary", "Origin");
    // A 101/204/304 body cannot be reconstructed, and their headers are already
    // set; rebuilding them throws.
    if (res.status === 101 || res.status === 204 || res.status === 304) return res;
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  },
};

// Feedback that reached the database and not Telegram: a Telegram outage, a
// worker error, or a browser closed before the notify call left. Those rows
// waited for nobody, while the person had been told "Got it" (findings 77,
// 103). Every cron tick sends up to five that are older than three minutes and
// younger than two days, and records the message id so a reply can find them.
async function catchUpFeedback(env) {
  if (!env.SUPABASE_KEY || !env.TELEGRAM_TOKEN || !env.TELEGRAM_CHAT_ID) return;
  const h = { apikey: env.SUPABASE_KEY, Authorization: `Bearer ${env.SUPABASE_KEY}` };
  const since = new Date(Date.now() - 2 * 86400e3).toISOString();
  const until = new Date(Date.now() - 3 * 60e3).toISOString();
  let rows = [];
  try {
    const r = await fetch(
      `${SUPABASE_URL}/rest/v1/feedback?telegram_message_id=is.null&app=eq.music-night` +
      `&created_at=gte.${since}&created_at=lte.${until}` +
      `&select=id,type,message,user_name,user_email,user_id,screenshot_url&order=created_at.asc&limit=5`,
      { headers: h }
    );
    if (r.ok) rows = await r.json().catch(() => []);
  } catch { return; }
  for (const f of rows || []) {
    const who = f.user_id ? (f.user_name || "a user") : `guest${f.user_email ? `, ${f.user_email}` : ", no email"}`;
    const text = `Tunemail feedback, delivered late (${f.type || "other"}) from ${who}\n\n` +
      `${String(f.message || "").slice(0, 3500)}${f.screenshot_url ? "\n\n(has a screenshot, open it in the app)" : ""}`;
    try {
      const tg = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text }),
      });
      const id = tg.ok ? (await tg.json().catch(() => null))?.result?.message_id : null;
      if (!id) return;   // Telegram is down: the next tick tries again
      await fetch(`${SUPABASE_URL}/rest/v1/feedback?id=eq.${f.id}`, {
        method: "PATCH",
        headers: { ...h, "Content-Type": "application/json" },
        body: JSON.stringify({ telegram_message_id: id }),
      });
    } catch { return; }
  }
}

async function route(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "POST" && url.pathname === "/delete-account") {
      return deleteAccount(request, env);
    }

    // GET /keepalive - the same ping the cron does, callable by hand, so
    // "is the trigger actually set" is a question with an answer rather than
    // something to be inferred from Supabase's warning emails.
    // GET /telegram-status - what Telegram thinks the webhook is, and a repair
    // if it disagrees. No token passes through the caller's hands; the worker
    // already holds it. Nothing secret is returned: the URL is our own, and the
    // rest is delivery health.
    // Both reach a third party (Telegram) or write with the service key on an
    // anonymous GET, and the repair key could be guessed at any speed
    // (finding 105). A person checking by hand needs a few a minute.
    if (request.method === "GET" && (url.pathname === "/telegram-status" || url.pathname === "/keepalive")) {
      if (await overLimit(env, `status:${clientIp(request)}`, 6, 60)) {
        return json({ error: "Too many requests, try again in a minute" }, 429, cors());
      }
    }

    if (request.method === "GET" && url.pathname === "/telegram-status") {
      // Reading is open: the URL reported is our own and the rest is delivery
      // health. REPAIRING is not - it calls Telegram's API, and an endpoint that
      // reaches a third party on an anonymous GET is a free amplifier. The key
      // is the webhook secret, which is the thing this repair is about anyway,
      // so no new binding has to be created and remembered.
      const wantsRepair =
        url.searchParams.get("force") === "1" || url.searchParams.get("fix") === "1";
      if (wantsRepair) {
        const key = url.searchParams.get("key") || "";
        if (!env.TELEGRAM_WEBHOOK_SECRET || key !== env.TELEGRAM_WEBHOOK_SECRET) {
          return json({ error: "Repair needs the webhook secret as ?key=" }, 403, cors());
        }
      }
      const info = await telegramWebhookInfo(env);
      if (!info.ok) return json({ error: info.detail }, 502, cors());
      const i = info.info || {};
      const healthy = i.url === WEBHOOK_URL;
      let repaired = null;
      // force=1 re-registers even when the URL already looks right. The secret
      // is sent with setWebhook and cannot be read back from Telegram, so a
      // stale one is invisible here: the registration looks perfectly healthy
      // and every delivery is refused with 403 by our own code. Re-sending it
      // is the only way to tell that hypothesis apart from the others.
      const force = url.searchParams.get("force") === "1";
      if ((!healthy || force) && (force || url.searchParams.get("fix") === "1")) {
        const fix = await setTelegramWebhook(env);
        repaired = fix.ok ? true : fix.detail;
      }
      return json(
        {
          registered: !!i.url,
          pointsHere: healthy,
          url: i.url || null,
          pendingUpdates: i.pending_update_count ?? 0,
          // The reason Telegram gives up, when it does. A run of these is what
          // turns a working webhook into a missing one.
          lastError: i.last_error_message || null,
          lastErrorAt: i.last_error_date
            ? new Date(i.last_error_date * 1000).toISOString()
            : null,
          // Telegram never reports the secret back, so nothing here can. This
          // is the CERTIFICATE flag and used to be returned under a name that
          // said secret - during the one investigation this endpoint exists for,
          // which is "is the stored secret stale".
          hasCustomCertificate: !!i.has_custom_certificate,
          repaired,
        },
        200,
        cors()
      );
    }

    if (request.method === "GET" && url.pathname === "/keepalive") {
      const res = await pingSupabase(env, { reportPrevious: true });
      const prev = res.previous;
      const ageSec = prev?.last_ping
        ? Math.round((Date.now() - new Date(prev.last_ping).getTime()) / 1000)
        : null;
      return json(
        {
          wrote: res.ok,
          detail: res.detail || null,
          // What this call just wrote. Calling by hand is itself a keep-alive.
          lastPing: res.lastPing || null,
          // What was there BEFORE this call, which is the part that answers
          // whether anything other than you is writing.
          previousPing: prev?.last_ping || null,
          previousSource: prev?.source || null,
          previousAgeSeconds: ageSec,
          // With a 10-minute schedule, a previous write by "cron" less than
          // ~700s old means the schedule is running. Said in words so the
          // answer does not depend on doing the arithmetic.
          cronLooksAlive:
            prev?.source === "cron" && ageSec !== null && ageSec < 700,
        },
        res.ok ? 200 : 502,
        cors()
      );
    }

    // The lookup routes share one per-address budget rather than one each,
    // because they are one activity: opening a playlist calls all of them.
    if (
      request.method === "GET" &&
      (url.pathname === "/resolve" || url.pathname === "/deezer" ||
       url.pathname === "/spotify" || url.pathname === "/tidal" ||
       url.pathname === "/bandcamp" || url.pathname === "/link" ||
       url.pathname === "/apple-search")
    ) {
      if (await overLimit(env, `lookup:${clientIp(request)}`, LOOKUP_PER_MINUTE, 60)) {
        return json({ error: "Too many lookups" }, 429, cors());
      }
      if (url.pathname === "/resolve") {
        return resolveIsrc(url.searchParams.get("isrc") || "", env, ctx);
      }
      if (url.pathname === "/apple-search") {
        return appleSearch(url.searchParams.get("term"), env, ctx);
      }
      if (url.pathname === "/spotify") {
        return lookupByIsrc("spotify", url.searchParams.get("isrc") || "", env, ctx, url.searchParams.get("key"));
      }
      if (url.pathname === "/tidal") {
        return lookupByIsrc("tidal", url.searchParams.get("isrc") || "", env, ctx, url.searchParams.get("key"));
      }
      if (url.pathname === "/bandcamp") {
        return bandcampFind(url.searchParams.get("artist"), url.searchParams.get("title"), ctx);
      }
      if (url.pathname === "/link") {
        return readLink(url.searchParams.get("url"), env, ctx);
      }
      const byId = url.searchParams.get("id");
      return byId
        ? deezerById(byId, ctx)
        : deezerByIsrc(url.searchParams.get("isrc") || "", ctx);
    }

    if (request.method === "GET" && url.pathname === "/isrc-find") {
      if (await overLimit(env, `lookup:${clientIp(request)}`, LOOKUP_PER_MINUTE, 60)) {
        return json({ error: "Too many lookups" }, 429, cors());
      }
      return isrcFind(url.searchParams, ctx);
    }

    if (request.method === "GET" && url.pathname.startsWith("/p/")) {
      return sharePage(url.pathname.slice(3), url);
    }

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: cors() });
    }

    // POST /recognize - proxies to AudD with the token from the secrets, so the
    // paid token never reaches the client. index.html is public; a token in it
    // is a token anyone can spend.
    if (request.method === "POST" && url.pathname === "/recognize") {
      const fail = (status, error) => json({ status: "error", error }, status, cors());

      if (!env.AUDD_TOKEN) return fail(500, "Recognition is not configured");

      const user = await verifyUser(request, env);
      if (!user) return fail(401, "Sign in to identify songs");

      if (await overRecognizeLimit(env, user.id)) {
        return fail(429, "Too many songs identified in the last hour");
      }

      // Checked BEFORE the body is read. formData() buffers the whole upload
      // into memory first, so a size limit applied afterwards has already paid
      // the cost it exists to avoid.
      const declared = Number(request.headers.get("Content-Length") || 0);
      if (declared && declared > MAX_AUDIO_BYTES) {
        return fail(413, "The recording is too long");
      }

      let file;
      try {
        file = (await request.formData()).get("file");
      } catch {
        return fail(400, "Could not read the recording");
      }
      if (!file || typeof file === "string") return fail(400, "No recording sent");
      if (file.size === 0) return fail(400, "The recording is empty");
      if (file.size > MAX_AUDIO_BYTES) return fail(413, "The recording is too long");

      const outgoing = new FormData();
      outgoing.append("file", file, "recording.webm");
      outgoing.append("api_token", env.AUDD_TOKEN);
      outgoing.append("return", "apple_music,spotify,deezer");

      let auddRes;
      try {
        auddRes = await fetch("https://api.audd.io/", { method: "POST", body: outgoing });
      } catch {
        return fail(502, "Could not reach the recognition service");
      }

      const body = await auddRes.text();
      return new Response(body, {
        status: auddRes.ok ? 200 : 502,
        headers: { ...cors(), "Content-Type": "application/json" },
      });
    }

    // POST /feedback-notify - sends the Telegram notification.
    // The client already sends a bearer; before, this route ignored it, so
    // anyone could push arbitrary text into the owner's chat.
    // POST /feedback-guest - a report from someone with no account.
    //
    // The site opens to everyone from 13 Oct, and until now feedback needed an
    // account: in the phase where most visitors are guests, most visitors had
    // no way to say anything. Text only (screenshots live in per-user storage),
    // an optional email so the owner can answer by mail, and two ceilings - per
    // address, and for the whole day - so an open form cannot turn the owner's
    // phone into a siren.
    if (request.method === "POST" && url.pathname === "/feedback-guest") {
      let body;
      try { body = await request.json(); } catch { return json({ error: "Bad request" }, 400, cors()); }
      if (body?.app !== "music-night") return json({ error: "Bad request" }, 400, cors());

      const message = String(body.message ?? "").trim().slice(0, 3000);
      if (!message) return json({ error: "Write something first" }, 400, cors());
      const type = ["bug", "idea", "other"].includes(body.type) ? body.type : "other";
      const emailRaw = String(body.email ?? "").trim().slice(0, 254);
      if (emailRaw && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailRaw)) {
        return json({ error: "That email does not look right" }, 400, cors());
      }

      if (await overLimit(env, `feedback-guest:${clientIp(request)}`, 5, 3600)) {
        return json({ error: "Too much feedback in the last hour" }, 429, cors());
      }
      if (await overLimit(env, "feedback-guest:all", 50, 86400)) {
        return json({ error: "Feedback is closed for today, try tomorrow" }, 429, cors());
      }

      let id = null;
      try {
        const ins = await fetch(`${SUPABASE_URL}/rest/v1/feedback`, {
          method: "POST",
          headers: {
            apikey: env.SUPABASE_KEY,
            Authorization: `Bearer ${env.SUPABASE_KEY}`,
            "Content-Type": "application/json",
            Prefer: "return=representation",
          },
          body: JSON.stringify({
            user_id: null,
            user_email: emailRaw || null,
            user_name: "Guest",
            type,
            message,
            app_version: String(body.app_version ?? "").slice(0, 20),
            user_agent: String(request.headers.get("User-Agent") || "").slice(0, 300),
            app: "music-night",
          }),
        });
        if (ins.ok) id = (await ins.json().catch(() => null))?.[0]?.id || null;
      } catch { /* id stays null */ }
      if (!id) return json({ error: "Could not save" }, 502, cors());

      const typeEmoji = { bug: "🔧", idea: "💡", other: "💬" }[type] || "💬";
      const text =
        `${typeEmoji} *Tunemail Feedback \\(guest\\)*\n\n` +
        `✉️ ${emailRaw ? escapeMarkdown(emailRaw) : "no email, cannot be answered"}\n` +
        `📝 ${escapeMarkdown(message)}`;
      try {
        const tg = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/sendMessage`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text, parse_mode: "MarkdownV2" }),
        });
        // The row is saved, so this is not a failure for the person: the cron
        // sends it later (catchUpFeedback). Answering 502 here made the page
        // say "Could not send" and the guest send it again (finding 103).
        if (!tg.ok) return json({ ok: true, notified: false }, 200, cors());
        const messageId = (await tg.json().catch(() => null))?.result?.message_id;
        if (messageId) {
          await fetch(`${SUPABASE_URL}/rest/v1/feedback?id=eq.${id}`, {
            method: "PATCH",
            headers: {
              apikey: env.SUPABASE_KEY,
              Authorization: `Bearer ${env.SUPABASE_KEY}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ telegram_message_id: messageId }),
          }).catch(() => {});
        }
      } catch {
        return json({ ok: true, notified: false }, 200, cors());
      }
      return json({ ok: true }, 200, cors());
    }

    if (request.method === "POST" && url.pathname === "/feedback-notify") {
      const user = await verifyUser(request, env);
      if (!user) return json({ error: "Unauthorized" }, 401, cors());

      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: "Bad request" }, 400, cors());
      }

      const { feedback_id, app } = body;
      if (app !== "music-night") return json({ error: "Bad request" }, 400, cors());

      // One account could otherwise drive the owner's phone as a siren.
      if (await overLimit(env, `feedback:${user.id}`, 10, 3600)) {
        return json({ error: "Too much feedback in the last hour" }, 429, cors());
      }
      if (!/^[a-f0-9-]{36}$/.test(String(feedback_id || ""))) {
        return json({ error: "Bad request" }, 400, cors());
      }

      // The report is read from the caller's OWN row, not from the request.
      // Found 13 Oct, after Cinemail reported the same shape on its side: the
      // id came from the body and was never checked against the caller, so a
      // notification could be tied to somebody else's row and the owner's
      // reply would land in a stranger's feedback. The text came from the body
      // too, so what Telegram showed need not be what was stored. Both now come
      // from the database, filtered by the id the token proves.
      let row = null;
      try {
        const r = await fetch(
          `${SUPABASE_URL}/rest/v1/feedback?id=eq.${feedback_id}&user_id=eq.${user.id}` +
          `&select=type,message,user_name,screenshot_url&limit=1`,
          { headers: { apikey: env.SUPABASE_KEY, Authorization: `Bearer ${env.SUPABASE_KEY}` } }
        );
        if (r.ok) row = (await r.json().catch(() => null))?.[0] || null;
      } catch { /* treated as not found below */ }
      if (!row) return json({ error: "Not found" }, 404, cors());

      const type = row.type;
      const screenshot_url = row.screenshot_url;
      // Telegram rejects a message over 4096 characters outright, so an
      // uncapped body did not produce a huge notification - it produced no
      // notification at all, and the client swallowed the failure. Cut here so
      // the report still arrives, shortened.
      const message = String(row.message ?? "").slice(0, 3000);
      const user_name = String(row.user_name ?? "").slice(0, 80);

      const typeEmoji = { bug: "🔧", idea: "💡", other: "💬" }[type] || "💬";
      // The id goes FIRST: the regex on the way back takes the first match, and
      // everything below this line is text the user controls.
      // The bucket is private, so what arrives is a storage PATH, not a URL, and
      // it has to be signed before the owner can open it. Signing here also
      // settles the injection question the old public-URL check was for: the
      // link put into Telegram is one this worker minted, so the client cannot
      // choose the destination at all - only which of its own files is shown.
      //
      // The path is pinned to the caller's own id. Without that, one valid
      // token could ask for a signed URL to anybody's screenshot.
      let shot = null;
      const rawPath = String(screenshot_url || "");
      if (rawPath && rawPath.startsWith(`${user.id}/`) && !rawPath.includes("..")) {
        shot = await signScreenshot(rawPath, env);
      } else if (/^https:\/\/rqruaqoecvpythbvnozf\.supabase\.co\/storage\/v1\/object\/public\//.test(rawPath)) {
        // Written while the bucket was still public. Kept working rather than
        // broken, but nothing new takes this path.
        shot = rawPath;
      }

      // No id line. It used to open every message with a raw uuid because the
      // reply handler read it back out of the text; the message_id is stored
      // against the row instead, which Telegram assigns and nobody can type
      // into a feedback form.
      const text =
        `${typeEmoji} *Tunemail Feedback*\n\n` +
        `👤 ${escapeMarkdown(user_name)}\n📝 ${escapeMarkdown(message)}` +
        // Inside a MarkdownV2 link target only ")" and "\\" need escaping. Running
        // the URL through escapeMarkdown instead would litter it with backslashes
        // and Telegram would refuse the whole message.
        (shot ? `\n\n[\u{1F4CE} Screenshot](${shot.replace(/[)\\]/g, "\\$&")})` : "");

      try {
        const tg = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/sendMessage`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            chat_id: env.TELEGRAM_CHAT_ID,
            text,
            parse_mode: "MarkdownV2",
            // No preview: with one, Telegram's servers fetched the screenshot
            // through the signed link and kept a copy (finding 80).
            link_preview_options: { is_disabled: true },
          }),
        });
        // A rejected send used to pass silently and the feedback vanished.
        if (!tg.ok) return json({ error: "Notification failed" }, 502, cors());

        // Tie the message to the row, so a reply to it can be traced back
        // without the id being printed in the message. A failure here costs
        // only the ability to reply to this one notification, so it does not
        // fail the request - but it is not silent either.
        const sent = await tg.json().catch(() => null);
        const messageId = sent?.result?.message_id;
        if (messageId) {
          const link = await fetch(`${SUPABASE_URL}/rest/v1/feedback?id=eq.${feedback_id}`, {
            method: "PATCH",
            headers: {
              apikey: env.SUPABASE_KEY,
              Authorization: `Bearer ${env.SUPABASE_KEY}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ telegram_message_id: messageId }),
          });
          if (!link.ok) {
            await notifyOwner(env, "Could not link that message to its report - replying to it will not work.");
          }
        }
      } catch {
        return json({ error: "Notification failed" }, 502, cors());
      }

      return new Response("OK", { status: 200, headers: cors() });
    }

    // POST /telegram-webhook - takes replies from Telegram back into Supabase.
    // This route writes with the service-role key, so it must be certain the
    // request really came from Telegram: the secret token is set when the
    // webhook is registered, and Telegram sends it on every update.
    if (request.method === "POST" && url.pathname === "/telegram-webhook") {
      if (!env.TELEGRAM_WEBHOOK_SECRET) return new Response("Not configured", { status: 500 });
      if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.TELEGRAM_WEBHOOK_SECRET) {
        return new Response("Forbidden", { status: 403 });
      }

      let update;
      try {
        update = await request.json();
      } catch {
        return new Response("OK", { status: 200 });
      }

      const message = update.message;
      if (!message) return new Response("OK", { status: 200 });

      // Typing in the chat without replying to anything is the most likely way
      // to answer feedback and have nothing happen. It used to return 200 and
      // say nothing, so the message looked sent and simply was not.
      if (!message.reply_to_message) {
        if (String(message.chat?.id) === String(env.TELEGRAM_CHAT_ID)) {
          await notifyOwner(env, "Nothing was sent: use Reply on the feedback message itself.");
        }
        return new Response("OK", { status: 200 });
      }

      // Second gate: only the owner's own chat may answer. Anything else is
      // dropped with a 200: a 403 makes Telegram retry the update and count it
      // as a delivery error against the webhook (finding 101).
      if (String(message.chat?.id) !== String(env.TELEGRAM_CHAT_ID)) {
        return new Response("OK", { status: 200 });
      }

      // Preferred: ask the database which report this message announced. A
      // Telegram message_id is assigned by Telegram, so unlike a uuid parsed
      // out of message text there is no way for a person writing feedback to
      // influence it.
      //
      // Since migration 014 the client cannot write telegram_message_id, and
      // the column is unique, so one message names one report (findings 99, 74).
      let feedbackId = null;
      let earlierReply = null;
      let dbDown = false;
      const repliedTo = message.reply_to_message.message_id;
      if (repliedTo) {
        try {
          const r = await fetch(
            `${SUPABASE_URL}/rest/v1/feedback?telegram_message_id=eq.${repliedTo}&select=id,reply&limit=2`,
            {
              headers: {
                apikey: env.SUPABASE_KEY,
                Authorization: `Bearer ${env.SUPABASE_KEY}`,
              },
            }
          );
          if (r.ok) {
            const rows = await r.json().catch(() => null);
            if (Array.isArray(rows) && rows.length === 1) {
              feedbackId = rows[0].id;
              earlierReply = rows[0].reply || null;
            }
          } else dbDown = true;
        } catch { dbDown = true; }
      }

      // The database not answering is not "that is not a report" (finding 102).
      if (dbDown) {
        await notifyOwner(env, "Nothing was sent: the database did not answer. Reply again in a minute.");
        return new Response("OK", { status: 200 });
      }

      // Fallback for notifications sent before the id came out of the message.
      if (!feedbackId) {
        const originalText = message.reply_to_message.text || "";
        const match = originalText.match(/^`?id:([a-f0-9-]{36})/m);
        if (match) feedbackId = match[1];
      }

      if (!feedbackId) {
        // Replied to the wrong message - a confirmation, or one of these
        // notices. Silent before this.
        await notifyOwner(env, "Nothing was sent: that message is not a feedback report. Reply to the report itself.");
        return new Response("OK", { status: 200 });
      }
      // Photo, voice and sticker replies carry no .text - the caption is the
      // next best thing, and with neither there is nothing to deliver.
      const replyText = message.text || message.caption;
      if (!replyText) {
        await notifyOwner(env, "That reply had no text, so nothing was sent. Reply in words.");
        return new Response("OK", { status: 200 });
      }

      // A second reply adds to the first instead of replacing it: the person
      // may not have read the first one yet (finding 106).
      const fullReply = earlierReply ? `${earlierReply}\n\n${replyText}` : replyText;
      let updated = [];
      let saveFailed = false;
      try {
        const res = await fetch(`${SUPABASE_URL}/rest/v1/feedback?id=eq.${feedbackId}`, {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            "apikey": env.SUPABASE_KEY,
            "Authorization": `Bearer ${env.SUPABASE_KEY}`,
            // return=representation so a PATCH that matched nothing is visible:
            // PostgREST answers 204 either way, which used to read as success.
            "Prefer": "return=representation",
          },
          body: JSON.stringify({
            reply: fullReply,
            replied_at: new Date().toISOString(),
            read_by_user: false,
          }),
        });
        if (res.ok) updated = await res.json().catch(() => []);
        else saveFailed = true;
      } catch {
        saveFailed = true;
      }
      if (saveFailed) {
        await notifyOwner(env, "Nothing was sent: the reply could not be saved. Reply again in a minute.");
        return new Response("OK", { status: 200 });
      }

      // A guest has no account to read the reply in. It is still stored, but
      // saying "Reply sent" would be false - so the owner is told where it has
      // to go instead.
      const target = updated[0];
      await notifyOwner(
        env,
        !target ? "That feedback no longer exists, nothing was sent."
          : target.user_id ? "Reply sent to user"
          : target.user_email ? `That was a guest. The app cannot show them the reply - write to ${target.user_email}`
          : "That was a guest with no email. The reply is saved, but nothing can reach them."
      );
      return new Response("OK", { status: 200 });
    }

    return new Response("Not found", { status: 404, headers: cors() });
}

// System alarms, as opposed to notifyOwner's replies to something the owner
// just did. Both land in the chat users write feedback into, so the two have to
// be tellable apart at a glance: a report that needs reading must not look like
// a machine complaining about a gateway.
//
// Plain text and no parse_mode on purpose. A status string can contain any
// character Telegram treats as markup, and a MarkdownV2 payload with one stray
// bracket is rejected outright - which would lose the alarm rather than format
// it badly.
async function notifyOps(env, text) {
  return notifyOwner(env, `SYSTEM  ${text}`);
}

async function notifyOwner(env, text) {
  try {
    await fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text }),
    });
  } catch {
    /* the confirmation is a convenience; losing it must not fail the request */
  }
}
