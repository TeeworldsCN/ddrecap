/**
 * Sound for the recap, synthesised on the fly.
 *
 * No audio files: everything is built from noise and damped partials. The
 * important part is *how* they are built, because a single oscillator with a
 * gain envelope is a beep no matter which waveform you pick. Every cue here is
 * three layers, the way a recorded effect is:
 *
 *   contact  a 1-3ms band-limited noise burst — what the thing hits
 *   body     damped partials at *inharmonic* ratios, or a pitch-dropping sine —
 *            what the thing is made of (paper, wood, brass)
 *   tail     a short room, so the hit happens somewhere
 *
 * The material palette is deliberately small and consistent: paper and card,
 * wood, brass and gold, felt. Everything the page does is built from those four.
 *
 * Other rules: cues are scheduled on the audio clock so they stay in sync when
 * the main thread is busy; a card's whole cue sheet shares one bus that fades
 * when the deck moves on; no two hits are identical (each one gets a little
 * pitch, decay, pan and level jitter); and nothing is created before a gesture.
 */

const STORE_KEY = 'ddrecap:sound';

/** a small room: 0.42s of exponentially decaying, darkened noise */
function makeRoom(ctx: BaseAudioContext) {
	const seconds = 0.42;
	const frames = Math.floor(ctx.sampleRate * seconds);
	const ir = ctx.createBuffer(2, frames, ctx.sampleRate);
	for (let channel = 0; channel < 2; channel++) {
		const data = ir.getChannelData(channel);
		let last = 0;
		for (let i = 0; i < frames; i++) {
			const t = i / frames;
			// one-pole lowpass on the noise: a dark room, not a bright plate
			last = last * 0.62 + (Math.random() * 2 - 1) * 0.38;
			const decay = Math.pow(1 - t, 2.6);
			data[i] = last * decay * (i < 24 ? i / 24 : 1);
		}
	}
	return ir;
}

/** tiny deterministic-ish source of per-hit variation */
const vary = (amount: number) => 1 + (Math.random() * 2 - 1) * amount;

type NoiseOpts = {
	at?: number;
	dur?: number;
	gain?: number;
	/** band-pass centre, swept from `from` to `to` (and back if `to2` is set) */
	from: number;
	to: number;
	to2?: number;
	q?: number;
	type?: BiquadFilterType;
	attack?: number;
	pan?: number;
	send?: number;
	curve?: 'perc' | 'swell' | 'flat';
};

type ModalOpts = {
	at?: number;
	/** partials, in Hz; inharmonic ratios are what make metal sound like metal */
	partials: { freq: number; decay: number; gain: number; type?: OscillatorType; detune?: number }[];
	pan?: number;
	send?: number;
	detune?: number;
};

class Sfx {
	ctx: BaseAudioContext;
	master: GainNode;
	room: ConvolverNode;
	roomIn: GainNode;
	bus: GainNode | null = null;
	enabled = true;
	noise: AudioBuffer;

	constructor(ctx: BaseAudioContext, enabled: boolean) {
		this.ctx = ctx;
		this.enabled = enabled;

		this.master = ctx.createGain();
		this.master.gain.value = enabled ? 0.9 : 0;
		this.master.connect(ctx.destination);

		this.room = ctx.createConvolver();
		this.room.buffer = makeRoom(ctx);
		this.roomIn = ctx.createGain();
		this.roomIn.gain.value = 0.9;
		this.roomIn.connect(this.room).connect(this.master);

		// two seconds of noise, shared by every contact layer
		const frames = ctx.sampleRate * 2;
		this.noise = ctx.createBuffer(1, frames, ctx.sampleRate);
		const data = this.noise.getChannelData(0);
		for (let i = 0; i < frames; i++) data[i] = Math.random() * 2 - 1;
	}

	get t() {
		return this.ctx.currentTime;
	}

	/* ------------------------------------------------------------ plumbing */

	private sink(send: number): AudioNode {
		// cues during a card go to its bus so they can be faded out together
		return this.bus ?? this.master;
	}

	private output(env: AudioNode, send: number, pan: number) {
		const target = this.bus ?? this.master;
		let node: AudioNode = env;
		if (pan !== 0 && 'createStereoPanner' in this.ctx) {
			const panner = (this.ctx as AudioContext).createStereoPanner();
			panner.pan.value = pan;
			node = node.connect(panner);
		}
		node.connect(target);
		if (send > 0) {
			const sendGain = this.ctx.createGain();
			sendGain.gain.value = send;
			node.connect(sendGain).connect(this.roomIn);
		}
	}

