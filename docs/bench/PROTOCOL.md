# Tunemail accuracy benchmark - protocol

Written and committed on 1 Dec 2026, **before the sample was drawn and before any contestant
was asked anything**. The sample, the draw log and every raw answer are committed next to this
file, so anyone can check that nothing was picked by hand and can repeat the run.

Decided by Dafa on 1 Dec 2026 (version A of the depth check). Plan of record: `PLAN.md`,
stage 1, item 1.

## 1. The question

When Tunemail presents a link as the exact recording, how often is it a different recording?
And does it get there as often as song.link does, or does it look accurate only by declining?

So two numbers, always side by side:
- **precision**: of the links a contestant presents as exact, the share that are the sampled
  recording;
- **coverage**: of the links that could exist, the share a contestant presents as exact.

## 2. The sample: 100 MusicBrainz recordings in 7 groups

Seed: **20261201**, PRNG mulberry32. Sampler: `tools/bench/sample.mjs`. MusicBrainz web
service, at most one request a second, User-Agent `Tunemail-bench/1.0 (hello@dafaspace.com)`.

| group | n | source query (MusicBrainz search unless said) | counted on 1 Dec |
|---|---|---|---|
| remaster | 20 | `comment:remaster* AND isrc:*` (MusicBrainz keeps a remaster as its own recording only when it says so in the disambiguation) | 2,320 |
| live | 15 | `secondarytype:live AND status:official AND isrc:*` | 304,910 |
| cover | 15 | `tag:cover AND isrc:*` | 651 |
| classical | 15 | `tag:classical AND isrc:*` | 85,256 |
| explicit/clean | 10 | 5 from `comment:explicit AND isrc:*`, 5 from `comment:clean AND isrc:*` | 24,839 and 19,241 |
| Bandcamp | 10 | URL search `url:*bandcamp.com/track/*`, the recording it is linked to, with **no** ISRC in MusicBrainz | 304,932 URLs |
| control | 15 | ListenBrainz site-wide top 1,000 recordings, all time | 1,000 |

Every recording search also carries `AND NOT video:true` and excludes release groups of type
spoken word, interview, audiobook and audio drama; the inclusion check below repeats that on the
full recording, for every group.

**Bandcamp URLs** are linked in MusicBrainz mostly to a release, not to a recording. A URL counts
when it is linked to a recording, or to a release with exactly one track (that track's
recording). Otherwise it is excluded and logged.

**Why slicing.** MusicBrainz search returns at most the first 500 results of any query, ranked
by relevance, so a random offset into a big group is not a random recording. Recording IDs are
random UUIDs, so the sampler adds a random ID prefix (`rid:3f4*`) that cuts the group into
16^L slices small enough to list, picks a slice at random, then an index in [0, M). If the index
is past the end of that slice it draws again. This rejection step keeps every recording in the
group equally likely; M is set from the group's count before the first draw and logged. A slice
larger than M is logged and redrawn, never truncated.

**Inclusion,** checked on the full recording (`/ws/2/recording/{id}?inc=isrcs+artist-credits+releases`):
- a length is known;
- at least one ISRC (Bandcamp group: none);
- not a video, and not on any release group of the four spoken types above;
- the artist credit is not Various Artists, and the recording is not already in the sample.

Every draw is logged with its slice, index and outcome, kept or excluded with the reason
(`draws.log`). Order of groups is the table's order. MusicBrainz's index changes, so the same
seed will not give the same list next month: the committed list is the sample, and the log shows
how it was reached.

## 3. Inputs and contestants

**Arm L, a link.** The Spotify track for the recording, found through the worker's
`/spotify?isrc=` with the recording's ISRCs in order. A recording with no Spotify track is not in
arm L, and the count is reported. The Bandcamp group is not in arm L.

**Arm N, a name.** Artist credit, title and MusicBrainz length, with no ISRC: the path that once
put 5 wrong recordings into 35 (commit d3f9ee7). Tunemail only; nobody else takes a name.

| contestant | arm | how it is run |
|---|---|---|
| Tunemail | L and N | the app's own code (paste a link; enrich a track by name), on the committed client and the deployed worker, both hashes recorded |
| song.link | L | its public page for the Spotify link, **only if its terms allow it**; otherwise by hand. On 1 Dec its terms link led to a Google Drive file that answered 404, so this is open (section 7) |
| Apple's playlist transfer | L, Apple Music only | one Spotify playlist of the arm-L tracks, transferred once by Dafa in Apple Music |

All contestants run on the same day: catalogues change.

## 4. What counts as the same recording

The sampled MusicBrainz recording (MBID) is the reference, with all of its ISRCs.

- **remaster:** that remaster. The original release's recording is wrong.
- **live:** that performance. A studio take or another concert is wrong.
- **cover:** that cover. The original is wrong, and so is another cover.
- **classical:** that performance: the same performers and the same take. Another performance of
  the same work is wrong.
