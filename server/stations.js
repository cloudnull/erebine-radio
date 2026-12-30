/**
 * The dial. Each station is a rotation of style prompts, not one fixed prompt,
 * so the station keeps sounding like itself while never repeating a track.
 *
 * Style prompts follow what the music model reads best, per the docs: comma
 * separated attributes in the order genre, tempo in BPM, key, instruments,
 * voice, production, mood, era — under 512 characters, and a tempo stated once
 * as "104 BPM" (a range or an "around 90 BPM" leaves the tempo to the model).
 */

/** @typedef {{id:string,name:string,dial:string,blurb:string,styles:string[],moods:string[],instrumentalBias:number,words:string[],custom?:boolean}} Station */

/** @type {Station[]} */
export const STATIONS = [
  {
    id: 'night-drive',
    name: 'Night Drive',
    dial: '88.1',
    blurb: 'Neon rain, empty freeway, headlights going nowhere fast.',
    styles: [
      'synthwave, darkwave, 96 BPM, A minor, analog bass synth, gated reverb snare, arpeggiated lead, breathy male vocal, wide stereo mix, nocturnal, 1984',
      'downtempo electronic, 88 BPM, F minor, sub bass, dusty drum machine, Rhodes chords, whispered female vocal, tape saturation, late night, 1997',
      'alternative dance, 112 BPM, C# minor, chorus guitar, four-on-the-floor kick, cold synth pad, detached male vocal, crisp mix, restless, 1989',
    ],
    moods: ['nocturnal', 'restless', 'neon'],
    instrumentalBias: 0.15,
    words: ['Neon', 'Rain', 'Freeway', 'Headlights', 'Midnight', 'Static', 'Signal', 'Chrome', 'Overpass', 'Vapor'],
  },
  {
    id: 'solar-roots',
    name: 'Solar Roots',
    dial: '91.5',
    blurb: 'Warm indie folk, front porch, morning light.',
    styles: [
      'indie folk, 92 BPM, G major, fingerpicked acoustic guitar, brushed snare, upright bass, close female vocal, roomy mix, warm, 2011',
      'amber folk-rock, 104 BPM, D major, jangling 12-string, tambourine, honky-tonk piano, harmony male vocal, analog tape, hopeful, 1972',
      'chamber folk, 78 BPM, E minor, nylon guitar, cello, soft kick, intimate female vocal, close mics, tender, 2016',
    ],
    moods: ['warm', 'hopeful', 'tender'],
    instrumentalBias: 0.1,
    words: ['Morning', 'Porch', 'Coffee', 'Window', 'River', 'Harvest', 'Lantern', 'Meadow', 'Cardinal', 'Driftwood'],
  },
  {
    id: 'deep-focus',
    name: 'Deep Focus',
    dial: '94.7',
    blurb: 'Minimal ambient for long work. Mostly no vocals.',
    styles: [
      'ambient, minimal, 60 BPM, A major, pad synth, felt piano, sub bass, instrumental, wide reverb, patient, 2014',
      'micro-house, 104 BPM, D minor, soft kick, clicking percussion, warm synth drone, instrumental, dry mix, focused, 2009',
      'neo-classical, 66 BPM, C minor, prepared piano, string swell, tape hiss, instrumental, close mix, contemplative, 2018',
    ],
    moods: ['calm', 'focused'],
    instrumentalBias: 0.85,
    words: ['Glass', 'Meridian', 'Slow', 'Tide', 'Geometry', 'Halcyon', 'Field', 'North', 'Quiet', 'Anchor'],
  },
  {
    id: 'basement-set',
    name: 'Basement Set',
    dial: '97.3',
    blurb: 'Warehouse techno, heads down, no announcer between tracks.',
    styles: [
      'techno, 132 BPM, A minor, rumbling sub, 909 kick, metallic hats, acid line, instrumental, hard mix, driving, 1994',
      'hypnotic techno, 138 BPM, F# minor, rolling bass, shuffled 16ths, sirens, instrumental, dense mix, relentless, 2003',
      'electro, 126 BPM, G minor, distorted kick, stab synths, vocal chops, punchy mix, cheeky, 2007',
    ],
    moods: ['driving', 'relentless'],
    instrumentalBias: 0.9,
    words: ['Concrete', 'Rotation', 'Latency', 'Substation', 'Iron', 'Cycle', 'Undertow', 'Machine', 'Grind', 'Pylon'],
  },
  {
    id: 'late-set',
    name: 'Late Set',
    dial: '100.9',
    blurb: 'Jazz trio, last table, house lights up.',
    styles: [
      'jazz trio, 96 BPM, Bb major, upright bass, brush drums, ride cymbal, piano comping, instrumental, smoky room, 1959',
      'cool jazz, 84 BPM, F minor, flugelhorn, muted trumpet, walking bass, instrumental, warm tube mix, unhurried, 1957',
      'bossa jazz, 116 BPM, D major, nylon guitar, light percussion, flute, soft female vocal, close mix, easy, 1963',
    ],
    moods: ['smooth', 'unhurried'],
    instrumentalBias: 0.75,
    words: ['Blue', 'Last', 'Table', 'Smoke', 'Velvet', 'Midnight', 'Boulevard', 'Brass', 'Bourbon', 'Rainfall'],
  },
  {
    id: 'sunroof',
    name: 'Sunroof',
    dial: '103.5',
    blurb: 'Funk and disco, windows down, volume up.',
    styles: [
      'disco funk, 118 BPM, E minor, slap bass, string stabs, four-on-the-floor, female vocal, bright mix, joyful, 1977',
      'p-funk, 106 BPM, G major, synth bass, clavinet, talk box, male vocal, fat mix, silly, 1979',
      'nu-disco, 120 BPM, A major, octave bass, guitar scratch, hand claps, group vocal, glossy mix, sunny, 2013',
    ],
    moods: ['joyful', 'sunny'],
    instrumentalBias: 0.1,
    words: ['Sunroof', 'Gold', 'Dancefloor', 'Heat', 'Mirror', 'Saturday', 'Wire', 'Tangerine', 'Bounce', 'Corner'],
  },
  {
    id: 'cold-signal',
    name: 'Cold Signal',
    dial: '106.1',
    blurb: 'Dub techno and dubscape, rain on concrete.',
    styles: [
      'dub techno, 122 BPM, D minor, deep rolling bass, echoed snare, sparse percussion, instrumental, cavernous reverb, austere, 1995',
      'minimal techno, 128 BPM, A minor, click percussion, sub pulse, faint hum, instrumental, clean mix, suspended, 2005',
      'dubstep ambient, 70 BPM, F minor, wobble bass, rimshot, rain texture, instrumental, wide mix, cold, 2010',
    ],
    moods: ['austere', 'cold'],
    instrumentalBias: 0.9,
    words: ['Signal', 'Frost', 'Echo', 'Decay', 'Antenna', 'Permafrost', 'Relay', 'Hollow', 'Fathom', 'Ice'],
  },
  {
    id: 'long-way-home',
    name: 'Long Way Home',
    dial: '108.7',
    blurb: 'Heartland rock and country soul, last stretch of highway.',
    styles: [
      'heartland rock, 108 BPM, E major, telecaster, tambourine, driving drums, rasping male vocal, live room mix, wistful, 1985',
      'country soul, 92 BPM, A major, pedal steel, Wurlitzer, shaker, warm male vocal, analog mix, longing, 1971',
      'americana, 86 BPM, G major, acoustic strum, harmonica, upright bass, female vocal, open mix, tired, 2002',
    ],
    moods: ['wistful', 'longing'],
    instrumentalBias: 0.1,
    words: ['Highway', 'Home', 'Tailwind', 'County', 'Fuel', 'Border', 'Porcelain', 'Headlight', 'Kitchen', 'Return'],
  },
];

