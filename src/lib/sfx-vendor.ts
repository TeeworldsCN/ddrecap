/**
 * Sound effects, vendored from anidoodle.
 *
 * Source: https://github.com/alexgreensh/anidoodle
 *   engine/src/canvas-core/music/{dsp,sfxCore,sfxKit}.ts and engine/src/canvas-core/core.ts (rng)
 * Copyright 2026 Alex Greenshpun. Apache License 2.0 (see LICENSE next to this file).
 *
 * These are *their* choices, not mine: every kind below was designed and tuned by ear for a
 * named scenario, and the doc comments are theirs. Vendored unmodified except for:
 *   - the module boundary (imports inlined, physics/audit/typing machinery dropped);
 *   - `space()` comes from sfxCore instead of the kit's smallRoom variant;
 *   - only the kinds this site uses are kept (tick, press, pop, swish, chime, brick).
 */


/* ------------------------------------------------------------------ dsp */

// DSP building blocks. Everything is a pure function of its inputs plus an rng() handed in by
// the caller; stateful filters are legal because a whole buffer renders in one call.
export type Rng = () => number;
export const TAU = Math.PI * 2;
export const db = (x: number) => Math.pow(10, x / 20);
export const clamp = (x: number, a: number, b: number) => (x < a ? a : x > b ? b : x);
/** Equal-power pan, p in -1..1 -> [gL, gR]. */
export const pan = (p: number): [number, number] => { const a = ((clamp(p, -1, 1) + 1) * Math.PI) / 4; return [Math.cos(a), Math.sin(a)]; };
/** Gaussian from a seeded uniform source. */
export const gauss = (r: Rng) => { let u = r(); if (u < 1e-12) u = 1e-12; return Math.sqrt(-2 * Math.log(u)) * Math.cos(TAU * r()); };

/** Zavalishin TPT state-variable filter; set() may be called per sample for sweeps. */
export class SVF {
  private ic1 = 0; private ic2 = 0; private g = 0; private k = 0; private a1 = 0; private a2 = 0; private a3 = 0;
  lp = 0; bp = 0; hp = 0;
  constructor(private sr: number, f = 1000, q = 0.707) { this.set(f, q); }
  set(f: number, q: number) { this.g = Math.tan((Math.PI * clamp(f, 5, this.sr * 0.49)) / this.sr); this.k = 1 / q; this.a1 = 1 / (1 + this.g * (this.g + this.k)); this.a2 = this.g * this.a1; this.a3 = this.g * this.a2; }
  tick(x: number) { const v3 = x - this.ic2, v1 = this.a1 * this.ic1 + this.a2 * v3, v2 = this.ic2 + this.a2 * this.ic1 + this.a3 * v3; this.ic1 = 2 * v1 - this.ic1; this.ic2 = 2 * v2 - this.ic2; this.lp = v2; this.bp = v1; this.hp = x - this.k * v1 - v2; return v2; }
}
/** RBJ biquad (direct form I). */
export class Biquad {
  private x1 = 0; private x2 = 0; private y1 = 0; private y2 = 0; b0 = 1; b1 = 0; b2 = 0; a1 = 0; a2 = 0;
  static make(sr: number, type: "lp" | "hp" | "bp" | "peak" | "lowshelf" | "highshelf", f: number, q: number, gainDb = 0) {
    // a corner at or past Nyquist is not a filter (the coefficients go unstable: NaN at 16 kHz for a 17.5 kHz low-pass); hold it at 0.45 sr
    const bq = new Biquad(), w = (TAU * Math.min(f, 0.45 * sr)) / sr, c = Math.cos(w), s = Math.sin(w), al = s / (2 * q), A = Math.pow(10, gainDb / 40);
    let b0 = 1, b1 = 0, b2 = 0, a0 = 1, a1 = 0, a2 = 0;
    if (type === "lp") { b0 = (1 - c) / 2; b1 = 1 - c; b2 = b0; a0 = 1 + al; a1 = -2 * c; a2 = 1 - al; }
    else if (type === "hp") { b0 = (1 + c) / 2; b1 = -(1 + c); b2 = b0; a0 = 1 + al; a1 = -2 * c; a2 = 1 - al; }
    else if (type === "bp") { b0 = al; b1 = 0; b2 = -al; a0 = 1 + al; a1 = -2 * c; a2 = 1 - al; }
    else if (type === "peak") { b0 = 1 + al * A; b1 = -2 * c; b2 = 1 - al * A; a0 = 1 + al / A; a1 = -2 * c; a2 = 1 - al / A; }
    else { const sq = 2 * Math.sqrt(A) * al, sh = type === "lowshelf" ? 1 : -1;
      b0 = A * ((A + 1) - sh * (A - 1) * c + sq); b1 = sh * 2 * A * ((A - 1) - sh * (A + 1) * c); b2 = A * ((A + 1) - sh * (A - 1) * c - sq);
      a0 = (A + 1) + sh * (A - 1) * c + sq; a1 = -sh * 2 * ((A - 1) + sh * (A + 1) * c); a2 = (A + 1) + sh * (A - 1) * c - sq; }
    bq.b0 = b0 / a0; bq.b1 = b1 / a0; bq.b2 = b2 / a0; bq.a1 = a1 / a0; bq.a2 = a2 / a0; return bq;
  }
  tick(x: number) { const y = this.b0 * x + this.b1 * this.x1 + this.b2 * this.x2 - this.a1 * this.y1 - this.a2 * this.y2; this.x2 = this.x1; this.x1 = x; this.y2 = this.y1; this.y1 = y; return y; }
  /** tick() over a buffer, with the state in locals: the same operations in the same order, so bit-identical, several times faster */
  run(buf: Float32Array) {
    const { b0, b1, b2, a1, a2 } = this; let { x1, x2, y1, y2 } = this;
    for (let i = 0; i < buf.length; i++) { const x = buf[i], y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2; x2 = x1; x1 = x; y2 = y1; y1 = y; buf[i] = y; }
    this.x1 = x1; this.x2 = x2; this.y1 = y1; this.y2 = y2; return buf;
  }
}
export const onePoleCoef = (sr: number, f: number) => 1 - Math.exp((-TAU * f) / sr);

