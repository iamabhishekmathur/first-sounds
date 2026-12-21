# First Sounds

A tablet web app for a parent and a 3-year-old to learn the sounds of English before reading.
The parent records every sound in their own voice; the games play those recordings. Three stages:
Hear it (sounds in picture words), See it (the letters) and, once the child is ready to blend, Read it
(stretching sounds into words, with the parent's recordings of each word).

Plain static site: HTML, CSS and ES modules, with no framework, build step or service worker. All
paths are relative, so it works from any sub-path. Optional sync (below) adds two small Vercel
functions under `api/` that store recordings and progress in a private Vercel Blob store.

## Run locally

```sh
node tests/server.mjs 8080     # then open http://127.0.0.1:8080/
```

Any static server works. Recording needs a secure origin (https:// or localhost).
To use it on an iPad, host the folder on an HTTPS origin, open it in Safari and use
Share > Add to Home Screen.

## Sync with a family code

Each device keeps everything in IndexedDB, so the app loads instantly and works offline. Once the
parent enters the family code (parent area, or the welcome screen of a new device: "Sync with your
family code"), the server becomes the source of truth and IndexedDB is the local cache.

- **When:** the state is fetched on start, on return to the foreground, when the browser comes
  back online and when the parent area opens (at most once a minute there). A new recording is
  uploaded as soon as it is saved. Progress, sessions and settings are **not** pushed per round
  (see "Write budget" below): only at the end of each lesson block and of the lesson, when the
  page is hidden or unloads (a `fetch` with `keepalive`), when the parent area opens, when the
  parent leaves it (settings changed there), and otherwise at most once every 5 minutes as a
  safety net (not while a lesson is played: its blocks push about every 5 minutes). A push sends
  only what the server has not seen (`deltaDoc`), so it is small. On failure it retries with a
  backoff (5 s doubling to 5 minutes). Every recording newer on the device than on the server is
  queued: one failed upload does not stop the others, and requests give up after 30 s so a
  stalled connection cannot block later syncs.
- **Merge rules** (`js/syncdoc.js`, used by both the app and the server): every round has a stable
  id (old rounds get a deterministic one), and progress is the union of rounds by id, oldest first,
  with at most 400 raw rounds per item (the daily roll-up keeps the last 30 per sound per stage and
  12 per word, and folds older ones into aggregates: see "Daily aggregates" below).
  Readiness results are a union by id. Sessions are a union by id too; a session grows while it is
  played, so of two versions of one session the one with more rounds wins (the last 500 are kept). Settings and each
  recording are last-writer-wins by timestamp. "Reset progress" is a timestamp: every device drops
  only the rounds, readiness results and sessions from before it. The first device to enter the code uploads everything, and
  later devices merge in the same way, so nothing is lost.
- **Status** shows at the top of the parent pages only (synced / syncing / offline / server problem
  / code not accepted). The child screens never show sync state or wait for the network.
- **Backups** still work. The code is never in a backup. Importing a backup on a syncing device
  replaces local data, then merges it with the server, which never removes anything there.
- Deleting a recording through the API does not reach devices that still have it: they upload it
  again on their next sync. The app itself has no delete button.

### Server

`api/state.js` and `api/recording.js` (Node runtime, `@vercel/blob`). The request handling is in
`api/_lib/core.js`. Every request needs the header `x-family-code`; without it, or with a wrong
code, the answer is an empty 401. The code is compared in constant time, ignoring case, spaces and
dashes.

| Route | Purpose |
| --- | --- |
| `GET /api/state` | The family's doc: settings, progress, readiness, recording metadata |
| `PUT /api/state` | Store a device's state, merged into the doc (checked and limited to known sound ids, 1 MB max). Answers with what it stored. Documents from before sessions or reading existed (no `sessions`, no `progress.s3`, no `blendOverride`, rounds without `ses`/`wrong`) and documents from before lessons (settings with `roundsPerSession`, rounds without answer times, sessions without blocks, no aggregates) are accepted as they are. A push normally holds only what is new (`deltaDoc`) |
| `GET/PUT/DELETE /api/recording?id=<sound id or word id>[&v=<version>]` | One recording (audio only, 2 MB max; an older upload never replaces a newer one). Word ids are `w:<word>` for the words of `data/reading.json`. `v` is the `version` that `GET /api/state` gives |
| `DELETE /api/state` with `x-confirm: erase-everything` | Delete all recordings and state (not used by the app) |

Storage: a **private** Vercel Blob store (`first-sounds-blob`). Blobs can only be read with the
store token, so audio reaches the app only through `/api/recording` after the code check. The
layout is append-only: no request overwrites or conditionally writes a blob, so concurrent requests
cannot conflict and nothing is ever read stale.

- `recordings/<sound>/<updatedAt>-<durationMs>-<t|u>-<rand>.<ext>`: one blob per uploaded version.
  A word recording is stored under `recordings/w.<word>/` (the id `w:mat` without a colon in the
  path; sound ids never start with `w.`), one blob per recorded word, exactly like sounds.
  The newest wins, and superseded versions are deleted by the next `GET /api/state`.
- `state/push/<time>-<rand>.json`: one blob per `PUT /api/state`. `state/snap/<time>-<rand>.json`:
  a compaction. The state is the merge of all of them (the same merge rules as the app). Above 20
  blobs, a request writes a snapshot of everything it read, then deletes exactly those blobs.
- The earlier layout (`state/family.json` and `recordings/<sound>/<updatedAt>-<hex>`) is migrated by
  the first request that sees it: copied into the new layout, then the copied originals deleted.

Sessions, wrong taps, answer times, reading rounds, aggregates and the ready-to-blend switch add
no Blob operations: they travel inside the same state push (`PUT /api/state`) as the rounds they
belong to. Only a newly recorded word adds a put (its recording), like a sound.

### Write budget

The Hobby (free) plan includes 2,000 Blob "advanced" operations (puts and lists) a month, and the
store stops working for 30 days beyond that. Each `PUT /api/state` is one put, only
`GET /api/state` lists (and, above 20 state blobs, writes one compaction snapshot), recordings are
read by name (cached reads are free) and deletes are free.

- **One 30-minute lesson** (6 blocks): one push per block, the last at the end of the lesson, and
  no list at all, because pushes reuse the last fetched doc (the server merges every push). The
  browser test `write budget` plays a whole 30-minute lesson against the fake API with lesson time
  accelerated and measures **6 puts and 0 lists** (asserting at most 10 and 3).
- **Expected month, one 30-minute lesson a day on the TV:** about 6 puts for the lesson, 1 list
  (and sometimes 1 put) when the app starts or comes back to the foreground, a compaction put
  every third day or so, and a list when the parent opens the parent area: about **9 a day, so
  roughly 250 to 350 a month**, including a daily look at the Tracker on the iPad. Recordings add
  one put each, once (about 43 sounds and up to 235 words in all, plus re-recordings).
- **Hard daily caps per device** (`js/budget.js`, counted in `localStorage` by local date): at most
  **12 state pushes**, **10 state fetches** and **60 recording uploads** a day. Over a cap, changes
  stay on the device and go out with the first push of the next day (a recording shows "saved on
  this device; will upload tomorrow" in the studio, and the sync status says the limit is
  reached). The parent's **Sync now** may go past the caps at most **3 times a day**. The sync card
  shows "Server saves today: N of 12".
- **Worst case with 2 devices at these caps:** per device per day 12 pushes + 10 fetches + 3 "Sync
  now" (a fetch and a push each, so 6) + 60 recordings = 88, plus at most about 2 compaction puts
  for the family: **about 178 a day, 5,500 a month**. Without recordings it is 2 x 28 + 2 = 58 a
  day, **about 1,800 a month**, just under the 2,000. So the state caps alone keep the family on
  the free plan; the recording cap does not if it is reached every day (60 a day on 2 devices is
  3,720 a month), which only happens while recording sound after sound: in practice the whole
  studio is about 280 uploads once. A lower recording cap (for example 20) would make the worst
  case about 3,000 a month, still over: lowering it further would slow down a first recording
  session, so the 60 stands as asked.

Every Blob call has a 6 s timeout and at most one retry, and a request answers 503 after 9 s, so a
slow store makes devices retry instead of waiting.

Project environment variables (no values here):

- `BLOB_READ_WRITE_TOKEN`: set by Vercel when the Blob store is connected to the project.
- `FAMILY_CODE`: the family code (sensitive type; production and preview). To change it, replace
  the variable and redeploy. Every device then shows "code not accepted" until the new code is
  entered.
- `DATA_PREFIX` (preview only, such as `test-abc/`): puts every blob of that deployment under its
  own prefix, for testing a preview without touching the family's data. Production has none.

### Deploy

The project is `first-sounds` on Vercel, with framework "Other" and no build command. Vercel
installs `package.json` dependencies and turns `api/*.js` into functions (`vercel.json` sets their
duration and includes `data/sounds.json` and `data/reading.json`; the functions accept the word ids
of the reading file deployed with them, so redeploy after adding words). Upload `index.html`, `manifest.webmanifest`, `icons/`,
`css/`, `js/`, `data/`, `api/`, `package.json`, `package-lock.json` and `vercel.json` (not `tests/`
or `screenshots/`) as a production deployment, either with `vercel deploy --prod` or with
`POST https://api.vercel.com/v13/deployments` (files inline, `target: "production"`).

`scripts/deploy.sh` does all of that from the committed code (`git archive HEAD`), and also serves
the TV app as `/tv.apk` from `tv-app/dist/first-sounds-tv.apk`:

```sh
VERCEL_TOKEN=... scripts/deploy.sh             # preview (test storage via DATA_PREFIX)
VERCEL_TOKEN=... scripts/deploy.sh production  # production
```

Commit first: uncommitted changes are not deployed. The GitHub repo is connected to the Vercel
project, so pushing to `main` deploys production on its own; `vercel.json` rewrites `/tv.apk` to
`tv-app/dist/first-sounds-tv.apk`, so the TV download link works with either route.

Locally, `node tests/server.mjs` also serves a fake of the API (an in-memory store, using the same
`api/_lib/core.js`). It accepts the code in `$FAMILY_CODE`, or `local-test-code-11` by default.

## TV mode (Android TV / Google TV)

The child's games also run on a television, played with the remote (D-pad, OK, Back). An Android TV
app (a WebView wrapper, built separately) loads `https://first-sounds-two.vercel.app/?tv=1`.

- **On** when the URL has `?tv=1` (remembered in `localStorage` on that device, so reloads inside the
  wrapper stay in TV mode; `?tv=0` forgets it) or when the wrapper's bridge `window.FirstSoundsTV`
  exists. The page then has `class="tv"` on `<html>`, and `js/tv.js` handles the keys.
- **No microphone on the TV.** The parent records on the iPad or laptop; the TV gets the recordings
  through sync. A TV's first run goes straight to "Enter your family code to load your recordings"
  (never the recording welcome). Until group 1 has arrived, the child home screen shows a calm note
  for the parent instead of the games. The recording studio and backup export/import are not on the
  TV; the TV parent menu has code entry and sync status, Learning path, Tracker (read-only, scrolls with the
  remote), Progress, Settings, and a note that recording is done on the iPad or laptop.
- **Remote:** arrows move focus between the big choices, the replay button and the gear; focus
  stops at the edges and never lands on a hidden or disabled control. OK (Enter, NumpadEnter or
  space) presses. Each round starts with focus on the first choice. Down from a picture reaches its
  speaker badge, Up goes back. The readiness check's "slide a finger" step is "press OK". The focus
  ring is thick and dark, with a small scale-up (no scale under `prefers-reduced-motion`). On parent
  pages Up/Down also scroll when nothing to focus is near. In a text field Left/Right move the caret
  and leave the field at its ends; OK on the empty code box is left to the TV's on-screen keyboard.
- **Parent gate:** hold OK on the gear for 3 seconds (keydown with no keyup; a remote's repeated
  keydowns are ignored). A mouse or touch hold also works (3 s on the TV, 2 s elsewhere).
- **Stop (grown-up control):** on every lesson screen (rounds, wiggle breaks, readiness, Read it) a
  small grey "Stop" button sits top right, next to the progress bar. Up from the top row of the game
  reaches it (thick focus ring); Left, Right and Down inside the game never land on it or on the
  gear, and focus never starts there. Left/Right along the top bar move between the gear and Stop.
  OK opens the Stop dialog.
- **Back:** in the parent area, up a level (Tracker/Progress/Settings → parent menu → child home);
  in the Stop dialog, closes it and keeps playing; during a game (rounds, readiness), nothing; on "all done", back to the child home; on the child
  home screen, not handled, so Android exits. In a browser in TV mode, `Escape` and `Backspace` (not
  while typing in a field) do the same.
- **Sound:** a key press unlocks audio like a tap does (the AudioContext is resumed on keydown).
- **Layout:** for 1920×1080 and 1280×720 viewports seen from about 3 m: sizes in `vh` so both look
  the same, 5% overscan-safe margins, no scrolling on child screens, no hover-only states, a larger
  parent prompt line. Parent pages scroll inside the safe area, zoomed for the distance.
- **Outside TV mode nothing changes** on the iPad: no TV layout, menu, gate timing or Back handling.
  Only the arrow keys move focus on the child screens (useful on a laptop, harmless on a tablet).

### Bridge contract (wrapper ⇄ page)

| Name | Direction | Contract |
| --- | --- | --- |
| `window.FirstSoundsTV` | wrapper → page | Any object (for example an `addJavascriptInterface` object), present before the page's scripts run. Its presence turns TV mode on. |
| `FirstSoundsTV.speak(text)` | wrapper → page, optional | Called with one whole word (a string) when word speech is on, in place of the Web Speech API (Android WebView has no `speechSynthesis`). Its return value is ignored and anything it throws is caught. Without it the page uses `speechSynthesis` if present, and otherwise skips speech silently. Isolated sounds are always the parent's recordings, never speech. |
| `window.FirstSoundsTV_onBack()` | page → wrapper | Defined by the page in TV mode. The wrapper calls it when Back is pressed (for example `evaluateJavascript("FirstSoundsTV_onBack()", cb)`). Returns `true` when the page handled Back, `false` to let Android handle it (exit). Returns `false` while the app is still loading or showed a data error. If it is not defined yet (page not loaded), the wrapper should treat that as `false`. |

## Reading ("Read it", stage 3)

Blending sounds into words, with the parent's own stretched recordings ("mmmaaat", never
"m… a… t").

- **Data:** `data/reading.json` = `{ version: 1, words: [{ word, graphemes[], phonemes[], level, emoji? }] }`
  (graphemes and phonemes one to one, each phoneme a sound id of `sounds.json`; levels 1 VC/CVC
  starting with a continuous sound, 2 CVC starting with a stop, 3 consonant blends, 4 digraphs or
  unit sounds). `js/reading.js` validates it next to `sounds.json`. A file-level problem (missing,
  not JSON, wrong version, no usable word) turns stage 3 off with a note for the parent; everything
  else works as before. A single bad word (not lowercase a-z, graphemes not spelling the word or not
  aligned, unknown sound, bad level or emoji, duplicate) is left out with a warning. Warnings also
  flag a letter that is not one of its sound's letters, a letter See it shows differently ("k" when
  See it shows "c"), and a level that does not match the sounds (warnings only).
- **Available word:** every sound of it solid in See it, and recorded by the parent.
- **Unlock:** the readiness check passed on 3 separate days, or the parent's switch "Your child is
  ready to blend" (Settings, with a confirmation that explains the check), and at least one
  available word.
- **Studio, Words tab:** the next 5 words to record (sounds all solid in See it, level then file
  order), or all words by level with what each still waits for. Each word shows large with
  "Say it stretched, with no pauses: mmmaaat" (continuous sounds tripled, a longer letter group gets
  its last letter twice more: "shhh"; stops as they are). Same recorder (auto stop after 7 s), trim,
  storage and sync as sounds. Not on the TV.
- **The round:** one tile per grapheme over a road with a dot under each. Sliding from the left end
  to the right (or tapping the go arrow, or OK on the TV) plays the stretched recording while the
  tiles light up in turn: the recording's length is split by weight (continuous 1.0, stop 0.4).
  Starting in the middle, a tap in the middle, or sliding backwards does nothing. Then "say it fast"
  (the rabbit) closes the tiles up and says the word at normal speed (speech, or
  `FirstSoundsTV.speak`). Then, for a word with a picture and another picture word available, a
  two-picture check (the other picture is from the same level with a different first sound when
  possible). Wrong and right work as in the other stages (see "Listening first" below: the
  pictures wait while the stretched word plays, a wrong pick plays it again with a cool-down and
  the pictures change places, nothing is ever shown as the answer, only a first pick is
  celebrated, and the first tap counts). Words without a picture, or with no possible other
  picture, end after the fast version and are stored as "practised" (`p: 1`), which never counts for
  mastery. With no speech at all (or word speech turned off), a word with a picture check goes
  straight to the check (showing its picture first would give the answer away); one without shows
  its picture.
- **TV:** focus starts on the road; OK plays the blend, focus moves to "say it fast", then to the
  pictures. Back does nothing during the round.
- **Mastery and scheduling:** per word, the sound rule on picture-check rounds (with the reading
  quick-answer threshold). Once unlocked and with at least 2 words ready, lessons have Read it
  blocks (and reading turns in mixed blocks), with about 1 new word per 5 lesson minutes, mostly
  learning words with about a quarter review; when only new words are left and the lesson's share
  is used, a sound round is played instead.
- **Stored:** `progress.s3` keyed by word id `w:<word>` (the last 12 rounds per word raw, older ones in the daily aggregates), in sessions
  (`stages` may include 3, `practised` counts practised rounds) with wrong taps (`{ w: word }`).
  The parent's switch is `blendOverride: { on, at }` (kv key `blend`, last change wins; a progress
  reset keeps it). The server keeps reading rounds for any well-formed word id (at most 1000 words),
  so editing the word list never drops a child's rounds; it accepts recordings only for the words in
  `data/reading.json`.