	/** contact: a band of noise, usually swept */
	noiseHit(o: NoiseOpts) {
		const start = this.t + (o.at ?? 0);
		const dur = o.dur ?? 0.05;
		const peak = (o.gain ?? 0.12) * vary(0.08);

		const src = this.ctx.createBufferSource();
		src.buffer = this.noise;
		src.loop = true;
		src.playbackRate.value = vary(0.05);

		const filter = this.ctx.createBiquadFilter();
		filter.type = o.type ?? 'bandpass';
		filter.Q.value = o.q ?? 1.1;
		filter.frequency.setValueAtTime(o.from, start);
		filter.frequency.exponentialRampToValueAtTime(Math.max(80, o.to), start + dur);
		if (o.to2) {
			filter.frequency.exponentialRampToValueAtTime(Math.max(80, o.to2), start + dur * 2);
		}

		const env = this.ctx.createGain();
		const attack = Math.min(o.attack ?? 0.0015, dur * 0.4);
		env.gain.setValueAtTime(0.0001, start);
		env.gain.exponentialRampToValueAtTime(Math.max(peak, 0.0002), start + attack);
		if (o.curve === 'swell') {
			env.gain.exponentialRampToValueAtTime(Math.max(peak, 0.0002), start + dur * 0.7);
			env.gain.exponentialRampToValueAtTime(0.0001, start + dur * 2);
		} else if (o.curve === 'flat') {
			env.gain.setValueAtTime(Math.max(peak, 0.0002), start + dur);
			env.gain.exponentialRampToValueAtTime(0.0001, start + dur * 1.6);
		} else {
			env.gain.exponentialRampToValueAtTime(0.0001, start + dur);
		}

		src.connect(filter).connect(env);
		this.output(env, o.send ?? 0, o.pan ?? 0);
		src.start(start);
		src.stop(start + dur * 2.6 + 0.05);
	}

	/** body: damped partials, each with its own decay */
	modal(o: ModalOpts) {
		const start = this.t + (o.at ?? 0);
		const detune = (o.detune ?? 0) + (Math.random() * 2 - 1) * 6;

		for (const p of o.partials) {
			const osc = this.ctx.createOscillator();
			osc.type = p.type ?? 'sine';
			osc.frequency.setValueAtTime(p.freq * vary(0.004), start);
			osc.detune.value = detune + (p.detune ?? 0) + (Math.random() * 2 - 1) * 4;

			const env = this.ctx.createGain();
			const attack = Math.min(0.002, p.decay * 0.2);
			env.gain.setValueAtTime(0.0001, start);
			env.gain.exponentialRampToValueAtTime(Math.max(p.gain, 0.0002), start + attack);
			env.gain.exponentialRampToValueAtTime(0.0001, start + p.decay);

			osc.connect(env);
			this.output(env, o.send ?? 0, o.pan ?? 0);
			osc.start(start);
			osc.stop(start + p.decay + 0.03);
		}
	}

	/** a drop in pitch: the weight under a hit */
	thump(at: number, from = 140, to = 46, dur = 0.13, gain = 0.16, send = 0.05) {
		const start = this.t + at;
		const osc = this.ctx.createOscillator();
		osc.type = 'sine';
		osc.frequency.setValueAtTime(from * vary(0.05), start);
		osc.frequency.exponentialRampToValueAtTime(to, start + dur);

		const env = this.ctx.createGain();
		env.gain.setValueAtTime(0.0001, start);
		env.gain.exponentialRampToValueAtTime(gain, start + 0.006);
		env.gain.exponentialRampToValueAtTime(0.0001, start + dur);

		osc.connect(env);
		this.output(env, send, 0);
		osc.start(start);
		osc.stop(start + dur + 0.03);
	}

	/* ---------------------------------------------------------------- cues */

