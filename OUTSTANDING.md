# Outstanding — what stands between Tunemail and a store listing

Not a wish list. Everything here is a thing a store reviewer, a bill, or a user
can trip over. Rewritten 11 Oct 2026: the version before this listed as open
three defects that had been fixed on 13 Sep, which is worse than no list.

---

## 0. The order of work

The house rule is: name the few functions that matter, get number one working
on real material, then ship. So the blockers below are ordered by what stops a
build reaching a stranger, not by size.

**Core functions, ranked (proposed 11 Oct; Dafa agreed with the 10 Dec 2026 audit
that carried this ranking):**

1. **Send a song or playlist that opens on the exact recording, for anyone.**
   A link that works with no app and no account, and lands on the recording
   rather than a search. Measured 15 Sep: 147 of 164 platform links exact on
   the shared JAZZ playlist.
2. **Hear a song and keep it in one tap.** ShazamKit recognition straight into
   a list that can be sent. iOS only. **Runs on a real iPhone (iOS 16.2) since
   11 Oct**: recognised, saved to Heard, answer shown in a card with the links.
3. **Bring your music in with its identifiers intact.** CSV with ISRC, round
   trip without loss; the import says whether the file carried ISRCs.
4. **Put it in the library you actually listen with.** Add to Apple Music via
   MusicKit. iOS only, and offered only to someone whose service is Apple Music
   (learned from the icons they open). **Built, never run on a subscriber.**

Anything not on this list is support, and it should be visible that it is.

---

## 1. Blockers for a first TestFlight build

### 1.1 What has met reality, and what has not

Signing works and the app runs on Dafa's iPhone SE (iOS 16.2) from Xcode.
Checked there, 11-13 Oct:
- recognition hears real songs (two of five missed before the 15 s,
  keep-listening fix; James Blake - I Keep Calling, one of the two, was found
  after it);
- a match lands in Heard with no second tap, shown in the Heard card with the
  links visible without scrolling;
- Spotify, Tidal and Deezer exact by ISRC; Bandcamp exact when the track is on
  the artist's own page (Bolly Beat opened its track page), a search otherwise.

Not yet checked on the device:
- "Add to Apple Music": needs someone with an Apple Music subscription;
- account deletion: email confirmation, and it completes;
- a shared track link opened by someone else, in a messenger.

Paste a link works again since 13 Oct (it called a proxy that answered 404
and 405): Spotify, Deezer and Tidal through music-night-worker's /link with
their ISRC, Apple Music read by the page, YouTube and SoundCloud by title only.
Short links (spotify.link, link.deezer.com, on.soundcloud.com) are handled but
were never tried with a real one.

### 1.2 Apple key 74LFLG28G5 - closed 24 Oct 2026

The `.p8` committed to the public repo (82cfbe1, 24 Aug) is revoked. Checked by
_HQ: a token signed with that file now gets HTTP 401 from Apple. It stays in the
git history, but it is dead, so no history rewrite is needed.

Its replacement is MusicKit key 3GZQ88225M ("Tunemail MusicKit Oct 2026"), bound
to 3T7QAQD48Q.media.app.tunemail. The `.p8` lives at ~/Keys/AuthKey_3GZQ88225M.p8,
outside every repo, with a copy in Dafa's Bitwarden.

**Renewal date: the developer token expires 2027-04-25.** It is the worker
secret APPLE_DEV_TOKEN; when it lapses, /resolve stops finding Apple links.
Renew with `tools/make-apple-token.mjs` and the same key, then Rotate + Deploy
the secret in Cloudflare.

### 1.3 Cloudflare: DEBUG_KEY - closed 24 Oct 2026

Deleted. Dafa's screenshot of music-night-worker's Production variables on
24 Oct shows no DEBUG_KEY; the secrets left are APPLE_DEV_TOKEN,
SPOTIFY_CLIENT_ID/SECRET, SUPABASE_KEY, TELEGRAM_CHAT_ID/TOKEN/WEBHOOK_SECRET and
TIDAL_CLIENT_ID/SECRET. The Spotify/Tidal diagnostic now answers nobody, which is
its safe resting state. The token renewal (1.2) has a reminder in Dafa's Google
Calendar for 5 Apr 2027.

### 1.4 Audit of 10 Dec 2026 and what Dafa decided

