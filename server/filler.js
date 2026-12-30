/**
 * Talking-head clips, cached on disk per station.
 *
 * The point of these is latency: a track takes tens of seconds to render, but
 * speech takes under a second, so the dial can be talking before the first song
 * exists. Lines come from the chat endpoint (fresh every pool) with the static
 * DJ_FILLERS bank as fallback, so the voice never falls back to repeating the
 * same three sentences session after session.
 *
 * A pool is written to cover the *measured* render time for the station —
 * the engine tracks actual wall-clock render seconds — so talk ends about when
 * the music lands instead of looping into silence.
 *
 * Serving stays instant: while a fresh pool regenerates, the previous complete
 * pool keeps serving; a half-written pool never goes out.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from './config.js';
import { store } from './db.js';
import { speak, writeDJTalk, ErebineError } from './erebine.js';
import { DJ_FILLERS, DJ_STILL_CUTTING } from './stations.js';

const WORDS_PER_SEC = 2.5;
const POOL_SIZE = 4; // a pool is regenerated once 75% of it has aired

/** First two attributes of a style prompt, as a teaser ("synthwave, 104 BPM"). */
const styleTeaser = (station) => {
  const first = station.styles?.[0] ?? '';
  return first.split(',').slice(0, 2).join(', ').trim() || station.blurb;
};
const fill = (tpl, vars) => tpl.replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? '');
const varsFor = (station) => ({
  station: station.name,
  blurb: station.blurb,
  style: styleTeaser(station),
});

const metaKey = (stationId) => `filler:${stationId}`;
const spokenKey = (stationId) => `fillerSpoken:${stationId}`;

const linesFor = (station) => DJ_FILLERS[station.id] ?? DJ_FILLERS.default;

/** The staged arc of a pool: welcome, vibe, teaser, human beat. */
const arcFor = (station, renderSeconds) => {
  const bank = linesFor(station);
  // One or two spoken sentences per clip, never an essay: a DJ beat is
  // ~15-30 words, and the pool only needs to span the render, not fill it
  // with monologue. The word budget is also the hard cap on a clip's length.
  const perClip = Math.min(12, Math.max(4, Math.round((renderSeconds || 30) / POOL_SIZE)));
  const target = Math.min(28, Math.max(10, Math.round(perClip * WORDS_PER_SEC)));
  const stages = [
    'Open with the station name and say the first track is being cut right now.',
    'Do NOT open with the station name. Say what this station is about, in one line, from the vibe given.',
    `Do NOT open with the station name. Tease the first cut: ${styleTeaser(station)}. One line.`,
    'Do NOT open with the station name. A human beat while it finishes: tell the listener to hang tight, one line, no apology.',
  ];
  return stages.map((stage, i) => ({ stage, target, fallback: fill(bank[i % bank.length] ?? bank[0], varsFor(station)) }));
};

function liveList(stationId) {
  const raw = store.getMeta(metaKey(stationId));
  if (!raw) return null;
  try {
    const list = JSON.parse(raw);
    // A stale row pointing at a deleted file would give the player a 404.
    if (Array.isArray(list) && list.length && list.every((f) => fs.existsSync(path.join(config.introDir, f.file)))) {
      return list;
    }
  } catch {
    /* regenerate */
  }
  return null;
}

const filesOf = (stationId) => (liveList(stationId) ?? []).map((f) => f.file);

async function synthesizePool(station, renderSeconds) {
  const oldFiles = filesOf(station.id);
  const out = [];
  const arc = arcFor(station, renderSeconds);
  for (let i = 0; i < POOL_SIZE; i += 1) {
    let text = null;
    if (config.hasChat) {
      const brief = [
        `Station: ${station.name}. Vibe: ${station.blurb}`,
        `This is clip ${i + 1} of ${POOL_SIZE} for the gap before the first song renders live. The whole gap lasts about ${Math.round(renderSeconds || 30)} seconds, so this clip should be about ${arc[i].target} words.`,
        arc[i].stage,
        out.length ? `Vary the opening from the previous clips: ${out.map((o) => o.text.slice(0, 40)).join(' | ')}` : '',
        'One spoken beat, like a real DJ filling a gap. No two clips alike.',
      ].filter(Boolean).join('\n');
      try {
        text = await writeDJTalk({ brief });
      } catch (err) {
        if (err instanceof ErebineError && (err.status === 402 || err.status === 403)) break;
      }
    }
    if (!text) text = arc[i].fallback;
    try {
      const buffer = await speak(text);
      const file = `${crypto.randomUUID()}.mp3`;
      fs.writeFileSync(path.join(config.introDir, file), buffer);
      out.push({ file, text });
    } catch {
      /* skip this line; a partial pool still beats silence */
    }
  }
  if (!out.length) return liveList(station.id); // keep serving the old pool
  store.setMeta(metaKey(station.id), JSON.stringify(out));
  store.setMeta(spokenKey(station.id), '0');
  // Old pool is no longer referenced by meta; sweep its files.
  for (const file of oldFiles) {
    if (out.some((o) => o.file === file)) continue;
    fs.rm(path.join(config.introDir, file), { force: true }, () => {});
  }
  return out;
}

const inFlight = new Map();

/**
 * Clips for a station. Returns whatever complete pool exists immediately if one
 * is fresh; regenerates in the background when the pool is missing or mostly
 * aired, so the caller never waits on the chat endpoint.
 */
export async function fillerFor(station, renderSeconds = 30) {
  const live = liveList(station.id);
  const spoken = Number(store.getMeta(spokenKey(station.id), '0'));
  const stale = !live || spoken >= Math.ceil(live.length * 0.75);
  if (live && !stale) return live;
  // A synthesis is already running for this station. With a cached pool,
  // serve it instantly; without one, wait for the run — returning [] here
  // would leave a first-time TUNE IN silent while clips are being made.
  if (inFlight.has(station.id)) return live ?? (await inFlight.get(station.id));
  const run = synthesizePool(station, renderSeconds).finally(() => inFlight.delete(station.id));
  inFlight.set(station.id, run);
  return live ?? (await run);
}

/** Called by the player when a clip airs, so refresh cadence tracks reality. */
export function markFillerSpoken(stationId) {
  store.setMeta(spokenKey(stationId), String(Number(store.getMeta(spokenKey(stationId), '0')) + 1));
}

/** Warm the pool without blocking. Never throws. */
export function warmFiller(station, renderSeconds) {
  if (!config.hasSpeech || !config.dj.enabled) return;
  fillerFor(station, renderSeconds).catch(() => {});
}

const stillKey = (stationId) => `stillCutting:${stationId}`;
let stillCursor = 0;

/**
 * One short "still cutting" line for gaps longer than the pool, cached per
 * station. The client calls this when the pool is exhausted and the render
 * still hasn't landed; it costs one speech call per station, ever.
 */
export async function stillCuttingFor(station) {
  if (!config.hasSpeech || !config.dj.enabled) return [];
  const cached = store.getMeta(stillKey(station.id));
  if (cached) {
    try {
      const clip = JSON.parse(cached);
      if (clip?.file && fs.existsSync(path.join(config.introDir, clip.file))) return [clip];
    } catch {
      /* regenerate */
    }
  }
  const text = DJ_STILL_CUTTING[stillCursor++ % DJ_STILL_CUTTING.length];
  try {
    const buffer = await speak(text);
    const file = `${crypto.randomUUID()}.mp3`;
    fs.writeFileSync(path.join(config.introDir, file), buffer);
    const clip = { file, text };
    store.setMeta(stillKey(station.id), JSON.stringify(clip));
    return [clip];
  } catch {
    return [];
  }
}

