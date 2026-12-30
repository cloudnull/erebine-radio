/**
 * End-to-end test against a fake Erebine upstream. No API key, no credit spent.
 *
 * The engine only keeps `lookahead` tracks ahead of playback, so the tests
 * simulate a listener by calling /api/now-playing — exactly what the browser
 * player does — which frees a queue slot and proves the continuous refill loop.
 *
 *   node test/e2e.mjs
 */
import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 8799;
const RADIO = 8788;
const DATA = path.join(ROOT, 'test-data');
const CAP = 5;

const FAKE_MP3 = Buffer.concat([Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00'), Buffer.alloc(2048, 7)]);

let generations = 0;
let speeches = 0;
let images = 0;
const seen = [];
const chatBriefs = [];
let chats = 0;
let failFirst = true;

const upstream = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const url = req.url;
    const send = (code, obj, headers = {}) => {
      res.writeHead(code, { 'Content-Type': 'application/json', ...headers });
      res.end(JSON.stringify(obj));
    };

    if (url.endsWith('/v1/endpoints')) {
      return send(200, {
        object: 'list',
        data: [
          { id: 'e1', slug: 'music', task_mode: 'music_generation', status: 'active' },
          { id: 'e2', slug: 'talk', task_mode: 'speech', status: 'active' },
          { id: 'e3', slug: 'chat', task_mode: 'generate', status: 'active' },
        ],
      });
    }
    if (url.endsWith('/v1/models')) {
      return send(200, {
        object: 'list',
        data: [{ id: 'ace', object: 'model', music_generation: { delivery: 'synchronous', min_duration_seconds: 10, max_duration_seconds: 300, default_duration_seconds: 180, output_formats: ['mp3', 'wav'], sample_rate: 48000, channels: 2 } }],
      });
    }
    if (url.endsWith('/v1/music/generations')) {
      const parsed = JSON.parse(body || '{}');
      seen.push(parsed);
      generations += 1;
      // First call hits a busy GPU, to prove Retry-After backoff recovers.
      if (failFirst) {
        failFirst = false;
        return send(503, { error: { message: 'GPUs busy', code: 'capacity_exceeded' } }, { 'Retry-After': '1' });
      }
      if (parsed.response_format === 'url') {
        // Signed-URL shape: JWT with an exp claim one hour out.
        const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
        const url = `http://localhost:${PORT}/v1/music/content/${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ exp: Math.floor(Date.now() / 1000) + 3600, img: 'fake-id', typ: 'music_content' })}.sig`;
        return send(200, {
          created: Math.floor(Date.now() / 1000),
          data: [{ url, duration: parsed.duration ?? 30, output_format: 'mp3', sample_rate: 48000, channels: 2, seed: 1234, revised_prompt: null }],
          usage: { input_tokens: 40, output_tokens: (parsed.duration ?? 30) * 1000, total_tokens: 40 },
        });
      }
      return send(200, {
        created: Math.floor(Date.now() / 1000),
        data: [{ b64_json: FAKE_MP3.toString('base64'), duration: parsed.duration ?? 30, output_format: 'mp3', sample_rate: 48000, channels: 2, seed: 1234, revised_prompt: null }],
        usage: { input_tokens: 40, output_tokens: (parsed.duration ?? 30) * 1000, total_tokens: 40 },
      });
    }
    if (url.startsWith('/v1/music/content/')) {
      res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
      return res.end(FAKE_MP3);
    }
    if (url.endsWith('/v1/images/generations')) {
      const parsed = JSON.parse(body || '{}');
      seen.push({ image: parsed });
      images += 1;
      if (parsed.response_format === 'url') {
        return send(200, { data: [{ url: `http://localhost:${PORT}/v1/images/content/fake` }], usage: { input_tokens: 10, output_tokens: 4000 } });
      }
      return send(200, {
        data: [{ b64_json: Buffer.from('FAKE_JPEG_BYTES').toString('base64') }],
        output_format: parsed.output_format ?? 'jpeg',
        usage: { input_tokens: 10, output_tokens: 4000 },
      });
    }
    if (url.startsWith('/v1/images/content/')) {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      return res.end(Buffer.from('FAKE_PNG_BYTES'));
    }
    if (url.endsWith('/v1/audio/speech')) {
      speeches += 1;
      res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
      return res.end(Buffer.concat([Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00'), Buffer.alloc(512, 9)]));
    }
    if (url.endsWith('/v1/chat/completions')) {
      chats += 1;
      const p = JSON.parse(body || '{}');
      chatBriefs.push(p.messages?.[1]?.content ?? '');
      const sys = p.messages?.[0]?.content ?? '';
      const user = p.messages?.[1]?.content ?? '';
      // Station-design asks for JSON; DJ talk asks for spoken beats;
      // lyric-writing asks for section tags.
      const content = /radio stations/i.test(sys)
        ? '{"name":"Test FM","blurb":"a test vibe for testing","styles":["test style, 90 BPM, A minor, instrumental, calm"],"moods":["calm"],"words":["Test"],"instrumentalBias":0.9}'
        : /radio DJ/i.test(sys)
          ? `Fresh from the dial, here is the next one on the air. ${user.includes('Introduce the next song') ? 'Coming up right now.' : 'Still cutting it fresh for you.'}`
          : '[Verse]\nlyric line one here\nlyric line two here\n[Chorus]\nchorus line here';
      return send(200, { choices: [{ message: { content } }] });
    }
    send(404, { error: { message: `fake upstream: no route ${url}` } });
  });
});

const api = async (p, init) => {
  const res = await fetch(`http://localhost:${RADIO}${p}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
  });
  return { status: res.status, body: await res.json().catch(() => null) };
};
const state = async () => (await api('/api/state')).body;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const waitFor = async (label, fn, ms = 30_000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const v = await fn();
    if (v) return v;
    await sleep(300);
  }
  throw new Error(`timed out waiting for ${label}`);
};

/** Simulate the listener finishing a track, which frees a queue slot. */
const consume = async () => {
  const s = await state();
  const t = s.upcoming[0];
  if (!t) return false;
  await api('/api/now-playing', { method: 'POST', body: JSON.stringify({ id: t.id }) });
  return true;
};

/** Windows holds a just-killed node process's lock on the db file briefly. */
const rmQuiet = async (target) => {
  for (let i = 0; i < 25; i += 1) {
    try {
      fs.rmSync(target, { recursive: true, force: true });
      return;
    } catch {
      await sleep(200);
    }
  }
};

let failures = 0;
const check = (label, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  — ${detail}` : ''}`);
  if (!ok) failures += 1;
};

fs.rmSync(DATA, { recursive: true, force: true });
await new Promise((r) => upstream.listen(PORT, r));

const radio = spawn(process.execPath, ['server/index.js'], {
  cwd: ROOT,
  env: {
    ...process.env,
    PORT: String(RADIO),
    DATA_DIR: 'test-data',
    EREBINE_API_BASE: `http://localhost:${PORT}`,
    EREBINE_API_KEY: 'ere_test_test',
    EREBINE_PROJECT_ID: 'proj_TEST',
    EREBINE_MUSIC_ENDPOINT: 'music',
    EREBINE_SPEECH_ENDPOINT: 'talk',
    EREBINE_CHAT_ENDPOINT: 'chat',
    EREBINE_IMAGE_ENDPOINT: 'images',
    DURATION_SECONDS: '30',
    LOOKAHEAD: '2',
    TRACKS_PER_HOUR: String(CAP),
    SKIPS_PER_HOUR: '3',
    MAX_CONCURRENT_RENDERS: '1',
    STANDBY_WHEN_IDLE: 'false',
    DJ_ENABLED: 'true',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let radioLog = '';
radio.stdout.on('data', (d) => (radioLog += d));
radio.stderr.on('data', (d) => (radioLog += d));

try {
  await waitFor('server up', async () => {
    try {
      return (await api('/api/state')).status === 200;
    } catch {
      return false;
    }
  });

  const s0 = await state();
  check('starts on a station', s0.station?.name === 'Night Drive', s0.station?.dial);
  check('station payload leaks no style prompts', !JSON.stringify(s0.station).includes('synthwave'));
  check('budget cap from env', s0.budget.cap === CAP, `cap=${s0.budget.cap}`);
  check('render ETA surfaced in state', typeof s0.renderEstimateSec === 'number' && s0.renderEstimateSec > 0 && typeof s0.renderElapsedSec === 'number', `est=${s0.renderEstimateSec}s`);

  // 1. Prefetch fills the queue with no browser interaction.
  const s1 = await waitFor('prefetch queue', async () => {
    const s = await state();
    return s.upcoming.length >= 1 ? s : null;
  });
  check('prefetch queue filled', s1.upcoming.length >= 1, `${s1.upcoming.length} queued`);
  check('queue respects lookahead', s1.upcoming.length <= 2, `${s1.upcoming.length} <= lookahead 2`);
  const t0 = s1.upcoming[0];
  check('track exposes an audio url', /^\/audio\/track\//.test(t0?.url ?? ''));
  check('seed comes back from the API', t0?.seed === 1234);
  check('duration comes back from the API', t0?.duration === 30, String(t0?.duration));
  // Intros are announced on roughly half of tracks by design, so this is
  // asserted for the whole run at the end rather than for the first track.
  check('intro URL shape is correct when present', t0?.introUrl === null || /^\/audio\/intro\//.test(t0.introUrl), String(t0?.introUrl));
  check('lyrics attached (bank or instrumental)', typeof t0?.lyrics === 'string');

  // 2. Audio routes serve real bytes, with Range for seeking.
  const audio = await fetch(`http://localhost:${RADIO}${t0.url}`);
  check('audio route serves bytes', audio.status === 200 && (await audio.arrayBuffer()).byteLength > 1000);
  const range = await fetch(`http://localhost:${RADIO}${t0.url}`, { headers: { Range: 'bytes=0-99' } });
  check('audio supports Range', range.status === 206, `status=${range.status}`);

  // 3. The forced 503 must have backed off, not wedged or double-billed.
  check('recovered from 503 + Retry-After', generations >= 2, `generations=${generations}`);

  // 3b. Talking-head filler: clips exist so ON AIR is instant.
  const fillerRes = await api('/api/filler?station=night-drive');
  const clips = fillerRes.body?.clips ?? [];
  check('filler returns clips', clips.length >= 1, `${clips.length} clips`);
  check('filler clip URL shape', /^\/audio\/intro\//.test(clips[0]?.url ?? ''), clips[0]?.url);
  check('filler clip text present', typeof clips[0]?.text === 'string' && clips[0].text.length > 10);
  if (clips[0]?.url) {
    const cr = await fetch(`http://localhost:${RADIO}${clips[0].url}`);
    check('filler clip serves bytes', cr.status === 200 && (await cr.arrayBuffer()).byteLength > 100);
  }
  const cached = await api('/api/filler?station=night-drive');
  check('filler cached on second call', JSON.stringify(cached.body) === JSON.stringify(fillerRes.body));
  // Long-render fallback: a fresh "still cutting" line per call, generated
  // from the live situation — never a permanent cache, so it never repeats.
  const still1 = await api('/api/filler/still?station=night-drive');
  check('still-cutting line served', (still1.body?.clips?.length ?? 0) === 1 && /^\/audio\/intro\//.test(still1.body.clips[0].url), still1.body?.clips?.[0]?.url);
  const still2 = await api('/api/filler/still?station=night-drive');
  check('still-cutting is fresh, not cached', still2.body?.clips?.[0]?.url !== still1.body?.clips?.[0]?.url);

  // 4. Station flip: drops the old rotation (correct — bridging would play
  // minutes of the station you left), and the filler clips for the NEW station
  // are ready so the dial talks over the gap until it renders. Then new-station
  // tracks appear.
  const flip = await api('/api/station', { method: 'POST', body: JSON.stringify({ id: 'deep-focus' }) });
  check('station flip accepted', flip.status === 200 && flip.body.station.id === 'deep-focus');
  // Filler regenerates in the background (never blocks the caller), so wait
  // for the new-station pool rather than expecting it on the first call.
  const newFiller = await waitFor('new-station filler pool', async () => {
    const r = await api('/api/filler?station=deep-focus');
    return (r.body?.clips?.length ?? 0) >= 1 ? r.body : null;
  });
  check('new-station filler ready for the gap', (newFiller.clips?.length ?? 0) >= 1, `${newFiller.clips?.length} clips`);
  const s4 = await waitFor('new-station track', async () => {
    const s = await state();
    return s.upcoming.some((t) => t.station === 'deep-focus') ? s : null;
  });
  check('queue refilled from the new station', s4.upcoming.some((t) => t.station === 'deep-focus'));
  const sentPrompt = seen.filter((r) => !r.image).at(-1)?.prompt ?? '';
  check('new station sends its own style prompt', /ambient|micro-house|neo-classical/.test(sentPrompt), sentPrompt.slice(0, 40));

  // 5. A listener request jumps the queue and round-trips correctly.
  await api('/api/heartbeat', { method: 'POST', body: JSON.stringify({ listeners: 1 }) });
  await consume();
  await api('/api/request', {
    method: 'POST',
    body: JSON.stringify({ prompt: 'test request style, 90 BPM', lyrics: '[Verse]\ntest line here' }),
  });
  const s5 = await waitFor('listener request rendered', async () => {
    const s = await state();
    return s.upcoming.some((t) => t.stylePrompt === 'test request style, 90 BPM') ? s : null;
  });
  check('listener request is next in queue', s5.upcoming[0]?.stylePrompt === 'test request style, 90 BPM');
  const req = seen.find((r) => r.prompt === 'test request style, 90 BPM');
  check('lyrics forwarded', req?.lyrics?.includes('test line here'));
  check('instrumental not sent alongside lyrics', req && !('instrumental' in req));
  check('response_format url (signed, cached locally)', req?.response_format === 'url');
  check('output_format mp3', req?.output_format === 'mp3');
  check('duration sent as integer', Number.isInteger(req?.duration));
  check('n never sent (ACE-Step requires 1)', req && !('n' in req));

  // 6. Drain the queue until the hourly cap binds, then prove it stops.
  await waitFor('budget to bind', async () => {
    const s = await state();
    if (s.budget.used >= CAP) return s;
    await consume();
    return null;
  }, 45_000);
  const capped = await state();
  check('hourly cap respected', capped.budget.used <= capped.budget.cap, `used=${capped.budget.used}/${capped.budget.cap}`);
  check('status goes to library backfill', capped.status === 'backfill' || capped.budget.used < CAP, capped.status);
  const atCap = generations;
  await sleep(2500);
  check('no generation past the cap', generations === atCap, `${atCap} -> ${generations}`);
  check('station still has a next track at cap', capped.upcoming.length >= 1, `${capped.upcoming.length} queued`);

  // 6b. Requeue a library track: plays next with no new generation.
  const lib = (await api('/api/library')).body.data ?? [];
  const st = await state();
  // A library track that is neither playing nor already queued.
  const played = lib.find((t) => t.id !== st.nowPlaying?.id && !st.upcoming.some((u) => u.id === t.id)) ?? lib[0];
  const gensBeforeRequeue = generations;
  const rq = await api(`/api/library/${played.id}/requeue`, { method: 'POST' });
  check('requeue returns the track', rq.status === 200 && rq.body.track?.id === played.id, String(rq.status));
  const afterRq = await state();
  check('requeued track is next', afterRq.upcoming[0]?.id === played.id, afterRq.upcoming[0]?.id);
  check('requeue costs no generation', generations === gensBeforeRequeue, `${gensBeforeRequeue} -> ${generations}`);
  const rq404 = await api('/api/library/nope/requeue', { method: 'POST' });
  check('requeue unknown track 404', rq404.status === 404);

  // 7. History and persistence.
  check('history written', (await state()).recent.length >= 1);
  check('track files on disk', fs.readdirSync(path.join(DATA, 'tracks')).length >= 1);
  check('sqlite db created', fs.existsSync(path.join(DATA, 'radio.sqlite')));
  check('intro files on disk', fs.readdirSync(path.join(DATA, 'intros')).length >= 1);

  // 8. Input validation at the boundary.
  check('over-long prompt rejected', (await api('/api/request', { method: 'POST', body: JSON.stringify({ prompt: 'x'.repeat(513) }) })).status === 400);
  check('empty request rejected', (await api('/api/request', { method: 'POST', body: JSON.stringify({}) })).status === 400);
  check('unknown station 404', (await api('/api/station', { method: 'POST', body: JSON.stringify({ id: 'nope' }) })).status === 404);
  check('malformed JSON is 400 not 500', (await api('/api/request', { method: 'POST', body: '{bad' })).status === 400);
  check('intro traversal blocked', (await fetch(`http://localhost:${RADIO}/audio/intro/${encodeURIComponent('../../env')}`)).status === 400);
  check('unknown track id 404', (await fetch(`http://localhost:${RADIO}/audio/track/nope`)).status === 404);

  // 8b. Skip limit: SKIPS_PER_HOUR=3. At the budget cap the engine backfills
  // upcoming from the library, so skip always has a target to consume.
  const skipStatuses = [];
  for (let i = 0; i < 5; i++) {
    await sleep(200); // let backfill top up the queue between skips
    skipStatuses.push((await api('/api/skip', { method: 'POST' })).status);
  }
  const s = await state();
  check('skip limit reported in state', s.skipsPerHour === 3 && typeof s.skipsLeft === 'number', `left=${s.skipsLeft}/${s.skipsPerHour}`);
  check('skip past limit returns 429', skipStatuses.includes(429), skipStatuses.join(','));

  // 9. SSE pushes state to clients.
  const sse = await fetch(`http://localhost:${RADIO}/api/events`);
  const reader = sse.body.getReader();
  const chunk = await reader.read();
  check('SSE emits state', new TextDecoder().decode(chunk.value).includes('data: '));
  reader.cancel();

  // 10. Key never leaks into any response body.
  const all = JSON.stringify(await state()) + JSON.stringify((await api('/api/endpoint')).body);
  check('api key absent from every response', !all.includes('ere_test_test'));
  check('DJ voice used over the run', speeches >= 1, `speeches=${speeches}`);

  // 11. Prompt-created station: design via chat, register, tune in, delete.
  const created = await api('/api/stations', { method: 'POST', body: JSON.stringify({ concept: 'a test vibe' }) });
  check('station created from prompt', created.status === 201 && created.body.station?.name === 'Test FM', JSON.stringify(created.body)?.slice(0, 90));
  const list = (await api('/api/stations')).body.data;
  check('created station listed as custom', list.some((s) => s.id === created.body.station?.id && s.custom === true));
  check('created station got a dial slot', /^11\d\.\d$/.test(created.body.station?.dial ?? ''), created.body.station?.dial);
  const tuned = await api('/api/station', { method: 'POST', body: JSON.stringify({ id: created.body.station.id }) });
  check('created station tunable', tuned.status === 200 && tuned.body.station.name === 'Test FM');
  // The server switches the engine on create, so state must follow immediately
  // — a client that trusts the response (and its id) never plays the old station.
  const afterCreate = await state();
  check('state switches to created station on create', afterCreate.station.id === created.body.station.id, afterCreate.station.id);
  const stale = await waitFor('no stale-station queue after create', async () => {
    const s = await state();
    return s.upcoming.every((t) => t.station === created.body.station.id) ? s : null;
  });
  check('queue holds only the new station after create', stale.upcoming.every((t) => t.station === created.body.station.id));
  const builtInDel = await api('/api/stations/night-drive', { method: 'DELETE' });
  check('built-in station protected', builtInDel.status === 400);
  const del = await api(`/api/stations/${created.body.station.id}`, { method: 'DELETE' });
  check('created station deletable', del.status === 200);
  check('deleted station gone from list', !(await api('/api/stations')).body.data.some((s) => s.id === created.body.station.id));
  check('station design used the chat endpoint', chats >= 1, `chats=${chats}`);
  // DJ briefs carry the live situation: render timing, queue, and history —
  // not a fixed stage template.
  const djBriefs = chatBriefs.filter((b) => /radio DJ/i.test(b) || /seconds in|seconds typical|queue behind|Recently aired/i.test(b));
  check('DJ briefs carry live situation', djBriefs.length >= 1 && /seconds|queue|recently aired|buffer/i.test(djBriefs.join(' ')), `${djBriefs.length} briefs`);

  // Album art lands in the background and is exposed on the track view.
  const withArt = await waitFor('album art generated', async () => {
    const s = await state();
    return s.library.find((t) => t.artUrl) ? s : null;
  });
  check('track exposes artUrl', Boolean(withArt.library.find((t) => t.artUrl)?.artUrl));
  const artTrack = withArt.library.find((t) => t.artUrl);
  const artRes = await fetch(`http://localhost:${RADIO}${artTrack.artUrl}`);
  check('art route serves bytes', artRes.status === 200 && (await artRes.arrayBuffer()).byteLength > 0);
  const art404 = await fetch(`http://localhost:${RADIO}/art/00000000-0000-0000-0000-000000000000`);
  check('unknown art id 404', art404.status === 404);
  check('art prompt mentions the track', seen.some((r) => r.image?.prompt?.includes(artTrack.title)), `images=${images}`);
} catch (err) {
  check('test run completed', false, err.message);
  console.log('--- radio stdout/stderr ---\n' + radioLog);
} finally {
  radio.kill();
  upstream.close();
  await rmQuiet(DATA);
}

console.log(`\ngenerations=${generations} speeches=${speeches} chats=${chats} failures=${failures}`);
process.exit(failures ? 1 : 0);
