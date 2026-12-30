import { useCallback, useEffect, useRef, useState } from 'react';
import type { Clip, Track } from './types';

/**
 * Playback with a crossfade between two decks.
 *
 * Two Audio elements swap roles: the outgoing one ramps to 0 while the incoming
 * track ramps up. Both are loaded before the fade, so advancing costs no network
 * wait. Browsers block play() before a gesture, so nothing plays until arm().
 *
 * Two rules that keep it correct:
 *   - Listeners are bound to BOTH decks once, at creation. `active` is a ref, so
 *     flipping it triggers no render; an effect keyed on the track would leave
 *     its listeners on the deck that just went silent.
 *   - Every async continuation (a ramp tick, a delayed pause, an intro handoff)
 *     carries a generation token and checks it, so a skip mid-crossfade cannot
 *     let an older transition pause or mute the deck that just took over.
 */
const CROSSFADE_MS = 1400;
/** Start the next intro this long before the outgoing track ends, so it rides
 *  underneath instead of starting cold. */
const INTRO_LEAD_MS = 6000;

type Deck = HTMLAudioElement & {
  /** Incremented whenever this deck's plan changes; stale callbacks compare and bail. */
  _gen?: number;
  _ramp?: number;
  _pauseTimer?: number;
  _introHandler?: () => void;
  /** True while this deck is playing a talking-head clip rather than a track. */
  _filler?: boolean;
  _analyser?: AnalyserNode;
};

