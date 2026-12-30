/**
 * Thin Erebine client. Server-side only — the API key never reaches the browser.
 *
 * Shapes implemented verbatim from the docs:
 *   POST /{project}/{endpoint}/v1/music/generations   -> 200 {created, data[], usage}
 *   POST /{project}/{endpoint}/v1/audio/speech        -> raw audio bytes
 *   GET  /{project}/{endpoint}/v1/models              -> capability object music_generation
 *   GET  /{project}/v1/endpoints                      -> endpoint list, for auto-discovery
 *
 * ACE-Step 1.5 answers synchronously and never returns a job, so there is no
 * polling here. The request can block for minutes (queue wait, then render),
 * which is why every call carries its own AbortSignal timeout.
 */
import { config, redact } from './config.js';

export class ErebineError extends Error {
  constructor(message, { status = 0, code = null, param = null, retryAfterMs = null } = {}) {
    super(message);
    this.name = 'ErebineError';
    this.status = status;
    this.code = code;
    this.param = param;
    this.retryAfterMs = retryAfterMs;
  }

  /** Worth waiting out: capacity, queueing, transient platform states. */
  get retryable() {
    if (this.retryAfterMs != null) return true;
    return this.status === 408 || this.status === 429 || this.status >= 500;
  }

  toString() {
    const where = this.code ? ` (${this.code})` : '';
    return redact(`${this.message}${where}`);
  }
}

const retryAfterMs = (res) => {
  const raw = res.headers.get('retry-after');
  if (!raw) return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(raw);
  return Number.isNaN(date) ? null : Math.max(0, date - Date.now());
};

const headers = (extra = {}) => ({
  Authorization: `Bearer ${config.apiKey}`,
  'Content-Type': 'application/json',
  ...extra,
});

/** Fetch with a wall-clock cap, since a music request can legitimately take minutes. */
async function timedFetch(url, init, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error('timeout')), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } catch (err) {
    const timedOut = ctrl.signal.aborted;
    throw new ErebineError(
      timedOut ? `Request timed out after ${Math.round(timeoutMs / 1000)}s` : `Network error: ${err.message}`,
      { status: timedOut ? 408 : 0 },
    );
  } finally {
    clearTimeout(timer);
  }
}

async function errorFrom(res) {
  const retryAfter = retryAfterMs(res);
  let body = null;
  try {
    body = await res.json();
  } catch {
    /* non-JSON body */
  }
  const e = body?.error ?? body ?? {};
  return new ErebineError(e.message || `Erebine responded ${res.status}`, {
    status: res.status,
    code: e.code ?? null,
    param: e.param ?? null,
    retryAfterMs: retryAfter,
  });
}

/**
 * Generate one track. Returns { buffer, meta }.
 * Only `prompt` is required; n is omitted because ACE-Step 1.5 rejects n != 1.
 */
export async function generateTrack({ prompt, lyrics = '', instrumental = false, duration, seed }) {
  const body = {
    prompt: prompt.slice(0, 512),
    duration: Math.round(duration),
    response_format: 'b64_json',
    output_format: 'mp3',
  };
  if (instrumental || !lyrics) body.instrumental = true;
  else body.lyrics = lyrics.slice(0, 4096);
  if (Number.isInteger(seed) && seed >= 0 && seed <= 4_294_967_295) body.seed = seed;

  const res = await timedFetch(
    config.musicUrl,
    { method: 'POST', headers: headers(), body: JSON.stringify(body) },
    config.musicTimeoutMs,
  );
  if (!res.ok) throw await errorFrom(res);

  const json = await res.json();
  const item = json?.data?.[0];
  if (!item?.b64_json) {
    throw new ErebineError('Music response carried no audio', { status: 502, code: 'output_invalid' });
  }
  return {
    buffer: Buffer.from(item.b64_json, 'base64'),
    meta: {
      duration: item.duration ?? body.duration,
      seed: item.seed ?? null,
      sampleRate: item.sample_rate ?? null,
      channels: item.channels ?? null,
      outputFormat: item.output_format ?? 'mp3',
      tokensInput: json?.usage?.input_tokens ?? 0,
      tokensOutput: json?.usage?.output_tokens ?? 0,
    },
  };
}

/** Spoken DJ intro. Returns raw MP3 bytes. */
export async function speak(text) {
  const res = await timedFetch(
    `${config.apiBase}/${config.projectId}/${config.speechEndpoint}/v1/audio/speech`,
    {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({
        model: 'tts-1',
        input: text.slice(0, 4096),
        voice: config.dj.voice || 'alloy',
        response_format: 'mp3',
        speed: config.dj.speed,
      }),
    },
    config.speechTimeoutMs,
  );
  if (!res.ok) throw await errorFrom(res);
  return Buffer.from(await res.arrayBuffer());
}

/**
 * Fresh lyrics from a chat endpoint. Optional flourish: any failure is a
 * caller-handled fallback to the built-in lyric bank, never a dead air.
 */
export async function writeLyrics({ prompt, duration }) {
  const res = await timedFetch(
    `${config.apiBase}/${config.projectId}/${config.chatEndpoint}/v1/chat/completions`,
    {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({
        model: 'chat',
        max_tokens: 500,
        temperature: 1.0,
        messages: [
          {
            role: 'system',
            content:
              'You write lyrics for generated songs. Reply with lyrics ONLY: section tags on their own lines from [Intro] [Verse] [Pre-Chorus] [Chorus] [Bridge] [Outro], no title, no commentary, no stage directions, no brackets other than those tags. Aim for a song of about ' +
              Math.round(duration) +
              ' seconds.',
          },
          { role: 'user', content: `Write lyrics for a song in this style: ${prompt}` },
        ],
      }),
    },
      Math.min(config.speechTimeoutMs * 2, 90_000),
  );
  if (!res.ok) throw await errorFrom(res);
  const json = await res.json();
  const text = json?.choices?.[0]?.message?.content ?? '';
  const lyrics = String(text).replace(/^```(?:\w*)?/gm, '').replace(/```$/gm, '').trim();
  if (lyrics.length < 20) throw new ErebineError('Lyric model returned nothing usable', { status: 502 });
  return lyrics.slice(0, 4096);
}

/** Capability object for the music endpoint, so limits come from the API not from here. */
export async function musicCapability() {
  const res = await timedFetch(
    config.modelsUrl,
    { method: 'GET', headers: headers() },
    Math.min(config.speechTimeoutMs, 30_000),
  );
  if (!res.ok) throw await errorFrom(res);
  const json = await res.json();
  const entries = json?.data ?? [];
  return entries.map((m) => m.music_generation).find(Boolean) ?? null;
}

/** Endpoint list, used to auto-discover music/speech/chat slugs. */
export async function listEndpoints() {
  const res = await timedFetch(
    config.endpointsUrl,
    { method: 'GET', headers: headers() },
    Math.min(config.speechTimeoutMs, 30_000),
  );
  if (!res.ok) throw await errorFrom(res);
  const json = await res.json();
  return json?.data ?? [];
}
