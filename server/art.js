/**
 * Album art: generated in the background, never on the music path.
 *
 * Art renders slowly (~40s live) and costs image tokens, so it runs
 * fire-and-forget after a track is queued. A track without art yet simply
 * shows its station fallback in the UI; when the art lands, the engine
 * publishes and the panel swaps it in. Failures are swallowed — art is
 * decorative, never a lost track.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from './config.js';
import { store } from './db.js';
import { generateImage } from './erebine.js';

const inFlight = new Set();

/** A short, square, text-free cover prompt from a track's style and title. */
export function artPromptFor({ title, stylePrompt, stationName }) {
  return [
    `Square album cover art for a song called "${title}".`,
    `Style: ${stylePrompt}.`,
    `Station mood: ${stationName}.`,
    'Painterly, moody, atmospheric. No text, no letters, no logos, no watermark.',
  ].join(' ');
}

const safeExt = (fmt) => (/^[a-z0-9]{1,10}$/i.test(fmt ?? '') ? fmt : 'png');

/** Generate and cache art for one track. Resolves true/false, never throws. */
export async function generateArtForTrack(track) {
  if (!config.albumArt || !config.hasImages || !track?.id) return false;
  if (inFlight.has(track.id)) return false;
  inFlight.add(track.id);
  try {
    const { buffer, meta } = await generateImage({
      prompt: artPromptFor({ title: track.title, stylePrompt: track.stylePrompt ?? '', stationName: track.station ?? '' }),
    });
    const file = `${crypto.randomUUID()}.${safeExt(meta.outputFormat)}`;
    fs.writeFileSync(path.join(config.artDir, file), buffer);
    return store.setArt(track.id, file);
  } catch (err) {
    console.warn('[radio] album art skipped:', err?.message ?? err);
    return false;
  } finally {
    inFlight.delete(track.id);
  }
}

/**
 * Station fallback art: one image per station, generated once and cached.
 * Used while a track's own art is still rendering (or if it never lands).
 */
export function stationArtPath(stationId) {
  const file = `${stationId}.png`;
  return fs.existsSync(path.join(config.artDir, file)) ? file : null;
}

export async function ensureStationArt(station) {
  if (!config.albumArt || !config.hasImages || !station?.id) return null;
  const existing = stationArtPath(station.id);
  if (existing) return existing;
  if (inFlight.has(`station:${station.id}`)) return null;
  inFlight.add(`station:${station.id}`);
  try {
    const { buffer } = await generateImage({
      prompt: `Square album cover art for a radio station called "${station.name}". ${station.blurb} Painterly, moody, atmospheric. No text, no letters, no logos, no watermark.`,
    });
    const file = `${station.id}.png`;
    fs.writeFileSync(path.join(config.artDir, file), buffer);
    return file;
  } catch (err) {
    console.warn('[radio] station art skipped:', err?.message ?? err);
    return null;
  } finally {
    inFlight.delete(`station:${station.id}`);
  }
}
