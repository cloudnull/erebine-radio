/**
 * HTTP surface. Two jobs:
 *   1. Serve the radio API. The Erebine key is used only from here, so it never
 *      appears in the browser, in a bundle, or in a URL.
 *   2. Serve the built frontend plus the audio files it plays, with Range
 *      requests, so seeking works and playback does not stall.
 */
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { config, ensureDataDirs } from './config.js';
import { store } from './db.js';
import { engine, view } from './engine.js';
import { STATIONS } from './stations.js';
import { listEndpoints, musicCapability, ErebineError } from './erebine.js';
import { fillerFor } from './filler.js';

ensureDataDirs();

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '256kb' }));

const fail = (res, err) => {
  // Preserve a status already set by body-parser or Express; wrapping must not
  // turn a 400 bad JSON into a 500.
  const e =
    err instanceof ErebineError
      ? err
      : new ErebineError(err?.message ?? String(err), { status: err?.status ?? err?.statusCode ?? 0 });
  const status = e.status >= 400 && e.status < 600 ? e.status : 500;
  if (status >= 500) console.error('[radio]', e.toString());
  if (e.retryAfterMs != null) res.set('Retry-After', String(Math.ceil(e.retryAfterMs / 1000)));
  res.status(status).json({ error: { message: e.toString(), code: e.code ?? null, param: e.param ?? null } });
};

// ---- state ---------------------------------------------------------------

app.get('/api/state', (req, res) => res.json(engine.snapshot()));

app.get('/api/stations', (req, res) =>
  res.json({ data: STATIONS.map(({ id, name, dial, blurb }) => ({ id, name, dial, blurb })) }),
);

/** Redacted config: what the frontend needs to explain itself, never the key. */
app.get('/api/endpoint', (req, res) =>
  res.json({
    configured: config.hasMusic,
    missing: config.missing,
    project: config.projectId || null,
    musicEndpoint: config.musicEndpoint || null,
    speechEndpoint: config.speechEndpoint || null,
    chatEndpoint: config.chatEndpoint || null,
    hasSpeech: config.hasSpeech,
    hasChat: config.hasChat,
    apiBase: config.apiBase,
  }),
);

app.get('/api/library', (req, res) => res.json({ data: store.library(200).map(view) }));

// ---- player control ------------------------------------------------------

app.post('/api/heartbeat', (req, res) => {
  engine.heartbeat(Number(req.body?.listeners) || 0);
  res.json({ ok: true });
});

app.post('/api/now-playing', (req, res) => {
  const track = engine.markPlayed(String(req.body?.id ?? ''));
  res.json({ ok: Boolean(track) });
});

app.post('/api/skip', (req, res) => {
  const { track, reason } = engine.skip();
  if (!track && reason === 'limit') {
    return res.status(429).json({ error: { message: `Only ${config.skipsPerHour} skips per hour`, code: 'skip_limit' } });
  }
  res.json({ track: track ? view(track) : null, skipsLeft: engine.skipsLeft });
});

app.post('/api/pause', (req, res) => {
  engine.setPaused(Boolean(req.body?.paused));
  res.json({ ok: true, paused: engine.paused });
});

app.post('/api/station', (req, res) => {
  const station = engine.setStation(String(req.body?.id ?? ''));
  if (!station) return res.status(404).json({ error: { message: 'Unknown station' } });
  res.json({ station });
});

/**
 * Request one song. `prompt` is the style line the music model reads; it is
 * capped at 512 characters because that is what the endpoint accepts.
 */
app.post('/api/request', (req, res) => {
  const prompt = String(req.body?.prompt ?? '').trim();
  const lyrics = String(req.body?.lyrics ?? '').trim();
  const title = String(req.body?.title ?? '').trim();
  if (!prompt && !lyrics) {
    return res.status(400).json({ error: { message: 'Give a style prompt or some lyrics', param: 'prompt' } });
  }
  if (prompt.length > 512) {
    return res.status(400).json({ error: { message: 'Style prompt over 512 characters', param: 'prompt' } });
  }
  if (lyrics.length > 4096) {
    return res.status(400).json({ error: { message: 'Lyrics over 4096 characters', param: 'lyrics' } });
  }
  res.json({ id: engine.request({ prompt, lyrics, title }) });
});

// ---- setup / diagnostics -------------------------------------------------

/**
 * Auto-discover music and speech endpoint slugs by task_mode, so a first run
 * does not require reading the console for two slugs. Writes to the in-memory
 * config only; the user still has to put them in .env to keep them.
 */
