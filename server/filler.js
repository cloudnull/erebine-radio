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
import { DJ_FILLERS } from './stations.js';

const WORDS_PER_SEC = 2.5;
const POOL_SIZE = 4; // a pool is regenerated once 75% of it has aired

const metaKey = (stationId) => `filler:${stationId}`;
const spokenKey = (stationId) => `fillerSpoken:${stationId}`;

const linesFor = (station) => DJ_FILLERS[station.id] ?? DJ_FILLERS.default;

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
  const target = Math.max(4, Math.round((renderSeconds || 30) * WORDS_PER_SEC));
  const oldFiles = filesOf(station.id);
  const out = [];
  for (let i = 0; i < POOL_SIZE; i += 1) {
    let text = null;
    if (config.hasChat) {
      const brief = [
        `Station: ${station.name}. Vibe: ${station.blurb}`,
        `Write ${POOL_SIZE > 1 ? `one of ${POOL_SIZE} alternative` : 'a'} short bits of DJ chatter for the gap before the first song of a set renders live.`,
        `The gap lasts about ${Math.round(renderSeconds || 30)} seconds, so aim for about ${target} words.`,
        i === 0 ? 'Open with the station name.' : `Do NOT open with the station name; vary the opening completely from: ${out.map((o) => o.text.slice(0, 40)).join(' | ')}`,
        'Vary rhythm and wording between takes; no two alike.',
      ].join('\n');
      try {
        text = await writeDJTalk({ brief });
      } catch (err) {
        if (err instanceof ErebineError && (err.status === 402 || err.status === 403)) break;
      }
    }
    if (!text) text = linesFor(station)[i % linesFor(station).length];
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
  if (inFlight.has(station.id)) return live ?? [];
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