## Learning path (parent area)

Parent area > Learning path (also on the TV, read-only) shows the whole journey as a vertical path:
Hear the sounds, Know the letters, Ready to blend (days out of 3, or "turned on by you"), Blend first
words (level 1), Blend harder words (one bar per level 2 to 4) and Read sentences ("coming later").
Each has a status, a bar with numbers and one sentence on what moves it forward; the top says where
the child is and the single next step. Word bars count words with a picture (only those can become
solid); practised words without a picture are noted under the bar. A compact version is at the top
of the Tracker. The figures are pure functions in `js/course.js` (unit tested), rendered by
`js/course-view.js`.

## The Tracker (parent area)

Parent area > Tracker shows how practice is going. Every figure comes from pure functions in
`js/tracker.js` (unit tested); `js/tracker-view.js` only renders them, with small inline SVG charts
(text labels, hover titles, and a "show the numbers" table, so nothing is colour-only).

- **Answer speed (first, because it is the main signal):** when an adult holds the remote and only
  presses the right answer, accuracy is nearly always 100%, so the screen says so and leads with
  answer times: the typical (median) answer time per stage over the last 7 days against the 7
  before, a chart of the daily median per stage for 30 days ("lower is better"), and "answer time
  through the lesson": the median per 5-minute block of the lessons of the last 14 days (answers
  slowing towards the end suggest attention drops). Every answer time counts **right first tries
  only**: not a round with a wrong tap or a quick guess, not a helped or interrupted one (the chart
  caption says so), so guessing can never make speed look better. Older aggregate buckets that
  mixed in every right answer are used only when they had no wrong taps and nothing helped, and
  lessons from before this rule (no `ft`) use their raw rounds, not their block histograms.
