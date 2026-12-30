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
import { situationBrief, rememberSpoken, styleTeaser } from './dj-context.js';

const WORDS_PER_SEC = 2.5;
const MAX_POOL = 5; // a pool is regenerated once 75% of it has aired

const fill = (tpl, vars) => tpl.replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? '');
const varsFor = (station) => ({
  station: station.name,
  blurb: station.blurb,
  style: styleTeaser(station.styles?.[0] ?? '') || station.blurb,
});

const metaKey = (stationId) => `filler:${stationId}`;
const spokenKey = (stationId) => `fillerSpoken:${stationId}`;
const bagKey = (stationId) => `fillerBag:${stationId}`;

/** Shuffle-bag of bank line indexes per station: a station never repeats a
 *  fallback line until the whole bank has aired, instead of the same line
 *  for the same stage every pool. */
const bagFor = (stationId, size) => {
  try {
    const raw = JSON.parse(store.getMeta(bagKey(stationId), '[]'));
    if (Array.isArray(raw) && raw.length && raw.every((n) => Number.isInteger(n) && n >= 0 && n < size)) return raw;
  } catch {
    /* fresh bag */
  }
  const bag = Array.from({ length: size }, (_, i) => i);
  for (let i = bag.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [bag[i], bag[j]] = [bag[j], bag[i]];
  }
  return bag;
};
const drawFromBag = (stationId, size) => {
  const bag = bagFor(stationId, size);
  const next = bag.shift() ?? 0;
  store.setMeta(bagKey(stationId), JSON.stringify(bag));
  return next;
};

const linesFor = (station) => DJ_FILLERS[station.id] ?? DJ_FILLERS.default;

/**
 * Human lanes for the chat-written clips: a concrete moment the DJ is
 * riffing on, so two pools don't say the same thing in different words.
 * Drawn without replacement per pool.
 */
const LANES = [
  'the listener is driving somewhere with no destination',
  'the listener just got home and the house is quiet',
  'the listener is working late and the room is dark',
  'the listener is cooking and the kitchen is the only lit room',
  'the listener is walking somewhere and the weather is doing something',
  'the listener is half-asleep and the radio is the only company',
  'the listener is stuck in traffic and the light keeps changing',
  'the listener is up too early and the street is empty',
  'the listener is cleaning up and the radio is the soundtrack',
  'the listener is in the car with the windows cracked',
  'the listener is reading and does not want the music to start yet',
  'the listener is between two plans and nowhere in particular',
];

/**
 * Pace a pool to the situation, not to a fixed shape. A short remaining gap
 * gets one or two short beats; a long render gets a longer arc. When the
 * buffer is already healthy, the DJ can talk about what's queued instead of
 * apologising for a gap that isn't there.
 */
const paceFor = (situation) => {
  // A cold first render is never really 15 seconds; floor the pace at 30s
  // so the pool has room to breathe, and cap it at the measured estimate.
  const remaining = Math.max(30, Math.min(90, situation.render.remainingSec ?? situation.render.estimateSec));
  const count = Math.min(MAX_POOL, Math.max(2, Math.round(remaining / 12)));
  const perClip = Math.min(12, Math.max(4, Math.round(remaining / Math.max(1, count))));
  const target = Math.min(30, Math.max(12, Math.round(perClip * WORDS_PER_SEC)));
  return { count, target, remaining };
};

/**
 * Build the clip plan for a pool from the live situation. Each clip gets a
 * distinct job (open, orient, look ahead, fill, close), a lane, and a word
 * target from the pace — and a fallback drawn from the shuffle-bag.
 */
