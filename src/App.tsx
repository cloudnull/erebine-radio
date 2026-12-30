import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Clip, Endpoint, State, Station, Track } from './types';
import { usePlayer } from './usePlayer';
import { useVu } from './useVu';

const json = async (url: string, init?: RequestInit) => {
  const res = await fetch(url, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body?.error?.message ?? `${res.status} ${res.statusText}`);
  return body;
};

const mmss = (s: number | null | undefined) => {
  if (s == null || !Number.isFinite(s)) return '--:--';
  const m = Math.floor(s / 60);
  const r = Math.floor(s % 60);
  return `${m}:${String(r).padStart(2, '0')}`;
};

const STATUS_LABEL: Record<State['status'], string> = {
  starting: 'STARTING',
  'on-air': 'ON AIR',
  rendering: 'RENDERING',
  standby: 'STANDBY',
  paused: 'PAUSED',
  backfill: 'LIBRARY',
  unconfigured: 'NO SIGNAL',
};

export default function App() {
  const [state, setState] = useState<State | null>(null);
  const [stations, setStations] = useState<Station[]>([]);
  const [endpoint, setEndpoint] = useState<Endpoint | null>(null);
  const [volume, setVolume] = useState(0.85);
  const [notice, setNotice] = useState<string | null>(null);
  const [armed, setArmed] = useState(false);
  const [tab, setTab] = useState<'queue' | 'library' | 'lyrics'>('queue');
  const [concept, setConcept] = useState('');
  const [creating, setCreating] = useState(false);
  // Local clock so the render ETA ticks between SSE pushes.
  const [, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  const stateRef = useRef<State | null>(null);
  stateRef.current = state;
  const currentId = useRef<string | null>(null);
  /** Bumped on power off; async take-overs check it and bail if superseded. */
  const powerGen = useRef(0);

  const fillerRestarts = useRef(0);
  const onTrackStart = useCallback((track: Track) => {
    currentId.current = track.id;
    fillerRestarts.current = 0;
    json('/api/now-playing', { method: 'POST', body: JSON.stringify({ id: track.id }) }).catch(() => {});
  }, []);

  // When a deck runs dry, hand off to whatever is next. If nothing has rendered
  // yet, keep the dial talking rather than falling silent.
  const player = usePlayer(
    volume,
    onTrackStart,
    () => {
      const s = stateRef.current;
      const next = s?.upcoming.find((t) => t.id !== currentId.current);
      if (next) return playRef.current?.(next);
      if (s?.dj && armedRef.current) void fillerRef.current?.();
    },
    async () => {
      try {
        const b = (await json('/api/filler/still?station=' + encodeURIComponent(stateRef.current?.station.id ?? ''))) as { clips: Clip[] };
        return b.clips ?? [];
      } catch {
        return [];
      }
    },
    () => {
      const s = stateRef.current;
      return s?.upcoming.find((t) => t.id !== currentId.current) ?? null;
    },
  );
  const playRef = useRef(player.play);
  playRef.current = player.play;

  const fetchFiller = useCallback(async (stationId?: string) => {
    // A filler chain that restarts too many times is a stuck dial, not a
    // patient DJ: stop after a few restarts and let the handoff effect play
    // whatever has landed.
    if (fillerRestarts.current >= 3) return;
    try {
      const id = stationId ?? stateRef.current?.station.id ?? '';
      const { clips } = (await json('/api/filler?station=' + encodeURIComponent(id))) as { clips: Clip[] };
      // The dial may have moved while the request was in flight; only the
      // current station's clips belong on the deck.
      if (clips?.length && stateRef.current?.station.id === id) {
        fillerRestarts.current += 1;
        player.playFiller(clips);
      }
    } catch {
      /* silence beats a stuck player */
    }
  }, [player]);
  const fillerRef = useRef(fetchFiller);
  fillerRef.current = fetchFiller;
  const armedRef = useRef(false);
  armedRef.current = armed;

  const [levels, resumeVu] = useVu(player.allDecks);

  // Server state arrives over SSE.
  useEffect(() => {
    const es = new EventSource('/api/events');
    es.onmessage = (e) => setState(JSON.parse(e.data) as State);
    json('/api/stations').then((b) => setStations(b.data as Station[])).catch(() => {});
    json('/api/endpoint').then(setEndpoint).catch(() => {});
    return () => es.close();
  }, []);

  /**
   * The handoff: the moment a track lands while the DJ is talking filler (or
   * the dial is armed but silent), play it. Without this, a filler chain that
   * keeps restarting can talk forever while a finished track sits queued.
   */
  useEffect(() => {
    if (!armedRef.current || player.playing) return;
    const next = state?.upcoming.find((t) => t.id !== currentId.current);
    if (next) playRef.current?.(next);
  }, [state, player.playing]);

  // Tell the engine a browser is listening, so it only spends when someone's here.
  // Powered off reports 0, so the station goes standby and stops spending.
  useEffect(() => {
    const beat = () =>
      json('/api/heartbeat', { method: 'POST', body: JSON.stringify({ listeners: armedRef.current ? 1 : 0 }) }).catch(() => {});
    beat();
    const id = setInterval(beat, 8000);
    return () => clearInterval(id);
  }, []);

  /**
   * ON AIR. The dial speaks immediately — a clip takes under a second, a track
   * takes tens — so the listener hears a voice at once instead of waiting on a
   * render. When a track lands, play() takes the deck over and the DJ intro
   * rolls straight into it.
   *
   * `stationId` pins the take-over to one station: a caller right after a flip
   * or a create must not act on the previous SSE snapshot, which still holds
   * the old station's queue until the engine publishes the switch.
   *
   * A take-over while something is already sounding is a no-op: ON AIR is not
   * a skip. Skipping is SKIP's job, with its hourly limit.
   */
  const takeOver = useCallback(async (stationId?: string) => {
    setArmed(true);
    // Tuning bed first: static + a soft hum, local, synchronous. Something
    // is heard instantly, before any fetch; it ducks out on real audio.
    player.startTuning();
    // The meter context must be running before any deck starts, or the
    // deck routes through a suspended context and plays silently.
    await resumeVu();
    // If the dial is still silent three seconds in, the bed is the only
    // thing the listener has — keep it running rather than going quiet.
    const watchdogGen = powerGen.current;
    const watchdog = setTimeout(() => {
      if (watchdogGen === powerGen.current && !player.isSounding()) player.startTuning();
    }, 3000);
    if (player.isSounding()) {
      clearTimeout(watchdog);
      return;
    }
    const gen = powerGen.current;
    const next = stateRef.current?.upcoming.find(
      (t) => t.id !== currentId.current && (!stationId || t.station === stationId),
    );
    if (next) {
      player.play(next);
      return;
    }
    try {
      const { clips } = (await json('/api/filler?station=' + encodeURIComponent(stationId ?? stateRef.current?.station.id ?? ''))) as { clips: Clip[] };
      // Powered off while the fetch was in flight: do not resurrect audio.
      if (gen !== powerGen.current || player.isSounding()) return;
      const fresh = stateRef.current?.upcoming.find(
        (t) => t.id !== currentId.current && (!stationId || t.station === stationId),
      );
      if (fresh) return player.play(fresh);
      if (clips?.length) player.playFiller(clips);
      else player.arm();
    } catch {
      player.arm();
    }
  }, [player, resumeVu]);

  /**
   * The power switch. First click tunes in; the second turns the radio off:
   * silence now, disarmed, and the engine told the listener left so it goes
   * standby instead of spending on a queue nobody hears.
   */
  const power = useCallback(() => {
    if (armedRef.current) {
      powerGen.current += 1;
      player.clear();
      player.stopTuning();
      player.disarm();
      setArmed(false);
      void json('/api/heartbeat', { method: 'POST', body: JSON.stringify({ listeners: 0 }) }).catch(() => {});
    } else {
      void takeOver();
    }
  }, [player, takeOver]);

  const flip = async (id: string) => {
    try {
      await json('/api/station', { method: 'POST', body: JSON.stringify({ id }) });
      setNotice(null);
      // Already tuned in? Cut the old station's song and take over on the new
      // one — filler talks over the gap until its first track renders.
      if (armedRef.current) {
        player.clear();
        void takeOver(id);
      }
    } catch (err) {
      setNotice((err as Error).message);
    }
  };

  const togglePause = async () => {
    const next = !state?.paused;
    setArmed(true);
    resumeVu();
    if (next) player.pause();
    else player.resume();
    await json('/api/pause', { method: 'POST', body: JSON.stringify({ paused: next }) }).catch(() => {});
  };

  const skip = async () => {
    try {
      const b = (await json('/api/skip', { method: 'POST' })) as { track: Track | null };
      if (b.track) player.play(b.track);
      else {
        const nxt = stateRef.current?.upcoming.find((t) => t.id !== currentId.current);
        if (nxt) player.play(nxt);
      }
    } catch (err) {
      setNotice((err as Error).message);
    }
  };

  /** Requeue a library track: it plays next, with no generation cost. */
  const requeue = async (t: Track) => {
    try {
      const b = (await json(`/api/library/${t.id}/requeue`, { method: 'POST' })) as { track: Track };
      if (armedRef.current && !player.isSounding()) player.play(b.track);
      else setNotice(`"${b.track.title}" queued next — no new generation.`);
    } catch (err) {
      setNotice((err as Error).message);
    }
  };

  const createStation = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!concept.trim()) return;
    setCreating(true);
    try {
      const created = (await json('/api/stations', {
        method: 'POST',
        body: JSON.stringify({ concept: concept.trim() }),
      })) as { station: Station };
      const b = (await json('/api/stations')) as { data: Station[] };
      setStations(b.data);
      setNotice('New station on the dial — you are tuned in.');
      setConcept('');
      // The server already switched the engine to the new station; pass its id
      // so the take-over never plays the previous station's queue or filler.
      takeOver(created.station.id);
    } catch (err) {
      setNotice((err as Error).message);
    } finally {
      setCreating(false);
    }
  };

  const removeStation = async (id: string) => {
    try {
      await json(`/api/stations/${id}`, { method: 'DELETE' });
      const b = (await json('/api/stations')) as { data: Station[] };
      setStations(b.data);
    } catch (err) {
      setNotice((err as Error).message);
    }
  };

  const now = state?.nowPlaying ?? player.track ?? state?.upcoming[0] ?? null;
  const status = state?.status ?? 'starting';
  const budgetPct = state ? Math.min(100, (state.budget.used / state.budget.cap) * 100) : 0;
  const dial = useMemo(() => state?.station.dial ?? '--.-', [state]);

  return (
    <div className="console">
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark" />
          <div>
            <h1>EREBINE RADIO</h1>
            <p>generated live · no stream, no playlist</p>
          </div>
        </div>
        <div className={`lamp lamp-${status}`}>
          <span className="lamp-dot" />
          {STATUS_LABEL[status]}
        </div>
      </header>

      {endpoint && !endpoint.configured && (
        <div className="alert">
          <strong>Not configured.</strong> Copy <code>env.example</code> to <code>.env</code> and set{' '}
          {endpoint.missing.join(', ')}, then <code>npm run dev</code>.
        </div>
      )}
      {notice && (
        <div className="alert alert-note">
          {notice} <button onClick={() => setNotice(null)}>dismiss</button>
        </div>
      )}
      {state?.lastError && <div className="alert alert-warn">{state.lastError}</div>}

      <main className="deck-grid">
        <section className="panel tuner">
          <div className="dial-face">
            <div className="dial-readout">
              <span className="dial-freq">{dial}</span>
              <span className="dial-unit">MHz</span>
            </div>
            <div className="dial-ticks" aria-hidden>
              {TICKS(dial)}
            </div>
            <div className="dial-station">{state?.station.name ?? '—'}</div>
            <div className="dial-blurb">{state?.station.blurb}</div>
          </div>

          <div className="stations" role="radiogroup" aria-label="Stations">
            {stations.map((s) => (
              <div key={s.id} className="station-slot">
                <button
                  role="radio"
                  aria-checked={s.id === state?.station.id}
                  className={`station ${s.id === state?.station.id ? 'on' : ''}`}
                  onClick={() => flip(s.id)}
                >
                  <span className="station-dial">{s.dial}</span>
                  <span className="station-name">{s.name}</span>
                </button>
                {s.custom && (
                  <button className="station-x" title="Remove station" onClick={() => removeStation(s.id)}>
                    ×
                  </button>
                )}
              </div>
            ))}
          </div>

          <form className="request" onSubmit={createStation}>
            <input
              value={concept}
              onChange={(e) => setConcept(e.target.value)}
              maxLength={400}
              placeholder="New station: rainy jazz for a bookshop…"
              aria-label="Describe a new station"
            />
            <button disabled={creating || !concept.trim()}>{creating ? '…' : 'CREATE'}</button>
          </form>
        </section>

        <section className="panel now">
          {status === 'rendering' && state && !player.playing && (
            <div className="rendering">
              <span className="rendering-label">CUTTING YOUR NEXT TRACK</span>
              <span className="rendering-eta">
                {state.renderElapsedSec}s in · about {Math.max(0, state.renderEstimateSec - state.renderElapsedSec)}s to go
              </span>
              <div className="meter-bar rendering-bar">
                <div
                  className="meter-fill"
                  style={{ width: `${Math.min(100, (state.renderElapsedSec / Math.max(1, state.renderEstimateSec)) * 100)}%` }}
                />
              </div>
              <span className="rendering-note">The DJ is talking while it renders. Nothing here is pre-recorded.</span>
            </div>
          )}
          <div className="now-head">
            <div className={`album-art ${player.playing ? 'playing' : ''}`} aria-hidden>
              {now?.artUrl ? (
                <img key={now.id} src={now.artUrl} alt="" onError={(e) => { e.currentTarget.style.display = 'none'; }} />
              ) : (
                <div className="album-fallback">
                  <span className="album-monogram">{(state?.station.name ?? 'E').slice(0, 1)}</span>
                  <span className="album-station">{state?.station.name ?? 'EREBINE'}</span>
                </div>
              )}
            </div>
            <div className="now-text">
              <div className="now-label">NOW PLAYING</div>
              <h2 className="now-title">{now?.title ?? '—'}</h2>
            </div>
          </div>
          <div className="now-sub">
            <span>{mmss(player.elapsed)}</span>
            <div className="progress">
              <div
                className="progress-fill"
                style={{ width: now ? `${Math.min(100, (player.elapsed / (now.duration || 1)) * 100)}%` : '0%' }}
              />
            </div>
            <span>{mmss(now?.duration)}</span>
          </div>

          <div className="vu" aria-hidden>
            {[0, 1].map((i) => (
              <div className="vu-track" key={i}>
                <div className="vu-fill" style={{ height: `${Math.round(levels[i] * 100)}%` }} />
              </div>
            ))}
          </div>

          <div className="controls">
            <button className="btn" onClick={togglePause} disabled={!armed}>
              {state?.paused ? 'RESUME' : 'PAUSE'}
            </button>
            <button className="btn" onClick={skip} disabled={!armed || (state?.skipsLeft ?? 1) <= 0}>
              SKIP{state ? ` (${state.skipsLeft})` : ''}
            </button>
            <button
              className={`btn btn-onair ${armed && !state?.paused ? 'lit' : ''}`}
              onClick={power}
              aria-pressed={armed}
            >
              {armed ? 'ON AIR' : 'TUNE IN'}
            </button>
            <label className="vol">
              VOL
              <input
                type="range"
                min={0}
                max={1}
                step={0.01}
                value={volume}
                onChange={(e) => setVolume(Number(e.target.value))}
                aria-label="Volume"
              />
            </label>
          </div>

          {!armed && <p className="hint">Browsers block audio until you click. Hit TUNE IN.</p>}

          <div className="meter">
            <div className="meter-row">
              <span>Generation budget</span>
              <span>
                {state?.budget.used ?? 0}/{state?.budget.cap ?? 0} this hour
              </span>
            </div>
            <div className="meter-bar">
              <div className="meter-fill" style={{ width: `${budgetPct}%` }} />
            </div>
            <div className="meter-foot">
              <span>
                {state?.budget.remaining ?? 0} left · {state?.budget.durationSeconds ?? 0}s per track
              </span>
              <span>{(state?.budget.tokens.output ?? 0).toLocaleString()} out-tokens</span>
            </div>
          </div>
        </section>

        <section className="panel queue">
          <div className="tabs">
            {(['queue', 'library', 'lyrics'] as const).map((t) => (
              <button key={t} className={tab === t ? 'on' : ''} onClick={() => setTab(t)}>
                {t === 'queue' ? `Up next (${state?.upcoming.length ?? 0})` : t === 'library' ? 'Library' : 'Lyrics'}
              </button>
            ))}
          </div>

          {tab === 'queue' && (
            <ul className="tracks">
              {(state?.upcoming ?? []).map((t, i) => (
                <li key={t.id}>
                  <span className="idx">{i + 1}</span>
                  {t.artUrl && <img className="row-thumb" src={t.artUrl} alt="" loading="lazy" />}
                  <span className="t-title">{t.title}</span>
                  <span className="t-dur">{mmss(t.duration)}</span>
                </li>
              ))}
              {!state?.upcoming.length && (
                <li className="empty">
                  Nothing queued yet — the engine is cutting one now
                  {state ? ` (about ${state.renderEstimateSec}s)` : ''}.
                </li>
              )}
            </ul>
          )}

          {tab === 'library' && (
            <ul className="tracks">
              {(state?.library ?? []).slice(0, 30).map((t) => (
                <li key={t.id}>
                  <span className="idx">·</span>
                  {t.artUrl && <img className="row-thumb" src={t.artUrl} alt="" loading="lazy" />}
                  <span className="t-title">{t.title}</span>
                  <span className="t-dur">{mmss(t.duration)}</span>
                  <button
                    className="lib-play"
                    title="Play next — no new generation"
                    onClick={() => void requeue(t)}
                  >
                    ▶
                  </button>
                </li>
              ))}
              {!state?.library.length && <li className="empty">Library is empty.</li>}
            </ul>
          )}

          {tab === 'lyrics' && (
            <div className="lyrics">
              {now?.lyrics ? <pre>{now.lyrics}</pre> : <p className="empty">Instrumental, or nothing playing.</p>}
              {now && (
                <p className="lyrics-meta">
                  {now.lyricsSource === 'chat'
                    ? 'lyrics written live by the chat endpoint'
                    : now.lyricsSource === 'listener'
                      ? 'lyrics from a listener request'
                      : now.lyricsSource === 'bank'
                        ? 'station lyric bank'
                        : 'instrumental'}
                  {now.seed != null && ` · seed ${now.seed}`}
                </p>
              )}
            </div>
          )}

        </section>
      </main>

      <footer className="statusbar">
        <span>{state?.dj ? 'DJ voice on' : 'DJ voice off'}</span>
        <span className="mono">
          {endpoint?.project ?? '—'} / {endpoint?.musicEndpoint ?? '—'}
        </span>
        <span>
          {state?.recent.length ?? 0} played · {state?.pendingRequests ?? 0} pending
        </span>
      </footer>
    </div>
  );
}

/** Analog scale with the nearest band lit up. */
function TICKS(activeDial?: string) {
  const marks = ['88', '92', '96', '100', '104', '108'];
  const cur = Number(activeDial);
  const nearest =
    Number.isFinite(cur) && marks.length
      ? marks.reduce((best, m) => (Math.abs(Number(m) - cur) < Math.abs(Number(best) - cur) ? m : best))
      : null;
  return marks.map((m) => (
    <span key={m} className={`tick ${m === nearest ? 'tick-on' : ''}`}>
      <i />
      <b>{m}</b>
    </span>
  ));
}