- **Answer time per sound and word:** the median of the last 6 usable rounds, its trend against the
  6 before (15% either way), replays per round and the share marked "helped". Slowest first.
- **Guessing (at the top when it matters):** when more than 30% of the last 7 days' rounds (at least
  10) had a quick guess, a short sentence opens the Tracker: how many, that tapping fast no longer
  wins, and to have your child say the sound out loud first.
- **Summary:** days practised in the last 7 and 30 days, lessons and minutes, right-first-time in the
  last 7 days against the 7 before and against chance, quick guesses in the last 7 days, sounds solid per stage (out of the game targets), readiness
  check, and lessons stopped early in the last 14 days (abandoned or "tired", out of the lessons
  that count: "interrupted" ones do not).
- **Over time** (30 days): rounds per day, right-first-time per day **against chance** (a dashed
  line over a light band: 50% for each 2-choice round and 33% for each 3-choice round, averaged
  over the rounds actually played that day, with "At chance means tapping without listening"),
  quick guesses per day (the share of rounds with one, with a 30% line), solid sounds per stage.
  The table adds chance and quick guesses per day.
- **Recent lessons:** date, time, minutes played of planned, completion (a small bar, the
  percentage and how it ended), its blocks, rounds, right first time, quick guesses.
- **Sounds:** one row per sound with group, mode, status and last-6 score per stage, days practised,
  last practised and a trend (the last 8 rounds of the stage being worked on; up/down compares the
  last 4 with the 4 before). Ordered "needs attention first" (learning sounds with the lowest recent
  score first), or by group, recency or days.
