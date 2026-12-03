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
 *   achievement         chime:glint  "a tiny glint on a highlight", pitched up
 *                                    one pentatonic step per achievement
 *   button              tick:ui      "an interface tick"
 *   summary card        the same glint, the whole ladder played back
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

/**
 * The achievement ladder spans a fixed 20 semitones (475Hz to ~1.5kHz) and is
 * *distributed over however many badges the player actually has* — a recap with
 * seven badges spreads them across the whole range, one with forty repeats a few
 * neighbouring steps rather than climbing out of hearing.
 *
 * It must never wrap or fall back: `step % 8` used to send the ninth badge to
 * the root an octave down, and the summary used to open on the top note.
 */
const LADDER_RANGE = 20;
const pitchFor = (step: number, total: number) =>
	total <= 1 ? 0 : Math.round((LADDER_RANGE * Math.min(Math.max(step, 0), total - 1)) / (total - 1));

const CUES = {
	swipeIn: { kind: 'swish', variant: 'in', trim: 0.7 },
	swipeOut: { kind: 'swish', variant: 'out', trim: 0.7 },
	badge: { kind: 'chime', variant: 'glint', opts: { key: 'D', pitch: -28 }, trim: 1.7 },
	tap: { kind: 'tick', variant: 'ui', trim: 0.9 },
	generate: { kind: 'press', variant: 'soft', trim: 0.55 },
	enter: { kind: 'swish', variant: 'in', opts: { lengthS: 0.62 }, trim: 1.1 }
} satisfies Record<string, Cue>;

type CueName = keyof typeof CUES;

const TAKES = 2;

let ctx: AudioContext | null = null;
let master: GainNode | null = null;
let bus: GainNode | null = null;
const buffers = new Map<string, AudioBuffer[]>();
type Job = { name: CueName; semis: number };
const queue: Job[] = [];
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
		// warm the cues that fire first, then the rest while the page is idle —
		// including the achievement ladder, so no badge ever renders on the event
		queue.unshift({ name: 'swipeIn', semis: 0 }, { name: 'swipeOut', semis: 0 });
		queue.push({ name: 'tap', semis: 0 }, { name: 'generate', semis: 0 });
		// every semitone the ladder can land on, so no badge ever renders on the
		// event path whatever the player's badge count turns out to be
		for (let semis = 0; semis <= LADDER_RANGE; semis++) {
			queue.push({ name: 'badge', semis });
		}
		pump();
	}
	if (ctx.state !== 'running') void ctx.resume();
}

const keyOf = (job: Job) => (job.semis === 0 ? job.name : `${job.name}@${job.semis}`);

/* ------------------------------------------------------------ off-thread it */

type Reply = { id: number; sr: number; takes: { L: Float32Array; R: Float32Array }[] };

let worker: Worker | null = null;
let workerFailed = false;
const jobs = new Map<number, Job>();
let nextId = 1;

function ensureWorker() {
	if (worker || workerFailed || typeof Worker === 'undefined') return worker;
	try {
		worker = new Worker(new URL('./sfx-worker.ts', import.meta.url), { type: 'module' });
	} catch {
		workerFailed = true;
		return null;
	}
	worker.onmessage = (event: MessageEvent<Reply>) => {
		const { id, takes } = event.data;
		const job = jobs.get(id);
		jobs.delete(id);
		if (job && ctx) {
			const buffersFor: AudioBuffer[] = takes.map((cue) => {
				const buffer = ctx!.createBuffer(2, cue.L.length, event.data.sr);
				buffer.getChannelData(0).set(cue.L);
				buffer.getChannelData(1).set(cue.R);
				return buffer;
			});
			buffers.set(keyOf(job), buffersFor);
		}
		rendering = false;
		pump();
	};
	worker.onerror = () => {
		workerFailed = true;
		worker = null;
		jobs.clear();
		rendering = false;
	};
	return worker;
}

/** used only when the page has no worker to render on */
const idle = (fn: () => void) => {
	const ric = (window as unknown as { requestIdleCallback?: (cb: () => void, o?: object) => void })
		.requestIdleCallback;
	if (ric) ric(fn, { timeout: 400 });
	else setTimeout(fn, 32);
};

function renderLocally(job: Job) {
	const { name, semis } = job;
	const cue = CUES[name] as Cue;
	const built: AudioBuffer[] = [];
	for (let i = 0; i < TAKES; i++) {
		const rendered = renderSfx(
			cue.kind,
			{
				...cue.opts,
				variant: cue.variant,
				pitch: (cue.opts?.pitch ?? 0) + semis,
				seed: 1 + i * 7919 + 17
			},
			48000
		);
		const buffer = ctx!.createBuffer(2, rendered.L.length, rendered.sr);
		buffer.getChannelData(0).set(rendered.L);
		buffer.getChannelData(1).set(rendered.R);
		built.push(buffer);
	}
	buffers.set(keyOf(job), built);
	rendering = false;
	pump();
}

