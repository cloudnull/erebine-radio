/**
 * Configuration, straight from the environment.
 *
 * Required:  EREBINE_API_KEY, EREBINE_PROJECT_ID, EREBINE_MUSIC_ENDPOINT
 * Optional:  EREBINE_SPEECH_ENDPOINT  — without it the radio still plays, just with no DJ voice.
 *
 * A music endpoint (task_mode "music_generation") and a speech endpoint
 * (task_mode "speech") cannot be the same endpoint: task_mode is single-valued,
 * and each route rejects the wrong one (400 model_not_music_generation /
 * 400 model_not_speech). So there are two slugs here by design.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(here, '..');

const str = (key, fallback = '') => String(process.env[key] ?? fallback).trim();
const num = (key, fallback) => {
  const n = Number(process.env[key]);
  return Number.isFinite(n) ? n : fallback;
};
const flag = (key, fallback) => {
  const v = process.env[key];
  if (v === undefined || v.trim() === '') return fallback;
  return /^(1|true|yes|on)$/i.test(v.trim());
};
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

const apiBase = str('EREBINE_API_BASE', 'https://api.erebine.ai').replace(/\/+$/, '');
const projectId = str('EREBINE_PROJECT_ID');
const musicEndpoint = str('EREBINE_MUSIC_ENDPOINT');
const speechEndpoint = str('EREBINE_SPEECH_ENDPOINT');
const chatEndpoint = str('EREBINE_CHAT_ENDPOINT');
const imageEndpoint = str('EREBINE_IMAGE_ENDPOINT');
const apiKey = str('EREBINE_API_KEY');

const dataDir = path.resolve(ROOT, str('DATA_DIR', 'data'));
const trackDir = path.join(dataDir, 'tracks');
const introDir = path.join(dataDir, 'intros');
const artDir = path.join(dataDir, 'art');

// ACE-Step 1.5 accepts 10-300 whole seconds; the model's own default is 180.
// Shorter tracks = cheaper radio (output bills 1000 tokens per second of audio),
// but a 150s cap visibly cuts the outro — use the model's default unless cost
// is the binding constraint.
const durationSeconds = clamp(Math.round(num('DURATION_SECONDS', 180)), 10, 300);

export const config = {
  port: num('PORT', 8787),
  dataDir,
  trackDir,
  introDir,
  artDir,
  dbPath: path.join(dataDir, 'radio.sqlite'),
  webDist: path.resolve(ROOT, 'dist'),

  apiBase,
  apiKey,
  projectId,
  musicEndpoint,
  speechEndpoint,
  chatEndpoint,
  imageEndpoint,

  /** POST /v1/music/generations on the music endpoint. */
  musicUrl: `${apiBase}/${projectId}/${musicEndpoint}/v1/music/generations`,
  /** GET /v1/music/generations (capability discovery) on the music endpoint. */
  modelsUrl: `${apiBase}/${projectId}/${musicEndpoint}/v1/models`,
  /** Project endpoint listing, for auto-discovering slugs. */
  endpointsUrl: `${apiBase}/${projectId}/v1/endpoints`,
  /** POST /v1/images/generations on the image endpoint. */
  imageUrl: `${apiBase}/${projectId}/${imageEndpoint}/v1/images/generations`,

  /** A track costs a credit hold before dispatch, so a stuck loop is real money. */
  durationSeconds,
  lookahead: clamp(num('LOOKAHEAD', 3), 1, 6),
  tracksPerHour: clamp(num('TRACKS_PER_HOUR', 24), 1, 60),
  maxConcurrentRenders: clamp(num('MAX_CONCURRENT_RENDERS', 1), 1, 4),
  /** Soft limit on listener-initiated skips per rolling hour. */
  skipsPerHour: clamp(num('SKIPS_PER_HOUR', 3), 0, 60),
  musicTimeoutMs: clamp(num('MUSIC_TIMEOUT_MS', 420_000), 15_000, 1_800_000),
  speechTimeoutMs: clamp(num('SPEECH_TIMEOUT_MS', 30_000), 2_000, 120_000),
  imageTimeoutMs: clamp(num('IMAGE_TIMEOUT_MS', 180_000), 15_000, 600_000),
  /** Album art per track (image_generation endpoint). Off without a slug. */
  albumArt: flag('ALBUM_ART', true),

  /** Generate only while a browser is listening, so an idle tab cannot bill you. */
  standbyWhenIdle: flag('STANDBY_WHEN_IDLE', true),

  dj: {
    enabled: flag('DJ_ENABLED', true),
    voice: str('DJ_VOICE', 'alloy'),
    speed: clamp(num('DJ_SPEED', 1.0), 0.25, 4.0),
    voiceOnly: flag('DJ_VOICE_ONLY', false),
  },
};

/** Speech is a bonus, music is the whole point. */
config.hasSpeech = Boolean(apiKey && projectId && speechEndpoint);
config.hasMusic = Boolean(apiKey && projectId && musicEndpoint);
/** Optional: fresh lyrics per song. Without it the built-in lyric bank is used. */
config.hasChat = Boolean(apiKey && projectId && chatEndpoint);
/** Optional: album art. Without it the UI shows a station placeholder. */
config.hasImages = Boolean(apiKey && projectId && imageEndpoint);

config.missing = [
  ...(!apiKey ? ['EREBINE_API_KEY'] : []),
  ...(!projectId ? ['EREBINE_PROJECT_ID'] : []),
  ...(!musicEndpoint ? ['EREBINE_MUSIC_ENDPOINT'] : []),
];

export function ensureDataDirs() {
  for (const dir of [config.dataDir, config.trackDir, config.introDir, config.artDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

/** Never print the key. */
export function redact(text) {
  if (!text || !apiKey) return text;
  return String(text).split(apiKey).join('ere_***');
}