- **Mix-ups:** target sound, then the sound tapped instead (in an "anywhere" round, the picture),
  with counts.
- **Recordings:** sounds still to record (game targets first) and recordings not trimmed.

What is recorded for it (from this version on; older data simply has none and still counts):

- `kv.sessions`: `[{ id, d, start, end, stages: [1|2|3], rounds, correct, minutes, actual, frac, ended, reason?, blocks: [{ i, stage, start, end, rounds, h }] }]`,
  one per lesson, saved from its first round on and updated after every round (the lesson fields
  since lessons; older sessions have none).
- Each round gains `rt`, and when any, `replays`, `moves`, `helped`, `interrupted` (since answer
  times; older rounds have none and count by the old rule).
- Each round gains `ses` (its session id) and, if any, `wrong: [{ w: word } | { g: grapheme }, s?]`
  where `s` is the sound the tapped picture or letter stands for in that round.
- Since "Listening first": every round with choices has `nc` (how many), and when any `guesses`
  (quick-guess taps), `lf` (a listen-first pause came first) and `again` (an item coming back).
  A lesson has `gk` (rounds with choices), `guessed` (of them, rounds with a quick guess), `pauses`
  and `ft: 1` (its block histograms are first tries only). A readiness result may have `guess: 1`.
  Rounds from before have none of these: for them the Tracker estimates guessing (a wrong tap,
  with taps on average under 2 s apart; marked "est.") and the choices (2, or 3 once the sound
  had 6 earlier rounds, or more than one different wrong tap; Read it 2).

Per-day figures use a session's own totals for its rounds, plus every round with no known session
(rounds played before sessions existed), so nothing is counted twice. Solid-over-time is worked out
from each sound's kept history; when a history has been cut to 30 rounds, earlier days use the
status of its oldest kept rounds. A brand-new install shows an explanation instead of empty figures.

## Tests

```sh
/opt/node22/bin/node --test "tests/**/*.test.mjs"
```

- `tests/unit/`: the schema validator, the mastery and scheduling rules (`js/logic.js`), the
  pure audio helpers (silence trimming, WAV encoding, mime type detection), the sync merge rules
  (`syncdoc.test.mjs`) and the API handling (`api.test.mjs`: code check, size and id limits,
  concurrent writes, last-writer-wins recordings).
  `blobstore.test.mjs`: the append-only layout (40 writes at once with a lagging listing, two
  compactions at once, legacy migration, the data prefix, fast failure when the store hangs).
- `tests/browser/`: Playwright (Chromium, fake microphone, iPad-landscape touch viewport) against
  `tests/server.mjs`. Covers first run, recording and persistence, the parent gate, microphone
  denied or unavailable, storage unavailable, a full session, stage 2 unlocking, the readiness
  check, settings, reset, and export/import.
- `tests/browser/tracker.test.mjs`: an "ends with" and a "has this sound" round with their parent
  prompts (Hear it and See it), a session recorded and shown in the Tracker, the empty state, and
  loading data saved by the previous version (an old local store and an old server doc).
