/// <reference lib="webworker" />
/**
 * The cue renderer, off the main thread.
 *
 * Rendering one cue is a second or so of impulses, modal synthesis and a
 * convolution tail: 70–160ms of pure arithmetic per take, and the achievement
 * ladder alone is 21 pitches × 2 takes. On the main thread that could only ever
 * be squeezed into idle time, and when a page never goes idle — every card flip
 * animates — the idle callback's timeout lands the whole render in the middle of
 * an animation, at the same point after every flip. The renderer is pure, so it
 * just moves to a worker and comes back as transferable buffers.
 */

import { renderSfx, type SfxKind, type SfxOpts } from './sfx-vendor';

export type SfxJob = {
	id: number;
	kind: SfxKind;
	opts: SfxOpts;
	sr: number;
	takes: number;
};

const scope = self as unknown as DedicatedWorkerGlobalScope;

scope.onmessage = (event: MessageEvent<SfxJob>) => {
	const { id, kind, opts, sr, takes } = event.data;
	const rendered: { L: Float32Array; R: Float32Array }[] = [];
	for (let i = 0; i < takes; i++) {
		const cue = renderSfx(kind, { ...opts, seed: 1 + i * 7919 + 17 }, sr);
		rendered.push({ L: cue.L, R: cue.R });
	}
	scope.postMessage(
		{ id, sr, takes: rendered },
		rendered.flatMap((cue) => [cue.L.buffer as ArrayBuffer, cue.R.buffer as ArrayBuffer])
	);
};