	/** the deck moving: a body passing the listener, and the felt landing */
	cardMove(direction: 1 | -1) {
		const up = direction > 0;
		const side = up ? 0.22 : -0.22;

		// approach: bright while it comes at you, dark as it passes
		this.noiseHit({
			from: up ? 420 : 2100,
			to: up ? 2100 : 420,
			to2: up ? 520 : 300,
			dur: 0.34,
			gain: 0.075,
			q: 0.75,
			attack: 0.05,
			curve: 'swell',
			pan: side * 0.5,
			send: 0.12
		});

		// air under it, so it has size
		this.noiseHit({
			from: 240,
			to: 130,
			dur: 0.4,
			gain: 0.05,
			q: 0.6,
			type: 'lowpass',
			attack: 0.09,
			curve: 'swell',
			send: 0.06
		});

		// the card landing on the deck: felt, not plastic
		this.noiseHit({
			at: 0.26,
			from: 900,
			to: 260,
			dur: 0.07,
			gain: 0.1,
			q: 0.9,
			attack: 0.002,
			send: 0.1
		});
		this.thump(0.26, 118, 48, 0.12, 0.13, 0.08);
	}

	/** a line of copy: a fingertip on card stock */
	line(i: number, at: number) {
		const step = Math.min(i, 6);
		const centre = 2100 + step * 180;
		this.noiseHit({
			at,
			from: centre,
			to: centre * 1.25,
			dur: 0.035,
			gain: 0.062,
			q: 1.5,
			attack: 0.0012,
			send: 0.05
		});
		// the card stock under the fingertip
		this.modal({
			at,
			partials: [
				{ freq: 430 + step * 12, decay: 0.045, gain: 0.035 },
				{ freq: 690, decay: 0.025, gain: 0.018 }
			],
			detune: -12 + step * 3
		});
	}

	/** a value chip: struck brass */
	coin(at: number) {
		// contact: a scratch of metal, wide enough to read on a phone speaker
		this.noiseHit({
			at,
			from: 6400,
			to: 2600,
			dur: 0.03,
			gain: 0.085,
			q: 0.6,
			attack: 0.001,
			send: 0.06
		});
		this.noiseHit({ at, from: 1500, to: 3400, dur: 0.02, gain: 0.05, q: 0.8 });
		// bars ring inharmonic: 1 : 1.47 : 2.09 : 2.93, each mode its own decay
		this.modal({
			at,
			partials: [
				{ freq: 1420, decay: 0.26, gain: 0.04, detune: -7 },
				{ freq: 2087, decay: 0.19, gain: 0.03, detune: 5 },
				{ freq: 2968, decay: 0.12, gain: 0.022, detune: -11 },
				{ freq: 4161, decay: 0.075, gain: 0.014, detune: 9 }
			],
			send: 0.2
		});
		this.thump(at, 300, 190, 0.04, 0.035, 0);
	}

	/**
	 * An achievement pressed onto the card: contact, felt thump, wooden knock,
	 * a brass body that rings, a slap of paper, and a small sparkle. The point is
	 * that it is *several* materials at once, which is what makes a stamp read as
	 * an object instead of a beep.
	 */
	stamp(at: number) {
		// contact
		this.noiseHit({ at, from: 3600, to: 1800, dur: 0.02, gain: 0.14, q: 0.7, send: 0.05 });
		// weight
		this.thump(at, 150, 44, 0.16, 0.2, 0.08);
		// the wooden block it lands on
		this.modal({
			at,
			partials: [
				{ freq: 470, decay: 0.09, gain: 0.07 },
				{ freq: 731, decay: 0.06, gain: 0.045 }
			]
		});
		// brass: inharmonic, each partial decaying at its own rate
		this.modal({
			at: at + 0.008,
			partials: [
				{ freq: 1789, decay: 0.55, gain: 0.045 },
				{ freq: 2683, decay: 0.4, gain: 0.03 },
				{ freq: 3901, decay: 0.24, gain: 0.018 },
				{ freq: 5267, decay: 0.16, gain: 0.012 }
			],
			send: 0.3,
			detune: 4
		});
		// the paper slap of a badge being pressed down
		this.noiseHit({
			at: at + 0.012,
			from: 2800,
			to: 900,
			dur: 0.05,
			gain: 0.07,
			q: 0.9,
			send: 0.08
		});
		// sparkle: short bell-like partials, not a melody
		[1174, 1568, 2093].forEach((f, i) => {
			this.modal({
				at: at + 0.07 + i * 0.06,
				partials: [
					{ freq: f, decay: 0.2, gain: 0.032 },
					{ freq: f * 2.71, decay: 0.12, gain: 0.014 }
				],
				pan: i === 0 ? -0.2 : i === 2 ? 0.2 : 0,
				send: 0.25
			});
		});
	}