app.post('/api/discover', async (req, res) => {
  if (!config.apiKey || !config.projectId) {
    return res.status(400).json({ error: { message: 'EREBINE_API_KEY and EREBINE_PROJECT_ID are required' } });
  }
  try {
    const endpoints = await listEndpoints();
    const byTask = (mode) => endpoints.filter((e) => e.task_mode === mode && e.status === 'active');
    const music = byTask('music_generation')[0] ?? null;
    const speech = byTask('speech')[0] ?? null;
    const chat = byTask('generate')[0] ?? null;
    if (music) config.musicEndpoint = music.slug;
    if (speech) config.speechEndpoint = speech.slug;
    if (chat) config.chatEndpoint = chat.slug;
    config.musicUrl = `${config.apiBase}/${config.projectId}/${config.musicEndpoint}/v1/music/generations`;
    config.modelsUrl = `${config.apiBase}/${config.projectId}/${config.musicEndpoint}/v1/models`;
    config.hasMusic = Boolean(config.apiKey && config.projectId && config.musicEndpoint);
    config.hasSpeech = Boolean(config.apiKey && config.projectId && config.speechEndpoint);
    config.hasChat = Boolean(config.apiKey && config.projectId && config.chatEndpoint);
    res.json({
      music: music?.slug ?? null,
      speech: speech?.slug ?? null,
      chat: chat?.slug ?? null,
      all: endpoints.map(({ slug, name, task_mode, status }) => ({ slug, name, task_mode, status })),
    });
  } catch (err) {
    fail(res, err);
  }
});

/** Read the model's real limits instead of assuming them. */
app.get('/api/capability', async (req, res) => {
  try {
    res.json({ capability: await musicCapability() });
  } catch (err) {
    fail(res, err);
  }
});

/**
 * Talking-head clips for a station. Called by the player on the ON AIR click so
 * the dial starts speaking immediately, while the first track renders.
 */
app.get('/api/filler', async (req, res) => {
  if (!config.hasSpeech || !config.dj.enabled) return res.json({ clips: [] });
  try {
    const clips = await fillerFor(String(req.query.station ?? engine.stationInfo.id));
    res.json({ clips: clips.map((c) => ({ url: `/audio/intro/${c.file}`, text: c.text })) });
  } catch (err) {
    // Silence beats a broken click: the player just starts with music.
    res.json({ clips: [] });
  }
});

// ---- audio ---------------------------------------------------------------

const sendAudio = (file, res) => {
  if (!fs.existsSync(file)) return res.status(404).end();
  res.set('Cache-Control', 'private, max-age=86400');
  res.set('X-Content-Type-Options', 'nosniff');
  res.type(path.extname(file) === '.wav' ? 'audio/wav' : 'audio/mpeg');
  // sendFile handles Range, which is what lets the listener scrub.
  res.sendFile(file, { maxAge: '1d', immutable: false });
};

app.get('/audio/track/:id', (req, res) => {
  const row = store.get(String(req.params.id));
  if (!row || !row.filename) return res.status(404).end();
  sendAudio(path.join(config.trackDir, path.basename(row.filename)), res);
});

// Intros are addressed by filename, so pin it to a UUID.mp3 shape before joining.
const SAFE_NAME = /^[0-9a-f-]{36}\.mp3$/i;
app.get('/audio/intro/:file', (req, res) => {
  const name = path.basename(String(req.params.file));
  if (!SAFE_NAME.test(name)) return res.status(400).end();
  sendAudio(path.join(config.introDir, name), res);
});

// ---- push ----------------------------------------------------------------

app.get('/api/events', (req, res) => {
  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
  });
  res.flushHeaders?.();
  const send = (snap) => res.write(`data: ${JSON.stringify(snap)}\n\n`);
  send(engine.snapshot());
  const off = engine.subscribe(send);
  const keepAlive = setInterval(() => res.write(': ping\n\n'), 25_000);
  req.on('close', () => {
    clearInterval(keepAlive);
    off();
  });
});

// ---- frontend ------------------------------------------------------------

if (fs.existsSync(config.webDist)) {
  app.use(express.static(config.webDist, { index: 'index.html' }));
  app.get(/^\/(?!api|audio).*/, (req, res) => res.sendFile(path.join(config.webDist, 'index.html')));
} else {
  app.get('/', (req, res) =>
    res
      .status(503)
      .type('html')
      .send('<h1>Radio is on air, the frontend is not built</h1><p>Run <code>npm run build</code>, or use <code>npm run dev</code> for the Vite dev server on :5173.</p>'),
  );
}

app.use((err, req, res, next) => fail(res, err));

if (config.missing.length) {
  console.warn(`[radio] missing config: ${config.missing.join(', ')} — copy env.example to .env`);
  console.warn('[radio] the API is up; POST /api/discover or set the values, then the station starts itself');
}

engine.start();
// Only probe when configured: with no .env the URL would be ///v1/models.
if (config.hasMusic) engine.discoverCapability();

app.listen(config.port, () => {
  console.log(`[radio] http://localhost:${config.port}  station ${engine.stationInfo.name} (${engine.stationInfo.dial})`);
  console.log(`[radio] music: ${config.hasMusic ? config.musicEndpoint : 'not configured'}  dj: ${config.hasSpeech ? config.speechEndpoint : 'off'}`);
});
