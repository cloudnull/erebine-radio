/**
 * The DJ's situation model: one compact, human-readable snapshot of what is
 * actually happening on the station right now, plus a durable memory of what
 * the DJ has already said.
 *
 * Every spoken line — filler, still-cutting, intros — is generated from this
 * instead of from a fixed stage template, so the voice can reference the
 * queue, the render in flight, the last song the listener heard, and the
 * hour of the day. The memory is what stops the voice from saying the same
 * thing twice: it survives pool regenerations and server restarts.
 */
import { store } from './db.js';
import { config } from './config.js';

const nowSec = () => Date.now() / 1000;
const SPOKEN_LIMIT = 12;

/** Local time-of-day band, for flavour: "it's 2am" lands differently than noon. */
export function timeBand(date = new Date()) {
  const h = date.getHours();
  if (h < 5) return 'deep night, most of the world asleep';
  if (h < 8) return 'early morning, the first light';
  if (h < 12) return 'late morning';
  if (h < 17) return 'afternoon';
  if (h < 21) return 'evening, the day winding down';
  return 'late night';
}

/** First two attributes of a style prompt, as a teaser ("synthwave, 96 BPM"). */
export function styleTeaser(style) {
  if (!style) return '';
  return String(style).split(',').slice(0, 2).join(', ').trim();
}

const spokenKey = (stationId) => `djSpoken:${stationId}`;

/** The last few lines the DJ said on this station, most recent last. */
export function avoidList(stationId) {
  try {
    const raw = JSON.parse(store.getMeta(spokenKey(stationId), '[]'));
    return Array.isArray(raw) ? raw.filter((t) => typeof t === 'string' && t) : [];
  } catch {
    return [];
  }
}

/** Record a line the DJ just spoke, keeping only the most recent few. */
export function rememberSpoken(stationId, text) {
  if (!text || !stationId) return;
  const list = avoidList(stationId);
  list.push(String(text).slice(0, 300));
  store.setMeta(spokenKey(stationId), JSON.stringify(list.slice(-SPOKEN_LIMIT)));
}

/**
 * Build the situation for a generation. `engine` is the live RadioEngine;
 * `phase` says what the line is for: 'gap' (filler while a track renders),
 * 'still' (long gap, pool exhausted), 'intro' (announcing a track).
 */
export function buildSituation(engine, station, phase = 'gap') {
  const hourAgo = nowSec() - 3600;
  const used = store.generationsSince(hourAgo);
  const upcoming = engine.upcoming
    .map((id) => store.get(id))
    .filter(Boolean)
    .slice(0, 3);
  const recent = store.played(3).map((t) => t.title).filter(Boolean);
  const nowPlaying = engine.nowPlaying ? store.get(engine.nowPlaying) : null;
  const rendering = engine.rendering > 0;
  const elapsed = rendering ? Math.max(0, Math.round(nowSec() - engine.renderStartedAt)) : 0;
  const estimate = engine.renderEstimate;
  const bufferDepth = engine.upcoming.length;
  const budgetLeft = Math.max(0, config.tracksPerHour - used - engine.reserved);

  return {
    phase,
    station: { id: station.id, name: station.name, dial: station.dial, blurb: station.blurb },
    time: timeBand(),
    render: {
      active: rendering,
      elapsedSec: elapsed,
      estimateSec: estimate,
      remainingSec: rendering ? Math.max(0, estimate - elapsed) : null,
      trackSeconds: config.durationSeconds,
    },
    buffer: {
      depth: bufferDepth,
      lookahead: config.lookahead,
      healthy: bufferDepth >= Math.max(1, config.lookahead - 1),
      pendingRequests: store.pendingRequests(),
    },
    nowPlaying: nowPlaying ? { title: nowPlaying.title, style: styleTeaser(nowPlaying.style_prompt) } : null,
    next: upcoming[0] ? { title: upcoming[0].title, style: styleTeaser(upcoming[0].style_prompt) } : null,
    queued: upcoming.slice(1).map((t) => ({ title: t.title, style: styleTeaser(t.style_prompt) })),
    recent,
    budget: { used, cap: config.tracksPerHour, left: budgetLeft },
    listeners: engine.listeners,
    avoid: avoidList(station.id),
  };
}

/**
 * Render a situation as a compact brief for the chat endpoint. The DJ is
 * told what is true, what just happened, and what is coming — and what it
 * must not repeat.
 */
export function situationBrief(situation, { lane = '', role = 'filler' } = {}) {
  const s = situation;
  const lines = [];
  lines.push(`Station: ${s.station.name} (${s.station.dial}). Vibe: ${s.station.blurb}. It is ${s.time}.`);
  if (s.render.active) {
    lines.push(
      `A track is rendering right now: ${s.render.elapsedSec} seconds in, about ${s.render.estimateSec} seconds typical, so roughly ${s.render.remainingSec} seconds to go.`,
    );
  } else if (s.phase === 'gap' && !s.next) {
    lines.push('No track is rendering yet — the listener just tuned in and the first cut is about to start.');
  } else if (s.next) {
    lines.push(`The next track is already rendered and ready: "${s.next.title}" (${s.next.style || 'no style note'}).`);
  } else {
    lines.push('Nothing is rendered yet; the first track is being cut.');
  }
  if (s.nowPlaying) lines.push(`Right now the listener is hearing "${s.nowPlaying.title}".`);
  if (s.next && !s.render.active) lines.push(`Up next: "${s.next.title}".`);
  if (s.queued.length) lines.push(`Behind it in the queue: ${s.queued.map((t) => `"${t.title}"`).join(', ')}.`);
  if (s.buffer.pendingRequests) lines.push(`${s.buffer.pendingRequests} listener request(s) are waiting to jump the queue.`);
  if (s.recent.length) lines.push(`Recently aired: ${s.recent.map((t) => `"${t}"`).join(', ')}.`);
  if (s.budget.left <= 3) lines.push(`Generation budget is nearly spent (${s.budget.left} left this hour), so the station is playing its library out.`);
  if (s.listeners > 1) lines.push(`${s.listeners} listeners are tuned in.`);
  if (lane) lines.push(`Human angle: ${lane}.`);
  if (role === 'intro') {
    lines.push('Introduce the next song, naming it. Bridge from what just played when one is given.');
  } else if (role === 'still') {
    lines.push('The gap is longer than expected. One honest, unhurried beat — no apology, no fake urgency.');
  } else {
    lines.push('Talk over the gap like a real DJ filling time between songs.');
  }
  if (s.avoid.length) {
    lines.push(`Do not repeat, paraphrase, or echo any of these lines the DJ already said: ${s.avoid.join(' / ')}`);
  }
  return lines.join('\n');
}
