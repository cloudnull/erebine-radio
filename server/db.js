/**
 * Persistence on node:sqlite, which ships with Node 22.9+ — no native build step.
 *
 * Three tables:
 *   tracks   the library; every generated song, playable across restarts
 *   history  what aired and when, so "you just heard" survives a reload
 *   meta     small durable scalars (current station, lyric counter)
 *
 * Blobs stay on disk under data/tracks; the DB stores the filename only, so the
 * database stays small and the audio is servable as a plain static file.
 */
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { config, ensureDataDirs } from './config.js';

// Must run before the open: DatabaseSync cannot create a file in a directory
// that does not exist, and this module is imported before index.js runs.
ensureDataDirs();

const db = new DatabaseSync(config.dbPath);
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA busy_timeout = 4000');
// Migration: existing databases predate the signed-URL and art columns.
for (const [name, decl] of [['source_url', 'TEXT'], ['source_expires_at', 'INTEGER'], ['art_filename', 'TEXT']]) {
  try {
    db.exec(`ALTER TABLE tracks ADD COLUMN ${name} ${decl}`);
  } catch {
    /* column already exists */
  }
}

db.exec(`
  CREATE TABLE IF NOT EXISTS tracks (
    id            TEXT PRIMARY KEY,
    station       TEXT NOT NULL,
    title         TEXT NOT NULL,
    style_prompt  TEXT NOT NULL,
    lyrics        TEXT NOT NULL DEFAULT '',
    lyrics_source TEXT NOT NULL DEFAULT 'bank',
    filename      TEXT NOT NULL,
    duration      REAL NOT NULL,
    requested_at  REAL NOT NULL,
    seed          INTEGER,
    sample_rate   INTEGER,
    channels      INTEGER,
    output_format TEXT NOT NULL DEFAULT 'mp3',
    intro         TEXT,
    announce      INTEGER NOT NULL DEFAULT 0,
    tokens_input  INTEGER NOT NULL DEFAULT 0,
    tokens_output INTEGER NOT NULL DEFAULT 0,
    error         TEXT,
    state         TEXT NOT NULL DEFAULT 'ready',
    created_at    REAL NOT NULL,
    source_url    TEXT,
    source_expires_at INTEGER,
    art_filename  TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_tracks_station ON tracks(station, state, created_at);

  CREATE TABLE IF NOT EXISTS history (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    track_id   TEXT NOT NULL,
    station    TEXT NOT NULL,
    played_at  REAL NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_history_played ON history(played_at DESC);

  CREATE TABLE IF NOT EXISTS requests (
    id         TEXT PRIMARY KEY,
    prompt     TEXT NOT NULL,
    lyrics     TEXT,
    title      TEXT,
    station    TEXT,
    created_at REAL NOT NULL
  );

  CREATE TABLE IF NOT EXISTS custom_stations (
    id               TEXT PRIMARY KEY,
    name             TEXT NOT NULL,
    dial             TEXT NOT NULL,
    blurb            TEXT NOT NULL,
    styles           TEXT NOT NULL,
    moods            TEXT NOT NULL,
    words            TEXT NOT NULL,
    instrumental_bias REAL NOT NULL DEFAULT 0.3,
    created_at       REAL NOT NULL
  );

  CREATE TABLE IF NOT EXISTS meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`);