	/** the summary card: one struck bell */
	bell(at = 0) {
		this.noiseHit({ at, from: 4600, to: 2600, dur: 0.02, gain: 0.05, q: 0.6, send: 0.2 });
		// bell ratios (1 : 2.76 : 5.4 : 8.93) — inharmonic on purpose
		this.modal({
			at,
			partials: [
				{ freq: 523.25, decay: 1.9, gain: 0.06 },
				{ freq: 1444.2, decay: 1.35, gain: 0.04 },
				{ freq: 2825.6, decay: 0.85, gain: 0.022 },
				{ freq: 4672.6, decay: 0.5, gain: 0.012 }
			],
			send: 0.5
		});
	}

	/** the new-year card: air moving, and a couple of small bells in it */
	snow(at = 0) {
		this.noiseHit({
			at,
			from: 1100,
			to: 320,
			dur: 1.3,
			gain: 0.05,
			q: 0.55,
			attack: 0.35,
			curve: 'swell',
			send: 0.35
		});
		[1568, 2349].forEach((f, i) => {
			this.modal({
				at: at + 0.2 + i * 0.22,
				partials: [
					{ freq: f, decay: 0.7, gain: 0.025 },
					{ freq: f * 2.76, decay: 0.4, gain: 0.01 }
				],
				pan: i ? 0.25 : -0.25,
				send: 0.45
			});
		});
	}

	/** data is ready: a wooden press, then a struck pair, no beeping */
	ready() {
		// press it down
		this.thock(0, 0.1);
		this.noiseHit({ at: 0.02, from: 1200, to: 420, dur: 0.12, gain: 0.05, q: 0.5, send: 0.1 });
		// then a plate rings: inharmonic, with the contact that starts it
		this.noiseHit({
			at: 0.1,
			from: 4200,
			to: 1500,
			dur: 0.04,
			gain: 0.085,
			q: 0.55,
			send: 0.12
		});
		this.modal({
			at: 0.1,
			partials: [
				{ freq: 523, decay: 0.38, gain: 0.034, detune: -6 },
				{ freq: 769, decay: 0.28, gain: 0.025, detune: 8 },
				{ freq: 1132, decay: 0.19, gain: 0.017, detune: -13 },
				{ freq: 1621, decay: 0.12, gain: 0.011, detune: 11 }
			],
			send: 0.35
		});
	}

	/** a button: wood and felt */
	click() {
		this.thock(0, 0.075);
	}

	/** loading bar quarter marks: the quietest card tick */
	tick(at = 0) {
		this.noiseHit({ at, from: 2600, to: 3200, dur: 0.022, gain: 0.032, q: 1.8, send: 0.03 });
	}

	private thock(at: number, gain: number) {
		// the contact is the loudest part of a knock; the modes only colour it
		this.noiseHit({
			at,
			from: 2800,
			to: 900,
			dur: 0.022,
			gain: gain * 1.25,
			q: 0.55,
			attack: 0.001,
			send: 0.05
		});
		this.noiseHit({ at, from: 700, to: 320, dur: 0.03, gain: gain * 0.5, q: 0.6 });
		this.modal({
			at,
			partials: [
				{ freq: 318, decay: 0.05, gain: gain * 0.4, detune: -9 },
				{ freq: 497, decay: 0.032, gain: gain * 0.26, detune: 12 }
			],
			send: 0.1
		});
		this.thump(at, 200, 110, 0.045, gain * 0.45, 0);
	}
}

/* --------------------------------------------------------- page-facing API */

let sfx: Sfx | null = null;
let batch: GainNode | null = null;
let enabled = true;
let preferenceLoaded = false;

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
	if (sfx) sfx.master.gain.setTargetAtTime(on ? 0.9 : 0, sfx.ctx.currentTime, 0.03);
	if (!on) killBatch();
}