- **explicit/clean:** that version. The other one is wrong.
- **control, and every group not named above:** that recording. Because MusicBrainz merges a
  remaster into the original unless told otherwise, a link to a remastered release of the same
  MBID counts as correct here.
- **Bandcamp:** the Bandcamp track. Any link elsewhere presented as exact is checked by listening.

## 5. Grading

Scored platforms: Spotify (arm N), Apple Music, Deezer, Tidal, and Bandcamp wherever a contestant
presents it as exact. Other platforms are listed, not scored.

1. **Automatic.** The linked track's ISRC is read from the platform (worker `/link` for Spotify,
   Deezer and Tidal; for Apple Music, the song ID is looked for among Apple's songs for the
   recording's ISRCs through `/resolve`). In the recording's ISRC set: **correct**.
2. **Disputed,** everything else. The link's ISRC is looked up in MusicBrainz. Mapped to another
   recording and more than 2 s apart in length: **wrong**. Otherwise blind listening.
3. **Blind listening,** by Dafa: a local page plays the reference and the candidate with no
   contestant names, in random order. His verdict is final and written next to the link.

A link marked as a search, or no link, is not graded for precision; it counts against coverage.

## 6. Pass and fail

Reported per contestant and per group:
- precision with its 95% Clopper-Pearson interval;
- coverage;
- Tunemail against song.link on the same links, paired, with McNemar's test on the discordant
  pairs.

**Pass**, all four:
- the upper bound of Tunemail's error rate is at most 2% (2 wrong of about 400 gives 1.8%);
- no wrong link in the control group;
- coverage not below song.link's on the same tracks;
- not worse than song.link in the paired comparison.

What a pass means: 0 wrong in the control group's ~60 links bounds its error at about 6% and is a
sanity check, not a measurement.

**Fail:** any wrong control link, an upper bound above 2%, or "better than song.link" that comes
only from declining. Then fix, and run again on a **new seed** declared the same way. If Tunemail
is worse than song.link, the app stops promising accuracy.

## 7. Open before the run

1. **song.link's terms.** Read them, or get written permission from support@odesli.co, before any
   automated read. Without either, its answers are taken by hand.
2. **The v99 worker deployed.** Arm N needs it: v99 stops guessing an ISRC without a duration.
   The run records the deployed worker's hash.
3. **This protocol is public before the run.** It is pushed with v99, so its public timestamp
   comes before the first answer.

## 8. Published

This file, `sample.csv`, `draws.log`, the raw answers of every contestant as fetched, with time,
the grading sheet, and the listening verdicts.

## 9. Amendments after the protocol was committed

Each change is dated, with its reason; nothing above is edited in place.

1. **1 Dec 2026, song.link by hand** (Dafa, answer "1 Б"). Its terms could not be read (the
   terms link answers 404), so its answers are taken by hand, not by a program: on the run day
   Dafa opens song.link for each arm-L Spotify link and copies the links it shows into a local
   form, which stores them with the time. Closes 7.1.
2. **1 Dec 2026, sampler waits out busy answers.** Run 1 stopped after four draws when
   MusicBrainz answered "busy" eight times in a row. The retry loop was lengthened and the log
   made append-only (commit 6e27700); run 2 starts from the same seed, so its draws repeat run 1's
   exactly. Both runs are in `draws.log`.
3. **3 Dec 2026, arm L's input is checked before use.** The worker's `/spotify` takes Spotify
   search's first answer for `isrc:X` without reading its ISRC back, so every arm-L link was read
   again through `/link` (`tools/bench/arm-l-check.mjs`). Of the 90 recordings outside the
   Bandcamp group, 75 have a Spotify track and all 75 carry one of the recording's ISRCs; 15 have
   none and are not in arm L (`arm-l.csv`, raw answers in `raw/arm-l-input.jsonl` and
   `raw/arm-l-check.jsonl`).
4. **3 Dec 2026, how Tunemail is run.** The app's page is served from this repo on
   `http://localhost:3000`, an origin the worker allows, and `tools/bench/run-tunemail.js` is
   added to it, so the run calls the app's own functions and posts each answer to the local bench
   server. The served `index.html` must be byte-identical to tunemail.app's (sha256 checked at the
   start of the run and recorded). Nobody is signed in, so nothing is written to the shared link
   cache. Arm L is what the Paste a link button runs (`readPastedLink`, `fillExactLinks`); arm N is
   what a track with a name and a length gets (`enrichTrack`, `mergeExactLinks`). In arm N the
   page remembers Bandcamp as the person's service, because the app asks Bandcamp only for someone
   who uses it, and without that the Bandcamp group would measure nothing. A recording whose
   requests met a throttle or an outage is run again after a pause; every attempt's requests are
   kept.