/**
 * Listener-created stations live in SQLite and are registered here at boot, so
 * stations.js stays a pure data module with no DB dependency of its own.
 */
const custom = new Map();

export const allStations = () => [...STATIONS, ...custom.values()];

export const stationById = (id) => allStations().find((s) => s.id === id) ?? null;

export function registerStation(station) {
  custom.set(station.id, station);
  return station;
}

export function unregisterStation(id) {
  return custom.delete(id);
}

/** Next free FM slot above the built-ins, e.g. 110.3. */
export function nextDial() {
  const used = allStations().map((s) => Number(s.dial)).filter(Number.isFinite);
  let d = 110.3;
  while (used.includes(d)) d = Math.round((d + 0.4) * 10) / 10;
  return d.toFixed(1);
}

/**
 * A small original lyric bank, tagged by mood, so lyrics fit the station.
 * Section tags go on their own lines, which is what the music model parses.
 * Everything here is original to this file.
 */
export const LYRIC_BANK = [
  {
    moods: ['nocturnal', 'neon', 'restless'],
    title: 'Headlight Rain',
    lyrics: `[Verse]
Every exit looks the same tonight
Neon bleeding through the glass
I keep driving 'cause it feels right
To be nowhere, going fast
[Chorus]
Headlight rain, headlight rain
Wash the day off of my name
Headlight rain, again, again`,
  },
  {
    moods: ['nocturnal', 'cold', 'austere'],
    title: 'Static On The Radio',
    lyrics: `[Verse]
Tuning past the stations one by one
Voices dissolving into snow
I found a frequency and called it mine
Somewhere between the static and the low
[Chorus]
Static on the radio
Saying everything I know
Turn it up until it's clear
Then lose it all again next year`,
  },
  {
    moods: ['warm', 'hopeful', 'tender'],
    title: 'Coffee Cooling By The Door',
    lyrics: `[Verse]
Morning light across the floor
Coffee cooling by the door
You hum a song you half remember
I don't need it any better
[Chorus]
So let the day go loud and long
We'll sing it all again in song
Louder than we were before
Coffee cooling by the door`,
  },
  {
    moods: ['hopeful', 'sunny', 'joyful'],
    title: 'Windows Down',
    lyrics: `[Verse]
Took the long way out of town
Radio turned way up loud
Every mile a little wider
Nothing here feels like a deadline now
[Chorus]
Windows down, windows down
Let the whole day pour in
Windows down, windows down
I'd do it all again`,
  },
  {
    moods: ['joyful', 'sunny'],
    title: 'Saturday Machine',
    lyrics: `[Verse]
Two shoes and a borrowed shirt
Mirror ball and a concrete skirt
Don't know the words but I know the part
Somebody start it, start it up
[Chorus]
Saturday machine, don't stop
Spin me till the lights come up
Saturday machine, set me free
Keep on spinning into me`,
  },
  {
    moods: ['wistful', 'longing', 'tired'],
    title: 'Long Way Home',
    lyrics: `[Verse]
Every town a faster fade
Every song the same refrain
I've been calling it adventure
Till I learned it's another name
[Chorus]
Long way home, long way home
Every road's a longer road
Long way home, long way home
But I'm getting there, I know`,
  },
  {
    moods: ['longing', 'tender', 'nocturnal'],
    title: 'Kitchen Light',
    lyrics: `[Verse]
You left the kitchen light on
Such a small and stubborn thing
Like you knew that I would find it
Like you knew what morning brings
[Chorus]
Kitchen light, kitchen light
Half the world is asleep tonight
Kitchen light, hold it tight
Someone's coming in from the cold`,
  },
  {
    moods: ['focused', 'calm'],
    title: 'Slow Tide',
    lyrics: `[Verse]
Nothing to solve in the deep end
Nothing to name in the slow
Let the water do the thinking
Let the hour go and go
[Chorus]
Slow tide, slow tide
Take the noise out of my stride
Slow tide, slow tide
Everything I need's outside`,
  },
  {
    moods: ['driving', 'relentless', 'cold'],
    title: 'Rotation',
    lyrics: `[Verse]
Concrete hum and a metal sky
Count the hours, count the tiles
Every turn the same machine
Running, running, running still
[Chorus]
Rotation, rotation
No beginning, no salvation
Rotation, rotation
Keep the wheel and take the station`,
  },
  {
    moods: ['smooth', 'unhurried', 'nocturnal'],
    title: 'Last Table',
    lyrics: `[Verse]
House lights up and the chairs are stacked
Every good thing takes its time
Keep the record on the turntable
Keep the last table mine
[Chorus]
Last table, last dance
Take your time, take your chance
Last table, last song
We can leave it on too long`,
  },
  {
    moods: ['restless', 'cold', 'austere'],
    title: 'Antenna',
    lyrics: `[Verse]
Up above the frost line
A wire reaching for a sound
Everything I said was weather
Everything I meant came down
[Chorus]
Antenna, antenna
Point me at something brighter
Antenna, antenna
Hold the signal a little tighter`,
  },
];