const getMeta = db.prepare('SELECT value FROM meta WHERE key = ?');
const setMeta = db.prepare(
  'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
);
const insertTrack = db.prepare(`
  INSERT INTO tracks (
    id, station, title, style_prompt, lyrics, lyrics_source, filename, duration,
    requested_at, seed, sample_rate, channels, output_format, intro, announce,
    tokens_input, tokens_output, state, created_at, source_url, source_expires_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);
const markTrack = db.prepare('UPDATE tracks SET state = ?, error = ? WHERE id = ?');
const trackById = db.prepare('SELECT * FROM tracks WHERE id = ?');
const readyTracks = db.prepare(`
  SELECT * FROM tracks
  WHERE state = 'ready' AND station = ? AND filename IN (SELECT filename FROM tracks)
  ORDER BY created_at DESC
  LIMIT ?
`);
const libraryTracks = db.prepare(`
  SELECT * FROM tracks WHERE state = 'ready' ORDER BY created_at DESC LIMIT ?
`);
const logPlay = db.prepare('INSERT INTO history (track_id, station, played_at) VALUES (?, ?, ?)');
const recentPlays = db.prepare(`
  SELECT t.* FROM history h JOIN tracks t ON t.id = h.track_id
  ORDER BY h.played_at DESC LIMIT ?
`);
const playsSince = db.prepare('SELECT COUNT(*) AS n FROM history WHERE played_at > ?');
const gensSince = db.prepare("SELECT COUNT(*) AS n FROM tracks WHERE created_at > ?");
const queueRequest = db.prepare(
  'INSERT INTO requests (id, prompt, lyrics, title, station, created_at) VALUES (?, ?, ?, ?, ?, ?)',
);
const takeRequest = db.prepare('SELECT * FROM requests ORDER BY created_at ASC LIMIT 1');
const dropRequest = db.prepare('DELETE FROM requests WHERE id = ?');
const countRequests = db.prepare('SELECT COUNT(*) AS n FROM requests');
const allReady = db.prepare("SELECT id, filename FROM tracks WHERE state = 'ready'");

/** node:sqlite rejects booleans and undefined, so normalise every binding. */
const bind = (v) =>
  v === undefined || v === null ? null : typeof v === 'boolean' ? (v ? 1 : 0) : v;

export const store = {
  getMeta(key, fallback = null) {
    const row = getMeta.get(key);
    return row ? row.value : fallback;
  },
  setMeta(key, value) {
    setMeta.run(key, String(value));
  },

  addTrack(t) {
    insertTrack.run(
      ...[
        t.id, t.station, t.title, t.stylePrompt, t.lyrics ?? '', t.lyricsSource ?? 'bank',
        t.filename, t.duration, t.requestedAt ?? 0, t.seed ?? null, t.sampleRate ?? null,
        t.channels ?? null, t.outputFormat ?? 'mp3', t.intro ?? null, t.announce ? 1 : 0,
        t.tokensInput ?? 0, t.tokensOutput ?? 0, t.state ?? 'ready', Date.now() / 1000,
        t.sourceUrl ?? null, t.sourceExpiresAt ?? null,
      ].map(bind),
    );
    return trackById.get(t.id);
  },
  get: (id) => trackById.get(id) ?? null,
  mark: (id, state, error = null) => markTrack.run(state, error, id),
  /** Attach a generated album-art file to a track row. */
  setArt(id, filename) {
    const info = db.prepare('UPDATE tracks SET art_filename = ? WHERE id = ?').run(filename, id);
    return info.changes > 0;
  },

  /** Remove a rendered track whose station is no longer current. */
  dropTrack(id) {
    const row = this.get(id);
    if (!row) return false;
    if (row.filename) fs.rm(path.join(config.trackDir, path.basename(row.filename)), { force: true }, () => {});
    if (row.art_filename) fs.rm(path.join(config.artDir, path.basename(row.art_filename)), { force: true }, () => {});
    if (row.intro) {
      try {
        const intro = JSON.parse(row.intro);
        if (intro?.file) fs.rm(path.join(config.introDir, path.basename(intro.file)), { force: true }, () => {});
      } catch {
        /* corrupt intro row: nothing to clean up */
      }
    }
    db.prepare('DELETE FROM tracks WHERE id = ?').run(id);
    return true;
  },

  /** Ready tracks for a station, newest first — the reuse pool when spending is capped. */
  readyForStation: (station, limit = 30) => readyTracks.all(station, limit),
  library: (limit = 100) => libraryTracks.all(limit),

  played: (limit = 12) => recentPlays.all(limit),
  logPlay: (trackId, station) => logPlay.run(trackId, station, Date.now() / 1000),
  playsSince: (sinceSeconds) => playsSince.get(sinceSeconds).n,
  generationsSince: (sinceSeconds) => gensSince.get(sinceSeconds).n,

  /** Listener requests jump the queue: one song, next up. */
  queueRequest: ({ id, prompt, lyrics, title, station }) =>
    queueRequest.run(id, prompt, lyrics ?? null, title ?? null, station ?? null, Date.now() / 1000),
  /**
   * Take the oldest request and remove it in one go, so a render cannot render
   * the same request twice. Synchronous, so nothing can interleave between the
   * read and the delete.
   */
  claimRequest() {
    const row = takeRequest.get();
    if (row) dropRequest.run(row.id);
    return row ?? null;
  },
  peekRequest: () => takeRequest.get() ?? null,
  dropRequest: (id) => dropRequest.run(id),
  pendingRequests: () => countRequests.get().n,

  /**
   * Drop library rows whose audio file is gone, so a restored queue cannot
   * point the player at a 404. Returns how many rows were dropped.
   */
  requeueStale() {
    let dropped = 0;
    for (const row of allReady.all()) {
      const exists =
        row.filename && fs.existsSync(path.join(config.trackDir, path.basename(row.filename)));
      if (!exists) {
        markTrack.run('missing', 'audio file not found', row.id);
        dropped += 1;
      }
    }
    return dropped;
  },

  /** Prompt-created stations, in creation order. */
  customStations() {
    return db
      .prepare('SELECT * FROM custom_stations ORDER BY created_at ASC')
      .all()
      .map((r) => ({
        id: r.id,
        name: r.name,
        dial: r.dial,
        blurb: r.blurb,
        styles: JSON.parse(r.styles),
        moods: JSON.parse(r.moods),
        words: JSON.parse(r.words),
        instrumentalBias: r.instrumental_bias,
        custom: true,
      }));
  },
  addCustomStation(s) {
    db.prepare(
      `INSERT INTO custom_stations (id, name, dial, blurb, styles, moods, words, instrumental_bias, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      s.id, s.name, s.dial, s.blurb,
      JSON.stringify(s.styles), JSON.stringify(s.moods), JSON.stringify(s.words),
      s.instrumentalBias ?? 0.3, Date.now() / 1000,
    );
  },
  removeCustomStation(id) {
    return db.prepare('DELETE FROM custom_stations WHERE id = ?').run(id).changes > 0;
  },

  /** Rolling spend, for the on-air meter. */
  usageSince(sinceSeconds) {
    const row = db
      .prepare(
        'SELECT COALESCE(SUM(tokens_input),0) AS i, COALESCE(SUM(tokens_output),0) AS o FROM tracks WHERE created_at > ?',
      )
      .get(sinceSeconds);
    return { input: row.i, output: row.o };
  },
};