const arcFor = (station, situation) => {
  const bank = linesFor(station);
  const { count, target, remaining } = paceFor(situation);
  const lanes = [...LANES].sort(() => Math.random() - 0.5).slice(0, count);
  const jobs = [
    'Open the gap: name the station and say what is happening right now, in plain words.',
    'Orient the listener: what this station is, what just played, or what is coming — use the facts given.',
    'Look ahead: tease the next track or the queue behind it, by title or style, without inventing anything.',
    'Fill the middle: one human beat from the lane given, no apology, no filler clichés.',
    'Close the gap: tell the listener the music is close, using the remaining-time fact if given.',
  ];
  return Array.from({ length: count }, (_, i) => ({
    job: jobs[Math.min(i, jobs.length - 1)],
    lane: lanes[i] ?? '',
    target,
    remaining,
    fallback: fill(bank[drawFromBag(station.id, bank.length)], varsFor(station)),
  }));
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

async function synthesizePool(station, situation) {
  const oldFiles = filesOf(station.id);
  const out = [];
  const arc = arcFor(station, situation);
  for (let i = 0; i < arc.length; i += 1) {
    let text = null;
    if (config.hasChat) {
      const brief = [
        situationBrief(situation, { lane: arc[i].lane, role: 'filler' }),
        `Clip ${i + 1} of ${arc.length}. Job: ${arc[i].job}`,
        `About ${arc[i].target} words, one or two sentences. Use only facts given above; invent no song titles.`,
      ].join('\n');
      try {
        text = await writeDJTalk({ brief });
      } catch (err) {
        if (err instanceof ErebineError && (err.status === 402 || err.status === 403)) {
          // Billing/permission: fall back for this clip; the rest still try.
          text = null;
        } else {
          // One retry with a stripped brief: the situation block is the
          // flakiest part of the prompt, and a plain beat still sounds live.
          try {
            text = await writeDJTalk({
              brief: `Station: ${station.name}. Vibe: ${station.blurb}\n${arc[i].job}\nOne spoken beat, about ${arc[i].target} words.`,
            });
          } catch {
            text = null;
          }
        }
      }
    }
    if (!text) text = arc[i].fallback;
    rememberSpoken(station.id, text);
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
export async function fillerFor(station, situation) {
  const live = liveList(station.id);
  const spoken = Number(store.getMeta(spokenKey(station.id), '0'));
  const stale = !live || spoken >= Math.ceil(live.length * 0.75);
  if (live && !stale) return live;
  // A synthesis is already running for this station. With a cached pool,
  // serve it instantly; without one, wait for the run — returning [] here
  // would leave a first-time TUNE IN silent while clips are being made.
  if (inFlight.has(station.id)) return live ?? (await inFlight.get(station.id));
  const run = synthesizePool(station, situation).finally(() => inFlight.delete(station.id));
  inFlight.set(station.id, run);
  return live ?? (await run);
}

/** Called by the player when a clip airs, so refresh cadence tracks reality. */
export function markFillerSpoken(stationId) {
  store.setMeta(spokenKey(stationId), String(Number(store.getMeta(spokenKey(stationId), '0')) + 1));
}

/** Warm the pool without blocking. Never throws. */
export function warmFiller(station, situation) {
  if (!config.hasSpeech || !config.dj.enabled) return;
  fillerFor(station, situation).catch(() => {});
}

/**
 * A fresh "still cutting" line for a gap longer than the pool, generated
 * from the live situation (elapsed vs estimate, what just aired) — never a
 * permanent per-station cache, so the DJ never says the same thing twice.
 */
export async function stillCuttingFor(station, situation) {
  if (!config.hasSpeech || !config.dj.enabled) return [];
  let text = null;
  if (config.hasChat) {
    try {
      text = await writeDJTalk({
        brief: [
          situationBrief(situation, { role: 'still' }),
          'About 15 to 25 words, one or two sentences. Reference the elapsed time or the queue if given; invent nothing.',
        ].join('\n'),
      });
    } catch {
      text = null;
    }
  }
  if (!text) {
    text = DJ_STILL_CUTTING[drawFromBag(`${station.id}:still`, DJ_STILL_CUTTING.length)];
  }
  rememberSpoken(station.id, text);
  try {
    const buffer = await speak(text);
    const file = `${crypto.randomUUID()}.mp3`;
    fs.writeFileSync(path.join(config.introDir, file), buffer);
    return [{ file, text }];
  } catch {
    return [];
  }
}