Read from code and documents; the app was not built or run on a device for it.

Decided (Dafa, 10 Dec, "в целом согласен", and in words on two points):
- **TestFlight first, in English, for 10-20 testers** (the private build of the "find a
  link that opens the wrong recording" check). The 13 languages come before the public
  App Store listing, not before TestFlight. TestFlight is not a store, so the root
  rule is read as covering the public listing.
- **PLAN stage 2 is done now**, not after TestFlight ("5 делать сейчас"), alongside the
  store gates below. Suggested order inside it, so that the gates come first: languages
  (the App Store gate), sender statistics (nothing can be measured without them), the
  song page, the Telegram bot, the embeddable player.
- **Supabase moves from Tokyo to a European region now**, while there is little data to
  carry (PLAN 4). Agreed in general, **not started**: it needs a new project in Dafa's
  dashboard, the migrations replayed, and the keys swapped in the page and the worker.
  Prepared 10 Dec: `docs/supabase-move.md` (order, by-hand list, cutover, rollback) and
  `tools/supabase-move.sh` (dump, restore, verify). The script is **untested against a
  real project**; its guard rails were run with stub tools. The Supabase CLI is not
  installed on this Mac. `privacy.html:108` names the old region and changes with the move.
- **No App Store Connect record exists yet** (Dafa, 10 Dec). Name check done the same
  day: iTunes search in the US and GB storefronts finds no app called Tunemail, and a
  web search finds no Tunemail app, Play listing or trademark. Not exhaustive: WIPO's
  Global Brand Database was not queried (it needs a browser, by hand), and tunemail.com
  belongs to someone else (for sale, `_HQ/STATE.md:119`). Then: create the record for
  `app.tunemail.mobile`.

Done in v100, in `test/` only (made with `tools/promote.mjs --make-test`; the root files
stay v99, so nothing reaches tunemail.app until the build is promoted after Dafa's phone
check, as for v99):
- the tap highlight is off on `html`, and the pressed state is drawn instead
  (`initPressFeedback`, Cinemail's block with this app's selectors), measured in the
  Browser pane: highlight transparent, scale 0.95 on press, cleared on release, no press
  state on a text field;
- "Made by dafaspace" in the home footer, linking to `https://dafaspace.com/about`;
- "Report this playlist" on the public page, a mailto carrying the share address
  (App Review guideline 1.2 wants a published way to report what others wrote; nothing
  here lets one person read another's content except by link, so there is no block-user
  case - that is a reading of the guideline, not checked with Apple);
- the iOS bundle synced to v100 (it was v95).

Still open from the audit:
- on a device: account deletion, "Add to Apple Music" with a subscriber, a shared link
  opened by someone else in a messenger (1.1);
- 13 languages (PLAN stage 2, item 5); the benchmark result (PLAN stage 1, item 1; the
  1 Dec date passed, only the sample and arm L's input exist in `docs/bench/`);
- Cloudflare Web Analytics token (PLAN stage 1, item 3);
- `PrivacyInfo.xcprivacy`: none in the project, and no Swift file of the app calls a
  required-reason API (grep of `mobile/ios/App/App/*.swift`), so the SDKs' own manifests
  should cover it. Confirm with Xcode's Privacy Report when the archive is made;
- the browsers without `text-box` fallback (`_capNudge`) and the icon map stay in the
  family-look block of PLAN stage 2, item 7. Not a store gate.

### 1.5 AudD token in the public history - open, Dafa's (found by _HQ, 10 Dec 2026)

Commit 6f26687 (20 Apr 2026, `index.html`) holds `const AUDD_TOKEN = '...'`, a
32-character AudD API token, in the public repo's history (checked here 10 Dec; the value
is not repeated in this file). Cinemail's public history has the same name (cbae587).
Harmless in use today: `AUDD_ENABLED = false`, and music-night-worker has no AUDD_TOKEN
secret (its list of 24 Oct in 1.3), so `/recognize` answers "Recognition is not
configured". The token itself still works for whoever reads the history, on Dafa's AudD
account.

To do (Dafa): regenerate or delete the token at dashboard.audd.io. If AudD recognition
ever returns, the new token goes only into the worker as a secret, never into the page.
Like 1.2, no history rewrite is needed once the token is dead. The repo is also queued to
go private after the move off GitHub Pages (Dafa's decision 281, 10 Dec, via _HQ), which
hides the history but does not kill the token.

---

## 2. Before the App Store listing, after TestFlight works

The checklist from the portfolio's "Ship it, and do not regret it":

- **Every function on the list above works on real material, checked by
  somebody who is not the author.**
- **A private build to 10-20 people with one instruction: find a link that
  opens the wrong recording.** The whole claim of function 1 is exactness, so
  a wrong link is a refutation rather than a bug, and this is where to find
  them cheaply.
- **Guideline 4.2** (more than a repackaged website): ShazamKit and MusicKit
  are the native behaviour that answers it. This is another reason 1.2 matters
  - without them working, the app is exactly the shape 4.2 names.
- **Guideline 2.3**: the listing describes only what the build does.
- **Privacy**: the policy now covers the microphone (added 15 Sep). App Store
  Connect's privacy labels must match it: account email, playlists, optional
  feedback screenshots, no tracking.

---

## 3. Decided, so not open

- **Recognition is ShazamKit on iOS.** AudD stays switched off
  (`AUDD_ENABLED = false`), worker route and token untouched, so it can return
  in one word. The ~130 lines behind the flag stay until Android is decided.
- **Spotify import is a tool, not a feature.** Development mode serves five
  authorised users and lifting it needs a company with 250,000 monthly users.
  The store builds offer a CSV instead. Catalogue lookups by ISRC use client
  credentials and are NOT subject to that cap - that is how Spotify links are
  exact.
- **Mail** goes through Resend on `mail.tunemail.app`; DKIM, SPF and DMARC pass.

---

## 4. Open, but not blocking a first build

- **Android recognition.** Apple ships a ShazamKit SDK for Android, downloaded
  by hand behind an Apple login and expected to need a developer token minted
  server-side. Unverified. There is also no Java on this machine, so no Android
  build can be made here at all yet.
- **The Spotify app's owner account must keep Premium** (found by Cinemail with
  Dafa, 1 Dec 2026; the cost line is in `_HQ/COSTS.md`). Spotify's February 2026
  rule keeps a development-mode app working only while its owner has Premium. If
  that rule also stops the client-credentials calls (not verified), two things
  go, not one:
  - exact Spotify links by ISRC fall back to a search;
  - a pasted Spotify link loses its ISRC (`/link` reads it from
    `/v1/tracks/{id}`), and that is the most common way in.

  Apple Music, Deezer and Tidal are separate and stay.

  **Settled 3 Dec 2026, no move needed** (Dafa, in the Cinemail session; this
  replaces the 1 Dec plan to recreate the app on his old account). The student
  plan ended and switched itself to regular Premium, and the account's login
  moved from the student address to his developer mailbox. The app and its keys
  are unchanged. Checked live the same day: `/spotify?isrc=BRFGL2000026` found
  the track, and `/link` on that Spotify URL read its ISRC back. Cinemail's
  Spotify app will live on the same account. What remains is the bill: Premium
  must stay paid.
- **YouTube links are searches.** No credential, and the free quota (10,000
  units a day, 100 per search) is about a hundred tracks a day for the whole
  app. Left as a search on purpose.

---

## 5. Deferred by choice

- **Eight languages**, the way Cinemail does them. Its four traps are written
  down there; the load-bearing one is that `t()` returns the key when a
  translation is missing.
- **The icon map.** Cinemail paints 27 icons through `const ICONS`; Tunemail has
  inline `<svg>`. The family rule means adopting the map, in whole blocks.

---

## Closed since 13 Sep, so the history is not lost

Fixed, each verified by behaviour rather than by reading: spent auth links now
explain themselves; duplicate sign-up no longer promises a letter or writes an
orphan profile; password reset has a timeout and no longer reports success as
failure; a recovery link no longer opens the app on reload; stored XSS through
`public_slug` (client fix plus a database constraint); the shipping app could
not reach the worker at all (CORS); sign-out left the Spotify token on disk;
lookup failures were written to the shared cache as "does not exist"; exact
links were resolved and then discarded; account deletion was blocked by a
foreign key; the Telegram webhook could fail silently; the service worker lost
the whole offline cache to a CDN hiccup and reloaded the page mid-typing.