/** Build the context from inside a click. Safe to call repeatedly. */
export function unlock() {
	loadSoundPreference();
	if (!sfx) {
		const Ctor =
			window.AudioContext ??
			(window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
		if (!Ctor) return;
		const ctx = new Ctor({ latencyHint: 'interactive' });
		sfx = new Sfx(ctx, enabled);
	}
	ensureRunning(sfx.ctx);
}

function ensureRunning(ctx: BaseAudioContext) {
	if (ctx.state !== 'running' && 'resume' in ctx) void (ctx as AudioContext).resume();
}

function live(): Sfx | null {
	if (!enabled) return null;
	if (!sfx) return null;
	ensureRunning(sfx.ctx);
	return sfx;
}

export function killBatch() {
	if (batch && sfx) {
		const dying = batch;
		dying.gain.setTargetAtTime(0, sfx.ctx.currentTime, 0.02);
		setTimeout(() => dying.disconnect(), 500);
	}
	batch = null;
	if (sfx) sfx.bus = null;
}

/** a fresh bus for the card that just became current */
export function beginCard(direction: 1 | -1) {
	const s = live();
	if (!s) return;
	killBatch();
	const bus = s.ctx.createGain();
	bus.connect(s.master);
	batch = bus;
	s.bus = bus;
	s.cardMove(direction);
}

const withBus = (fn: (s: Sfx) => void) => {
	const s = live();
	if (!s) return;
	fn(s);
};

export const line = (i: number, at: number) => withBus((s) => s.line(i, at));
export const coin = (at: number) => withBus((s) => s.coin(at));
export const stamp = (at: number) => withBus((s) => s.stamp(at));
export const bell = (at = 0) => withBus((s) => s.bell(at));
export const snow = (at = 0) => withBus((s) => s.snow(at));
export const ready = () => withBus((s) => s.ready());
export const click = () => withBus((s) => s.click());
export const tick = (at = 0) => withBus((s) => s.tick(at));

/* ------------------------------------------------------------- dev harness */

/**
 * Render every cue offline and hand back WAVs, so the kit can be looked at
 * (waveform, spectrum, loudness) without a speaker in the loop. Only called by
 * the `?sfx` dev hook in the page.
 */
export async function renderKit(): Promise<Record<string, string>> {
	const cues: Record<string, (s: Sfx) => void> = {
		card_forward: (s) => s.cardMove(1),
		card_back: (s) => s.cardMove(-1),
		line_0: (s) => s.line(0, 0),
		line_3: (s) => s.line(3, 0),
		coin: (s) => s.coin(0),
		stamp: (s) => s.stamp(0),
		bell: (s) => s.bell(0),
		snow: (s) => s.snow(0),
		ready: (s) => s.ready(),
		click: (s) => s.click(),
		tick: (s) => s.tick(0)
	};

	const out: Record<string, string> = {};
	for (const [name, cue] of Object.entries(cues)) {
		const rate = 48000;
		const ctx = new OfflineAudioContext(2, rate * 3, rate);
		const s = new Sfx(ctx, true);
		s.bus = null;
		cue(s);
		const buffer = await ctx.startRendering();
		out[name] = encodeWav(buffer);
	}
	return out;
}

function encodeWav(buffer: AudioBuffer) {
	const channels = buffer.numberOfChannels;
	const frames = buffer.length;
	const data = new DataView(new ArrayBuffer(44 + frames * channels * 2));
	const write = (offset: number, text: string) => {
		for (let i = 0; i < text.length; i++) data.setUint8(offset + i, text.charCodeAt(i));
	};
	write(0, 'RIFF');
	data.setUint32(4, 36 + frames * channels * 2, true);
	write(8, 'WAVE');
	write(12, 'fmt ');
	data.setUint32(16, 16, true);
	data.setUint16(20, 1, true);
	data.setUint16(22, channels, true);
	data.setUint32(24, buffer.sampleRate, true);
	data.setUint32(28, buffer.sampleRate * channels * 2, true);
	data.setUint16(32, channels * 2, true);
	data.setUint16(34, 16, true);
	write(36, 'data');
	data.setUint32(40, frames * channels * 2, true);
	const channelsData = Array.from({ length: channels }, (_, c) => buffer.getChannelData(c));
	let offset = 44;
	for (let i = 0; i < frames; i++) {
		for (let c = 0; c < channels; c++) {
			const v = Math.max(-1, Math.min(1, channelsData[c][i]));
			data.setInt16(offset, v * 0x7fff, true);
			offset += 2;
		}
	}
	let binary = '';
	const bytes = new Uint8Array(data.buffer);
	const chunk = 0x8000;
	for (let i = 0; i < bytes.length; i += chunk) {
		binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
	}
	return btoa(binary);
}