/** PolyBLEP residual for band-limited saw/pulse. */
export const blep = (t: number, dt: number) => { if (t < dt) { t /= dt; return t + t - t * t - 1; } if (t > 1 - dt) { t = (t - 1) / dt; return t * t + t + t + 1; } return 0; };

/** Add a mono signal into a stereo pair with gains. */
export const addPan = (L: Float32Array, R: Float32Array, i0: number, sig: Float32Array | Float64Array, len: number, p: number, g: number) => {
  const [gl, gr] = pan(p); const n = Math.min(len, L.length - i0);
  for (let i = Math.max(0, -i0); i < n; i++) { const v = sig[i] * g; L[i0 + i] += v * gl; R[i0 + i] += v * gr; }
};

/**
 * A small room: early reflections (decorrelated taps per side, each darker than the last) plus a
 * short 8-line feedback delay network for the diffuse tail. Returns the WET signal only.
 * size ~ room scale, rt60 in seconds, damp = high-frequency loss in the tail (0..1).
 */
export const room = (L: Float32Array, R: Float32Array, sr: number, o: { er: number; late: number; rt60: number; predelay: number; hp: number; lp: number; seed: number; rng: Rng }) => {
  const n = L.length, wL = new Float32Array(n), wR = new Float32Array(n), tL = new Float32Array(n), tR = new Float32Array(n), r = o.rng;
  // send filter: high-passed (no mud) and low-passed
  const inL = Float32Array.from(L), inR = Float32Array.from(R);
  Biquad.make(sr, "hp", o.hp, 0.7).run(inL); Biquad.make(sr, "hp", o.hp, 0.7).run(inR);
  Biquad.make(sr, "lp", o.lp, 0.7).run(inL); Biquad.make(sr, "lp", o.lp, 0.7).run(inR);
  // early reflections: 7 taps per side, 6-38 ms, alternating polarity, decreasing gain
  for (const [src, dst, side] of [[inL, wL, 0], [inR, wR, 1], [inR, wL, 2], [inL, wR, 3]] as const) {
    let acc = 0; const k = onePoleCoef(sr, 5200);
    for (let t = 0; t < 7; t++) {
      const ms = 6 + t * 4.6 + r() * 3 + side * 0.7, d = Math.round((ms / 1000) * sr), g = (o.er * (side < 2 ? 1 : 0.55) * Math.pow(0.8, t) * (t % 2 ? -1 : 1)) / 2.2;
      acc = 0; for (let i = d; i < n; i++) { acc += k * (src[i - d] - acc); dst[i] += acc * g; }
    }
  }
  if (o.late > 0) {
    const N = 8, lens = [1123, 1289, 1447, 1597, 1777, 1913, 2053, 2239].map((x) => Math.round((x * sr) / 48000 * (0.7 + 0.3 * r())));
    const bufs = lens.map((l) => new Float32Array(l)), idx = new Array(N).fill(0), lp = new Array(N).fill(0);
    const gains = lens.map((l) => Math.pow(10, (-3 * l) / (sr * o.rt60))), dampK = onePoleCoef(sr, 3200);
    const pd = Math.round(o.predelay * sr), out = new Float64Array(N), h = new Float64Array(N);
    for (let i = 0; i < n; i++) {
      const xl = i >= pd ? inL[i - pd] : 0, xr = i >= pd ? inR[i - pd] : 0;
      for (let j = 0; j < N; j++) out[j] = bufs[j][idx[j]];
      // Hadamard-ish mix (fast Walsh on 8)
      h.set(out);
      for (let s = 1; s < N; s <<= 1) for (let j = 0; j < N; j += s << 1) for (let q = j; q < j + s; q++) { const a = h[q], b = h[q + s]; h[q] = a + b; h[q + s] = a - b; }
      for (let j = 0; j < N; j++) {
        let v = (h[j] / Math.sqrt(N)) * gains[j];
        lp[j] += dampK * (v - lp[j]); v = lp[j];
        bufs[j][idx[j]] = v + (j % 2 ? xr : xl) * 0.5; idx[j] = (idx[j] + 1) % lens[j];
      }
      tL[i] = (out[0] - out[2] + out[4] - out[6]) * o.late * 0.5; tR[i] = (out[1] - out[3] + out[5] - out[7]) * o.late * 0.5; wL[i] += tL[i]; wR[i] += tR[i];
    }
  }
  return [wL, wR, tL, tR] as const; // full wet, and the late tail alone
};


/* ------------------------------------------------------------- sfxCore */

// Sound-effect building blocks. Every effect is built from LAYERS (a transient, a body, a tail),
// each a pure function of (sampleRate, rng). Nothing here reads a clock or Math.random, so the
// same seed always renders the same samples.

export type SfxStereo = [Float32Array, Float32Array];
export const buf = (n: number) => new Float64Array(Math.max(0, Math.round(n)));
export const secs = (sr: number, s: number) => Math.max(0, Math.round(s * sr));

