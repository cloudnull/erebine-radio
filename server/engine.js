/**
 * The engine: keeps `lookahead` finished tracks ahead of the player at all times.
 *
 * That prefetch buffer is what makes it feel like radio instead of a request
 * button — the next track is already rendered when the current one ends, so
 * auto-advance never waits on a GPU.
 *
 * Three guardrails, because every track is a paid generation:
 *   - a rolling per-hour cap, past which the station plays its library out
 *   - a render concurrency limit (the platform default is 2 per project)
 *   - standby when no browser is connected, so an idle tab costs nothing
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from './config.js';
import { store } from './db.js';
import { STATIONS, stationById, registerStation, unregisterStation, nextDial, allStations, LYRIC_BANK, DJ_OPENERS, DJ_STATION_CHANGES, DJ_BRIDGES } from './stations.js';
import { generateTrack, speak, writeLyrics, writeDJTalk, ErebineError } from './erebine.js';
import { warmFiller } from './filler.js';
import { generateArtForTrack } from './art.js';
import { buildSituation, situationBrief, rememberSpoken, styleTeaser } from './dj-context.js';

const HOUR = 3600;
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
const nowSec = () => Date.now() / 1000;
const fill = (tpl, vars) => tpl.replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? '');

class RadioEngine {
  constructor() {
    /** @type {string[]} ids of ready tracks, in play order */
    this.upcoming = [];
    this.rendering = 0;
    /** Generations in flight, counted against the hourly cap before they land. */
    this.reserved = 0;
    this.listeners = 0;
    this.lastBeat = 0;
    this.station = store.getMeta('station', STATIONS[0].id);
    this.paused = false;
    this.nowPlaying = null;
    this.status = 'starting';
    this.lastError = null;
    this.backfillWarned = false;
    this.capacityRetryAt = 0;
    /** Last DJ template used, so consecutive intros never repeat verbatim. */
    this.lastTemplate = null;
    /** Last intro text spoken, so a fresh chat-written intro avoids it. */
    this.lastIntroText = null;
    /** Skip timestamps, pruned to the rolling hour. Soft limit; resets on restart. */
    this.skips = [];
    /** EMA of measured render seconds; drives how long filler talk should run. */
    this.renderAvgSec = 0;
    /** Wall-clock (seconds) when the current render batch started. */
    this.renderStartedAt = 0;
    this.timers = new Set();
    this.subscribers = new Set();
  }

  // ---- public ----------------------------------------------------------

  get stationInfo() {
    return stationById(this.station) ?? STATIONS[0];
  }

  setStation(id) {
    const next = stationById(id);
    if (!next) return null;
    if (next.id === this.station) return this.stationPublic;
    this.station = next.id;
    store.setMeta('station', next.id);
    // Clear the old rotation: bridging with it would play minutes of the
    // station the listener just left. No dead air either way — the player
    // talks over the gap with filler clips until this station renders.
    this.upcoming = [];
    this.announceNext = 'station';
    warmFiller(next, this.djSituation('gap'));
    // Publish synchronously: clients must see the empty queue and the new
    // station before they decide what to play, not on the next 2s tick.
    this.publish();
    this.kick();
    return { id: next.id, name: next.name, dial: next.dial, blurb: next.blurb };
  }

  /**
   * Requeue a library track: put it at the front of upcoming so it plays
   * next. No generation cost — the audio is already cached locally (or
   * refreshable from its signed URL). Returns the row, or null if unknown.
   */
  requeue(id) {
    const track = store.get(id);
    if (!track || track.state !== 'ready' || !track.filename) return null;
    // Requeueing the track that is already playing is a no-op; anything else
    // goes to the front so it plays next.
    if (track.id !== this.nowPlaying) {
      this.upcoming = [track.id, ...this.upcoming.filter((t) => t !== track.id)];
    }
    this.kick();
    this.publish();
    return track;
  }

  /** A listener asked for one song. Jumps the queue. */
  request({ prompt, lyrics, title }) {
    const id = crypto.randomUUID();
    store.queueRequest({ id, prompt, lyrics, title, station: this.station });
    this.kick();
    return id;
  }

  setPaused(paused) {
    this.paused = Boolean(paused);
    this.status = this.paused ? 'paused' : this.status;
    this.kick();
    this.publish();
  }

  /** Called by the player when a track actually starts, so history is truthful. */
  markPlayed(trackId) {
    const track = store.get(trackId);
    if (!track || track.state !== 'ready') return null;
    this.nowPlaying = trackId;
    store.logPlay(trackId, track.station);
    this.upcoming = this.upcoming.filter((id) => id !== trackId);
    this.kick();
    this.publish();
    return track;
  }

  /** @returns {{track: object|null, reason?: string}} */
  skip() {
    if (this.skipsLeft <= 0) return { track: null, reason: 'limit' };
    const next = this.upcoming.shift();
    if (!next) return { track: null, reason: 'empty' };
    this.skips.push(nowSec());
    this.nowPlaying = next;
    const track = store.get(next);
    if (track) store.logPlay(next, track.station);
    this.kick();
    this.publish();
    return track;
  }

  /**
   * Expected wall-clock seconds to render one track. Measured when we have
   * data; before that, a conservative guess (XL SFT took ~17s for 10s of audio
   * and ~45s for 150s — fixed overhead dominates, so don't scale with length).
   */
  get renderEstimate() {
    if (this.renderAvgSec) return Math.min(240, Math.round(this.renderAvgSec));
    return Math.max(15, Math.round(config.durationSeconds * 0.35));
  }

  /** Live situation for DJ copy generation (see server/dj-context.js).
   *  The station defaults to the current one; filler for another station
   *  (e.g. a flip in flight) must describe *that* station. */
  djSituation(phase = 'gap', station = this.stationInfo) {
    return buildSituation(this, station, phase);
  }

  heartbeat(listeners) {
    this.listeners = listeners;
    this.lastBeat = nowSec();
    // First listener warms the talking-head pool so ON AIR is instant. Warming
    // on every beat is cheap: fillerFor serves a fresh pool without synthesis.
    if (this.listeners > 0) warmFiller(this.stationInfo, this.djSituation('gap'));
    this.kick();
  }

  get skipsLeft() {
    const cutoff = nowSec() - HOUR;
    this.skips = this.skips.filter((t) => t > cutoff);
    return Math.max(0, config.skipsPerHour - this.skips.length);
  }

  get idle() {
    if (!config.standbyWhenIdle) return false;
    return nowSec() - this.lastBeat > 20;
  }

  /** What the client needs about a station: label, dial, one-line blurb. */
  get stationPublic() {
    const s = this.stationInfo;
    return { id: s.id, name: s.name, dial: s.dial, blurb: s.blurb };
  }

  snapshot() {
    const hourAgo = nowSec() - HOUR;
    const used = store.generationsSince(hourAgo);
    return {
      status: this.statusText,
      station: this.stationPublic,
      paused: this.paused,
      idle: this.idle,
      listeners: this.listeners,
      nowPlaying: this.nowPlaying ? view(store.get(this.nowPlaying)) : null,
      upcoming: this.upcoming.map((id) => view(store.get(id))).filter(Boolean),
      library: store.library(40).map(view),
      recent: store.played(10).map(view),
      budget: {
        used,
        cap: config.tracksPerHour,
        remaining: Math.max(0, config.tracksPerHour - used),
        tokens: store.usageSince(hourAgo),
        durationSeconds: config.durationSeconds,
        lookahead: config.lookahead,
      },
      pendingRequests: store.pendingRequests(),
      // Pure state surfacing for the waiting UI: how long a render takes on
      // average, and how long this one has been running.
      renderEstimateSec: this.renderEstimate,
      renderElapsedSec: this.rendering > 0 ? Math.max(0, Math.round(nowSec() - this.renderStartedAt)) : 0,
      dj: config.hasSpeech && config.dj.enabled,
      skipsLeft: this.skipsLeft,
      skipsPerHour: config.skipsPerHour,
      capability: this.capability ?? null,
      lastError: this.lastError,
    };
  }

  get statusText() {
    if (this.paused) return 'paused';
    if (!config.hasMusic) return 'unconfigured';
    if (this.idle) return 'standby';
    if (this.rendering > 0) return 'rendering';
    if (this.budgetExhausted) return 'backfill';
    return 'on-air';
  }

  get budgetExhausted() {
    return store.generationsSince(nowSec() - HOUR) + this.reserved >= config.tracksPerHour;
  }

  subscribe(fn) {
    this.subscribers.add(fn);
    return () => this.subscribers.delete(fn);
  }

  publish() {
    const snap = this.snapshot();
    for (const fn of this.subscribers) {
      try {
        fn(snap);
      } catch {
        this.subscribers.delete(fn);
      }
    }
  }

  async discoverCapability() {
    try {
      const { musicCapability } = await import('./erebine.js');
      const cap = await musicCapability();
      this.capability = cap;
      if (cap?.max_duration_seconds) {
        config.durationSeconds = Math.min(config.durationSeconds, cap.max_duration_seconds);
      }
      return cap;
    } catch (err) {
      this.capability = null;
      this.lastError = `Capability check: ${new ErebineError(err.message).toString()}`;
      return null;
    }
  }

  start() {
    store.requeueStale();
    // Listener-created stations live in SQLite; register them so the dial has them.
    for (const s of store.customStations()) registerStation(s);
    // Restore yesterday's library so a restart resumes a real station.
    const restored = store.readyForStation(this.stationInfo.id, config.lookahead);
    for (const t of restored) if (!this.upcoming.includes(t.id)) this.upcoming.push(t.id);

    this.loop = setInterval(() => this.tick(), 2000);
    this.tick();
  }

  stop() {
    clearInterval(this.loop);
    for (const t of this.timers) clearTimeout(t);
  }

  /** Nudge the loop after a state change instead of waiting for the next tick. */
  kick() {
    if (this.kickTimer) {
      clearTimeout(this.kickTimer);
      this.timers.delete(this.kickTimer);
    }
    this.kickTimer = setTimeout(() => {
      this.timers.delete(this.kickTimer);
      this.tick();
    }, 120);
    this.timers.add(this.kickTimer);
  }

  // ---- internals -------------------------------------------------------

  tick() {
    this.publish();
    if (!config.hasMusic || this.paused || this.idle) return;
    if (nowSec() < this.capacityRetryAt) return;

    while (this.upcoming.length + this.rendering < config.lookahead) {
      if (this.rendering >= config.maxConcurrentRenders) break;
      if (this.budgetExhausted) {
        this.backfill();
        return;
      }
      this.renderOne().catch((err) => this.onRenderError(err));
    }
  }

  /** No budget left: recycle the library so the station still has a next track. */
  backfill() {
    const pool = [...store.readyForStation(this.stationInfo.id, 25), ...store.library(25)];
    const unique = [...new Map(pool.map((t) => [t.id, t])).values()];
    for (const t of unique) {
      if (this.upcoming.length >= config.lookahead) break;
      if (!this.upcoming.includes(t.id) && t.id !== this.nowPlaying) this.upcoming.push(t.id);
    }
    if (!unique.length && !this.backfillWarned) {
      this.backfillWarned = true;
      this.lastError =
        'Hourly generation cap reached and the library is empty. Raise TRACKS_PER_HOUR or wait for the window to roll over.';
    }
  }

  /**
   * Counters increment before the first await on purpose: an async body runs
   * synchronously up to that point, so tick()'s while loop sees the reservation
   * immediately and cannot spawn more renders than maxConcurrentRenders allows.
   */
  async renderOne() {
    if (this.rendering === 0) this.renderStartedAt = nowSec();
    this.rendering += 1;
    this.reserved += 1;
    const id = crypto.randomUUID();
    let job = null;
    try {
      job = await this.nextJob();
      const t0 = Date.now();
      const { buffer, meta } = await generateTrack({
        prompt: job.prompt,
        lyrics: job.lyrics,
        duration: job.duration,
      });
      const sec = (Date.now() - t0) / 1000;
      this.renderAvgSec = this.renderAvgSec ? this.renderAvgSec * 0.7 + sec * 0.3 : sec;
      // output_format comes off the wire; keep it from steering the write path.
      const fmt = /^[a-z0-9]{1,10}$/i.test(meta.outputFormat ?? '') ? meta.outputFormat : 'mp3';
      const filename = `${id}.${fmt}`;
      fs.writeFileSync(path.join(config.trackDir, filename), buffer);

      let intro = null;
      if (job.announce) intro = await this.makeIntro(job, id);

      store.addTrack({
        id,
        station: job.station,
        title: job.title,
        stylePrompt: job.prompt,
        lyrics: job.lyrics ?? '',
        lyricsSource: job.lyricsSource ?? 'bank',
        filename,
        duration: meta.duration ?? job.duration,
        requestedAt: job.requestedAt,
        seed: meta.seed,
        sampleRate: meta.sampleRate,
        channels: meta.channels,
        outputFormat: meta.outputFormat,
        intro,
        announce: job.announce,
        tokensInput: meta.tokensInput,
        tokensOutput: meta.tokensOutput,
        state: 'ready',
        sourceUrl: meta.sourceUrl,
        sourceExpiresAt: meta.sourceExpiresAt,
      });

      // A listener request goes next; everything else queues at the back.
      // Guard: a render that started before a station flip must not land in
      // the new station's queue — the listener just left that station.
      if (job.station !== this.station) {
        store.dropTrack(id);
        return;
      }
      if (job.priority) this.upcoming.unshift(id);
      else this.upcoming.push(id);

      // Album art is decorative and slow: generate it in the background so
      // the music pipeline never waits on it. When it lands, publish so the
      // Now Playing panel swaps it in.
      void generateArtForTrack({
        id,
        title: job.title,
        stylePrompt: job.prompt,
        station: (stationById(job.station) ?? this.stationInfo).name,
      }).then((ok) => {
        if (ok) this.publish();
      });

      this.lastError = null;
      this.backfillWarned = false;
    } catch (err) {
      if (job?.requestId) store.dropRequest(job.requestId);
      throw err;
    } finally {
      this.rendering -= 1;
      this.reserved -= 1;
      this.kick();
    }
  }

  /**
   * What to render next: a listener request wins, otherwise the next style in
   * the station rotation.
   */
  async nextJob() {
    // Claimed synchronously, before any await, so two concurrent renders can
    // never pick up the same listener request and pay for it twice.
    const requested = store.claimRequest();
    if (requested) {
      return {
        requestId: requested.id,
        priority: true,
        station: requested.station ?? this.stationInfo.id,
        prompt: (requested.prompt || this.stationInfo.styles[0]).slice(0, 512),
        lyrics: requested.lyrics?.slice(0, 4096) ?? '',
        lyricsSource: requested.lyrics ? 'listener' : 'instrumental',
        title: requested.title || 'Listener request',
        duration: config.durationSeconds,
        announce: true,
        requestedAt: requested.created_at,
      };
    }

    const station = this.stationInfo;
    const prompt = pick(station.styles);
    const instrumental = Math.random() < station.instrumentalBias;
    let lyrics = '';
    let lyricsSource = 'instrumental';
    let title = null;

    if (!instrumental) {
      const banked = pick(LYRIC_BANK.filter((l) => l.moods.some((m) => station.moods.includes(m))))
        ?? pick(LYRIC_BANK);
      lyrics = banked.lyrics;
      title = banked.title;
      lyricsSource = 'bank';

      if (config.hasChat) {
        try {
          lyrics = await writeLyrics({ prompt, duration: config.durationSeconds });
          title = titleFromLyrics(lyrics, station);
          lyricsSource = 'chat';
        } catch {
          /* keep the banked lyric — a lyric model failing must never stop the music */
        }
      }
    } else {
      title = `${pick(station.words)} ${pick(['Study', 'Sketch', 'Movement', 'Drift', 'Sequence', 'Interlude'])}`;
    }

    const announce = this.shouldAnnounce();
    return {
      station: station.id,
      prompt,
      lyrics,
      lyricsSource,
      title: title ?? pick(station.words),
      duration: config.durationSeconds,
      announce,
      requestedAt: nowSec(),
    };
  }

  shouldAnnounce() {
    if (!config.hasSpeech || !config.dj.enabled) return false;
    // Every track gets introduced: the DJ talk is what makes the station feel
    // live, and it costs under a second of speech against a multi-second render.
    if (config.dj.voiceOnly) return Boolean(this.announceNext);
    return true;
  }

  async makeIntro(job, trackId) {
    const station = stationById(job.station) ?? this.stationInfo;
    // Bridge from what just played, when we know it and it is on this station.
    const prev = this.nowPlaying && this.nowPlaying !== trackId ? store.get(this.nowPlaying) : null;
    const bridge = prev && prev.station === job.station && prev.id !== trackId ? prev : null;
    let pool = DJ_OPENERS;
    if (this.announceNext === 'station') pool = DJ_STATION_CHANGES;
    else if (bridge) pool = DJ_BRIDGES;
    // Never repeat the same template twice in a row — a listener hears the
    // difference even when the title changes.
    let template = pick(pool);
    if (pool.length > 1 && template === this.lastTemplate) {
      template = pool[(pool.indexOf(template) + 1) % pool.length];
    }
    this.lastTemplate = template;
    let text = fill(template, {
      station: station.name,
      title: job.title,
      blurb: station.blurb,
      prev: bridge?.title ?? '',
    });
    this.announceNext = null;
    // Fresh intros from the live situation when a chat endpoint is available:
    // the DJ knows what just played, what is next, how deep the buffer is,
    // and what it has already said. The template stays as the fallback — a
    // chat failure must never cost a track.
    if (config.hasChat) {
      try {
        const situation = this.djSituation('intro');
        const brief = [
          situationBrief(situation, { role: 'intro' }),
          `Introduce this song: "${job.title}" (${styleTeaser(job.prompt) || 'style not noted'}). ${
            bridge ? `The previous song was "${bridge.title}" — bridge from it.` : 'This is the first song of the set.'
          }`,
          `Queue behind it: ${this.upcoming.length} track(s) already rendered. Buffer is ${this.upcoming.length >= config.lookahead - 1 ? 'healthy' : 'thin'}.`,
          'One or two short spoken sentences, about 15 to 25 words. Name the song. Sound like a live DJ, not an announcement reel.',
        ].join('\n');
        const fresh = await writeDJTalk({ brief });
        if (fresh && fresh.length > 8) text = fresh;
      } catch {
        /* keep the template */
      }
    }
    this.lastIntroText = text;
    rememberSpoken(station.id, text);
    try {
      const buffer = await speak(text);
      const name = `${crypto.randomUUID()}.mp3`;
      fs.writeFileSync(path.join(config.introDir, name), buffer);
      return JSON.stringify({ file: name, text });
    } catch (err) {
      // A failed voice line must not cost a track: play the music, note why.
      this.lastError = `DJ voice skipped: ${err.toString()}`;
      return null;
    }
  }

  onRenderError(err) {
    const e = err instanceof ErebineError ? err : new ErebineError(err?.message ?? String(err));
    this.lastError = e.toString();
    if (e.retryAfterMs != null) {
      this.capacityRetryAt = nowSec() + e.retryAfterMs / 1000 + 1;
    } else if (e.retryable) {
      this.capacityRetryAt = nowSec() + 15;
    }
    // A request that died should not sit in the queue forever.
    if (e.status === 400 || e.status === 402 || e.status === 403) {
      const stuck = store.peekRequest();
      if (stuck) store.dropRequest(stuck.id);
    }
    this.publish();
  }
}

