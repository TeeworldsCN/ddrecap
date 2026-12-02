/**
 * Sound for the recap.
 *
 * The cues themselves are not mine: they are vendored from anidoodle's effects
 * kit (see ./sfx-vendor.ts, Apache-2.0), which designs each sound in layers for
 * a named scenario and levels it in K-weighted loudness rather than by ear. I
 * only choose *which* cue each moment gets, and this file plays them.
 *
 * The mapping is their own published use for each kind:
 *
 *   card settles        pop:cork     "a cap coming off / a card landing"
 *   card slides         swish:in/out "a UI panel or card sliding"
 *   value chip          pop:tiny     "a small dot or badge appearing"
 *   achievement         brick:snap   "a brick pressed onto studs"
 *   button              press:soft   "a gentle toggle"
 *   summary card        chime:bell   tuned, so it gets a key
 *
 * Rendering is pure and seeded, so every cue is rendered once into an
 * AudioBuffer and reused: two takes per cue for variety, rendered one at a time
 * on idle so nothing blocks a frame.
 */

import { renderSfx, type SfxKind, type SfxOpts } from './sfx-vendor';

const STORE_KEY = 'ddrecap:sound';

type Cue = {
	kind: SfxKind;
	variant: string;
	opts?: SfxOpts;
	/** extra trim on top of the kit's calibrated level */
	trim?: number;
};

const CUES = {
	settle: { kind: 'pop', variant: 'cork', trim: 0.9 },
	swipeIn: { kind: 'swish', variant: 'in', trim: 0.5 },
	swipeOut: { kind: 'swish', variant: 'out', trim: 0.5 },
	chip: { kind: 'pop', variant: 'tiny', trim: 0.8 },
	badge: { kind: 'brick', variant: 'snap', trim: 0.85 },
	tap: { kind: 'tick', variant: 'ui', trim: 0.9 },
	summary: { kind: 'chime', variant: 'glint', opts: { key: 'D' }, trim: 0.7 }
} satisfies Record<string, Cue>;

type CueName = keyof typeof CUES;

const TAKES = 2;

let ctx: AudioContext | null = null;
let master: GainNode | null = null;
const buffers = new Map<CueName, AudioBuffer[]>();
const queue: CueName[] = [];
let rendering = false;
let enabled = true;
let preferenceLoaded = false;
let take = 0;

export const isSoundEnabled = () => enabled;

export function loadSoundPreference() {
	if (!preferenceLoaded) {
		preferenceLoaded = true;
		try {
			enabled = localStorage.getItem(STORE_KEY) !== '0';
		} catch {
			enabled = true;
		}
	}
	return enabled;
}

export function setSoundEnabled(on: boolean) {
	enabled = on;
	preferenceLoaded = true;
	try {
		localStorage.setItem(STORE_KEY, on ? '1' : '0');
	} catch {
		/* private mode */
	}
	if (master && ctx) master.gain.setTargetAtTime(on ? 0.6 : 0, ctx.currentTime, 0.04);
}