/** 32-bit integer hash of two values: per-cue seeds that stay put when other cues move. */
export const mixSeed = (a: number, b: number) => {
  let h = (Math.imul(a | 0, 0x9e3779b1) ^ Math.imul(b | 0, 0x85ebca6b)) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x7feb352d) >>> 0; h = Math.imul(h ^ (h >>> 15), 0x846ca68b) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
};
export const strSeed = (s: string) => { let h = 2166136261; for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619); return h >>> 0; };

/** A stereo bus. Mono layers are placed with a pan (constant, or per sample) and an optional Haas offset (ms, + delays R). */
export class Bus {
  L: Float64Array; R: Float64Array;
  constructor(readonly sr: number, readonly n: number) { this.L = buf(n); this.R = buf(n); }
  add(sig: ArrayLike<number>, at = 0, g = 1, p: number | ((i: number) => number) = 0, haasMs = 0) {
    const d = Math.round((Math.abs(haasMs) * this.sr) / 1000), dL = haasMs < 0 ? d : 0, dR = haasMs > 0 ? d : 0;
    const fixed = typeof p === "number" ? pan(p) : null;
    for (let i = 0; i < sig.length; i++) {
      const v = sig[i] * g; if (v === 0) continue;
      const [gl, gr] = fixed ?? pan((p as (i: number) => number)(i));
      const a = at + i + dL, b = at + i + dR;
      if (a >= 0 && a < this.n) this.L[a] += v * gl;
      if (b >= 0 && b < this.n) this.R[b] += v * gr;
    }
  }
  /** Add an already-stereo pair (for decorrelated layers). */
  add2(l: ArrayLike<number>, r: ArrayLike<number>, at = 0, g = 1) {
    for (let i = 0; i < l.length; i++) { const k = at + i; if (k < 0 || k >= this.n) continue; this.L[k] += l[i] * g; this.R[k] += r[i] * g; }
  }
}