/** DJ patter. Deliberately short: it is spoken over the top of a song. */
export const DJ_OPENERS = [
  'You are listening to {station}. This one is called {title}.',
  '{station}, on the air. Up next, {title}.',
  'From {station}: {title}. Stay with us.',
  "Here's {title}, off the {station} rotation.",
  'Still with {station}. This is {title}.',
  'Now on {station} — {title}.',
  '{title}, coming up on {station}.',
  'Take it away, {title}. {station} on the air.',
  'This is {station} with {title}.',
  'Next up on {station}: {title}.',
  'From the {station} rotation — {title}.',
  'Right here on {station}, {title}.',
  'Back with you on {station}. {title}.',
  'Cutting fresh on {station} — {title}.',
  'Only on {station}: {title}.',
  'Set the dial and stay: {title} on {station}.',
  '{station} keeps it coming — {title}.',
  'This one was made for the dial: {title}.',
];

/**
 * Bridge lines for track-to-track handoffs: name what just played, then what
 * is coming. Used when the previous track is known and on the same station.
 */
export const DJ_BRIDGES = [
  'That was {prev}. Staying with {station} — next, {title}.',
  '{prev} fades out, {title} comes in. Still {station}.',
  'From {prev} to {title} — {station}, on the air.',
  'That was {prev}. Up next on {station}: {title}.',
  'We had {prev}; now {title}. {station} keeps rolling.',
  'Out with {prev}, in with {title}. {station}.',
  'You just heard {prev}. {title} takes over on {station}.',
  'That one was {prev}. Now {title} — still {station}.',
  'From {prev} straight into {title}. {station}.',
  '{prev} done. {title} is next on {station}.',
  'Rolling from {prev} into {title}. {station} on the air.',
  'That was {prev}. Keep it on {station} — {title}.',
];