- `tests/unit/modes.test.mjs` (position modes and round rules per mode) and
  `tests/unit/tracker.test.mjs` (the Tracker's figures). `tests/fixtures/sounds.modes.json` has
  sounds in all three modes in group 1 (m and s start, ng end, oo anywhere).
- `tests/browser/realdata.test.mjs` checks the real `data/sounds.json` (and `data/reading.json`
  when present). It is skipped if the file is missing.
- `tests/unit/reading.test.mjs` (validation, availability, unlock and override, mastery, session
  mixing and the new-word cap, distractors, timing weights, respelling, the slide rule) and
  `tests/unit/course.test.mjs` (Learning path figures). `tests/fixtures/reading.sample.json` is the
  reading fixture (22 words on the sample sounds).
- `tests/browser/reading.test.mjs`: the Words tab and recording a word, a reading round by touch
  (slide, lights in order, picture check), a word without a picture, a reading round on the TV
  with the keyboard, the parent override, the Learning path, migration from an old local store and
  an old server doc, and a word recording syncing to a fresh device.
  `tests/browser/reading-screenshots.test.mjs` writes screenshots 33 to 40 and `tv-16` to `tv-20`.
- `tests/browser/sync.test.mjs`: entering the code, first upload, a fresh profile pulling the same
  recordings and progress, a recording uploaded straight away, a wrong code, offline then
  reconnecting, the server down, failed uploads retried by themselves, two devices playing offline at once, a reset, and backups.
- `tests/browser/screenshots.test.mjs` writes every screen to `screenshots/`.
- `tests/browser/tv.test.mjs`: TV mode with the keyboard only and no touch, at 1920×1080 and 1280×720:
  first run to code entry, sync then a Hear it session (wrong then right) and a See it round, the
  readiness check, focus never lost, the OK-hold gate (a short press does not open it), the TV parent
  menu (no studio or export), the Tracker scrolling, Back on every screen, `FirstSoundsTV.speak`, no
  `speechSynthesis`, and the iPad unchanged outside TV mode. `tests/unit/tv.test.mjs`: the mode switch
  and the arrow-key targeting. `tests/browser/tv-screenshots.test.mjs` writes `screenshots/tv-*.png`.

- `tests/unit/answers.test.mjs` (answer-time capture, good rounds and mastery with thresholds and
  old rounds, the helped marker, the scheduler scaling), `lesson.test.mjs` (block planning for 5, 15
  and 30 minutes with and without Read it, breaks, the effective lesson length, abandonment),
  `speed.test.mjs` (every new Tracker figure), `rollup.test.mjs` (roll-up, two devices rolling up at
  once, old docs, the new doc fields, a simulated year) and `budget.test.mjs` (the daily caps and the
  next day, with a fake clock and a fake server).
- `tests/unit/guess.test.mjs`: the cool-down schedule, quick-guess classification, listen-first
  trigger and spacing, items coming back (and planned as "again"), the reshuffle, the estimate for
  old rounds, speed medians with first tries only, the guessing rate per day and per lesson, the
  chance weighting, the tries rows (roll-up and folding), and sanitise, merge and push with the new
  fields and with old docs. `tests/browser/guessing.test.mjs`: on touch and on the TV with the
  keyboard: no glow ever, taps during the sound and the cool-down ignored and not recorded, the
  reshuffle (TV focus to the first choice, never lost), the full celebration for a first try and the
  quiet one for a late answer, items coming back later in the lesson, listen-first after 3 guessing
  rounds and not again within 5, the Read it picture check, and the Tracker's guessing rate and
  chance line. `guessing-screenshots.test.mjs` writes screenshots 56 to 60 and `tv-36` to `tv-40`.
- `tests/unit/variety.test.mjs`: the new Auto thresholds, See it earlier, the stuck rule, 3
  choices, picture rotation and choice sets, no triple repeats, alternating blocks, the
  celebration rotation, the grown-up card rule and the helped count.
- `tests/browser/stop.test.mjs`: Stop with the remote (Up only, never Left/Right or first focus,
  focus ring), OK and the dialog, Back keeps playing, the paused clocks and the waiting next round,
  Tired and Interrupted, touch (a tap does nothing, a 1 s hold opens), Stop on breaks and the
  readiness check, the parent area's "End lesson now", the grown-up card (shown, 5 lessons, don't
  show again, helped 3 times, TV), the hint line and its setting, and "Marked: with help".
  `grownup-screenshots.test.mjs` writes screenshots 49 to 55 and `tv-29` to `tv-35`. Browser tests
  skip the grown-up card unless they ask for it (`newPage(env, { card: true })`).
- `tests/browser/lessons.test.mjs`: `rt` with a fake clock (touch and TV, hidden time, the parent
  area, the readiness check), hold OK and long press for "helped", blocks and wiggle breaks (touch
  and TV), the progress bar, ending early, abandonment and the effective length, the Tracker's speed
  views, migration of old local and server docs, the daily cap, and the write budget of a 30-minute
  lesson. `lesson-screenshots.test.mjs` writes screenshots 41 to 48 and `tv-21` to `tv-28`.

Test hooks are URL parameters: `?data=<path>` (data file), `?reading=<path>` (reading words file), `?today=YYYY-MM-DD` (date used for
mastery and readiness), `?seed=<n>` (repeatable randomness), `?db=<name>` (IndexedDB name),
`?syncRetry=<ms>` and `?syncEvery=<ms>` (sync timing; `?syncDebounce` is read the same way),
`?minuteMs=<ms>` (how long a lesson minute lasts), `?breakMs=<ms>`, `?blockRounds=<n>` (each block is
n rounds), `?idleMs=<ms>` and `?awayMs=<ms>` (abandonment), and `?tv=1` / `?tv=0` (TV mode on, remembered / off).

## Code layout

| File | Purpose |
| --- | --- |
| `js/data.js` | Loads `data/sounds.json` and validates the schema |
| `js/reading.js` | Loads and validates `data/reading.json`; the pure reading rules (availability, unlock, mastery, scheduling, distractors, timing) |
| `js/read-round.js` | The reading round screen |
| `js/course.js`, `js/course-view.js` | The Learning path: pure figures, and the screen and the Tracker's compact path |
| `js/storage.js` | IndexedDB (recordings + key/value state), in-memory fallback, backup export/import |
| `js/sync.js`, `js/syncdoc.js` | Sync with the server; the sync document and its merge rules |
| `api/` | Vercel functions for sync (`_lib/` holds shared code, not routes) |
| `js/audio.js` | Recording (MediaRecorder), silence trimming, playback (Web Audio), tones, word speech |
| `js/logic.js` | Pure position modes, mastery, unlocking, target choice and distractor rules (no DOM) |
| `js/game.js` | Child screens: home, lessons (blocks, wiggle breaks, the progress bar), Hear it, See it, readiness, all done |
| `js/lesson.js` | Pure lesson rules: blocks, breaks, the effective lesson length, abandonment figures |
| `js/timing.js`, `js/help.js` | Answer times on an active clock; the "answered with help" hold |
| `js/guess.js`, `js/listen.js` | Listening first: the pure rules (cool-downs, quick guesses, listen-first, items coming back) and the choices' listening gate (inert while the sound plays, cool-down, reshuffle) |
| `js/rollup.js` | Daily aggregates of older rounds and lessons, and their merge rules |
| `js/budget.js` | The daily caps on server operations per device |
| `js/grownup.js` | The "For grown-ups" card rule, hint texts, celebrations, and their per-device state |
| `js/parent.js` | Welcome, parent menu, recording studio, progress, settings and backup |
| `js/tracker.js`, `js/tracker-view.js` | The Tracker: pure figures, and the screen that renders them |
| `js/ui.js`, `js/app.js` | DOM helpers and parent gate; boot, shared state, navigation |
| `js/tv.js` | TV mode: the switch, remote navigation (spatial focus), OK, Back and the wrapper bridge |

