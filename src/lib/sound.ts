/**
 * Sound for the recap, synthesised on the fly.
 *
 * Everything here is built from oscillators and one cached noise buffer, so the
 * page still ships no audio files: nothing to download, nothing to license, and
 * the whole palette is a few hundred lines of Web Audio.
 *
 * Rules this module keeps for the rest of the page:
 *
 * - nothing is created until a real gesture has happened (browsers suspend an
 *   AudioContext that was built before one), so `unlock()` is called from the
 *   buttons rather than on mount;
 * - every cue is scheduled on the audio clock, never on a timer, so a stamp
 *   that is meant to land 300ms after the card arrives lands there even if the
 *   main thread is busy decoding a map screenshot;
 * - a card's whole cue sheet lives in one batch, and starting a new card fades
 *   the old batch out. Swiping fast through five cards does not pile up five
 *   whooshes and fifteen badge stamps.
 */

const STORE_KEY = 'ddrecap:sound';

let ctx: AudioContext | null = null;
let master: GainNode | null = null;
let noiseBuffer: AudioBuffer | null = null;
let batch: GainNode | null = null;
let enabled = true;

// a phone speaker is not a pair of monitors: keep the whole palette quiet
const MASTER = 0.5;

export const isSoundEnabled = () => enabled;

export function loadSoundPreference() {
	try {
		enabled = localStorage.getItem(STORE_KEY) !== '0';
	} catch {
		enabled = true;
	}
	return enabled;
}

export function setSoundEnabled(on: boolean) {
	enabled = on;
	try {
		localStorage.setItem(STORE_KEY, on ? '1' : '0');
	} catch {
		/* private mode: just keep it in memory */
	}
	if (master && ctx) {
		master.gain.setTargetAtTime(on ? MASTER : 0, ctx.currentTime, 0.03);
	}
	if (!on) killBatch();
}