export const DJ_STATION_CHANGES = [
  'Switching you over to {station}. {blurb}',
  '{station} now. {blurb}',
  "You're on {station}. {blurb}",
  'New dial, new sound. Welcome to {station} — {blurb}',
  'We are moving you to {station}. {blurb}',
  '{station} takes over from here. {blurb}',
  'Dial up to {station}. {blurb}',
  'A change of frequency: {station}. {blurb}',
  'You are moving to {station}. {blurb}',
  '{station} has the dial now. {blurb}',
];

/**
 * Talking-head filler, played the instant someone hits ON AIR so the dial is
 * never silent while the first track renders. A staged arc, not four
 * interchangeable lines: welcome, what this station is, a teaser of the first
 * cut, then a human beat while the rest finishes. Placeholders are filled by
 * filler.js: {station}, {blurb}, {style} (first two attributes of the
 * station's first style prompt).
 */
export const DJ_FILLERS = {
  'night-drive': [
    "You're on {station}. First track is being cut right now.",
    '{station} — {blurb} Nothing here is pre-recorded.',
    'First one up: {style}. Headlights on.',
    'Still cutting. Give it a few seconds — the first song is almost there.',
  ],
  'solar-roots': [
    "You're on {station}. First track is being written as we speak.",
    '{station} — {blurb} Warm it up with us.',
    'Coming first: {style}.',
    'Still cutting. Something warm is on the way.',
  ],
  'deep-focus': [
    "You're on {station}. First track is rendering now.",
    '{station} — {blurb} No playlist here, so bear with us a moment.',
    'First piece: {style}.',
    'Still cutting. The first one is coming together.',
  ],
  'basement-set': [
    "You're on {station}. First track is rendering.",
    '{station} — {blurb} Straight from the GPU, give it a moment.',
    'First cut: {style}.',
    'Still cutting. Hold on, the first one is on the way.',
  ],
  'late-set': [
    "You're on {station}. First track is being cut now.",
    '{station} — {blurb} This one is fresh.',
    'First set: {style}.',
    'Still cutting. One moment, the first set is coming together.',
  ],
  sunroof: [
    "You're on {station}. First track is rendering right now.",
    '{station} — {blurb} Nothing pre-recorded here, so hang on a second.',
    'First one up: {style}.',
    'Still cutting. Something bright is on its way.',
  ],
  'cold-signal': [
    "You're on {station}. First track is rendering.",
    '{station} — {blurb} It is being cut now.',
    'First transmission: {style}.',
    'Still cutting. One moment, the first transmission is coming through.',
  ],
  'long-way-home': [
    "You're on {station}. First track is being cut now.",
    '{station} — {blurb} This one is fresh.',
    'First cut: {style}.',
    'Still cutting. Hold on, the first one is on the way.',
  ],
  default: [
    "You're on the air. We're cutting the first track right now.",
    'This station is made live — no playlist, no pre-recorded songs.',
    'First cut: {style}.',
    'Still cutting. Hang tight, something fresh is on the way.',
  ],
};

/**
 * Last resort for a gap longer than the pool: one short line, synthesized on
 * demand, so a cold dial never goes silent. Drawn from a shuffle-bag, never
 * repeated until the bank has aired.
 */
export const DJ_STILL_CUTTING = [
  'Still cutting. Good things take a few seconds here — the track is being made, not fetched.',
  'Hang tight — this one is being written from scratch. Nothing pre-recorded, remember.',
  'One more moment. The first track is still coming together.',
  'Still on it. The song exists in pieces right now; give it a beat.',
  'The render is still working. Stay with me — the music is close.',
  'It is taking a little longer than usual. The song is being made, not found.',
  'Still cutting. A few more seconds and the first one lands.',
  'Hang on — the track is almost assembled. Good things take a moment.',
];
