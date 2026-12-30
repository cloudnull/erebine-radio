export type Track = {
  id: string;
  station: string;
  title: string;
  stylePrompt: string;
  lyrics: string;
  lyricsSource: 'bank' | 'chat' | 'listener' | 'instrumental';
  duration: number;
  seed: number | null;
  sampleRate: number | null;
  channels: number | null;
  outputFormat: string;
  url: string;
  artUrl: string | null;
  introUrl: string | null;
  introText: string | null;
  tokensIn: number;
  tokensOut: number;
  error: string | null;
  createdAt: number;
};

export type Station = {
  id: string;
  name: string;
  dial: string;
  blurb: string;
  custom?: boolean;
};

export type State = {
  status: 'starting' | 'on-air' | 'rendering' | 'standby' | 'paused' | 'backfill' | 'unconfigured';
  station: Station;
  paused: boolean;
  idle: boolean;
  listeners: number;
  nowPlaying: Track | null;
  upcoming: Track[];
  library: Track[];
  recent: Track[];
  budget: {
    used: number;
    cap: number;
    remaining: number;
    tokens: { input: number; output: number };
    durationSeconds: number;
    lookahead: number;
  };
  pendingRequests: number;
  renderEstimateSec: number;
  renderElapsedSec: number;
  dj: boolean;
  skipsLeft: number;
  skipsPerHour: number;
  hasChat?: boolean;
  capability: Record<string, unknown> | null;
  lastError: string | null;
};

export type Clip = { url: string; text: string };

export type Endpoint = {
  configured: boolean;
  missing: string[];
  project: string | null;
  musicEndpoint: string | null;
  speechEndpoint: string | null;
  chatEndpoint: string | null;
  hasSpeech: boolean;
  hasChat: boolean;
  apiBase: string;
};
