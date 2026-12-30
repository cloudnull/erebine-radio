import { useCallback, useEffect, useRef, useState } from 'react';

type Deck = HTMLAudioElement & { _analyser?: AnalyserNode };

/**
 * VU meters driven by Web Audio analyzers on the real deck elements, so the
 * needle shows what actually comes out of the speakers — including mid-crossfade,
 * because element volume is applied before the analyzer tap.
 *
 * The AudioContext cannot be built before a user gesture, so resume() is called
 * from the TUNE IN click.
 *
 * The context is deliberately NOT closed on unmount: createMediaElementSource
 * may only be called once per element, and its lifetime is the element's, so
 * closing the context would leave the decks routed to a dead node permanently
 * (which a later remount, e.g. a hot reload, could not recover from).
 */
export function useVu(getDecks: () => (Deck | null)[]) {
  const [levels, setLevels] = useState<[number, number]>([0, 0]);
  const ctxRef = useRef<AudioContext | null>(null);
  const rafRef = useRef(0);
  const running = useRef(false);

  useEffect(
    () => () => {
      // Stop the loop; leave the context and its routing alone.
      running.current = false;
      cancelAnimationFrame(rafRef.current);
    },
    [],
  );

  const resume = useCallback(() => {
    const decks = getDecks().filter(Boolean) as Deck[];
    if (!decks.length) return;

    if (!ctxRef.current) {
      const Ctor =
        window.AudioContext ??
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctor) return;
      const ctx = new Ctor();
      for (const el of decks) {
        // One source node per element, ever; a second call throws.
        if (el._analyser) continue;
        const src = ctx.createMediaElementSource(el);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 1024;
        analyser.smoothingTimeConstant = 0.7;
        src.connect(analyser);
        analyser.connect(ctx.destination);
        el._analyser = analyser;
      }
      ctxRef.current = ctx;
    }

    ctxRef.current.resume().catch(() => {});
    if (running.current) return; // one loop, however many times resume() is called

    running.current = true;
    const buf = new Uint8Array(512);
    const frame = () => {
      if (!running.current) return;
      const read = (el: Deck | undefined) => {
        const an = el?._analyser;
        if (!an) return 0;
        an.getByteTimeDomainData(buf);
        let sum = 0;
        for (let i = 0; i < buf.length; i += 1) {
          const v = (buf[i] - 128) / 128;
          sum += v * v;
        }
        return Math.min(1, Math.sqrt(sum / buf.length) * 3.2);
      };
      setLevels([read(decks[0]), read(decks[1]) ?? 0]);
      rafRef.current = requestAnimationFrame(frame);
    };
    frame();
  }, [getDecks]);

  return [levels, resume] as const;
}