export function unlock() {
	loadSoundPreference();
	if (!ctx) {
		const Ctor =
			window.AudioContext ??
			(window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
		if (!Ctor) return;
		ctx = new Ctor({ latencyHint: 'interactive' });
		master = ctx.createGain();
		master.gain.value = enabled ? 0.6 : 0;
		master.connect(ctx.destination);
		// warm the cues that fire first, then the rest while the page is idle
		queue.unshift('settle', 'swipeIn', 'chip');
		queue.push('badge', 'tap', 'swipeOut', 'summary');
		pump();
	}
	if (ctx.state !== 'running') void ctx.resume();
}

const idle = (fn: () => void) => {
	const ric = (window as unknown as { requestIdleCallback?: (cb: () => void, o?: object) => void })
		.requestIdleCallback;
	if (ric) ric(fn, { timeout: 400 });
	else setTimeout(fn, 32);
};

/** render the queue one cue at a time, never two in the same frame */
function pump() {
	const name = queue.find((cue) => !buffers.has(cue));
	if (!name) return;
	idle(() => {
		const cue = CUES[name] as Cue;
		const takes: AudioBuffer[] = [];
		for (let i = 0; i < TAKES; i++) {
			const rendered = renderSfx(
				cue.kind,
				{ ...cue.opts, variant: cue.variant, seed: 1 + i * 7919 + 17 },
				48000
			);
			const buffer = ctx!.createBuffer(2, rendered.L.length, rendered.sr);
			buffer.getChannelData(0).set(rendered.L);
			buffer.getChannelData(1).set(rendered.R);
			takes.push(buffer);
		}
		buffers.set(name, takes);
		rendering = false;
		pump();
	});
}

function play(name: CueName, when = 0, gainScale = 1) {
	if (!enabled || !ctx || !master) return;
	if (ctx.state !== 'running') void ctx.resume();
	const takes = buffers.get(name);
	if (!takes) {
		// not rendered yet: render now so the first hit is not silent
		const cue = CUES[name] as Cue;
		const rendered = renderSfx(cue.kind, { ...cue.opts, variant: cue.variant, seed: 1 }, 48000);
		const buffer = ctx.createBuffer(2, rendered.L.length, rendered.sr);
		buffer.getChannelData(0).set(rendered.L);
		buffer.getChannelData(1).set(rendered.R);
		buffers.set(name, [buffer]);
		queue.splice(queue.indexOf(name), 1);
		return play(name, when, gainScale);
	}

	const cue = CUES[name] as Cue;
	const buffer = takes[take++ % takes.length];
	const src = ctx.createBufferSource();
	src.buffer = buffer;
	src.playbackRate.value = 1 + (Math.random() * 2 - 1) * 0.012;

	const gain = ctx.createGain();
	gain.gain.value = (cue.trim ?? 1) * gainScale;
	src.connect(gain).connect(master);
	src.start(ctx.currentTime + when);
}

/* --------------------------------------------------------- page-facing API */

/** the deck moved: a card landing, and the air of the slide before it */
export function beginCard(direction: 1 | -1 = 1) {
	play(direction > 0 ? 'swipeIn' : 'swipeOut', 0, 0.55);
	play('settle', 0.02);
}

export const chip = (at: number) => play('chip', at);
export const press = (at: number, step: number) => play('badge', at, 1 - Math.min(step, 4) * 0.05);
export const tap = () => play('tap');
export const bell = (at = 0) => play('summary', at);

/** retired cue names the page still calls */
export const line = () => {};
export const coin = () => {};
export const stamp = () => {};
export const snow = () => {};
export const ready = () => {};
export const click = tap;
export const tick = () => {};
export const settle = (at = 0) => play('settle', at);
export const killBatch = () => {};

/* ------------------------------------------------------------- dev harness */

export async function renderKit(): Promise<Record<string, string>> {
	const out: Record<string, string> = {};
	for (const [name, cue] of Object.entries(CUES)) {
		const c = cue as Cue;
		const rendered = renderSfx(c.kind, { ...c.opts, variant: c.variant, seed: 1 }, 48000);
		out[name] = encodeWav(rendered.L, rendered.R, rendered.sr);
	}
	return out;
}

function encodeWav(L: Float32Array, R: Float32Array, sr: number) {
	const frames = L.length;
	const data = new DataView(new ArrayBuffer(44 + frames * 4));
	const write = (offset: number, text: string) => {
		for (let i = 0; i < text.length; i++) data.setUint8(offset + i, text.charCodeAt(i));
	};
	write(0, 'RIFF');
	data.setUint32(4, 36 + frames * 4, true);
	write(8, 'WAVE');
	write(12, 'fmt ');
	data.setUint32(16, 16, true);
	data.setUint16(20, 1, true);
	data.setUint16(22, 2, true);
	data.setUint32(24, sr, true);
	data.setUint32(28, sr * 4, true);
	data.setUint16(32, 4, true);
	data.setUint16(34, 16, true);
	write(36, 'data');
	data.setUint32(40, frames * 4, true);
	let offset = 44;
	for (let i = 0; i < frames; i++) {
		data.setInt16(offset, Math.max(-1, Math.min(1, L[i])) * 0x7fff, true);
		data.setInt16(offset + 2, Math.max(-1, Math.min(1, R[i])) * 0x7fff, true);
		offset += 4;
	}
	let binary = '';
	const bytes = new Uint8Array(data.buffer);
	for (let i = 0; i < bytes.length; i += 0x8000) {
		binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	}
	return btoa(binary);
}