## The data file

`data/sounds.json` (`version: 1`) has `sounds`, `words` and `readinessPairs`. A word "starts with"
a sound when that sound is `phonemes[0]` and "ends with" it when it is the last phoneme.
`graphemes[0]` is the letter shown to the child. Two sounds that show the same `graphemes[0]` (such
as `th_unvoiced` and `th_voiced`) are never offered in the same round.

**Reduced vowels.** A word may have `"reduced": [index, ...]`: the indices (from 0) of its
unstressed reduced vowels, such as the schwa written `u` in apple (`a p u l`, `[2]`), banana
(`b u n a n u`, `[1, 5]`) or television (`[3, 7]`). The validator checks that each index is a whole
number within the phonemes and points at a vowel (the vowel ids are listed in `js/data.js`). A
reduced position never makes a word a right answer and never counts towards a mode, so a "u" round
(the parent's "uh" as in sun) never accepts apple or giraffe. Distractors still must not contain the
target anywhere, reduced or not. Full but unstressed vowels (the final ee of puppy, the oe of
window) and the unstressed er of tiger are not marked.

**Position modes.** Each sound gets a mode, worked out from the words (never from the sound id), in
the order children develop the skill: `start` if at least 4 words start with it, otherwise `end` if
at least 4 end with it, otherwise `anywhere` if at least 4 contain it (reduced positions excluded). A sound with fewer than 4 words
containing it is not a game target. The parent prompt names the mode ("…the picture that starts with
this sound", "…ends with this sound", "…has this sound in it"), in Hear it and in See it's
letter-to-picture rounds. The studio, Progress and Tracker show each sound's mode, or why it is not a
target. Mastery, unlocking and scheduling stay per sound per stage. If the file fails validation the app shows the errors to the parent and does
not start. Warnings are listed under the parent menu.

## Lessons and answer times

- **Lesson length:** Settings > Lessons: 5, 10, 15, 20 or 30 minutes (default 15). A family that
  never changed its settings (`settingsAt` 0) gets 15. An older "rounds per session" that the
  parent did change becomes a length by intent rather than by a strict 6 rounds a minute (which
  would turn every old value, 4 to 20 rounds, into 5 minutes): 4-6 rounds: 5 min, 7-9: 10,
  10-12: 15, 13-16: 20, 17-20: 30 (`minutesFromRounds` in `js/syncdoc.js`).
- **Blocks** (`js/lesson.js`): a lesson is blocks of about 5 minutes of play (5 min: 1 block, 15: 3,
  30: 6), each ending at a round boundary, timed on an active clock that stops while the page is
  hidden or the parent area is open. Blocks rotate: stages with new or learning material first, then
  stages that are all solid, then a mixed review; consecutive blocks always differ when there is
  more than one activity; the mixed review joins once 2 items are solid, so with 2 stages of at
  least 2 targets each, blocks alternate between them (1, 2, 1, ...). A stage with fewer than 2
  targets has no blocks. A 5-minute lesson with
  several stages is one mixed block. The rotation is worked out again at each block, so a stage that
  opens during a lesson joins in. The readiness check is a bonus inside a block once half the lesson
  is played, at most once a day.
- **Wiggle break** between blocks (not after the last): about 45 s, a big picture, a calm countdown
  ring, and one line for the parent with one of 16 movement games ("Hop like a frog 3 times",
  "Hiss like a snake: sss" plays the parent's s, ...). OK or a tap carries on; it moves on by itself
  at the end. No animation under reduced motion. Breaks come on top of the lesson length.
- **Progress:** a calm bar across the top of the child screens with a small mark between blocks
  (the dots are gone), on the TV and on touch.
- **Stop** (top right of every lesson screen, `js/game.js`): on the TV, Up then OK; on touch a 1 s
  press and hold with a filling ring (the word "hold" under it, touch only), so a toddler's tap does
  nothing; Enter on a keyboard opens it too. The **Stop dialog** has three big buttons: "Tired / lost
  interest" (ends the lesson as `early`/`tired`, counted like an abandoned lesson for the lesson
  length), "Interrupted" (`early`/`interrupted`, not counted) and "Keep playing" (where focus starts;
  Back or Escape does the same). Both endings save everything and show "all done". While the dialog
  is open the lesson clock and the answer time are paused (the active clock's `stop` key), a wiggle
  break's countdown stops, and the next round waits until it closes. The dialog lives in `#app`
  above the screen (`.modal`); remote navigation stays inside it.
- **The parent area during a lesson** pauses it (the round waits, its time is not counted). The
  parent menu then shows "A lesson is in progress" with **Back to the lesson** and **End lesson
  now**, which opens the same Stop dialog ("Keep playing" there goes back into the lesson). Everything played is kept and the child sees
  "all done" (its 3-second delay is unchanged). Back on the TV from the parent menu goes back into
  the lesson; during a lesson or a break Back does nothing.
- **How a lesson ended** (on its session): `ended` = `completed`, `early` (with `reason`) or
  `abandoned`: the page was hidden or closed and not back within 10 minutes, or there was no input
  for 5 minutes (recorded at the last answer, and the child screen goes quietly home). A page
  closed mid-lesson is found on the next start (the device remembers its open lesson). Each lesson
  also has its planned `minutes`, the `actual` minutes played and `frac`, the share completed.
- **Effective lesson length** (`adaptLength`, unit tested): the parent's choice is the ceiling.
  One step shorter (30, 20, 15, 10, 5) when 2 of the last 3 counted lessons stopped short
  (abandoned, "tired", or under 80% of the planned time); one step back up when the last 3
  lessons at the current length, on 3 different days (the latest of each day), were all completed;
  never below 5 or above the choice. After a change only later lessons count. Settings shows
  "Lesson length: 15 min (you chose 20; shortened because 2 of the last 3 lessons stopped early)"
  with "Go back to 20 minutes", which resets the history; choosing a new length resets it too. It
  syncs as `lessonAdapt` (last change wins).
- **Answer time (`rt`)** for every round, readiness check included, on touch and on the TV
  (`js/timing.js`): from when the child can first answer to the right answer. Hear it and See it:
  from the end of the first play of the target sound (in letter-to-picture rounds, the first time
  the parent plays the letter; a press before that counts from when the round appeared). Read it:
  from when the two pictures appear, which is after the stretched word and the fast version (the
  child cannot answer earlier). Readiness: from when the question is shown. Also recorded:
  `replays` (the target played again by the parent), `moves` (D-pad moves, or taps beside the
  answers) and wrong taps as before. Hidden and parent-area time is left out; a round hidden part
  way, or slower than 60 s, is `interrupted` and left out of speed figures.
- **"Answered with help":** holding OK (remote or keyboard), or pressing and holding the answer, for
  about a second marks the round `helped` and shows a small hand for a moment. A normal press does
  what it always did (on the TV OK answers on the way down; holding on then marks it). The gate is
  only on the gear, and a remote's repeated keydowns are ignored. The parent menu and Settings
  explain it in one line. The confirmation is the hand plus a short "Marked: with help" label on the
  answer for about 2.5 s.
- **Teaching the grown-up** (`js/grownup.js`): a calm full-screen **"For grown-ups" card** before
  the first round of the first 5 lessons on a device, or until "helped" has been used 3 times
  (counted from raw rounds, readiness results and the aggregates, so on any device): let your child
  answer out loud then press OK; HOLD OK for 1 second if they needed help; press Up to Stop to
  finish early (touch versions: hold the picture, hold Stop), with a small illustration, one
  "Start lesson" button and a "Don't show again" box. There is no child-name setting, so the texts
  say "your child". A **hint line** under each round's prompt: "Grown-ups: Helped? Hold OK on the
  answer" (touch: "Helped? Press and hold the answer."). Settings > Game > "Show grown-up hints"
  turns both off. All of this is per device, in `localStorage` (`first-sounds-grownup`: cards
  shown, don't show again, hints, celebration turn), never in the synced document.
- **Celebrations:** "all done" takes turns through 6 calm variants (sunflower, rainbow, bee with the
  parent's "z", star, cow with the parent's "m", balloon), each with its own gentle animation (none
  under reduced motion) and parent line; consecutive lessons always differ.

## Listening first (no guessing)

A three-year-old holding the remote found that tapping fast wins: after two wrong taps the right
answer used to glow. Now nothing reveals the answer, and listening is the easiest way to win. In
Hear it, See it, the Read it picture check and (where it applies) the readiness check, on touch and
on the TV. The rules and their numbers are in `js/guess.js` (constants at the top, easy to tune);
the screen side is `js/listen.js`.

- **No giveaway:** there is no glow. After each wrong tap the target sound plays again and the
  choices change places with a gentle slide (a uniformly random new order, so the spot just tapped
  is never a sure thing; no slide under reduced motion). On the TV focus goes to the first choice.
  The round goes on until the right answer; there is no limit.
- **Listen before choosing:** the choices are inert while the target sound plays (the first play,
  which now starts a moment after the round appears, and every replay): a tap or OK does nothing.
  A sound that never reports its end (blocked audio) holds them for its length plus 1.2 s at most.
- **Cool-down after a wrong tap:** `COOL_DOWN_MS` = 1.5 s after the first, 2.5 s after the second,
  3.5 s from the third on, within the round. The choices dim a little and a small ear shows while
  the sound plays again. Taps meanwhile are ignored and are **not** recorded as wrong. Inert choices
  stay focusable (`aria-disabled`), so the TV focus is never lost.
- **Rewards only for first tries:** right first time gets the full happy animation and tone, and the
  progress bar moves on. Right after a wrong tap gets a quiet check (no tone, no dance) and the item
  comes back later in the same lesson, after at least 3 other rounds, once per item per lesson (in a
  block that may play its stage; mixed blocks may play any). The readiness check has one answer:
  the right one gets the happy response, the other one the quiet check (no failure, it moves on).
  Mastery is unchanged: rounds with wrong taps were already not "good".
- **Quick guesses:** a wrong tap within `QUICK_GUESS_MS` (1.5 s) of the choices becoming active
  (after the sound or a cool-down) is a quick guess; each round records `guesses` and its wrong
  taps as before. After 3 rounds in a row with at least one, the next round opens with the
  **listen-first pause**: a calm big ear, the target sound twice, then the choices come back
  (nothing to press, nothing to tap meanwhile). The grown-up line reads "Looks like guessing: have
  your child say the sound out loud first." (the app has no name setting; the line follows "Show
  grown-up hints"). At most once every 5 rounds. The pause is not part of the answer time (`rt`
  starts when the choices come back), and the Stop dialog or the parent area hold it where it is.
  Read it rounds count towards the streak; the pause itself comes on the next Hear it or See it
  round.

## How the rules are applied

- **Solid** means at least 5 good rounds among the last 6 (practised reading rounds do not count),
  across at least 2 calendar days. A **good** round is right first time (no wrong taps), not
  helped, not interrupted, and answered within the quick-answer threshold: Settings > "Quick answer
  within", Auto, 3, 5, 8 or 12 s, separately for sounds (Auto is 8 s) and reading (Auto is 10 s):
  an adult presses OK after the child answers out loud, which takes longer than a child's own tap.
  The presets are unchanged. Every status is worked out from the stored rounds each time, so the new
  Auto re-evaluates existing rounds (statuses can only go up) and no round is removed. Rounds from
  before answer times (no `rt`) count by the old rule, right first time, so no status drops. Auto has a hook for an adaptive threshold later (`autoQuickMs` in
  `js/logic.js`). The same rule drives word mastery, unlocking, the number of choices, the
  Learning path and the Tracker. Readiness passing is unchanged. A sound with fewer than 6 rounds
  is still "learning".
- **Unlocking**: group 1 is always open. A later group opens once every target sound in the group
  before it is recorded and solid in Hear it.
- **See it earlier**: a sound reaches See it once it is solid in Hear it, or once it has at least 8
  eligible Hear it rounds on at least 2 different days (`seeItReady`). Hearing still comes first:
  no sound meets its letter before real Hear it practice.
- **New sounds when stuck** (`introStuck`): when every sound learning in Hear it has at least 10
  eligible rounds on at least 3 different days, and none of the Hear it sounds became solid in the
  last 3 practice days, the next sound in order may come in, even from the next group while the
  previous group is not all solid (that group then stays open, as for any group the child has
  played). The learning cap still applies, raised to at most 6 learning at once; the per-lesson
  limit of new sounds too. Once the new sound is in, it has fewer than 10 rounds, so Hear it is no
  longer "stuck" until it has caught up: one sound at a time.
- **Target choice**: about a quarter of rounds review solid sounds, spread across the solid ones
  (the least recently played in the lesson first), and never the same target twice in a row. A new
  sound is introduced only when no more than 3 + 1 per 10 lesson minutes (at most 6) are learning
  (or when stuck, see above), and about 1 per 5 lesson minutes per stage at most. Mixed review
  blocks bring nothing new. Never the same target three times in a row when there is another.
- **Choices**: 2, or 3 once a sound has at least 6 eligible rounds in the stage (or is going well:
  solid, or 3 of its last 4 good). **Pictures rotate**: each target's words take turns as the
  answer, so a picture comes back only after the others have had theirs, and the exact same choice
  set (pictures or letters) never comes twice in a row for a sound (`noteChoices`; kept in memory
  for the page's life, so across lessons on the TV).
  The right picture has the target in the sound's mode position. A distractor never contains the
  target (or a sound shown with the same letters) anywhere, has a different sound in the tested
  position from the other distractors, and while the target is not solid has none of its confusable
  sounds in the tested position (for `anywhere`: nowhere in the word).
- **After a data change**: a group the child has already played in stays open, and a child who has
  played keeps playing, even if the change made new targets of earlier (not yet recorded or solid)
  sounds, as position modes did for the th sounds, ng and the long vowels.
- **Readiness**: a bonus round half way through a lesson, at most once a day, after group 1 is
  solid in See it. It does not count toward a block's rounds. A wrong answer within 1.5 s of the
  question is marked `guess: 1`.

## Daily aggregates

Years of raw rounds would make the state document large (1 MB cap, and every `GET` merges
everything), so older detail is rolled up on the device (`js/rollup.js`) before it is pushed:

- **Raw detail kept:** the last 30 rounds per sound per stage and 12 per word (mastery uses the
  last 6, the Tracker the rest), plus any round younger than 3 days; lessons of the last 30 days.
- **Daily aggregates** (`agg`): per day, stage and sound or word: rounds, good rounds, replays,
  helped, wrong taps, and a histogram of answer times in 15 bins (1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10,
  12, 15, 20, 30, 60 s). Histograms add up across days, so a median over any period is taken from
  the summed bins, interpolated inside the bin (within about 15%); medians of raw rounds are exact.
  Lessons older than 30 days go into `lessonDays` (lessons, rounds, minutes planned and played,
  and how they ended). **Tries rows** (`tries`, per day and stage, since "Listening first"): rounds,
  rounds with an answer, right first time, rounds with a quick guess (and how many of them were
  estimated), quick-guess taps, the sum of 1/choices (for chance), listen-first pauses and a
  histogram of first-try answer times. They are folded into a per-month row with the buckets, and
  merge like the day totals (per key the row with more rounds). After 30 days the per-item daily buckets fold into per-item `months` and
  per-day stage totals (`days`), so the size stops growing with every item and day.
- **Never counting a round twice:** a round is either raw or aggregated. Each item has a watermark
  (`rolledTo`): rounds at or before it are in the aggregates and are dropped from the raw lists by
  every merge. A device rolls an item's rounds oldest first and only while they are already in the
  shared (server) doc, so two devices roll the same rounds in the same order and one's roll-up is a
  prefix of the other's. Merging takes the larger watermark and, per key, the bucket with more
  rounds, never a sum: concurrent roll-ups, or the same roll-up pushed twice, cannot double count.
  The 3-day minimum age keeps a late push from a device that was offline for a day or two out of
  the way; a round arriving later than that under a watermark would be kept for mastery but
  missing from old charts (an undercount, never a double count). Lessons work the same way by start
  time (`sessionsTo`), and folding by day (`foldedTo`).
- **Measured:** a simulated year of 30-minute daily lessons (180 rounds a day, all 43 sounds in
  both stages and about 120 words) comes to about **537 KB**: 403 KB of raw rounds (the 30-per-sound
  window), 22 KB of raw lessons and 111 KB of aggregates, which grow by about 15 KB a quarter.
  Every one of the 65,700 rounds is in exactly one place.

## Known limitations

- Only tested in Chromium. Safari behaviour (audio unlocking, `audio/mp4` recording, decoding for
  trimming, Blob downloads, safe areas, standalone mode) is written for Safari's known constraints
  but has not been run on a real iPad.
- Recordings are stored as WAV bytes (an ArrayBuffer plus mime type) instead of a Blob object.
  This avoids older WebKit bugs with Blobs in IndexedDB. If Web Audio cannot decode a recording,
  the original is kept untrimmed.
- The child's letters use the font stack `Andika, Chalkboard SE, Comic Sans MS, ...`. On iPad,
  Chalkboard SE should give a single-storey "a" and "g". Other systems may show the double-storey
  forms (the Chromium screenshots do).
- Word speech uses the device voice, so it depends on which voices are installed.
- TV mode is tested in desktop Chromium with a keyboard, not on a real TV: the remote's key codes,
  the WebView's reported viewport and device pixel ratio, the on-screen keyboard, overscan and
  audio autoplay in the wrapper are untested there.
- The speaker badge on each picture is 64 px, smaller than the 120 px child targets, because it is
  a secondary control inside the 150 px or larger picture card.
- Without a family code, storage is per browser. Safari may clear site data that has not been used
  for a while unless the app is added to the Home Screen. Use sync or the backup export. On iPad,
  Safari and the Home Screen app have separate storage, so enter the code in the one you use.
- Sync has no rate limit on wrong codes. The code is three words from a list of about 170 plus two
  digits, which is hard to guess online but is not a password.