// ---- sources
export const white = (r: Rng, n: number) => { const o = buf(n); for (let i = 0; i < o.length; i++) o[i] = r() * 2 - 1; return o; };
/** Pink noise (Paul Kellet's refined filter), ~unit RMS-ish. */
export const pink = (r: Rng, n: number) => {
  const o = buf(n); let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
  for (let i = 0; i < o.length; i++) {
    const w = r() * 2 - 1;
    b0 = 0.99886 * b0 + w * 0.0555179; b1 = 0.99332 * b1 + w * 0.0750759; b2 = 0.969 * b2 + w * 0.153852;
    b3 = 0.8665 * b3 + w * 0.3104856; b4 = 0.55 * b4 + w * 0.5329522; b5 = -0.7616 * b5 - w * 0.016898;
    o[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.11; b6 = w * 0.115926;
  }
  return o;
};

/** One mode of a struck object: a damped sinusoid, optionally gliding (bubbles rise, bodies drop). */
export type Mode = { f: number; tau: number; a: number; t0?: number; att?: number; ph?: number; glide?: number; glideTau?: number; rise?: number };
/**
 * Modal synthesis: sum of damped sinusoids. f(t) = f * (1 + glide*(1 - e^(-t/glideTau))) * (1 + rise*t), the
 * rise frozen once the mode is 60 dB down. Frequencies are held under 0.45*sr (no aliasing); a mode
 * stops once it has decayed 100 dB.
 */
export const modal = (sr: number, n: number, modes: Mode[]) => {
  const o = buf(n), ny = 0.45 * sr;
  for (const m of modes) {
    if (!(m.f > 0) || m.f > ny) continue;
    const i0 = secs(sr, m.t0 ?? 0), att = m.att ?? 0.00006, end = Math.min(o.length, i0 + Math.ceil(m.tau * 11.5 * sr)), riseEnd = m.tau * 6.9;
    let ph = m.ph ?? 0;
    for (let i = i0; i < end; i++) {
      const t = (i - i0) / sr, f = m.f * (1 + (m.glide ?? 0) * (1 - Math.exp(-t / (m.glideTau ?? 0.01)))) * (1 + (m.rise ?? 0) * Math.min(t, riseEnd));
      o[i] += Math.sin(ph) * m.a * (1 - Math.exp(-t / att)) * Math.exp(-t / m.tau);
      ph += (TAU * Math.min(f, ny)) / sr;
    }
  }
  return o;
};
/** Raised-cosine fade over the last `s` seconds of a layer: a layer cut while still sounding would click. */
export const endFade = (o: Float64Array, sr: number, s = 0.008) => { const f = Math.min(o.length, secs(sr, s)); for (let i = 0; i < f; i++) o[o.length - 1 - i] *= 0.5 - 0.5 * Math.cos((Math.PI * i) / f); return o; };
/** A sine whose frequency and amplitude are functions of time (phase-accumulated, so glides never click). */
export const chirp = (sr: number, n: number, f: (t: number) => number, env: (t: number) => number, ph0 = 0) => {
  const o = buf(n); let ph = ph0;
  for (let i = 0; i < o.length; i++) { const t = i / sr, e = env(t); o[i] = Math.sin(ph) * e; ph += (TAU * Math.min(f(t), sr * 0.45)) / sr; }
  return endFade(o, sr, 0.03);
};
/** Enveloped noise burst, optionally band-limited: the contact transient of almost every hit. */
export const burst = (sr: number, r: Rng, len: number, tau: number, o: { hp?: number; lp?: number; bp?: number; q?: number; pink?: boolean } = {}) => {
  const n = secs(sr, len), s = o.pink ? pink(r, n) : white(r, n);
  for (let i = 0; i < n; i++) s[i] *= Math.exp(-i / sr / tau) * Math.min(1, i / (sr * 0.00008) + 0.35);
  filt(s, sr, o); return endFade(s, sr, 0.008);
};
export const filt = (s: Float64Array, sr: number, o: { hp?: number; lp?: number; bp?: number; q?: number }) => {
  const run = (bq: Biquad) => { for (let i = 0; i < s.length; i++) s[i] = bq.tick(s[i]); };
  if (o.hp) run(Biquad.make(sr, "hp", o.hp, 0.707));
  if (o.lp) run(Biquad.make(sr, "lp", o.lp, 0.707));
  if (o.bp) run(Biquad.make(sr, "bp", o.bp, o.q ?? 1));
  return s;
};
/** Time-varying state-variable filter (a sweep): f(t) in Hz, returns the chosen output. */
export const sweep = (s: Float64Array, sr: number, f: (t: number) => number, q: number | ((t: number) => number), mode: "lp" | "bp" | "hp") => {
  const sv = new SVF(sr, f(0), typeof q === "number" ? q : q(0));
  for (let i = 0; i < s.length; i++) {
    if ((i & 15) === 0) { const t = i / sr; sv.set(clamp(f(t), 20, sr * 0.45), typeof q === "number" ? q : q(t)); }
    sv.tick(s[i]); s[i] = mode === "lp" ? sv.lp : mode === "bp" ? sv.bp : sv.hp;
  }
  return s;
};
export const shape = (s: Float64Array, sr: number, env: (t: number) => number) => { for (let i = 0; i < s.length; i++) s[i] *= env(i / sr); return s; };
/** Attack-decay envelope: raised-cosine attack of `a` seconds, exponential decay of time constant `tau`. */
export const ad = (a: number, tau: number) => (t: number) => (t < a ? 0.5 - 0.5 * Math.cos((Math.PI * t) / a) : Math.exp(-(t - a) / tau));
export const smooth = (u: number) => { const x = clamp(u, 0, 1); return x * x * (3 - 2 * x); };

/** Put the bus in a small space: dsp.room's wet signal, mixed in. Stereo width comes from here. */
export const space = (b: Bus, r: Rng, o: { rt60: number; mix: number; er?: number; predelay?: number; hp?: number; lp?: number }) => {
  const L = Float32Array.from(b.L), R = Float32Array.from(b.R);
  const [wL, wR] = room(L, R, b.sr, { er: o.er ?? 0.5, late: 0.6, rt60: o.rt60, predelay: o.predelay ?? 0.012, hp: o.hp ?? 250, lp: o.lp ?? 7000, seed: 0, rng: r });
  for (let i = 0; i < b.n; i++) { b.L[i] += wL[i] * o.mix; b.R[i] += wR[i] * o.mix; }
};

/** DC block (2nd-order 22 Hz high-pass), air roll-off (4th-order 16.5 kHz: no fizz for the encoder), NaN guard, trailing silence trimmed, 4 ms end fade. */
export const finish = (b: Bus, keep: number): SfxStereo => {
  const sr = b.sr;
  const top = Math.min(16500, sr * 0.4);
  for (const c of [b.L, b.R]) {
    const h = Biquad.make(sr, "hp", 22, 0.707), l1 = Biquad.make(sr, "lp", top, 0.5412), l2 = Biquad.make(sr, "lp", top, 1.3066);
    for (let i = 0; i < c.length; i++) { const v = l2.tick(l1.tick(h.tick(c[i]))); c[i] = Number.isFinite(v) ? v : 0; }
  }
  let peak = 0; for (let i = 0; i < b.n; i++) peak = Math.max(peak, Math.abs(b.L[i]), Math.abs(b.R[i]));
  let end = b.n; const floor = peak * 1e-4; // -80 dB under the peak
  while (end > keep + 1 && Math.abs(b.L[end - 1]) < floor && Math.abs(b.R[end - 1]) < floor) end--;
  const rang = end === b.n; // still ringing at the buffer's end: a long fade instead of a cut
  end = Math.min(b.n, end + secs(sr, 0.004));
  const L = new Float32Array(end), R = new Float32Array(end), fade = Math.min(end, rang ? Math.min(secs(sr, 0.4), Math.round(end * 0.2)) : secs(sr, 0.004));
  for (let i = 0; i < end; i++) { const g = i >= end - fade ? 0.5 - 0.5 * Math.cos((Math.PI * (end - 1 - i)) / fade) : 1; L[i] = b.L[i] * g; R[i] = b.R[i] * g; }
  return [L, R];
};

// ---- measurement: K-weighted (BS.1770) power over a window, the same yardstick for levels and audibility
export const kWeight = (x: ArrayLike<number>, sr: number) => {
  const out = new Float64Array(x.length);
  { const G = 3.999843853973347, Q = 0.7071752369554196, fc = 1681.974450955533, K = Math.tan((Math.PI * fc) / sr), Vh = Math.pow(10, G / 20), Vb = Math.pow(Vh, 0.4996667741545416);
    const a0 = 1 + K / Q + K * K, b0 = (Vh + (Vb * K) / Q + K * K) / a0, b1 = (2 * (K * K - Vh)) / a0, b2 = (Vh - (Vb * K) / Q + K * K) / a0, a1 = (2 * (K * K - 1)) / a0, a2 = (1 - K / Q + K * K) / a0;
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0; for (let i = 0; i < x.length; i++) { const y = b0 * x[i] + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2; x2 = x1; x1 = x[i]; y2 = y1; y1 = y; out[i] = y; } }
  { const fc = 38.13547087602444, Q = 0.5003270373238773, K = Math.tan((Math.PI * fc) / sr), a0 = 1 + K / Q + K * K, a1 = (2 * (K * K - 1)) / a0, a2 = (1 - K / Q + K * K) / a0;
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0; for (let i = 0; i < out.length; i++) { const xi = out[i], y = xi - 2 * x1 + x2 - a1 * y1 - a2 * y2; x2 = x1; x1 = xi; y2 = y1; y1 = y; out[i] = y; } }
  return out;
};
/** Loudness (LUFS-scaled, ungated) of K-weighted channels over samples [a, b). */
export const winLufs = (kL: Float64Array, kR: Float64Array, a: number, b: number) => {
  let s = 0; const lo = Math.max(0, a), hi = Math.min(kL.length, b), len = Math.max(1, hi - lo);
  for (let i = lo; i < hi; i++) s += kL[i] * kL[i] + kR[i] * kR[i];
  return -0.691 + 10 * Math.log10(Math.max(s / len, 1e-20));
};
/**
 * The window where a sound actually speaks: the 10 ms frames within 10 dB of its loudest frame,
 * grown to the contiguous run around that frame, clamped to 15..500 ms. Returns [a, b) in samples.
 */
export const speakingWindow = (kL: Float64Array, kR: Float64Array, sr: number): [number, number] => {
  const hop = Math.max(1, secs(sr, 0.01)), nf = Math.ceil(kL.length / hop), e = new Float64Array(nf);
  for (let f = 0; f < nf; f++) { let s = 0; for (let i = f * hop; i < Math.min(kL.length, (f + 1) * hop); i++) s += kL[i] * kL[i] + kR[i] * kR[i]; e[f] = s; }
  let mx = 0, at = 0; for (let f = 0; f < nf; f++) if (e[f] > mx) { mx = e[f]; at = f; }
  let a = at, b = at; const th = mx * 0.1;
  while (a > 0 && e[a - 1] >= th) a--;
  while (b < nf - 1 && e[b + 1] >= th) b++;
  let s0 = a * hop, s1 = Math.min(kL.length, (b + 1) * hop);
  const min = secs(sr, 0.015), max = secs(sr, 0.5);
  if (s1 - s0 > max) { const c = at * hop + hop / 2; s0 = Math.max(s0, Math.round(c - max / 2)); s1 = Math.min(s1, s0 + max); }
  if (s1 - s0 < min) s1 = Math.min(kL.length, s0 + min);
  return [s0, s1];
};


/* ------------------------------------------------------------------ rng */

export const rng = (seed: number) => {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
};

/* -------------------------------------------------------- kit helpers */

/**
 * Transient design (a transient shaper): the ratio of a fast envelope (0.2 ms attack, 6 ms release) to
 * a slow one (7 ms, 70 ms) is large only on the attack, so `amt` > 0 sharpens the contact and leaves
 * the body and tail alone. Linked across channels (the image does not shift). Gain capped at +9 dB.
 */
const punch = (b: Bus, amt: number) => {
  const sr = b.sr, ka = (t: number) => 1 - Math.exp(-1 / (t * sr)), fa = ka(0.0002), fr = ka(0.006), sa = ka(0.007), srl = ka(0.07), sm = ka(0.0008);
  let f = 0, s = 0, g = 1;
  for (let i = 0; i < b.n; i++) {
    const x = Math.max(Math.abs(b.L[i]), Math.abs(b.R[i]));
    f += (x > f ? fa : fr) * (x - f); s += (x > s ? sa : srl) * (x - s);
    const want = s > 1e-9 ? clamp(Math.pow(f / s, amt), 1, 2.8) : 1; g += sm * (want - g);
    b.L[i] *= g; b.R[i] *= g;
  }
};


const PENTA = { major: [0, 2, 4, 7, 9], minor: [0, 3, 5, 7, 10] };



const keyHz = (c: Ctx, octave: number, semis = 0) => 440 * Math.pow(2, (c.key!.pc + semis + 12 * (octave + 1) - 69) / 12);



/** Glockenspiel-bar partials: a bright tuned strike that sits above a lo-fi mix. */
const glock = (f: number, tau: number, a: number, t0 = 0): Mode[] => [
  { f, tau, a, t0 }, { f: f * 2.756, tau: tau * 0.42, a: a * 0.32, t0 }, { f: f * 5.404, tau: tau * 0.18, a: a * 0.14, t0 }, { f: f * 8.933, tau: tau * 0.09, a: a * 0.06, t0 },
];


const BRICK: [number, number, number][] = [[1850, 0.02, 1], [2720, 0.013, 0.7], [3990, 0.009, 0.55], [5240, 0.006, 0.4], [7380, 0.004, 0.25]];



const clack = (c: Ctx, b: Bus, at: number, g: number, p: number, face: number) => {
  const { sr, r, P } = c;
  b.add(modal(sr, b.n, [...BRICK.map(([f, tau, a]) => ({ f: f * c.j(1, 0.035) * P * face, tau: tau * c.j(1, 0.2), a: a * c.j(1, 0.25) })), { f: c.j(720, 0.08) * P * face, tau: 0.016, a: 0.45 }]), at, g, p);
  b.add(burst(sr, r, 0.0008, 0.00015, { hp: 4000 }), at, 0.5 * g, p);
};



type Ctx = { sr: number; r: Rng; P: number; o: { lengthS?: number; pitch?: number; dir?: number }; dir: number; key: { pc: number; minor: boolean } | null; bpm: number;
  /** x jittered by +-amt (relative). */ j: (x: number, amt: number) => number };
type Made = { bus: Bus; hit: number };
type Def = { variants: readonly string[]; level: number; duckDb: number; use: string; make: (c: Ctx, v: string) => Made };


/* ---------------------------------------------------------------- kinds */

const tick: Def = {
  variants: ["key", "soft", "ui", "space"], level: -20.5, duckDb: 0,
  use: "typing (one per character: key), a laptop key (soft), an interface tick (ui), the space bar (space)",
  make(c, v) {
    const { sr, r, P } = c, n = secs(sr, 0.22), b = new Bus(sr, n), p0 = (r() - 0.5) * 0.5;
    if (v === "ui") {
      const f = c.j(4300, 0.05) * P;
      b.add(modal(sr, n, [{ f, tau: 0.0017, a: 1 }, { f: f * 2.03, tau: 0.0009, a: 0.3 }, { f: f * 0.51, tau: 0.004, a: 0.25 }]), 0, 0.8, p0);
      b.add(burst(sr, r, 0.002, 0.00028, { hp: 5500 }), 0, 0.45, p0);
      space(b, r, { rt60: 0.18, mix: 0.05, hp: 1500 });
      return { bus: b, hit: 0 };
    }
    const soft = v === "soft", spc = v === "space";
    const f1 = c.j(soft ? 1550 : spc ? 1900 : 3150, 0.07) * P;
    // 1 the key's plastic click (three stiff modes), 2 the contact transient, 3 bottom-out into the plate
    b.add(burst(sr, r, 0.0016, 0.00035, { hp: soft ? 1200 : 2800 }), 0, soft ? 0.3 : 0.55, p0);
    b.add(modal(sr, n, [{ f: f1, tau: soft ? 0.0024 : 0.0031, a: 1 }, { f: f1 * c.j(1.63, 0.03), tau: 0.002, a: 0.5 }, { f: f1 * c.j(2.41, 0.03), tau: 0.0014, a: 0.3 }]), 0, soft ? 0.45 : 0.65, p0, 0.12);
    b.add(modal(sr, n, [{ f: c.j(spc ? 145 : soft ? 205 : 265, 0.1) * P, tau: spc ? 0.02 : 0.009, a: 1, t0: c.j(0.0028, 0.3), att: 0.0004 }, { f: c.j(spc ? 520 : 780, 0.1) * P, tau: 0.004, a: 0.35, t0: 0.003 }]), 0, spc ? 0.9 : 0.55, p0);
    if (spc) b.add(modal(sr, n, [{ f: c.j(2500, 0.1) * P, tau: 0.004, a: 1 }, { f: c.j(4100, 0.1) * P, tau: 0.002, a: 0.5 }]), secs(sr, c.j(0.0065, 0.25)), 0.28, p0 + 0.15); // stabiliser wire
    if (!soft) { // the upstroke, a quieter higher click as the key returns
      const up = secs(sr, c.j(spc ? 0.12 : 0.085, 0.25));
      b.add(modal(sr, n, [{ f: f1 * 1.18, tau: 0.0017, a: 1 }, { f: f1 * 1.9, tau: 0.001, a: 0.4 }]), up, 0.17, p0);
      b.add(burst(sr, r, 0.001, 0.00025, { hp: 4000 }), up, 0.1, p0);
    }
    if (soft) for (const ch of [b.L, b.R]) filt(ch, sr, { lp: 6000 });
    punch(b, soft ? 0.25 : 0.4);
    space(b, r, { rt60: 0.22, mix: 0.06, hp: 600 });
    return { bus: b, hit: 0 };
  },
};


const press: Def = {
  variants: ["thock", "soft", "confirm"], level: -13, duckDb: 2,
  use: "a button press, the Generate thock (thock), a gentle toggle (soft), a press that succeeds, tuned to the key (confirm)",
  make(c, v) {
    const { sr, r, P } = c, n = secs(sr, v === "confirm" ? 2.8 : 1.2), b = new Bus(sr, n), soft = v === "soft";
    // body: a pitch-dropping sine, the "th" of thock
    const lo = c.j(soft ? 70 : 84, 0.05) * P, drop = c.j(soft ? 105 : 150, 0.1) * P, tau = c.j(soft ? 0.065 : 0.052, 0.1);
    const body = chirp(sr, secs(sr, 0.5), (t) => lo + drop * Math.exp(-t / 0.017), ad(0.0006, tau));
    b.add(body.map((x) => Math.tanh(x * 1.5) / Math.tanh(1.5)), 0, 1, 0);
    // transient
    b.add(burst(sr, r, 0.004, soft ? 0.001 : 0.0006, { lp: soft ? 2500 : 7000, hp: 500 }), 0, soft ? 0.3 : 0.5, 0);
    if (!soft) {
      // the plastic cap: three modes, a hair to the side
      b.add(modal(sr, n, [{ f: c.j(1060, 0.05) * P, tau: 0.007, a: 1 }, { f: c.j(1790, 0.05) * P, tau: 0.005, a: 0.6 }, { f: c.j(2870, 0.05) * P, tau: 0.0035, a: 0.4 }]), 0, 0.42, 0.08, 0.3);
      const up = secs(sr, c.j(0.14, 0.2)); // release: the button coming back up
      b.add(modal(sr, n, [{ f: c.j(1420, 0.05) * P, tau: 0.003, a: 1 }, { f: c.j(2330, 0.05) * P, tau: 0.002, a: 0.5 }]), up, 0.13, 0.05);
      b.add(chirp(sr, secs(sr, 0.1), () => lo * 1.6, ad(0.0005, 0.012)), up, 0.12, 0);
    }
    if (v === "confirm") { // a glassy tuned answer 12 ms after the press
      const f = keyHz(c, 6);
      b.add(modal(sr, n, glock(f, 0.35, 1, 0.012)), 0, 0.18, -0.25);
      b.add(modal(sr, n, glock(f * 1.5, 0.28, 1, 0.07)), 0, 0.12, 0.3);
    }
    punch(b, soft ? 0.3 : 0.5);
    space(b, r, { rt60: v === "confirm" ? 0.9 : 0.4, mix: v === "confirm" ? 0.16 : 0.1, hp: 220 });
    return { bus: b, hit: 0 };
  },
};


const pop: Def = {
  variants: ["pop", "cork", "tiny"], level: -16, duckDb: 1,
  use: "something appears (pop), a cap coming off / a card landing (cork), a small dot or badge appearing (tiny)",
  make(c, v) {
    const { sr, r, P } = c, n = secs(sr, 0.5), b = new Bus(sr, n), p0 = (r() - 0.5) * 0.3;
    const [f0, rise, tau, nz] = v === "cork" ? [260, 0.9, 0.032, 0.7] : v === "tiny" ? [920, 1.1, 0.012, 0.3] : [420, 1.6, 0.022, 0.45];
    const f = c.j(f0, 0.1) * P, tt = c.j(tau, 0.15);
    b.add(chirp(sr, n, (t) => f * (1 + rise * (1 - Math.exp(-t / 0.005))), ad(0.0004, tt)), 0, 1, p0);
    b.add(burst(sr, r, 0.005, v === "cork" ? 0.0014 : 0.0008, { bp: v === "tiny" ? 3200 : v === "cork" ? 900 : 1400, q: 1.4 }), 0, nz * 2.2, p0);
    if (v !== "tiny") b.add(modal(sr, n, [{ f: c.j(v === "cork" ? 110 : 140, 0.1) * P, tau: 0.01, a: 1, att: 0.0005 }]), 0, 0.3, 0);
    if (v === "cork") b.add(shape(filt(pink(r, secs(sr, 0.12)), sr, { hp: 1800 }), sr, ad(0.004, 0.025)), secs(sr, 0.004), 0.25, p0); // the rush of air
    punch(b, 0.35);
    space(b, r, { rt60: 0.35, mix: 0.1 });
    return { bus: b, hit: 0 };
  },
};


const swish: Def = {
  variants: ["in", "out", "soft"], level: -17, duckDb: 1,
  use: "a UI panel or card sliding (in = rising, out = falling), a subtle nudge (soft). Short, never sharp",
  make(c, v) {
    const { sr, r, P } = c, len = c.o.lengthS ?? c.j(v === "soft" ? 0.28 : 0.2, 0.1), N = secs(sr, len), b = new Bus(sr, secs(sr, len + 0.5));
    const [f1, f2] = v === "out" ? [3400, 1300] : v === "soft" ? [900, 1900] : [1300, 3400], pk = 0.35;
    const f = (t: number) => f1 * Math.pow(f2 / f1, smooth(t / len)) * P;
    const env = (t: number) => { const u = t / len; return u < pk ? 0.5 - 0.5 * Math.cos((Math.PI * u) / pk) : Math.exp(-(u - pk) * 4.5) * (1 - smooth((u - 0.85) / 0.15)); };
    const pan = (i: number) => c.dir * (-0.35 + (0.7 * i) / N);
    for (const side of [0, 1]) { const s = pink(r, N); sweep(s, sr, f, v === "soft" ? 0.9 : 1.3, "bp"); sweep(s, sr, f, 0.8, "bp"); shape(s, sr, env); b.add(s, 0, 1.4, (i) => pan(i) + (side ? 0.2 : -0.2)); }
    const t = white(r, N); sweep(t, sr, f, 6, "bp"); shape(t, sr, env); b.add(t, 0, v === "soft" ? 0.1 : 0.2, pan);
    space(b, r, { rt60: 0.35, mix: 0.08 });
    return { bus: b, hit: secs(sr, len * pk) };
  },
};


const brick: Def = {
  variants: ["clack", "snap", "tumble"], level: -15, duckDb: 1.5,
  use: "toy bricks: two bricks tapping (clack), a brick pressed onto studs (snap), a brick dropped onto a pile (tumble)",
  make(c, v) {
    const { sr, r, P } = c, n = secs(sr, 1.2), b = new Bus(sr, n), p0 = (r() - 0.5) * 0.5;
    if (v === "snap") {
      clack(c, b, 0, 0.45, p0, 1.08);
      const at = secs(sr, c.j(0.024, 0.2)); clack(c, b, at, 1, p0, 0.94);
      b.add(modal(sr, n, [{ f: c.j(380, 0.08) * P, tau: 0.012, a: 1, att: 0.0003 }]), at, 0.5, p0);
      punch(b, 0.35);
      space(b, r, { rt60: 0.35, mix: 0.08 });
      return { bus: b, hit: at };
    }
    if (v === "tumble") {
      let t = 0, gap = c.j(0.11, 0.2), g = 1; const k = 3 + Math.floor(r() * 3);
      for (let q = 0; q < k; q++) { clack(c, b, secs(sr, t), g, clamp(p0 + (r() - 0.5) * 0.4, -1, 1), 0.9 + 0.2 * r()); t += gap; gap *= c.j(0.62, 0.1); g *= c.j(0.6, 0.15); }
    } else clack(c, b, 0, 1, p0, 1);
    punch(b, 0.35);
    space(b, r, { rt60: 0.35, mix: 0.08 });
    return { bus: b, hit: 0 };
  },
};


const chime: Def = {
  variants: ["sparkle", "bell", "glint"], level: -17, duckDb: 1.5,
  use: "magic / success, tuned to the film's key: a rising pentatonic sparkle (sparkle), one bell (bell), a tiny glint on a highlight (glint)",
  make(c, v) {
    const { sr, r } = c, n = secs(sr, v === "bell" ? 7 : v === "glint" ? 2.5 : 5.5), b = new Bus(sr, n), scale = PENTA[c.key!.minor ? "minor" : "major"];
    if (v === "bell") {
      b.add(modal(sr, n, glock(keyHz(c, 5) * c.P, 1.4, 1)), 0, 1, -0.1);
      b.add(modal(sr, n, glock(keyHz(c, 6, 7) * c.P, 0.9, 1, 0.004)), 0, 0.3, 0.3);
      b.add(burst(sr, r, 0.003, 0.0005, { hp: 5000 }), 0, 0.2, 0);
      space(b, r, { rt60: 1.6, mix: 0.25, hp: 400 });
      return { bus: b, hit: 0 };
    }
    const count = v === "glint" ? 2 : 4 + Math.floor(r() * 3), oct = v === "glint" ? 7 : 6, start = Math.floor(r() * 3);
    let t = 0;
    for (let k = 0; k < count; k++) {
      const d = start + k, f = keyHz(c, oct + Math.floor(d / 5), scale[d % 5]) * c.P, g = 0.6 + (0.4 * k) / count;
      const p = c.dir * (-0.55 + (1.1 * k) / Math.max(1, count - 1)) * (k % 2 ? 1 : 0.8);
      b.add(modal(sr, n, glock(f, v === "glint" ? 0.14 : c.j(0.5, 0.15), 1)), secs(sr, t), g, p);
      t += c.j(v === "glint" ? 0.04 : 0.055, 0.15);
    }
    if (v === "sparkle") { const s = [white(r, secs(sr, 1)), white(r, secs(sr, 1))]; for (const x of s) { filt(x, sr, { hp: 7500 }); shape(x, sr, ad(0.06, 0.3)); } b.add2(s[0], s[1], 0, 0.035); }
    space(b, r, { rt60: v === "glint" ? 0.8 : 1.8, mix: v === "glint" ? 0.15 : 0.3, hp: 400, predelay: 0.015 });
    return { bus: b, hit: 0 };
  },
};


export type SfxKind = 'tick' | 'press' | 'pop' | 'swish' | 'brick' | 'chime';
const SFX: Record<SfxKind, Def> = { tick, press, pop, swish, brick, chime };
export const sfxVariants = (k: SfxKind) => SFX[k].variants;
export const sfxInfo = (k: SfxKind) => ({ variants: SFX[k].variants, levelLufs: SFX[k].level, use: SFX[k].use });

export type SfxOpts = {
	seed?: number;
	variant?: string;
	pitch?: number;
	lengthS?: number;
	dir?: 1 | -1;
	key?: string;
	gainDb?: number;
};

const PC: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
/** pitch class of a name ("C", "Eb", "F#") — from the same repo's theory.ts */
const pcOf = (name: string): number => {
	const m = /^([A-G])(bb|b|#|x)?$/.exec(name);
	if (!m) throw new Error(`bad pitch class "${name}"`);
	const shift = m[2] === 'b' ? -1 : m[2] === '#' ? 1 : m[2] === 'bb' ? -2 : m[2] === 'x' ? 2 : 0;
	return (PC[m[1]] + shift + 12) % 12;
};

const parseKey = (key: string) => {
	const m = /^([A-G](?:#|b)?)(m|min|minor)?$/.exec(key.trim());
	if (!m) throw new Error(`sfx: bad key "${key}"`);
	return { pc: pcOf(m[1]), minor: !!m[2] };
};

/**
 * Render one sound. Pure in (kind, variant, seed, sr) — the same seed always produces the same
 * samples — and levelled the way their kit levels it: target loudness over the sound's own
 * speaking window, +-1 dB per seed, peak capped at -1 dBFS.
 */
export const renderSfx = (kind: SfxKind, o: SfxOpts = {}, sr = 48000) => {
	const d = SFX[kind];
	const variant = o.variant ?? d.variants[0];
	if (!d.variants.includes(variant)) throw new Error(`sfx: ${kind} has no variant "${variant}"`);
	const seed = o.seed ?? 1;
	const r = rng((seed ^ 0x5f3759df) >>> 0);
	const wobble = 1 + (r() * 2 - 1) * 0.03;
	const c: Ctx = {
		sr,
		r,
		P: Math.pow(2, (o.pitch ?? 0) / 12) * wobble,
		o: { lengthS: o.lengthS, pitch: o.pitch },
		dir: o.dir ?? 1,
		key: o.key === undefined ? null : parseKey(o.key),
		bpm: NaN,
		j: (x, amt) => x * (1 + (r() * 2 - 1) * amt)
	};
	if (kind === 'chime' && !c.key) throw new Error('sfx: chime needs a key');
	const made = d.make(c, variant);
	let [L, R] = finish(made.bus, made.hit);
	const kL = kWeight(L, sr);
	const kR = kWeight(R, sr);
	const win = speakingWindow(kL, kR, sr);
	const now = winLufs(kL, kR, win[0], win[1]);
	let g = d.level + (r() * 2 - 1) + (o.gainDb ?? 0) - now;
	let peak = 0;
	for (let i = 0; i < L.length; i++) peak = Math.max(peak, Math.abs(L[i]), Math.abs(R[i]));
	g = Math.min(g, -1 - 20 * Math.log10(Math.max(peak, 1e-9)));
	const G = db(g);
	for (let i = 0; i < L.length; i++) {
		L[i] *= G;
		R[i] *= G;
	}
	return { L, R, sr, hit: Math.min(made.hit, L.length - 1), lufs: now + g };
};
