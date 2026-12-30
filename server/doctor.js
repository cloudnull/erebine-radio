/**
 * Preflight: prints what the radio sees, then proves the two endpoints answer.
 * Run with `npm run doctor` after filling in .env.
 */
import { config } from './config.js';
import { listEndpoints, musicCapability, generateTrack, speak, ErebineError } from './erebine.js';

const line = (label, value) => console.log(`${label.padEnd(22)} ${value}`);

console.log('\nErebine Radio — preflight\n');
line('api base', config.apiBase);
line('project', config.projectId || 'MISSING');
line('music endpoint', config.musicEndpoint || 'MISSING');
line('speech endpoint', config.speechEndpoint || 'none (DJ voice off)');
line('chat endpoint', config.chatEndpoint || 'none (bank lyrics)');
line('api key', config.apiKey ? `set (${config.apiKey.slice(0, 8)}…, ${config.apiKey.length} chars)` : 'MISSING');
line('duration', `${config.durationSeconds}s per track`);
line('budget', `${config.tracksPerHour}/hour, lookahead ${config.lookahead}`);
line('standby when idle', config.standbyWhenIdle ? 'yes' : 'no');

if (config.missing.length) {
  console.log(`\nMissing: ${config.missing.join(', ')} — copy env.example to .env`);
  process.exit(1);
}

const time = async (label, fn) => {
  const t0 = Date.now();
  try {
    const out = await fn();
    console.log(`${label.padEnd(22)} OK in ${((Date.now() - t0) / 1000).toFixed(1)}s  ${out ?? ''}`);
    return true;
  } catch (err) {
    const e = err instanceof ErebineError ? err : new ErebineError(err.message);
    console.log(`${label.padEnd(22)} FAILED — ${e.toString()}`);
    if (e.code === 'model_not_music_generation' || e.code === 'model_not_speech') {
      console.log('  → that endpoint has the wrong task_mode. Music needs music_generation, speech needs speech, and one endpoint cannot do both.');
    }
    if (e.code === 'insufficient_quota') console.log('  → project credit is exhausted.');
    return false;
  }
};

console.log('');
await time('endpoints list', async () => {
  const list = await listEndpoints();
  return `${list.length} endpoint(s): ` + list.map((e) => `${e.slug}/${e.task_mode}`).join(', ');
});

const cap = await time('music capability', async () => {
  const c = await musicCapability();
  if (!c) throw new ErebineError('no music_generation object on this endpoint', { status: 400 });
  return `${c.delivery}, ${c.min_duration_seconds}-${c.max_duration_seconds}s, ${c.output_formats?.join('/')}`;
});
if (cap) {
  // Keep the doctor honest about what the model will accept.
  const c = await musicCapability();
  if (c && config.durationSeconds > c.max_duration_seconds) {
    console.log(`  → DURATION_SECONDS ${config.durationSeconds} exceeds model max ${c.max_duration_seconds}`);
  }
}

// A 10-second track is the cheapest real test, and it is billed like any track.
await time('music generate', async () => {
  const { buffer, meta } = await generateTrack({
    prompt: 'minimal ambient, 70 BPM, A minor, pad synth, sub bass, instrumental, wide reverb, calm, 2015',
    duration: 10,
  });
  return `${(buffer.length / 1024).toFixed(0)} KiB, ${meta.duration}s, seed ${meta.seed}, ${meta.sampleRate}Hz`;
});

if (config.hasSpeech) {
  await time('speech synth', async () => {
    const buf = await speak('Erebine radio preflight check.');
    return `${(buf.length / 1024).toFixed(0)} KiB`;
  });
} else {
  console.log('speech synth           skipped — set EREBINE_SPEECH_ENDPOINT for DJ voice');
}

console.log('');
