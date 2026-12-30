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

/**
 * Chat call that returns text. Reasoning models sometimes spend the whole
 * budget on hidden reasoning and return content: null, so a null reply gets one
 * retry at double the token budget before anyone gives up on it.
 */
async function chatText(messages, { maxTokens = 400, temperature = 0.95, timeoutMs, attempts = 2 }) {
  // A reasoning model can spend the whole budget on hidden reasoning and
  // return content: null. Retry at double, then triple, the budget. ('none'
  // is not a supported reasoning_effort value for this model — it 400s.)
  const plan = attempts >= 3
    ? [{ budget: maxTokens, effort: 'low' }, { budget: maxTokens * 2, effort: 'low' }, { budget: maxTokens * 3, effort: 'low' }]
    : [{ budget: maxTokens, effort: 'low' }, { budget: maxTokens * 2, effort: 'low' }];
  for (const { budget, effort } of plan) {
    const res = await timedFetch(
      `${config.apiBase}/${config.projectId}/${config.chatEndpoint}/v1/chat/completions`,
      {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({ model: 'chat', max_tokens: budget, temperature, reasoning_effort: effort, messages }),
      },
      timeoutMs,
    );
    if (!res.ok) throw await errorFrom(res);
    const json = await res.json();
    const content = json?.choices?.[0]?.message?.content;
    if (content) return String(content);
  }
  throw new ErebineError('Chat model returned no content', { status: 502 });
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
 *
 * `responseFormat: 'url'` returns a signed URL (good for ~1 hour) instead of
 * inline audio. The caller downloads it once and caches the bytes locally;
 * the URL is kept on the row as a refresh path, not as the primary store.
 */
export async function generateTrack({ prompt, lyrics = '', instrumental = false, duration, seed, responseFormat = 'url' }) {
  const body = {
    prompt: prompt.slice(0, 512),
    duration: Math.round(duration),
    response_format: responseFormat,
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
  const meta = {
    duration: item?.duration ?? body.duration,
    seed: item?.seed ?? null,
    sampleRate: item?.sample_rate ?? null,
    channels: item?.channels ?? null,
    outputFormat: item?.output_format ?? 'mp3',
    tokensInput: json?.usage?.input_tokens ?? 0,
    tokensOutput: json?.usage?.output_tokens ?? 0,
    sourceUrl: item?.url ?? null,
    sourceExpiresAt: null,
  };
  if (item?.url) {
    // The signed URL is a JWT; its exp claim tells us when it stops working.
    try {
      const payload = JSON.parse(Buffer.from(item.url.split('/').pop().split('.')[1], 'base64url').toString());
      if (Number.isFinite(payload.exp)) meta.sourceExpiresAt = payload.exp;
    } catch {
      /* expiry unknown: treat as expired, fall back to regeneration */
    }
  }
  if (responseFormat === 'url') {
    if (!item?.url) throw new ErebineError('Music response carried no signed URL', { status: 502, code: 'output_invalid' });
    const audio = await timedFetch(item.url, {}, config.musicTimeoutMs);
    if (!audio.ok) throw new ErebineError(`Signed URL fetch failed: ${audio.status}`, { status: 502, code: 'source_fetch_failed' });
    return { buffer: Buffer.from(await audio.arrayBuffer()), meta };
  }
  if (!item?.b64_json) {
    throw new ErebineError('Music response carried no audio', { status: 502, code: 'output_invalid' });
  }
  return { buffer: Buffer.from(item.b64_json, 'base64'), meta };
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
  const text = await chatText(
    [
      {
        role: 'system',
        content:
          'You write lyrics for generated songs. Reply with lyrics ONLY: section tags on their own lines from [Intro] [Verse] [Pre-Chorus] [Chorus] [Bridge] [Outro], no title, no commentary, no stage directions, no brackets other than those tags. Aim for a song of about ' +
          Math.round(duration) +
          ' seconds.',
      },
      { role: 'user', content: `Write lyrics for a song in this style: ${prompt}` },
    ],
    { maxTokens: 700, temperature: 1.0, timeoutMs: Math.min(config.speechTimeoutMs * 2, 90_000) },
  );
  const lyrics = text.replace(/^```(?:\w*)?/gm, '').replace(/```$/gm, '').trim();
  if (lyrics.length < 20) throw new ErebineError('Lyric model returned nothing usable', { status: 502 });
  return lyrics.slice(0, 4096);
}

/**
 * Short spoken patter from the chat endpoint: plain text, roughly 2.5 words per
 * second of speech. Quick by design, and never used where silence would do less
 * damage than a delay — callers fall back to written copy.
 */
export async function writeDJTalk({ brief }) {
  const text = await chatText(
    [
      {
        role: 'system',
        content:
          'You write one-shot spoken lines for an AI music radio DJ. Plain text only: no quotes, no emoji, no markdown, no stage directions, no invented song titles or facts. Sound like a live DJ talking to one listener, never like an announcement reel. HARD RULE: one or two short spoken sentences only, about 15 to 30 words — a beat, not a monologue. Stop after two sentences.',
      },
      { role: 'user', content: brief },
    ],
    { maxTokens: 120, temperature: 0.95, timeoutMs: Math.min(config.speechTimeoutMs * 2, 60_000), attempts: 3 },
  );
  const out = text.replace(/^["'“]+|["'”]+$/g, '').trim();
  if (!out) throw new ErebineError('DJ talk model returned nothing', { status: 502 });
  // Defence in depth: a model that ignores the word cap gets cut at two
  // sentences, so a clip can never run into the minutes.
  const sentences = out.match(/[^.!?]+[.!?]+/g);
  const trimmed = sentences && sentences.length > 2 ? sentences.slice(0, 2).join(' ').trim() : out;
  const result = trimmed.slice(0, 320);
  // A fragment (no terminator, too short) sounds broken on air; treat it as
  // a failure so the caller's retry/fallback path runs instead.
  if (!/[.!?…]$/.test(result) || result.split(/\s+/).length < 8) {
    throw new ErebineError('DJ talk model returned a fragment', { status: 502 });
  }
  return result;
}

/**
 * Turn a plain-words idea ("driving synthwave for a 2am highway") into a full
 * station definition: name, blurb, three varied style prompts in the order
 * ACE-Step reads best, moods and words for titling, and an instrumental bias.
 */
export async function createStation(concept) {
  const raw = await chatText(
    [
      {
        role: 'system',
        content:
          'You design radio stations for an AI music generator. Reply with JSON only, no markdown fences: {"name":"<=24 chars","blurb":"<=90 chars vibe","styles":["three style prompts","each <=500 chars","genre and subgenre, tempo as one number like 104 BPM, key, instruments, voice or instrumental, production, mood, era — comma separated attributes, not sentences"],"moods":["3 short lowercase mood words"],"words":["8 title words"],"instrumentalBias":0.0}. instrumentalBias is 0-1, share of tracks with no vocals.',
      },
      { role: 'user', content: `Design a station: ${concept}` },
    ],
    { maxTokens: 1400, temperature: 0.9, timeoutMs: Math.min(config.speechTimeoutMs * 3, 90_000) },
  );
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) throw new ErebineError('Station model returned no JSON', { status: 502 });
  let parsed;
  try {
    parsed = JSON.parse(raw.slice(start, end + 1));
  } catch {
    throw new ErebineError('Station model returned malformed JSON', { status: 502 });
  }
  const styles = Array.isArray(parsed.styles) ? parsed.styles.map((s) => String(s).slice(0, 512)).filter(Boolean) : [];
  if (styles.length < 1) throw new ErebineError('Station model returned no style prompts', { status: 502 });
  const bias = Number(parsed.instrumentalBias);
  return {
    name: String(parsed.name || concept).slice(0, 24),
    blurb: String(parsed.blurb || '').slice(0, 90),
    styles: styles.slice(0, 4),
    moods: (Array.isArray(parsed.moods) ? parsed.moods : []).map((m) => String(m).toLowerCase()).slice(0, 6),
    words: (Array.isArray(parsed.words) ? parsed.words : []).map((w) => String(w)).slice(0, 12),
    instrumentalBias: Number.isFinite(bias) ? Math.min(1, Math.max(0, bias)) : 0.3,
  };
}

/**
 * Generate one album-art image. Returns { buffer, meta }. Art is decorative:
 * callers treat any failure as "no art", never as a lost track.
 * `responseFormat: 'url'` returns a signed URL (same ~1 hour lifetime as
 * music URLs); the caller downloads once and caches locally.
 */
export async function generateImage({ prompt, size = '1024x1024', responseFormat = 'b64_json', outputFormat = 'jpeg' }) {
  const res = await timedFetch(
    config.imageUrl,
    {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ prompt: String(prompt).slice(0, 32000), size, response_format: responseFormat, output_format: outputFormat, n: 1 }),
    },
    config.imageTimeoutMs,
  );
  if (!res.ok) throw await errorFrom(res);
  const json = await res.json();
  const item = json?.data?.[0];
  const meta = {
    outputFormat: json?.output_format ?? outputFormat,
    size: json?.size ?? size,
    tokensInput: json?.usage?.input_tokens ?? 0,
    tokensOutput: json?.usage?.output_tokens ?? 0,
  };
  if (responseFormat === 'url') {
    if (!item?.url) throw new ErebineError('Image response carried no signed URL', { status: 502, code: 'output_invalid' });
    const img = await timedFetch(item.url, {}, config.imageTimeoutMs);
    if (!img.ok) throw new ErebineError(`Signed image URL fetch failed: ${img.status}`, { status: 502, code: 'source_fetch_failed' });
    return { buffer: Buffer.from(await img.arrayBuffer()), meta };
  }
  if (!item?.b64_json) throw new ErebineError('Image response carried no image', { status: 502, code: 'output_invalid' });
  return { buffer: Buffer.from(item.b64_json, 'base64'), meta };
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