/** First meaningful lyric line makes a decent title for chat-written words. */
function titleFromLyrics(lyrics, station) {
  const line = lyrics
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l && !l.startsWith('['));
  if (!line) return pick(station.words);
  return line.replace(/[^a-zA-Z' ]/g, '').trim().split(/\s+/).slice(0, 5).join(' ') || pick(station.words);
}

/** Row -> JSON. Blobs stay on disk; the client fetches them by path. */
export function view(row) {
  if (!row) return null;
  let intro = null;
  try {
    intro = row.intro ? JSON.parse(row.intro) : null;
  } catch {
    intro = null;
  }
  return {
    id: row.id,
    station: row.station,
    title: row.title,
    stylePrompt: row.style_prompt,
    lyrics: row.lyrics || '',
    lyricsSource: row.lyrics_source,
    duration: row.duration,
    seed: row.seed,
    sampleRate: row.sample_rate,
    channels: row.channels,
    outputFormat: row.output_format,
    url: `/audio/track/${row.id}`,
    artUrl: row.art_filename ? `/art/${row.id}` : null,
    introUrl: intro?.file ? `/audio/intro/${intro.file}` : null,
    introText: intro?.text ?? null,
    tokensIn: row.tokens_input,
    tokensOut: row.tokens_output,
    error: row.error,
    createdAt: row.created_at,
  };
}

export const engine = new RadioEngine();