export function usePlayer(
  volume: number,
  onTrackStart?: (t: Track) => void,
  onEnded?: () => void,
  /** Pool exhausted but no track yet: App fetches a "still cutting" line. */
  onFillerExhausted?: () => Promise<Clip[]>,
  /** The track after the current one, for under-deck intro preloading. */
  peekNext?: () => Track | null,
) {
  const [track, setTrack] = useState<Track | null>(null);
  const [playing, setPlaying] = useState(false);
  const [elapsed, setElapsed] = useState(0);

  const decksRef = useRef<[Deck, Deck] | null>(null);
  if (!decksRef.current) decksRef.current = [new Audio(), new Audio()] as unknown as [Deck, Deck];
  const decks = decksRef.current;

  const active = useRef(0);
  const armed = useRef(false);
  /** True while any deck is actually sounding; synchronous, so take-over
   *  decisions never read a stale React state after a clear(). */
  const sounding = useRef(false);
  const announced = useRef(new Set<string>());
  /** Talking-head clips: spoken immediately so the dial is never silent.
   *  `extended` marks that the still-cutting line was already fetched. */
  const filler = useRef<{ clips: Clip[]; i: number; extended?: boolean }>({ clips: [], i: 0 });
  /** Pool restarts since the last real track. Filler is a bridge, not a
   *  programme: after a few restarts it stops instead of talking forever. */
  const fillerRestarts = useRef(0);
  const [filling, setFilling] = useState(false);
  const fillingRef = useRef(false);
  const trackRef = useRef<Track | null>(null);
  const volumeRef = useRef(volume);
  const startRef = useRef(onTrackStart);
  const endedRef = useRef(onEnded);
  const exhaustedRef = useRef(onFillerExhausted);
  const peekNextRef = useRef(peekNext);
  volumeRef.current = volume;
  startRef.current = onTrackStart;
  endedRef.current = onEnded;
  exhaustedRef.current = onFillerExhausted;
  peekNextRef.current = peekNext;

  // Volume applies to the live deck only. Setting both would snap a deck that is
  // mid-ramp back to full volume and defeat the crossfade.
  useEffect(() => {
    decks[active.current].volume = volume;
  }, [decks, volume]);

  // ---- tuning bed --------------------------------------------------------
  // Static + a soft hum, generated locally with Web Audio. Starts
  // synchronously in the click handler, before any network wait, so a
  // listener always hears *something* instantly; it ducks out the moment a
  // real deck (filler or track) actually plays. This is the last resort for
  // a silent dial: it cannot fail on a fetch, a 404, or a rejected play().
  const tuningRef = useRef<{ ctx: AudioContext; nodes: AudioScheduledSourceNode[]; gains: GainNode[] } | null>(null);

  const startTuning = useCallback(() => {
    try {
      if (tuningRef.current) {
        tuningRef.current.ctx.resume().catch(() => {});
        return;
      }
      const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctx) return;
      const ctx = new Ctx();
      ctx.resume().catch(() => {});
      const len = ctx.sampleRate * 2;
      const buffer = ctx.createBuffer(1, len, ctx.sampleRate);
      const data = buffer.getChannelData(0);
      for (let i = 0; i < len; i += 1) data[i] = Math.random() * 2 - 1;
      const noise = ctx.createBufferSource();
      noise.buffer = buffer;
      noise.loop = true;
      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = 1400;
      const noiseGain = ctx.createGain();
      noiseGain.gain.value = 0.035;
      noise.connect(lp).connect(noiseGain).connect(ctx.destination);
      noise.start();
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.value = 196;
      const humGain = ctx.createGain();
      humGain.gain.value = 0.012;
      const lfo = ctx.createOscillator();
      lfo.frequency.value = 0.12;
      const lfoGain = ctx.createGain();
      lfoGain.gain.value = 0.006;
      lfo.connect(lfoGain).connect(humGain.gain);
      osc.connect(humGain).connect(ctx.destination);
      osc.start();
      lfo.start();
      tuningRef.current = { ctx, nodes: [noise, osc, lfo], gains: [noiseGain, humGain] };
    } catch {
      /* tuning is garnish: never break the take-over over it */
    }
  }, []);

  const stopTuning = useCallback(() => {
    const t = tuningRef.current;
    if (!t) return;
    tuningRef.current = null;
    const now = t.ctx.currentTime;
    for (const g of t.gains) {
      try {
        g.gain.setValueAtTime(g.gain.value, now);
        g.gain.linearRampToValueAtTime(0, now + 0.15);
      } catch {
        /* already stopped */
      }
    }
    setTimeout(() => {
      for (const n of t.nodes) {
        try {
          n.stop();
        } catch {
          /* already stopped */
        }
      }
    }, 200);
  }, []);

  /** Bump a deck's generation so anything still pending on it becomes stale. */
  const bump = (el: Deck) => {
    el._gen = (el._gen ?? 0) + 1;
    clearTimeout(el._ramp);
    clearTimeout(el._pauseTimer);
    if (el._introHandler) {
      el.removeEventListener('ended', el._introHandler);
      el._introHandler = undefined;
    }
    return el._gen;
  };

  const ramp = (el: Deck, to: number, ms: number) => {
    const gen = el._gen ?? 0;
    const from = el.volume;
    const steps = 14;
    let i = 0;
    const tick = () => {
      if (el._gen !== gen) return; // superseded by a newer transition
      i += 1;
      // Equal-power curve so the midpoint of the crossfade does not dip.
      el.volume = Math.min(1, Math.max(0, from + (to - from) * Math.sin(((i / steps) * Math.PI) / 2)));
      if (i < steps) el._ramp = setTimeout(tick, ms / steps) as unknown as number;
    };
    tick();
  };

  // Listeners bound once, to both decks, for the life of the component.
  useEffect(() => {
    const bound: Array<[Deck, string, () => void]> = [];
    const on = (el: Deck, ev: string, fn: () => void) => {
      el.addEventListener(ev, fn);
      bound.push([el, ev, fn]);
    };
    decks.forEach((el, i) => {
      el.preload = 'auto';
      el.volume = 0;
      on(el, 'timeupdate', () => {
        if (active.current === i) setElapsed(el.currentTime || 0);
        // Inside the lead window: start the next intro underneath.
        if (
          active.current === i &&
          el.duration &&
          el.duration - el.currentTime <= INTRO_LEAD_MS / 1000 &&
          !el._introHandler
        ) {
          preloadNextRef.current?.();
        }
      });
      on(el, 'ended', () => {
        // A deck whose intro just ended has its own handler; ignore it here.
        if (active.current !== i || el._introHandler) return;
        // Talking over a gap: roll to the next clip instead of falling silent.
        if (el._filler) { fillerAdvanceRef.current?.(); return; }
        endedRef.current?.();
      });
      on(el, 'play', () => {
        sounding.current = true;
        // Real audio is sounding: the tuning bed has done its job.
        stopTuningRef.current?.();
        if (active.current === i) setPlaying(true);
      });
      on(el, 'pause', () => {
        if (decks.every((d) => d.paused)) sounding.current = false;
        if (active.current === i) setPlaying(false);
      });
    });
    return () => {
      for (const [el, ev, fn] of bound) el.removeEventListener(ev, fn);
      for (const el of decks) {
        bump(el);
        el.pause();
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /**
   * Start `next` on the idle deck, fading out the live one.
   * `resumeIntro` continues a track already waiting behind its DJ intro.
   */
  const startDeck = useCallback(
    (next: Track, resumeIntro = false) => {
      const inDeck = decks[1 - active.current];
      const outDeck = decks[active.current];

      const promote = () => {
        const gen = bump(inDeck);
        inDeck._filler = false;
        inDeck.src = next.url;
        inDeck.volume = 0;
        active.current = 1 - active.current;
        setElapsed(0);
        inDeck
          .play()
          .then(() => {
            if (inDeck._gen !== gen) return;
            ramp(inDeck, volumeRef.current, CROSSFADE_MS);
            setPlaying(true);
          })
          .catch(() => {
            // A rejected play() must not strand the deck at volume 0.
            if (inDeck._gen !== gen) return;
            inDeck.volume = volumeRef.current;
            setPlaying(false);
          });
        if (!outDeck.paused) {
          const outGen = outDeck._gen ?? 0;
          ramp(outDeck, 0, CROSSFADE_MS);
          outDeck._pauseTimer = setTimeout(() => {
            // Bail if this deck was promoted by a newer transition meanwhile.
            if (outDeck._gen !== outGen || decks[active.current] === outDeck) return;
            outDeck.pause();
            outDeck.volume = volumeRef.current;
          }, CROSSFADE_MS + 80) as unknown as number;
        }
      };

      const needsIntro =
        !resumeIntro && Boolean(next.introUrl) && !announced.current.has(next.id);

      if (needsIntro) {
        const gen = bump(inDeck);
        inDeck.src = next.introUrl!;
        inDeck.volume = volumeRef.current;
        const handler = () => {
          if (inDeck._gen !== gen) return;
          announced.current.add(next.id);
          promote();
        };
        inDeck._introHandler = handler;
        inDeck.addEventListener('ended', handler, { once: true });
        inDeck.play().catch(() => {
          if (inDeck._gen !== gen) return;
          inDeck.removeEventListener('ended', handler);
          inDeck._introHandler = undefined;
          announced.current.add(next.id);
          promote();
        });
      } else {
        promote();
      }
    },
    [decks],
  );

  /** Load and play a track, fading the current deck out. */
  const play = useCallback(
    (next: Track | null) => {
      // Same track but nothing sounding: a failed attempt must be retryable,
      // not a permanent refusal.
      if (!next || (next.id === trackRef.current?.id && decks.some((d) => !d.paused))) return;
      // A real track resets the filler restart budget.
      fillerRestarts.current = 0;
      trackRef.current = next;
      setTrack(next);
      setElapsed(0);
      // A real track supersedes any talking-head clip.
      if (fillingRef.current) stopRef.current();
      startRef.current?.(next);
      if (armed.current) startDeck(next);
    },
    [startDeck],
  );

  /**
   * Pre-load the next track so its intro can start underneath the outgoing
   * one. Only meaningful when a track is already playing and the next one
   * has an intro; anything else falls back to the normal end-of-track
   * advance. Guarded by the same generation token as startDeck.
   */
  const preloadNext = useCallback(
    (next: Track) => {
      if (!armed.current || !next.introUrl) return;
      const el = decks[active.current];
      if (el.paused || !el.duration || el.duration - el.currentTime > INTRO_LEAD_MS / 1000 + 0.5) return;
      const inDeck = decks[1 - active.current];
      if (inDeck._introHandler || trackRef.current?.id === next.id) return;
      const gen = bump(inDeck);
      inDeck._filler = false;
      inDeck.src = next.introUrl;
      inDeck.volume = volumeRef.current * 0.8;
      const handler = () => {
        if (inDeck._gen !== gen) return;
        announced.current.add(next.id);
        trackRef.current = next;
        setTrack(next);
        setElapsed(0);
        startRef.current?.(next);
        // The intro rode underneath; hand over to the music now.
        inDeck.src = next.url;
        inDeck.volume = 0;
        active.current = 1 - active.current;
        inDeck
          .play()
          .then(() => {
            if (inDeck._gen !== gen) return;
            ramp(inDeck, volumeRef.current, CROSSFADE_MS);
            setPlaying(true);
          })
          .catch(() => setPlaying(false));
        if (!el.paused) {
          const outGen = el._gen ?? 0;
          ramp(el, 0, CROSSFADE_MS);
          el._pauseTimer = setTimeout(() => {
            if (el._gen !== outGen || decks[active.current] === el) return;
            el.pause();
            el.volume = volumeRef.current;
          }, CROSSFADE_MS + 80) as unknown as number;
        }
      };
      inDeck._introHandler = handler;
      inDeck.addEventListener('ended', handler, { once: true });
      inDeck.play().catch(() => {
        if (inDeck._gen !== gen) return;
        inDeck.removeEventListener('ended', handler);
        inDeck._introHandler = undefined;
        announced.current.add(next.id);
        startDeck(next, true);
      });
    },
    [decks, startDeck],
  );

  /**
   * Play talking-head clips on the live deck so the dial has a voice while the
   * first track renders. Rolls through the clips and stops at the end: a track
   * arriving mid-clip takes the deck over via play(), and clips are cheap, so
   * looping them would just be noise.
   */
  const playFiller = useCallback(
    (clips: Clip[]) => {
      if (!clips.length) return;
      // Only ever reached from a user gesture (or its follow-on), so arming here
      // is legitimate — and required, or a track arriving after the clips ends
      // would hit play()'s armed gate and stay silent.
      armed.current = true;
      // Only a fresh take-over may restart the chain; restarts from the
      // ended fallback are counted so the DJ cannot loop forever.
      filler.current = { clips, i: 0, extended: false };
      fillingRef.current = true;
      setFilling(true);
      const el = decks[active.current];
      const gen = bump(el);
      el._filler = true;
      el.src = clips[0].url;
      // Ramp in instead of snapping to full volume: a voice that fades up
      // sounds like a station, not a buzzer. The ramp must not depend on
      // play() resolving — a rejected play() would leave volume pinned at 0
      // and the dial silent with no error anywhere.
      el.volume = 0;
      el.play()
        .then(() => {
          if (el._gen !== gen) return;
          ramp(el, volumeRef.current, 600);
        })
        .catch(() => {
          // Playback refused: restore volume and fall back to the ended
          // handler, which rolls to the next clip or hands off to a track.
          if (el._gen !== gen) return;
          el.volume = volumeRef.current;
          setPlaying(false);
          fillerAdvanceRef.current?.();
        });
      setPlaying(true);
    },
    [decks],
  );

  const stopFiller = useCallback(() => {
    filler.current.i = 0;
    fillingRef.current = false;
    setFilling(false);
  }, []);

  const stopRef = useRef(stopFiller);
  stopRef.current = stopFiller;

  const preloadNextRef = useRef<() => void>(() => {});
  preloadNextRef.current = () => {
    const next = peekNextRef.current?.();
    if (next) preloadNext(next);
  };

  const stopTuningRef = useRef(stopTuning);
  stopTuningRef.current = stopTuning;

  const fillerAdvanceRef = useRef<() => void>(() => {});
  fillerAdvanceRef.current = () => {
    const { clips, i } = filler.current;
    const el = decks[active.current];
    if (i + 1 >= clips.length) {
      // Pool exhausted but the render hasn't landed: ask App for a "still
      // cutting" line instead of falling silent. Only once per pool — the
      // extended flag must survive the swap below, or the still-cutting clip
      // re-triggers this branch and the DJ talks forever.
      if (filler.current.extended) {
        el._filler = false;
        stopRef.current();
        endedRef.current?.();
        return;
      }
      filler.current.extended = true;
      void exhaustedRef
        .current?.()
        .then((more) => {
          if (more?.length) {
            filler.current = { clips: more, i: 0, extended: true };
            el.src = more[0].url;
            el.volume = volumeRef.current;
            el.play().catch((err) => {
              console.warn('[radio] still-cutting clip failed to play', err);
              el._filler = false;
              stopRef.current();
              endedRef.current?.();
            });
          } else {
            el._filler = false;
            stopRef.current();
            endedRef.current?.();
          }
        })
        .catch(() => {
          el._filler = false;
          stopRef.current();
          endedRef.current?.();
        });
      return;
    }
    filler.current.i = i + 1;
    el.src = clips[i + 1].url;
    el.volume = volumeRef.current;
    el.play().catch((err) => {
      console.warn('[radio] filler clip failed to play', err);
      // A dead clip should not end the chain: roll to the next one.
      fillerAdvanceRef.current?.();
    });
  };

  /** From a click only: browsers reject play() before a user gesture. */
  const arm = useCallback(() => {
    armed.current = true;
    if (!trackRef.current) return;
    // Never restart something already sounding.
    if (decks.every((el) => el.paused)) startDeck(trackRef.current, true);
  }, [decks, startDeck]);

  const pause = useCallback(() => {
    // Both decks: a pause mid-crossfade or mid-intro must silence everything.
    for (const el of decks) el.pause();
    stopTuning();
    setPlaying(false);
  }, [decks, stopTuning]);

  /**
   * Cut the current sound immediately — station flip. The old station's song
   * must not keep playing over the new station's filler.
   */
  const clear = useCallback(() => {
    for (const el of decks) {
      bump(el);
      el.pause();
      el.removeAttribute('src');
      el.load();
    }
    trackRef.current = null;
    setTrack(null);
    setElapsed(0);
    fillingRef.current = false;
    setFilling(false);
    sounding.current = false;
    stopTuning();
    setPlaying(false);
  }, [decks, stopTuning]);

  /** Synchronous "is anything sounding?" — the take-over guard. Derived from
   *  the decks themselves, never from a ref that a failed play() can strand. */
  const isSounding = useCallback(() => decks.some((d) => !d.paused), [decks]);

  /** Stop accepting play() calls until the next arm/take-over. */
  const disarm = useCallback(() => {
    armed.current = false;
  }, []);

  const resume = useCallback(() => {
    armed.current = true;
    const el = decks[active.current];
    if (el.src && !el._introHandler) {
      el.play().then(() => setPlaying(true)).catch(() => setPlaying(false));
    } else if (trackRef.current) {
      startDeck(trackRef.current, true);
    }
  }, [decks, startDeck]);

  const deck = useCallback(() => decks[active.current], [decks]);
  const allDecks = useCallback(() => decks as unknown as (HTMLAudioElement | null)[], [decks]);

  return { track, playing, elapsed, filling, play, playFiller, arm, pause, resume, clear, isSounding, disarm, startTuning, stopTuning, deck, allDecks };
}
