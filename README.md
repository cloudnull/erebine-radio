# Erebine Radio

> **Built with the Erebine desktop client on Windows** — [download Erebine for Windows](https://erebine.ai/docs/downloads) (Erebine-Desktop.exe, Windows 10 2004+ or Windows 11, 64-bit). This application — backend, player, tests, all of it — was written inside that client, as a demo of what the Erebine API can do when a station is generated rather than broadcast.
>
> Something to sit with: there is no station here. No studio, no DJ, no playlist, no one at a mixing desk. Every song is rendered from a style prompt while you listen, and the voice talking over the gaps is synthesized on the fly. "Live" used to mean a person. Here it means a model that has never heard the song either — it is making it up at the same speed you are hearing it.

A browser radio station that generates itself as it plays. Pick a station on the dial,
and it keeps two or three tracks already rendered ahead of you, so it never goes quiet —
no stream, no playlist, no uploads. A DJ voice announces track changes over a short
spoken intro.

Built on the Erebine API: `POST /v1/music/generations` for the music, `POST /v1/audio/speech`
for the DJ, and optionally a chat endpoint to write fresh lyrics per song.

## What you need

- **Node 22.9+** (tested on Node 26). Uses the built-in `node:sqlite`, so there is no
  native build step.
- **An Erebine project with a music endpoint** — an endpoint whose `task_mode` is
  `music_generation`. Create one with `erectl endpoints create --task-mode music_generation`.
- *(Optional)* **A second endpoint with `task_mode: speech`** for the DJ voice.
- *(Optional)* **A third endpoint with `task_mode: generate`** — writes fresh lyrics,
  talking-head DJ copy, and prompt-designed stations. Reasoning-model endpoints need
  `reasoning_effort: "low"` (the app already sends it), or replies come back empty.

Music and speech **cannot** share one endpoint. `task_mode` holds a single value and each
route enforces its own, so the wrong one answers `400 model_not_music_generation` or
`400 model_not_speech`. Three capabilities means up to three slugs.

## Setup

```powershell
npm install
Copy-Item env.example .env   # then fill in the three values at the top
npm run doctor               # preflight: checks both endpoints before you spend
npm run dev                  # radio on :8787, UI on :5173
```

Open http://localhost:5173 and click **TUNE IN** — browsers block audio until you click
something.

> **Windows PowerShell:** if `npm` fails with *"running scripts is disabled on this
> system"*, PowerShell's execution policy is blocking `npm.ps1`. Either run the commands
> with `npm.cmd` instead (`npm.cmd run doctor`, `npm.cmd run dev`, …) or allow local
> scripts once, in an elevated PowerShell:
>
> ```powershell
> Set-ExecutionPolicy -Scope CurrentUser RemoteSigned
> ```
>
> After that, plain `npm` works as above. (In `cmd.exe`, `npm` works without any change.)

For a single-port production run:

```powershell
npm run build
npm start        # serves the UI and the API on :8787
```

`npm run doctor` prints what the radio sees, then makes one real 10-second generation and
one speech call, and tells you which endpoint is wrong if one is. It costs a few cents.

## Why a backend at all

The API key is used only from `server/`. It never appears in the bundle, in a URL, or in
any response — `npm test` asserts that. That also means you do not have to configure
CORS on your endpoint, which browser-direct calls would require.

The backend additionally holds the prefetch queue, the hourly budget, and a track library
in SQLite, so restarting resumes a station instead of starting empty.

## How it stays on air, and how it can't run up a bill

The engine keeps `LOOKAHEAD` finished tracks ahead of playback. That buffer is the whole
trick: the next track is already rendered when the current one ends, so advancing never
waits on a GPU.

Three guardrails, because every track is a paid generation (output bills 1000 tokens per
second of audio):

| Guard | What it does |
|---|---|
| `TRACKS_PER_HOUR` (24) | Hard cap per rolling hour. At the cap the station plays its own library out and generates nothing. |
| `SKIPS_PER_HOUR` (3) | Listener-initiated skips per rolling hour; past that the API answers 429. |
| `STANDBY_WHEN_IDLE` (true) | No browser heartbeating → no generating. An idle tab costs nothing. |
| `MAX_CONCURRENT_RENDERS` (1) | Platform default is 2 renders per project; above that you get `429 capacity_exceeded`. In-flight renders count against the hourly cap, so a burst can't overshoot it. |

`DURATION_SECONDS` (180) is the main cost dial: a 30-second test track costs a sixth of a
180-second one. It's clamped to 10-300 because that's the model's range, and further
clamped to whatever `GET /v1/models` advertises for your endpoint. The stored duration
comes from the API's response, not the request — a 180s request returns a full 180s file,
outro included.

## Album art

Each track gets its own cover, generated from its style prompt on an
`image_generation` endpoint (`EREBINE_IMAGE_ENDPOINT`, e.g. `co-generator`) in
the background — art renders in ~40 seconds and costs 4000 image tokens, so it
never blocks the music pipeline. The Now Playing panel shows the track's art
(and a station fallback while its own is still rendering); queue and library
rows get thumbnails. Art is cached on disk under `data/art`, so requeues and
restarts never regenerate it. Set `ALBUM_ART=false` to turn it off.

## The library

Every generated track is cached locally under `data/tracks` the moment it lands, so the
Library tab is a real archive, not a view into a database that has to stay in sync. Click
▶ on any library row and it plays next — no new generation, no hourly-cap spend. If a
cached file is ever missing, `/audio/track/:id` re-downloads it from the signed URL
stored on the row (valid about an hour); past that, it regenerates from the stored
prompt and seed instead of 404ing.

`429`/`503 capacity_exceeded` are honoured via `Retry-After` rather than retried into a
spiral. A failed DJ voice line never costs a track — the music plays and the UI says why
the voice was skipped.

## No dead air

A track takes tens of seconds to render; a spoken clip takes under a second. So the
station talks instead of going quiet: clicking **TUNE IN** immediately plays short
talking-head clips (synthesized once per station, cached on disk, warmed before the
click), which roll until the first track lands — then the DJ intro rolls into the music.
The same clips cover station flips, where the old rotation is dropped on purpose. Every
track gets a spoken introduction before it plays.

The wait itself is talked through by a DJ that knows what is happening: every spoken
line — filler, "still cutting", and track intros — is generated from a live situation
snapshot (render elapsed vs. estimate, buffer depth, the queue behind the next track,
what just aired, the generation budget, the hour of the day), and a durable spoken-lines
memory keeps the voice from repeating itself across pools and restarts. Pacing adapts to
the gap: a short render gets one or two short beats, a long one gets a longer arc, and
the buffer state changes what the DJ promises. While the first track renders, the
console shows a live ETA from the same measurement. Between songs, the next intro starts
underneath the tail of the current track and bridges from what just played ("That was X.
Staying with Night Drive — next, Y."), so the handoff reads as a set, not a playlist
advance. **ON AIR** while something is already sounding is a no-op — skipping is **SKIP**'s
job, with its hourly limit.

## Stations

Eight stations on the dial, each a *rotation* of style prompts rather than one fixed
prompt, so a station keeps its character without repeating itself. Prompts follow the
order the model reads best: genre, tempo as a single `104 BPM`, key, instruments, voice,
production, mood, era — under 512 characters.

Each station carries an `instrumentalBias` (Deep Focus 0.85, Basement Set 0.9, Sunroof
0.1) and a mood-tagged bank of original lyrics. Set `EREBINE_CHAT_ENDPOINT` and lyrics get
written fresh per song instead, falling back to the bank if the lyric model fails.

Add a station by appending to `STATIONS` in `server/stations.js`.

## Creating a station

The CREATE box on the tuner designs a whole station from plain words ("rainy jazz for a
bookshop") via the chat endpoint: name, blurb, three varied style prompts, moods, title
words and an instrumental bias. It lands on the dial at the next free slot, tuned in
straight away, persists in SQLite, and can be removed with the × on hover. Built-ins are
permanent.

Single-song requests still exist on the API (`POST /api/request`), but there is no UI for
them by design — the dial, CREATE, and SKIP are the controls.

## Configuration

Everything is in `env.example`. Beyond the three required values, the knobs that matter:

| Variable | Default | Notes |
|---|---|---|
| `DURATION_SECONDS` | 180 | 10-300. Main cost dial. |
| `LOOKAHEAD` | 3 | Prefetch depth. Higher = fewer chances of a gap, more in-flight cost. |
| `TRACKS_PER_HOUR` | 24 | Hourly generation cap. |
| `SKIPS_PER_HOUR` | 3 | Listener skips per rolling hour. |
| `DJ_ENABLED` / `DJ_VOICE` / `DJ_SPEED` | true / alloy / 1.0 | Voices: alloy ash ballad cedar coral echo fable marin nova onyx sage shimmer verse. |
| `DJ_VOICE_ONLY` | false | Announce only on station change and requests, not every track. |
| `PORT` | 8787 | |

Auto-discovery: with an API key and project id set but no slugs, `POST /api/discover`
lists your endpoints by `task_mode` and fills in the slugs for the running process. Put
them in `.env` to keep them.

## Layout

```
server/config.js    env parsing, all limits in one place
server/erebine.js   API client: music, speech, lyrics, capability, discovery
server/engine.js    the prefetch loop, budget, station rotation, DJ intros
server/db.js        node:sqlite: tracks, history, requests, meta
server/stations.js  the dial: 8 station rotations + original lyric bank
server/index.js     HTTP: API, audio routes with Range, SSE, static frontend
server/doctor.js    preflight (npm run doctor)
src/                React console: tuner, crossfade player, Web Audio VU meters
test/e2e.mjs        40 checks against a fake upstream (npm test)
```

## Tests

`npm test` runs the whole engine against a fake Erebine upstream — no key, no credit.
It asserts the queue prefills and refills, the hourly cap binds with nothing generated
past it, a request jumps the queue, station flips re-rotate, `Retry-After` recovers, the
request body is exactly what ACE-Step accepts (`n` never sent, `instrumental` never sent
alongside lyrics), Range requests serve, and the key appears in no response.

```
generations=6 speeches=2 failures=0
```

### Live verification

`npm run doctor` and a full engine run have been confirmed against the real API on an
ACE-Step 1.5 XL SFT music endpoint: a 30-second track returned 48 kHz stereo MP3 with
30,000 output tokens (exactly the documented 1000/second), chat-written lyrics came back
well-formed with section tags, and the DJ intro synthesized on a separate speech endpoint.
The whole loop — generate, serve over Range, record history — works end to end.

## What this does not do

The music API can't, so neither can the radio: no reference audio or voice cloning, no
extending or editing a track, no stems, no cover art, no streamed partial audio. Tracks
arrive whole. `b64_json` audio isn't stored Erebine-side; this app keeps its own copy on
disk, which is why the library survives restarts.