/** Build the context from inside a click. Safe to call repeatedly. */
export function unlock() {
	loadSoundPreferenceOnce();
	if (!ctx) {
		const Ctor =
			window.AudioContext ??
			(window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
		if (!Ctor) return;
		ctx = new Ctor({ latencyHint: 'interactive' });
		master = ctx.createGain();
		master.gain.value = enabled ? MASTER : 0;
		master.connect(ctx.destination);

		// one second of white noise, reused by every percussive cue
		const frames = Math.floor(ctx.sampleRate);
		noiseBuffer = ctx.createBuffer(1, frames, ctx.sampleRate);
		const data = noiseBuffer.getChannelData(0);
		for (let i = 0; i < frames; i++) data[i] = Math.random() * 2 - 1;
	}
	void ctx.resume();
}

let preferenceLoaded = false;
function loadSoundPreferenceOnce() {
	if (preferenceLoaded) return;
	preferenceLoaded = true;
	loadSoundPreference();
	if (master && ctx) master.gain.value = enabled ? MASTER : 0;
}

function live() {
	if (!enabled || !ctx || !master) return null;
	if (ctx.state !== 'running') void ctx.resume();
	return ctx;
}

/** Fresh gain bus for one card's cue sheet. */
function newBatch() {
	const audio = live();
	if (!audio || !master) return null;
	killBatch();
	batch = audio.createGain();
	batch.connect(master);
	return { audio, bus: batch, at: audio.currentTime };
}

export function killBatch() {
	if (batch && ctx) {
		const dying = batch;
		dying.gain.setTargetAtTime(0, ctx.currentTime, 0.02);
		setTimeout(() => dying.disconnect(), 400);
	}
	batch = null;
}

type Tone = {
	freq: number;
	freqTo?: number;
	type?: OscillatorType;
	at?: number;
	dur?: number;
	gain?: number;
	attack?: number;
	detune?: number;
};

function tone(bus: GainNode, audio: AudioContext, t: Tone) {
	const start = (t.at ?? 0) + audio.currentTime;
	const dur = t.dur ?? 0.2;
	const peak = t.gain ?? 0.15;
	const attack = Math.min(t.attack ?? 0.006, dur * 0.5);

	const osc = audio.createOscillator();
	osc.type = t.type ?? 'sine';
	osc.frequency.setValueAtTime(t.freq, start);
	if (t.freqTo) osc.frequency.exponentialRampToValueAtTime(t.freqTo, start + dur);
	if (t.detune) osc.detune.value = t.detune;

	const env = audio.createGain();
	env.gain.setValueAtTime(0.0001, start);
	env.gain.exponentialRampToValueAtTime(peak, start + attack);
	env.gain.exponentialRampToValueAtTime(0.0001, start + dur);

	osc.connect(env).connect(bus);
	osc.start(start);
	osc.stop(start + dur + 0.02);
}

type Hit = {
	at?: number;
	dur?: number;
	gain?: number;
	from: number;
	to: number;
	q?: number;
	type?: BiquadFilterType;
};

function noise(bus: GainNode, audio: AudioContext, h: Hit) {
	if (!noiseBuffer) return;
	const start = (h.at ?? 0) + audio.currentTime;
	const dur = h.dur ?? 0.2;

	const src = audio.createBufferSource();
	src.buffer = noiseBuffer;
	src.playbackRate.value = 1;

	const filter = audio.createBiquadFilter();
	filter.type = h.type ?? 'bandpass';
	filter.Q.value = h.q ?? 1.2;
	filter.frequency.setValueAtTime(h.from, start);
	filter.frequency.exponentialRampToValueAtTime(Math.max(60, h.to), start + dur);

	const env = audio.createGain();
	env.gain.setValueAtTime(0.0001, start);
	env.gain.exponentialRampToValueAtTime(h.gain ?? 0.1, start + Math.min(0.02, dur * 0.3));
	env.gain.exponentialRampToValueAtTime(0.0001, start + dur);

	src.connect(filter).connect(env).connect(bus);
	src.start(start);
	src.stop(start + dur + 0.02);
}

/* ------------------------------------------------------------------ cues */

/** the deck moving: air one way, a soft landing under it */
export function cardMove(direction: 1 | -1) {
	const b = newBatch();
	if (!b) return;
	const { audio, bus } = b;
	const up = direction > 0;
	noise(bus, audio, {
		from: up ? 520 : 1500,
		to: up ? 1700 : 420,
		dur: 0.34,
		gain: 0.1,
		q: 0.8,
		type: 'bandpass'
	});
	tone(bus, audio, {
		freq: up ? 96 : 130,
		freqTo: up ? 52 : 78,
		dur: 0.26,
		gain: 0.17,
		type: 'sine'
	});
	tone(bus, audio, { at: 0.02, freq: 240, freqTo: 180, dur: 0.1, gain: 0.05, type: 'triangle' });
}

/** a line of copy landing */
export function line(i: number, at: number) {
	const b = newBatchOrCurrent();
	if (!b) return;
	const { audio, bus } = b;
	const step = Math.min(i, 6);
	tone(bus, audio, {
		at,
		freq: 620 + step * 70,
		dur: 0.075,
		gain: 0.055,
		type: 'triangle',
		attack: 0.004
	});
}

/** a value chip: the coin */
export function coin(at: number) {
	const b = newBatchOrCurrent();
	if (!b) return;
	const { audio, bus } = b;
	tone(bus, audio, { at, freq: 1046.5, dur: 0.22, gain: 0.1, type: 'sine' });
	tone(bus, audio, { at, freq: 1568, dur: 0.3, gain: 0.07, type: 'sine' });
	tone(bus, audio, { at: at + 0.005, freq: 3136, dur: 0.12, gain: 0.03, type: 'sine' });
}

/** an achievement being pressed on: clank, thump, and a little sparkle */
export function stamp(at: number) {
	const b = newBatchOrCurrent();
	if (!b) return;
	const { audio, bus } = b;
	noise(bus, audio, { at, from: 2400, to: 5200, dur: 0.14, gain: 0.13, q: 2.2 });
	tone(bus, audio, { at, freq: 150, freqTo: 62, dur: 0.2, gain: 0.18, type: 'sine' });
	// metal body
	tone(bus, audio, { at: at + 0.01, freq: 880, dur: 0.5, gain: 0.05, type: 'triangle' });
	tone(bus, audio, { at: at + 0.01, freq: 1320, dur: 0.42, gain: 0.035, type: 'triangle' });
	// sparkle upwards
	[1174, 1568, 1976, 2349].forEach((f, i) => {
		tone(bus, audio, {
			at: at + 0.06 + i * 0.055,
			freq: f,
			dur: 0.16,
			gain: 0.05,
			type: 'sine'
		});
	});
}

/** the last card: a small bell */
export function bell(at = 0) {
	const b = newBatchOrCurrent();
	if (!b) return;
	const { audio, bus } = b;
	[523.25, 783.99, 1046.5, 1567.98].forEach((f, i) => {
		tone(bus, audio, {
			at: at + i * 0.02,
			freq: f,
			dur: 1.4 - i * 0.2,
			gain: 0.075 - i * 0.012,
			type: 'sine',
			attack: 0.01
		});
	});
	noise(bus, audio, { at, from: 3600, to: 6200, dur: 0.5, gain: 0.03, q: 0.9, type: 'highpass' });
}

/** the new-year card: air and a few high bells, for the snow */
export function snow(at = 0) {
	const b = newBatchOrCurrent();
	if (!b) return;
	const { audio, bus } = b;
	noise(bus, audio, { at, from: 900, to: 3400, dur: 1.7, gain: 0.05, q: 0.6, type: 'bandpass' });
	[1568, 2093, 2637].forEach((f, i) => {
		tone(bus, audio, {
			at: at + 0.15 + i * 0.18,
			freq: f,
			dur: 1.1,
			gain: 0.032,
			type: 'sine'
		});
	});
}

/** loading finished, the deck is about to fly in */
export function ready() {
	const b = newBatchOrCurrent();
	if (!b) return;
	const { audio, bus } = b;
	tone(bus, audio, { freq: 392, dur: 0.16, gain: 0.09, type: 'triangle' });
	tone(bus, audio, { at: 0.09, freq: 587.33, dur: 0.3, gain: 0.1, type: 'triangle' });
	tone(bus, audio, { at: 0.09, freq: 1174.66, dur: 0.24, gain: 0.04, type: 'sine' });
}

/** a button, a share, anything small */
export function click() {
	const b = newBatchOrCurrent();
	if (!b) return;
	const { audio, bus } = b;
	tone(bus, audio, { freq: 1250, dur: 0.05, gain: 0.06, type: 'square', attack: 0.002 });
	noise(bus, audio, { from: 1800, to: 900, dur: 0.05, gain: 0.04, q: 0.7 });
}

/** the loading bar, at its quarter marks */
export function tick(at = 0) {
	const b = newBatchOrCurrent();
	if (!b) return;
	const { audio, bus } = b;
	tone(bus, audio, { at, freq: 880, dur: 0.06, gain: 0.035, type: 'triangle' });
}

/**
 * Cues that belong to the card that is already on screen (a badge landing late,
 * a coin, a share click) reuse its bus instead of starting a new one, so they
 * fade out together with it when the deck moves on.
 */
function newBatchOrCurrent() {
	if (!enabled || !ctx || !master) return null;
	if (ctx.state !== 'running') void ctx.resume();
	if (batch) return { audio: ctx, bus: batch, at: ctx.currentTime };
	return newBatch();
}

/** called from a card change: a fresh bus for that card's whole cue sheet */
export function beginCard(direction: 1 | -1) {
	killBatch();
	cardMove(direction);
}