/** render the queue one cue at a time, on the worker */
function pump() {
	if (rendering) return;
	const job = queue.find((entry) => !buffers.has(keyOf(entry)));
	if (!job) return;
	rendering = true;
	const worker = ensureWorker();
	if (!worker) {
		idle(() => renderLocally(job));
		return;
	}
	const cue = CUES[job.name] as Cue;
	const id = nextId++;
	jobs.set(id, job);
	worker.postMessage({
		id,
		kind: cue.kind,
		opts: { ...cue.opts, variant: cue.variant, pitch: (cue.opts?.pitch ?? 0) + job.semis },
		sr: 48000,
		takes: TAKES
	});
}

function play(name: CueName, when = 0, gainScale = 1, semis = 0, steady = false) {
	if (!enabled || !ctx || !master) return;
	if (ctx.state !== 'running') void ctx.resume();
	const key = semis === 0 ? name : `${name}@${semis}`;
	const takes = buffers.get(key);
	if (!takes) {
		// not rendered yet: don't render it here — that used to be 160ms of
		// arithmetic on the frame the badge appeared. Ask for it next, stay quiet.
		if (!queue.some((entry) => keyOf(entry) === key)) {
			queue.unshift({ name, semis });
			pump();
		}
		return;
	}

	const cue = CUES[name] as Cue;
	// a badge is part of a melody, so it must be the same take at the same pitch
	// every time it plays: no take rotation and no rate jitter
	const buffer = steady ? takes[0] : takes[take++ % takes.length];
	const src = ctx.createBufferSource();
	src.buffer = buffer;
	src.playbackRate.value = steady ? 1 : 1 + (Math.random() * 2 - 1) * 0.012;

	const gain = ctx.createGain();
	gain.gain.value = (cue.trim ?? 1) * gainScale;
	src.connect(gain).connect(bus ?? master);
	src.start(ctx.currentTime + when);
}

/* --------------------------------------------------------- page-facing API */

/** drop whatever is still queued for the card that is leaving */
export function killBatch() {
	if (bus && ctx) {
		const dying = bus;
		dying.gain.setTargetAtTime(0, ctx.currentTime, 0.015);
		setTimeout(() => dying.disconnect(), 600);
	}
	bus = null;
}

/** the generate button: a press you can feel, not a tick */
export const generate = () => play('generate');

/** entering the deck from the cover screen: one long pass of air */
export const enterDeck = () => play('enter');

/** the deck moved: just the air of the slide, no landing pop under it */
export function beginCard(direction: 1 | -1 = 1) {
	if (ctx && master) {
		killBatch();
		bus = ctx.createGain();
		bus.connect(master);
	}
	play(direction > 0 ? 'swipeIn' : 'swipeOut', 0);
}

export const chip = () => {};
/**
 * An achievement: one glint, pitched by its position in the player's own set —
 * `total` is how many achievements this recap has in all.
 */
export const press = (at: number, step: number, total: number, gain = 1) => {
	// steady: the same badge always sounds identical, so swiping back to the
	// summary replays the same run instead of a different one
	play('badge', at, gain, pitchFor(step, total), true);
};
export const tap = () => play('tap');
export const bell = () => {};

/** retired cue names the page still calls */
export const line = () => {};
export const coin = () => {};
export const stamp = () => {};
export const snow = () => {};
export const ready = () => {};
export const click = tap;
export const tick = () => {};
export const settle = () => {};

/* ------------------------------------------------------------- dev harness */

export async function renderKit(): Promise<Record<string, string>> {
	const out: Record<string, string> = {};
	for (const [name, cue] of Object.entries(CUES)) {
		const c = cue as Cue;
		const rendered = renderSfx(c.kind, { ...c.opts, variant: c.variant, seed: 1 }, 48000);
		out[name] = encodeWav(rendered.L, rendered.R, rendered.sr);
	}
	// the ends of the achievement ladder, which the player transposes per badge
	const badge = CUES.badge as Cue;
	for (let semis = 0; semis <= LADDER_RANGE; semis++) {
		const rendered = renderSfx(
			badge.kind,
			{ ...badge.opts, variant: badge.variant, pitch: (badge.opts?.pitch ?? 0) + semis, seed: 1 },
			48000
		);
		out[`badge+${semis}`] = encodeWav(rendered.L, rendered.R, rendered.sr);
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
