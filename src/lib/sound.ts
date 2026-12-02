/**
 * Sound for the recap: not effects, *touch*.
 *
 * The rule here is the opposite of a sound-effects kit. There is one material
 * (dry wood and paper), one voice shape, and almost no level: a tap you feel
 * more than hear. No whooshes, no bells, no chimes, no sparkles, no reverb wash
 * — those read as "sound design" and get tiring by the third card.
 *
 * A voice is still built the way a real one is, just shorter and drier:
 *
 *   contact  2ms of pink noise through a low band-pass — the finger
 *   body     one or two damped partials — the material
 *   tail     a whisper of room, or none at all
 *
 * Everything is under 90ms, sits between 150Hz and 2kHz (the range a phone
 * speaker actually reproduces), and peaks well below the music-free silence it
 * interrupts. Silence around a tap is what makes it read as touch.
 */

const STORE_KEY = 'ddrecap:sound';

/** pink noise: white noise is hiss, pink has body — the difference between a
 *  fingertip and a tape hiss */
function makePinkNoise(ctx: BaseAudioContext, seconds = 2) {
	const frames = ctx.sampleRate * seconds;
	const buffer = ctx.createBuffer(1, frames, ctx.sampleRate);
	const data = buffer.getChannelData(0);
	let b0 = 0,
		b1 = 0,
		b2 = 0,
		b3 = 0,
		b4 = 0,
		b5 = 0,
		b6 = 0;
	for (let i = 0; i < frames; i++) {
		const white = Math.random() * 2 - 1;
		b0 = 0.99886 * b0 + white * 0.0555179;
		b1 = 0.99332 * b1 + white * 0.0750759;
		b2 = 0.969 * b2 + white * 0.153852;
		b3 = 0.8665 * b3 + white * 0.3104856;
		b4 = 0.55 * b4 + white * 0.5329522;
		b5 = -0.7616 * b5 - white * 0.016898;
		data[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.11;
		b6 = white * 0.115926;
	}
	return buffer;
}

/** a very small room: 90ms, dark. Just enough that a tap is not in a vacuum. */
function makeRoom(ctx: BaseAudioContext) {
	const frames = Math.floor(ctx.sampleRate * 0.09);
	const ir = ctx.createBuffer(2, frames, ctx.sampleRate);
	for (let channel = 0; channel < 2; channel++) {
		const data = ir.getChannelData(channel);
		let last = 0;
		for (let i = 0; i < frames; i++) {
			last = last * 0.8 + (Math.random() * 2 - 1) * 0.2;
			data[i] = last * Math.pow(1 - i / frames, 4);
		}
	}
	return ir;
}

const jitter = (amount: number) => 1 + (Math.random() * 2 - 1) * amount;

/** band-passed pink noise loses most of its energy, so the voices need a lift
 *  before they reach the compressor at a usable level */
const LEVEL = 6.5;

type Partial = { freq: number; decay: number; gain: number; detune?: number };

class Sfx {
	ctx: BaseAudioContext;
	master: GainNode;
	bus: GainNode | null = null;
	enabled: boolean;
	noise: AudioBuffer;
	room: ConvolverNode;
	roomIn: GainNode;

	constructor(ctx: BaseAudioContext, enabled: boolean) {
		this.ctx = ctx;
		this.enabled = enabled;

		// a tap should feel close and dry: compress, then stay quiet
		const comp = ctx.createDynamicsCompressor();
		comp.threshold.value = -24;
		comp.knee.value = 18;
		comp.ratio.value = 3;
		comp.attack.value = 0.002;
		comp.release.value = 0.12;

		this.master = ctx.createGain();
		this.master.gain.value = enabled ? 0.55 : 0;
		comp.connect(this.master).connect(ctx.destination);
		this.roomIn = ctx.createGain();
		this.roomIn.gain.value = 0.6;
		this.roomIn.connect(comp);
		this.comp = comp;

		this.room = ctx.createConvolver();
		this.room.buffer = makeRoom(ctx);
		this.room.connect(this.roomIn);

		this.noise = makePinkNoise(ctx);
	}

	comp: DynamicsCompressorNode;

	get t() {
		return this.ctx.currentTime;
	}

	private sink(): AudioNode {
		return this.bus ?? this.comp;
	}

	private emit(node: AudioNode, send: number) {
		node.connect(this.sink());
		if (send > 0) {
			const gain = this.ctx.createGain();
			gain.gain.value = send;
			node.connect(gain).connect(this.room);
		}
	}

	/** contact + body + optional air: the whole palette is variations on this */
	private hit(o: {
		at?: number;
		gain: number;
		pitch?: number;
		partials: Partial[];
		send?: number;
		contactFrom?: number;
		contactTo?: number;
		contactDur?: number;
		airGain?: number;
	}) {
		const start = this.t + (o.at ?? 0);
		const pitch = o.pitch ?? 1;
		const gain = o.gain * LEVEL * jitter(0.1);

		// contact: pink noise, low and short — a fingertip, not a snare
		const src = this.ctx.createBufferSource();
		src.buffer = this.noise;
		src.loop = true;
		src.playbackRate.value = jitter(0.06);

		const band = this.ctx.createBiquadFilter();
		band.type = 'bandpass';
		band.Q.value = 0.9;
		band.frequency.setValueAtTime((o.contactFrom ?? 1800) * pitch, start);
		band.frequency.exponentialRampToValueAtTime(
			Math.max(120, (o.contactTo ?? 900) * pitch),
			start + (o.contactDur ?? 0.012)
		);

		const contactEnv = this.ctx.createGain();
		contactEnv.gain.setValueAtTime(0.0001, start);
		contactEnv.gain.exponentialRampToValueAtTime(gain * 1.6, start + 0.0012);
		contactEnv.gain.exponentialRampToValueAtTime(0.0001, start + (o.contactDur ?? 0.012));

		src.connect(band).connect(contactEnv);
		this.emit(contactEnv, o.send ?? 0.04);
		src.start(start);
		src.stop(start + 0.06);

		// body: one or two modes, always damped fast
		for (const p of o.partials) {
			const osc = this.ctx.createOscillator();
			osc.type = 'sine';
			osc.frequency.setValueAtTime(p.freq * pitch * jitter(0.004), start);
			osc.detune.value = (p.detune ?? 0) + (Math.random() * 2 - 1) * 6;

			const env = this.ctx.createGain();
			env.gain.setValueAtTime(0.0001, start);
			env.gain.exponentialRampToValueAtTime(Math.max(p.gain * gain, 0.0002), start + 0.002);
			env.gain.exponentialRampToValueAtTime(0.0001, start + p.decay);

			osc.connect(env);
			this.emit(env, (o.send ?? 0.04) * 0.6);
			osc.start(start);
			osc.stop(start + p.decay + 0.02);
		}

		// air: a little low noise under it, the weight of the thing
		if (o.airGain) {
			const air = this.ctx.createBufferSource();
			air.buffer = this.noise;
			air.loop = true;
			const low = this.ctx.createBiquadFilter();
			low.type = 'lowpass';
			low.frequency.value = 260 * pitch;
			low.Q.value = 0.5;
			const env = this.ctx.createGain();
			env.gain.setValueAtTime(0.0001, start);
			env.gain.exponentialRampToValueAtTime(o.airGain, start + 0.004);
			env.gain.exponentialRampToValueAtTime(0.0001, start + 0.075);
			air.connect(low).connect(env);
			this.emit(env, 0.02);
			air.start(start);
			air.stop(start + 0.1);
		}
	}

	/* ---------------------------------------------------------------- voices */

	/** a card settling into place: one tap, and the deck's weight under it */
	settle(at = 0) {
		this.hit({
			at,
			gain: 0.14,
			pitch: 0.82,
			contactFrom: 1500,
			contactTo: 700,
			contactDur: 0.016,
			partials: [
				{ freq: 196, decay: 0.045, gain: 0.5 },
				{ freq: 311, decay: 0.028, gain: 0.22, detune: 11 }
			],
			airGain: 0.05,
			send: 0.05
		});
	}

	/** a value chip arriving: the same tap, a shade brighter and quieter */
	chip(at: number) {
		this.hit({
			at,
			gain: 0.075,
			pitch: 1.15,
			contactFrom: 2000,
			contactTo: 1100,
			contactDur: 0.01,
			partials: [
				{ freq: 330, decay: 0.03, gain: 0.42 },
				{ freq: 495, decay: 0.018, gain: 0.18, detune: -9 }
			],
			send: 0.03
		});
	}

	/** an achievement: pressed on twice, paper under the thumb */
	press(at: number, step: number) {
		// each badge sits a step lower, so a run of them falls instead of chanting
		const pitch = 1 - Math.min(step, 5) * 0.045;
		this.hit({
			at,
			gain: 0.15,
			pitch,
			contactFrom: 1700,
			contactTo: 820,
			contactDur: 0.018,
			partials: [
				{ freq: 174, decay: 0.06, gain: 0.55 },
				{ freq: 289, decay: 0.036, gain: 0.24, detune: 13 }
			],
			airGain: 0.06,
			send: 0.05
		});
		// the second, softer touch: this is what makes it feel pressed rather than struck
		this.hit({
			at: at + 0.055,
			gain: 0.06,
			pitch: pitch * 1.06,
			contactFrom: 2400,
			contactTo: 1500,
			contactDur: 0.008,
			partials: [{ freq: 262, decay: 0.02, gain: 0.3 }],
			send: 0.02
		});
	}

	/** a button: the smallest tap in the kit */
	tap() {
		this.hit({
			gain: 0.06,
			pitch: 1.3,
			contactFrom: 2400,
			contactTo: 1400,
			contactDur: 0.008,
			partials: [{ freq: 380, decay: 0.022, gain: 0.35 }],
			send: 0.02
		});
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
	if (sfx) sfx.master.gain.setTargetAtTime(on ? 0.55 : 0, sfx.ctx.currentTime, 0.03);
	if (!on) killBatch();
}

export function unlock() {
	loadSoundPreference();
	if (!sfx) {
		const Ctor =
			window.AudioContext ??
			(window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
		if (!Ctor) return;
		sfx = new Sfx(new Ctor({ latencyHint: 'interactive' }), enabled);
	}
	ensureRunning(sfx.ctx);
}

function ensureRunning(ctx: BaseAudioContext) {
	if (ctx.state !== 'running' && 'resume' in ctx) void (ctx as AudioContext).resume();
}

function live(): Sfx | null {
	if (!enabled || !sfx) return null;
	ensureRunning(sfx.ctx);
	return sfx;
}

export function killBatch() {
	if (batch && sfx) {
		const dying = batch;
		dying.gain.setTargetAtTime(0, sfx.ctx.currentTime, 0.02);
		setTimeout(() => dying.disconnect(), 400);
	}
	batch = null;
	if (sfx) sfx.bus = null;
}

export function beginCard() {
	const s = live();
	if (!s) return;
	killBatch();
	const bus = s.ctx.createGain();
	bus.connect(s.master);
	batch = bus;
	s.bus = bus;
	s.settle();
}

const withBus = (fn: (s: Sfx) => void) => {
	const s = live();
	if (!s) return;
	fn(s);
};

export const chip = (at: number) => withBus((s) => s.chip(at));
export const press = (at: number, step: number) => withBus((s) => s.press(at, step));
export const tap = () => withBus((s) => s.tap());
export const settle = (at = 0) => withBus((s) => s.settle(at));

/** the older, louder cue names the page still calls: all silent now */
export const line = () => {};
export const coin = () => {};
export const stamp = () => {};
export const bell = () => {};
export const snow = () => {};
export const ready = () => {};
export const click = tap;
export const tick = () => {};

/* ------------------------------------------------------------- dev harness */

export async function renderKit(): Promise<Record<string, string>> {
	const cues: Record<string, (s: Sfx) => void> = {
		settle: (s) => s.settle(),
		chip: (s) => s.chip(0),
		press_1: (s) => s.press(0, 0),
		press_4: (s) => s.press(0, 4),
		tap: (s) => s.tap()
	};
	const out: Record<string, string> = {};
	for (const [name, cue] of Object.entries(cues)) {
		const rate = 48000;
		const ctx = new OfflineAudioContext(2, rate * 1, rate);
		const s = new Sfx(ctx, true);
		s.bus = null;
		cue(s);
		out[name] = encodeWav(await ctx.startRendering());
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
	for (let i = 0; i < bytes.length; i += 0x8000) {
		binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	}
	return btoa(binary);
}
