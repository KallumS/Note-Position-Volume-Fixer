/*
 * Note Position & Volume Fixer - the engine.
 *
 * Reads a MIDI file and a render of it (WAV or AIFF), finds where each note
 * is actually heard and how loud it is, and writes a corrected MIDI file:
 * notes moved so their sound lands where they were written, and velocities
 * (or CC11) changed where a note is louder or quieter than its neighbours
 * would predict.
 *
 * No browser, no DAW: the same file runs in the page and under Node, which
 * is how the tests drive it (tests/run_tests.js).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.NPVF = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const VERSION = '1.0.0';

  // ------------------------------------------------------------------ bytes

  function toBytes(input) {
    if (input instanceof Uint8Array) return input;
    if (input instanceof ArrayBuffer) return new Uint8Array(input);
    if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    throw new Error('Expected bytes.');
  }
  const str4 = (b, p) => String.fromCharCode(b[p], b[p + 1], b[p + 2], b[p + 3]);
  const u16 = (b, p) => (b[p] << 8) | b[p + 1];
  const u32 = (b, p) => ((b[p] << 24) >>> 0) + ((b[p + 1] << 16) | (b[p + 2] << 8) | b[p + 3]);
  const u16le = (b, p) => b[p] | (b[p + 1] << 8);
  const u32le = (b, p) => (b[p] | (b[p + 1] << 8) | (b[p + 2] << 16)) + ((b[p + 3] << 24) >>> 0);

  // ------------------------------------------------------------------- MIDI

  function readVLQ(b, pos, end) {
    let v = 0, c, n = 0;
    do {
      if (pos.i >= end || n++ > 4) throw new Error('The MIDI file is damaged (a length runs past the end).');
      c = b[pos.i++];
      v = (v * 128) + (c & 0x7f);
    } while (c & 0x80);
    return v;
  }

  /** Parse a Standard MIDI File (format 0 or 1). Every event keeps a unique `order`. */
  function parseMidi(input) {
    const b = toBytes(input);
    if (b.length < 14 || str4(b, 0) !== 'MThd') throw new Error("This isn't a MIDI file.");
    const hlen = u32(b, 4);
    const format = u16(b, 8), division = u16(b, 12);
    if (division & 0x8000) throw new Error('This MIDI file is timed in SMPTE frames. Export it in bars and beats instead.');
    if (division === 0) throw new Error('The MIDI file is damaged (zero ticks per beat).');
    let p = 8 + hlen, order = 0;
    const tracks = [];
    while (p + 8 <= b.length) {
      const id = str4(b, p), len = u32(b, p + 4);
      p += 8;
      const end = Math.min(b.length, p + len);
      if (id === 'MTrk') {
        const events = [];
        const pos = { i: p };
        let tick = 0, running = 0;
        while (pos.i < end) {
          tick += readVLQ(b, pos, end);
          const st = b[pos.i];
          if (st === 0xff) {
            pos.i++;
            const type = b[pos.i++];
            const l = readVLQ(b, pos, end);
            const data = b.slice(pos.i, pos.i + l);
            pos.i += l;
            events.push({ tick, kind: 'meta', type, data, order: order++ });
            if (type === 0x2f) break;
          } else if (st === 0xf0 || st === 0xf7) {
            pos.i++;
            const l = readVLQ(b, pos, end);
            const data = b.slice(pos.i, pos.i + l);
            pos.i += l;
            events.push({ tick, kind: 'sysex', status: st, data, order: order++ });
            running = 0;
          } else {
            if (st & 0x80) { running = st; pos.i++; }
            else if (!running) throw new Error('The MIDI file is damaged (data with no status byte).');
            const hi = running & 0xf0;
            const two = !(hi === 0xc0 || hi === 0xd0);
            const d1 = b[pos.i++] & 0x7f;
            const d2 = two ? b[pos.i++] & 0x7f : 0;
            events.push({ tick, kind: 'ch', status: running, d1, d2, order: order++ });
          }
        }
        const last = events[events.length - 1];
        if (!last || !(last.kind === 'meta' && last.type === 0x2f)) {
          events.push({ tick, kind: 'meta', type: 0x2f, data: new Uint8Array(0), order: order++ });
        }
        tracks.push({ events });
      }
      p = end;
    }
    if (!tracks.length) throw new Error('The MIDI file has no tracks.');
    return { format, division, tracks, nextOrder: order };
  }

  function writeVLQ(out, v) {
    v = Math.max(0, Math.round(v));
    const stack = [v & 0x7f];
    v = Math.floor(v / 128);
    while (v > 0) { stack.push((v & 0x7f) | 0x80); v = Math.floor(v / 128); }
    for (let i = stack.length - 1; i >= 0; i--) out.push(stack[i]);
  }

  const isNoteOn = e => e.kind === 'ch' && (e.status & 0xf0) === 0x90 && e.d2 > 0;
  const isNoteOff = e => e.kind === 'ch' && ((e.status & 0xf0) === 0x80 || ((e.status & 0xf0) === 0x90 && e.d2 === 0));
  const isEOT = e => e.kind === 'meta' && e.type === 0x2f;

  /** Same-tick order: meta and sysex, then note-offs, then everything else in its original order. */
  function eventClass(e) {
    if (e.kind === 'meta' || e.kind === 'sysex') return 0;
    if (isNoteOff(e)) return 1;
    return 2;
  }

  function sortTrack(events) {
    const body = events.filter(e => !isEOT(e));
    body.sort((a, b) => (a.tick - b.tick) || (eventClass(a) - eventClass(b)) || (a.order - b.order));
    const lastTick = body.length ? body[body.length - 1].tick : 0;
    const eot = events.find(isEOT);
    const eotTick = Math.max(lastTick, eot ? eot.tick : 0);
    body.push({ tick: eotTick, kind: 'meta', type: 0x2f, data: new Uint8Array(0), order: eot ? eot.order : 1e12 });
    return body;
  }

  function writeMidi(midi) {
    const out = [];
    const pushStr = s => { for (let i = 0; i < 4; i++) out.push(s.charCodeAt(i)); };
    const push32 = v => out.push((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255);
    pushStr('MThd'); push32(6);
    const format = midi.tracks.length > 1 ? 1 : midi.format;
    out.push(0, format, (midi.tracks.length >> 8) & 255, midi.tracks.length & 255);
    out.push((midi.division >> 8) & 255, midi.division & 255);
    for (const t of midi.tracks) {
      const evs = sortTrack(t.events.map(e => Object.assign({}, e, { tick: Math.max(0, Math.round(e.tick)) })));
      const body = [];
      let prev = 0;
      for (const e of evs) {
        writeVLQ(body, e.tick - prev);
        prev = e.tick;
        if (e.kind === 'meta') {
          body.push(0xff, e.type);
          writeVLQ(body, e.data.length);
          for (const x of e.data) body.push(x);
        } else if (e.kind === 'sysex') {
          body.push(e.status);
          writeVLQ(body, e.data.length);
          for (const x of e.data) body.push(x);
        } else {
          const hi = e.status & 0xf0;
          body.push(e.status, e.d1 & 0x7f);
          if (!(hi === 0xc0 || hi === 0xd0)) body.push(e.d2 & 0x7f);
        }
      }
      pushStr('MTrk'); push32(body.length);
      for (const x of body) out.push(x);
    }
    return new Uint8Array(out);
  }

  /** Pair note-ons with note-offs (first on, first off). Notes keep references to their two events. */
  function collectNotes(midi) {
    const notes = [];
    midi.tracks.forEach((t, ti) => {
      const open = new Map();
      let lastTick = 0;
      for (const e of t.events) {
        lastTick = Math.max(lastTick, e.tick);
        if (e.kind !== 'ch') continue;
        const ch = e.status & 0x0f;
        const key = ch * 128 + e.d1;
        if (isNoteOn(e)) {
          if (!open.has(key)) open.set(key, []);
          open.get(key).push(e);
        } else if (isNoteOff(e)) {
          const q = open.get(key);
          if (q && q.length) {
            const on = q.shift();
            notes.push({ track: ti, ch, pitch: e.d1, vel: on.d2, startTick: on.tick, endTick: e.tick, on, off: e });
          }
        }
      }
      for (const q of open.values()) {
        for (const on of q) {
          notes.push({ track: ti, ch: on.status & 0x0f, pitch: on.d1, vel: on.d2, startTick: on.tick, endTick: Math.max(lastTick, on.tick + 1), on, off: null });
        }
      }
    });
    notes.sort((a, b) => (a.startTick - b.startTick) || (a.pitch - b.pitch) || (a.on.order - b.on.order));
    notes.forEach((n, i) => { n.index = i; });
    return notes;
  }

  /** Seconds for ticks. `bpm`, if given, replaces the file's tempo (a DAW may play it at its own). */
  function tempoMap(midi, bpm) {
    const ev = [];
    midi.tracks.forEach(t => t.events.forEach(e => {
      if (e.kind === 'meta' && e.type === 0x51 && e.data.length === 3) {
        ev.push({ tick: e.tick, uspq: (e.data[0] << 16) | (e.data[1] << 8) | e.data[2] });
      }
    }));
    ev.sort((a, b) => a.tick - b.tick);
    const ppq = midi.division;
    const segs = [{ tick: 0, sec: 0, uspq: 500000 }];
    if (bpm > 0) { ev.length = 0; segs[0].uspq = 60e6 / bpm; }
    for (const e of ev) {
      if (e.uspq <= 0) continue;
      const last = segs[segs.length - 1];
      if (e.tick === last.tick) { last.uspq = e.uspq; continue; }
      segs.push({ tick: e.tick, sec: last.sec + (e.tick - last.tick) * last.uspq / 1e6 / ppq, uspq: e.uspq });
    }
    function segForTick(tick) { let s = segs[0]; for (const g of segs) { if (g.tick <= tick) s = g; else break; } return s; }
    function segForSec(sec) { let s = segs[0]; for (const g of segs) { if (g.sec <= sec) s = g; else break; } return s; }
    return {
      segs,
      hasTempo: ev.length > 0 || bpm > 0,
      toSec(tick) { const s = segForTick(tick); return s.sec + (tick - s.tick) * s.uspq / 1e6 / ppq; },
      toTick(sec) { const s = segForSec(sec); return s.tick + (sec - s.sec) * 1e6 * ppq / s.uspq; },
      bpmAtStart: 60e6 / segs[0].uspq,
    };
  }

  function timeSignature(midi) {
    let num = 4, den = 4, best = Infinity;
    midi.tracks.forEach(t => t.events.forEach(e => {
      if (e.kind === 'meta' && e.type === 0x58 && e.data.length >= 2 && e.tick < best) {
        best = e.tick; num = e.data[0] || 4; den = Math.pow(2, e.data[1]);
      }
    }));
    return { num, den, barTicks: Math.round(num * midi.division * 4 / den) };
  }

  /** Tracks that hold notes, with their names, for choosing one. */
  function noteTracks(midi) {
    const out = [];
    midi.tracks.forEach((t, i) => {
      const count = t.events.filter(isNoteOn).length;
      if (!count) return;
      const nm = t.events.find(e => e.kind === 'meta' && e.type === 0x03);
      let name = '';
      if (nm) { try { name = new TextDecoder().decode(nm.data); } catch (e) { name = String.fromCharCode.apply(null, nm.data); } }
      out.push({ index: i, name: name.trim(), notes: count });
    });
    return out;
  }

  const NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
  /** Middle C (60) is C3, as Ableton Live and Cubase name it. */
  function noteName(p, middleCOctave) {
    const o = middleCOctave === undefined ? 3 : middleCOctave;
    return NAMES[p % 12] + (Math.floor(p / 12) - (5 - o));
  }

  function position(tick, midi, ts) {
    const ppq = midi.division;
    const beatTicks = ppq * 4 / ts.den;
    const bar = Math.floor(tick / ts.barTicks);
    const rem = tick - bar * ts.barTicks;
    const beat = Math.floor(rem / beatTicks);
    const sixteenth = Math.floor((rem - beat * beatTicks) / (ppq / 4));
    return (bar + 1) + '.' + (beat + 1) + '.' + (sixteenth + 1);
  }

  // ------------------------------------------------------------------ audio

  function readSample(b, p, bits, fmt, little) {
    if (fmt === 'float') {
      const dv = new DataView(b.buffer, b.byteOffset + p, bits / 8);
      return bits === 32 ? dv.getFloat32(0, little) : dv.getFloat64(0, little);
    }
    if (bits === 8) return little ? (b[p] - 128) / 128 : ((b[p] << 24) >> 24) / 128; // WAV 8-bit is unsigned, AIFF signed
    if (bits === 16) {
      const v = little ? (b[p] | (b[p + 1] << 8)) : ((b[p] << 8) | b[p + 1]);
      return ((v << 16) >> 16) / 32768;
    }
    if (bits === 24) {
      const v = little ? (b[p] | (b[p + 1] << 8) | (b[p + 2] << 16)) : ((b[p] << 16) | (b[p + 1] << 8) | b[p + 2]);
      return ((v << 8) >> 8) / 8388608;
    }
    if (bits === 32) {
      const v = little ? (b[p] | (b[p + 1] << 8) | (b[p + 2] << 16) | (b[p + 3] << 24)) : ((b[p] << 24) | (b[p + 1] << 16) | (b[p + 2] << 8) | b[p + 3]);
      return v / 2147483648;
    }
    throw new Error('Unsupported bit depth: ' + bits + '.');
  }

  function mixToMono(b, offset, frames, channels, bits, fmt, little) {
    const bytes = bits / 8, stride = bytes * channels;
    const avail = Math.floor((b.length - offset) / stride);
    const n = Math.max(0, Math.min(frames, avail));
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let s = 0;
      const base = offset + i * stride;
      for (let c = 0; c < channels; c++) s += readSample(b, base + c * bytes, bits, fmt, little);
      out[i] = s / channels;
    }
    return out;
  }

  function decodeWav(b) {
    let p = 12, fmt = null, data = null;
    while (p + 8 <= b.length) {
      const id = str4(b, p);
      let len = u32le(b, p + 4);
      const body = p + 8;
      if (id === 'fmt ') {
        let tag = u16le(b, body);
        const channels = u16le(b, body + 2), sampleRate = u32le(b, body + 4), bits = u16le(b, body + 14);
        if (tag === 0xfffe && len >= 26) tag = u16le(b, body + 24);
        fmt = { tag, channels, sampleRate, bits };
      } else if (id === 'data') {
        if (len === 0xffffffff || body + len > b.length) len = b.length - body;
        data = { offset: body, len };
      }
      p = body + len + (len & 1);
    }
    if (!fmt || !data) throw new Error('The WAV file has no audio in it.');
    if (fmt.tag !== 1 && fmt.tag !== 3) throw new Error('This WAV is compressed. Render a plain PCM or 32-bit float WAV.');
    const kind = fmt.tag === 3 ? 'float' : 'int';
    const frames = Math.floor(data.len / (fmt.channels * fmt.bits / 8));
    return { sampleRate: fmt.sampleRate, channels: fmt.channels, data: mixToMono(b, data.offset, frames, fmt.channels, fmt.bits, kind, true) };
  }

  function extended80(b, p) {
    const exp = ((b[p] & 0x7f) << 8) | b[p + 1];
    const hi = u32(b, p + 2), lo = u32(b, p + 6);
    if (exp === 0 && hi === 0 && lo === 0) return 0;
    return (hi * 4294967296 + lo) * Math.pow(2, exp - 16383 - 63);
  }

  function decodeAiff(b) {
    const aifc = str4(b, 8) === 'AIFC';
    let p = 12, comm = null, ssnd = null;
    while (p + 8 <= b.length) {
      const id = str4(b, p);
      let len = u32(b, p + 4);
      const body = p + 8;
      if (body + len > b.length) len = b.length - body;
      if (id === 'COMM') {
        comm = { channels: u16(b, body), frames: u32(b, body + 2), bits: u16(b, body + 6), sampleRate: extended80(b, body + 8), comp: aifc ? str4(b, body + 18) : 'NONE' };
      } else if (id === 'SSND') {
        ssnd = { offset: body + 8 + u32(b, body) };
      }
      p = body + len + (len & 1);
    }
    if (!comm || !ssnd) throw new Error('The AIFF file has no audio in it.');
    let kind = 'int', little = false, bits = comm.bits;
    const c = comm.comp;
    if (c === 'sowt') little = true;
    else if (c === 'fl32' || c === 'FL32') { kind = 'float'; bits = 32; }
    else if (c === 'fl64' || c === 'FL64') { kind = 'float'; bits = 64; }
    else if (c !== 'NONE' && c !== 'twos') throw new Error('This AIFF is compressed (' + c + '). Render an uncompressed AIFF or WAV.');
    bits = Math.ceil(bits / 8) * 8;
    return { sampleRate: comm.sampleRate, channels: comm.channels, data: mixToMono(b, ssnd.offset, comm.frames, comm.channels, bits, kind, little) };
  }

  /** WAV or AIFF to mono. Anything else is left to the browser (see the page). */
  function decodeAudio(input) {
    const b = toBytes(input);
    if (b.length >= 12 && str4(b, 0) === 'RIFF' && str4(b, 8) === 'WAVE') return decodeWav(b);
    if (b.length >= 12 && str4(b, 0) === 'FORM' && (str4(b, 8) === 'AIFF' || str4(b, 8) === 'AIFC')) return decodeAiff(b);
    throw new Error('Not a WAV or AIFF file.');
  }

  // -------------------------------------------------------------------- DSP

  function biquadRun(x, c, out) {
    const y = out || new Float32Array(x.length);
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    const { b0, b1, b2, a1, a2 } = c;
    for (let n = 0; n < x.length; n++) {
      const xn = x[n];
      const yn = b0 * xn + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
      x2 = x1; x1 = xn; y2 = y1; y1 = yn;
      y[n] = yn;
    }
    return y;
  }

  function norm(b0, b1, b2, a0, a1, a2) {
    return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 };
  }

  /** ITU-R BS.1770 K-weighting, the curve loudness meters use, at any sample rate. */
  function kWeight(x, fs) {
    let w0 = 2 * Math.PI * 1681.974450955533 / fs;
    const A = Math.pow(10, 3.999843853973347 / 40);
    let alpha = Math.sin(w0) / (2 * 0.7071752369554196);
    let cs = Math.cos(w0), sa = 2 * Math.sqrt(A) * alpha;
    const shelf = norm(
      A * ((A + 1) + (A - 1) * cs + sa), -2 * A * ((A - 1) + (A + 1) * cs), A * ((A + 1) + (A - 1) * cs - sa),
      (A + 1) - (A - 1) * cs + sa, 2 * ((A - 1) - (A + 1) * cs), (A + 1) - (A - 1) * cs - sa);
    w0 = 2 * Math.PI * 38.13547087602444 / fs;
    alpha = Math.sin(w0) / (2 * 0.5003270373238773);
    cs = Math.cos(w0);
    const hp = norm((1 + cs) / 2, -(1 + cs), (1 + cs) / 2, 1 + alpha, -2 * cs, 1 - alpha);
    const y = biquadRun(x, shelf);
    return biquadRun(y, hp, y);
  }

  function bandpass(fc, q, fs) {
    const w0 = 2 * Math.PI * fc / fs, alpha = Math.sin(w0) / (2 * q), cs = Math.cos(w0);
    return norm(alpha, 0, -alpha, 1 + alpha, -2 * cs, 1 - alpha);
  }

  /** Forward then backward, so the filter adds no delay of its own. */
  function zeroPhase(x, c) {
    const y = biquadRun(x, c);
    y.reverse();
    biquadRun(y, c, y);
    return y.reverse();
  }

  /**
   * Mean power in a centred window every `hop` seconds over [s0, s1) samples.
   * `squared` says the input is already power. Returns { lin, db, t0, hop }.
   */
  function envelope(sig, fs, hop, win, s0, s1, squared) {
    s0 = Math.max(0, s0 || 0);
    s1 = Math.min(sig.length, s1 === undefined ? sig.length : s1);
    const n = Math.max(0, Math.floor((s1 - s0) / (hop * fs)));
    const half = Math.max(1, Math.round(win * fs / 2));
    const lin = new Float32Array(n), db = new Float32Array(n);
    const sq = squared ? (i => sig[i]) : (i => sig[i] * sig[i]);
    let lo = Math.max(0, s0 - half), hi = lo, sum = 0;
    for (let k = 0; k < n; k++) {
      const c = s0 + Math.round(k * hop * fs);
      const a = Math.max(0, c - half), b = Math.min(sig.length, c + half);
      while (hi < b) sum += sq(hi++);
      while (lo < a) sum -= sq(lo++);
      const v = Math.max(0, sum) / Math.max(1, b - a);
      lin[k] = v;
      db[k] = 10 * Math.log10(v + 1e-12);
    }
    return { lin, db, t0: s0 / fs, hop };
  }

  // ------------------------------------------------------------ statistics

  function median(a) {
    if (!a.length) return NaN;
    const s = Float64Array.from(a).sort();
    const m = s.length >> 1;
    return s.length & 1 ? s[m] : (s[m - 1] + s[m]) / 2;
  }
  function quantile(a, q) {
    if (!a.length) return NaN;
    const s = Float64Array.from(a).sort();
    const i = Math.min(s.length - 1, Math.max(0, (s.length - 1) * q));
    const lo = Math.floor(i), f = i - lo;
    return lo + 1 < s.length ? s[lo] * (1 - f) + s[lo + 1] * f : s[lo];
  }
  function stdev(a) {
    if (a.length < 2) return 0;
    const m = a.reduce((x, y) => x + y, 0) / a.length;
    return Math.sqrt(a.reduce((x, y) => x + (y - m) * (y - m), 0) / (a.length - 1));
  }

  function solve(M, v) {
    const n = v.length;
    const A = M.map((row, i) => row.slice().concat([v[i]]));
    for (let c = 0; c < n; c++) {
      let piv = c;
      for (let r = c + 1; r < n; r++) if (Math.abs(A[r][c]) > Math.abs(A[piv][c])) piv = r;
      [A[c], A[piv]] = [A[piv], A[c]];
      const d = A[c][c];
      if (Math.abs(d) < 1e-12) return null;
      for (let r = 0; r < n; r++) {
        if (r === c) continue;
        const f = A[r][c] / d;
        for (let k = c; k <= n; k++) A[r][k] -= f * A[c][k];
      }
    }
    return A.map((row, i) => row[n] / row[i]);
  }

  /** Least squares that a few loud or quiet notes cannot drag (Huber weights). */
  function robustFit(X, y) {
    const n = y.length, p = X[0].length;
    let w = new Array(n).fill(1), beta = null, scale = 1;
    for (let it = 0; it < 30; it++) {
      const M = Array.from({ length: p }, () => new Array(p).fill(0));
      const v = new Array(p).fill(0);
      for (let i = 0; i < n; i++) {
        for (let a = 0; a < p; a++) {
          v[a] += w[i] * X[i][a] * y[i];
          for (let b = 0; b < p; b++) M[a][b] += w[i] * X[i][a] * X[i][b];
        }
      }
      for (let a = 1; a < p; a++) M[a][a] += 1e-6;
      const nb = solve(M, v);
      if (!nb) break;
      beta = nb;
      const r = y.map((yi, i) => yi - X[i].reduce((s, x, a) => s + x * beta[a], 0));
      scale = Math.max(0.3, 1.4826 * median(r.map(Math.abs)));
      const k = 1.345 * scale;
      w = r.map(ri => (Math.abs(ri) <= k ? 1 : k / Math.abs(ri)));
    }
    return { beta, scale };
  }

  // -------------------------------------------------------------- analysis

  const ANALYSE_DEFAULTS = {
    alignTo: 'attack',   // 'attack': where the attack is heard; 'start': where any sound begins
    attackDb: 12,        // 'attack' is this many dB below the note's first peak
    startDb: 30,         // 'start' is this many dB below it (never closer than 3 dB to the noise)
    maxDelayMs: 400,     // the latest a note's sound can start after its MIDI note
    spreadMs: 120,       // how far one note can differ from the part's typical delay
    audioOffsetMs: 0,    // positive if the audio starts later than the MIDI file's beginning
    testMidi: false,     // the MIDI is the test MIDI: its last notes test CC11 and legato, and are kept apart
    lagMs: null,         // the typical delay, if it's known: not searched for
    keyswitchMax: -1,    // notes at or below this pitch are keyswitches (never measured)
    track: -1,           // only this track's notes (index into midi.tracks); -1 for all
    tempoBpm: 0,         // if set, the tempo the part was played at, instead of the file's
    minRiseDb: 6,        // a sound must rise at least this much to count as found
    method: 'auto',      // 'auto': each note's harmonics, else the whole sound | 'harmonics' | 'whole'
  };

  /**
   * Power in a note's harmonics, each band-passed without delay. Bands that another
   * note sounding at the same time also fills (`others`, in Hz) are left out where
   * the note has bands of its own, so a chord's notes can be told apart.
   */
  function harmonicPower(x, fs, s0, s1, f0, others) {
    const seg = x.subarray(Math.max(0, s0), Math.min(x.length, s1));
    const pow = new Float32Array(seg.length);
    const narrow = others && others.length > 0;
    // Alone, a wide band reacts fastest. Beside other notes, a narrow, steeper band keeps them out.
    const bw = narrow ? Math.max(f0 * 0.12, 8) : Math.max(f0 * 0.5, 20);
    const bands = [];
    for (let h = 1; h <= 16; h++) {
      const fc = h * f0;
      if (fc > Math.min(10000, fs * 0.45)) break;
      let gap = Infinity;
      for (const g of others || []) {
        const k = Math.max(1, Math.round(fc / g));
        gap = Math.min(gap, Math.abs(k * g - fc), Math.abs((k + 1) * g - fc), k > 1 ? Math.abs((k - 1) * g - fc) : Infinity);
      }
      bands.push({ fc, gap });
    }
    let use = narrow ? bands.filter(b => b.gap > 2.5 * bw) : bands;
    if (!use.length) use = bands.slice().sort((a, b) => b.gap - a.gap).slice(0, 1);
    for (const band of use.slice(0, 8)) {
      const c = bandpass(band.fc, band.fc / bw, fs);
      let y = zeroPhase(seg, c);
      if (narrow) y = zeroPhase(y, c);
      for (let i = 0; i < y.length; i++) pow[i] += y[i] * y[i];
    }
    return pow;
  }

  /**
   * When a connected note takes over from the one before it: the middle of the crossover, where it reaches half
   * its level. It's followed on the harmonics the two don't share, through a window just long enough to keep the
   * old note out. That smears the sound in time, but evenly, so the middle stays put. (docs/decisions/0016)
   * `read(t, n)`: n samples from t seconds. Returns null, or { onset, riseDb, atEdge }.
   */
  function takeover(read, fs, from, to, on, a, b) {
    const f0 = 440 * Math.pow(2, (to - 69) / 12), g0 = 440 * Math.pow(2, (from - 69) / 12);
    const bands = [];
    for (let h = 1; h <= 16 && h * f0 <= Math.min(8000, fs * 0.45); h++) {
      const fc = h * f0, k = Math.max(1, Math.round(fc / g0));
      bands.push({ fc, gap: Math.abs(k * g0 - fc) });
    }
    if (!bands.length) return null;
    const need = Math.min(60, 0.6 * bands.reduce((m, q) => Math.max(m, q.gap), 0));
    if (need < 5) return null; // an octave up: nothing of its own to follow
    const use = bands.filter(q => q.gap >= need).slice(0, 6);
    const half = Math.max(0.006, 1 / need); // half the window: its first null falls on the old note's nearest harmonic
    const blk = Math.max(1, Math.round(fs / 1000)), hop = blk / fs, w = Math.max(1, Math.round(half / hop));
    const t0 = Math.min(a, on - 0.1) - (w + 1) * hop, frames = Math.ceil((b + 0.2 + (w + 1) * hop - t0) / hop);
    const x = read(t0, frames * blk);
    const win = [];
    for (let i = -w; i <= w; i++) win.push(0.5 + 0.5 * Math.cos(Math.PI * i / (w + 1)));
    const pow = new Float64Array(frames);
    for (const q of use) {
      const re = new Float64Array(frames), im = new Float64Array(frames), dw = 2 * Math.PI * q.fc / fs;
      const c1 = Math.cos(dw), s1 = Math.sin(dw);
      for (let k = 0; k < frames; k++) {
        let c = Math.cos(dw * k * blk), s = Math.sin(dw * k * blk), r = 0, m = 0;
        for (let i = 0; i < blk; i++) {
          const v = x[k * blk + i];
          r += v * c; m -= v * s;
          const cn = c * c1 - s * s1; s = s * c1 + c * s1; c = cn;
        }
        re[k] = r; im[k] = m;
      }
      for (let k = w; k < frames - w; k++) {
        let r = 0, m = 0;
        for (let i = -w; i <= w; i++) { r += win[i + w] * re[k + i]; m += win[i + w] * im[k + i]; }
        pow[k] += r * r + m * m;
      }
    }
    const lv = Array.from(pow, Math.sqrt);
    const fr = t => Math.max(w, Math.min(frames - w - 1, Math.round((t - t0) / hop - 0.5)));
    const ka = fr(a), kb = fr(b), d = 5;
    let ks = ka, best = -Infinity;
    for (let k = ka; k <= kb; k++) { const r = lv[Math.min(frames - w - 1, k + d)] - lv[Math.max(w, k - d)]; if (r > best) { best = r; ks = k; } }
    const base = median(lv.slice(fr(on - 0.1), fr(on) + 1));
    let top = 0;
    for (let k = ks; k <= fr(t0 + (ks + 0.5) * hop + 0.15); k++) top = Math.max(top, lv[k]);
    const mid = (base + top) / 2;
    let k = ks;
    while (k < frames - w - 1 && lv[k] < mid) k++;
    while (k > w && lv[k - 1] >= mid) k--;
    const f = k > w && lv[k] > lv[k - 1] ? (mid - lv[k - 1]) / (lv[k] - lv[k - 1]) : 1;
    return { onset: t0 + (k - 1 + f + 0.5) * hop, riseDb: 20 * Math.log10(top / Math.max(base, 1e-12)), atEdge: k <= ka + 1 || k >= kb - 1 };
  }

  /** Find one note's onset inside [a, b] seconds of an envelope. */
  function findOnset(env, a, b, limit, o) {
    const n = env.db.length;
    if (!n) return null;
    const fr = t => Math.min(n - 1, Math.max(0, Math.round((t - env.t0) / env.hop)));
    const ka = fr(a), kb = fr(b);
    if (kb <= ka) return null;
    const d = Math.max(1, Math.round(0.005 / env.hop));
    const e = env.db;
    let ks = -1, best = -Infinity;
    for (let k = ka; k <= kb; k++) {
      const r = e[Math.min(n - 1, k + d)] - e[Math.max(0, k - d)];
      if (r > best) { best = r; ks = k; }
    }
    if (ks < 0) return null;
    const kLim = Math.min(fr(limit), ks + Math.round(0.15 / env.hop));
    let kp = ks, pv = e[ks];
    for (let k = ks; k <= kLim; k++) {
      if (e[k] > pv) { pv = e[k]; kp = k; } else if (e[k] < pv - 3) break;
    }
    const kb0 = Math.max(0, ks - Math.round(0.06 / env.hop));
    let base = Infinity;
    for (let k = kb0; k <= ks; k++) base = Math.min(base, e[k]);

    // Whatever was sounding before (the last note's tail, reverb, noise) is projected forward
    // as a steady decay and taken away, leaving this note's own sound.
    const p0 = Math.max(0, ks - Math.round(0.06 / env.hop)), p1 = ks - Math.round(0.015 / env.hop);
    let slope = 0, icept = base;
    if (p1 - p0 >= 8) {
      let sx = 0, sy = 0, sxx = 0, sxy = 0, m = 0;
      for (let k = p0; k <= p1; k++) { sx += k; sy += e[k]; sxx += k * k; sxy += k * e[k]; m++; }
      const den = m * sxx - sx * sx;
      slope = den ? (m * sxy - sx * sy) / den : 0;
      icept = (sy - slope * sx) / m;
      if (slope > 0) { slope = 0; icept = sy / m; }
    } else if (p1 >= p0) {
      let sy = 0; for (let k = p0; k <= p1; k++) sy += e[k];
      icept = sy / (p1 - p0 + 1);
    }
    const tail = k => Math.pow(10, (icept + slope * k) / 10);
    const own = new Float64Array(Math.max(kp, kLim) - kb0 + 2);
    let ownPeak = 0, kOwnPeak = kp;
    for (let k = kb0; k <= Math.max(kp, kb0); k++) {
      const v = Math.max(0, env.lin[k] - tail(k));
      own[k - kb0] = v;
      if (k >= ks && v > ownPeak) { ownPeak = v; kOwnPeak = k; }
    }
    if (ownPeak <= 0) return { onset: env.t0 + ks * env.hop, peakDb: pv, baseDb: base, riseDb: 0, maskDb: 0, slope: best, atEdge: true };
    const ownPeakDb = 10 * Math.log10(ownPeak);
    const rise = ownPeakDb - (icept + slope * ks);
    // where this note's own sound crosses `drop` dB below its peak, walking back from the peak;
    // never closer to what was already there than it can be told apart from it
    const crossing = drop => {
      const thrAt = k => Math.max(ownPeak * Math.pow(10, -drop / 10), 0.5 * tail(k));
      let k = kOwnPeak;
      while (k > kb0 && own[k - 1 - kb0] >= thrAt(k - 1)) k--;
      let t = env.t0 + k * env.hop;
      if (k > kb0) {
        const a0 = own[k - 1 - kb0] - thrAt(k - 1), a1 = own[k - kb0] - thrAt(k);
        if (a1 > a0) t = env.t0 + (k - 1 + (-a0) / (a1 - a0)) * env.hop;
      }
      return t;
    };
    const attackTime = crossing(o.attackDb), startTime = crossing(o.startDb);
    const t = o.alignTo === 'start' ? startTime : attackTime;
    const maskDb = 10 * Math.log10(tail(Math.max(kb0, Math.round((t - env.t0) / env.hop))) / ownPeak);
    // peakTime: when the attack is done, within 1 dB of its peak (the loudest moment itself wanders along a flat top)
    return { onset: t, attackTime, startTime, peakTime: crossing(1), loudestTime: env.t0 + kOwnPeak * env.hop, peakDb: ownPeakDb, baseDb: base, riseDb: Math.max(rise, ownPeakDb - base), maskDb, slope: best, atEdge: ks === ka || ks === kb };
  }

  /** Loudest 50 ms of [t0, t1], in dB. */
  function loudness(env, t0, t1) {
    const n = env.lin.length;
    const k0 = Math.max(0, Math.round((t0 - env.t0) / env.hop));
    const k1 = Math.min(n, Math.round((t1 - env.t0) / env.hop));
    if (k1 - k0 < 1) return -Infinity;
    const L = Math.min(k1 - k0, Math.max(1, Math.round(0.05 / env.hop)));
    let sum = 0;
    for (let k = k0; k < k0 + L; k++) sum += env.lin[k];
    let best = sum;
    for (let k = k0 + L; k < k1; k++) { sum += env.lin[k] - env.lin[k - L]; if (sum > best) best = sum; }
    return 10 * Math.log10(best / L + 1e-12);
  }

  function ccValueAt(midi, track, ch, cc, tick) {
    let v = null, t = -1;
    for (const e of midi.tracks[track].events) {
      if (e.kind === 'ch' && (e.status & 0xf0) === 0xb0 && (e.status & 0x0f) === ch && e.d1 === cc && e.tick <= tick && e.tick >= t) { v = e.d2; t = e.tick; }
    }
    return v;
  }

  /** How loud each of `rows` ({ pitch, vel, cc1, cc11, loudDb }) should be, from what the others are. */
  function fitLoudness(rows) {
    const model = { terms: [], dbPerVelocity: null, fitted: false, expected: [] };
    if (rows.length < 6) return model;
    const vary = f => { const v = rows.map(f).filter(z => z !== null); return v.length === rows.length && stdev(v) > 2; };
    const pitches = rows.map(n => n.pitch);
    const span = Math.max.apply(null, pitches) - Math.min.apply(null, pitches);
    const terms = [{ name: 'level', f: () => 1 }];
    if (vary(n => n.vel)) terms.push({ name: 'velocity', f: n => n.vel });
    if (vary(n => n.cc1)) terms.push({ name: 'CC1', f: n => n.cc1 });
    if (vary(n => n.cc11)) terms.push({ name: 'CC11', f: n => n.cc11 });
    if (span >= 3) terms.push({ name: 'pitch', f: n => (n.pitch - 60) / 12 });
    if (span >= 12 && rows.length >= 12) terms.push({ name: 'pitch²', f: n => Math.pow((n.pitch - 60) / 12, 2) });
    const X = rows.map(n => terms.map(t => t.f(n)));
    const fit = robustFit(X, rows.map(n => n.loudDb));
    if (!fit.beta) return model;
    model.fitted = true;
    model.terms = terms.map((t, i) => ({ name: t.name, coef: fit.beta[i] }));
    model.scaleDb = fit.scale;
    const vi = terms.findIndex(t => t.name === 'velocity');
    if (vi >= 0 && fit.beta[vi] >= 0.05 && fit.beta[vi] <= 1.5) model.dbPerVelocity = fit.beta[vi];
    model.expected = X.map(x => x.reduce((s, xv, a) => s + xv * fit.beta[a], 0));
    return model;
  }

  function analyse(midi, audio, options) {
    const shared = { tried: 0 }; // the sound's envelope: the same whichever lag is tried; and how many notes were measured in all
    const at = (lagMs, trying) => analyseAt(midi, audio, Object.assign({}, options, { lagMs }), shared, trying);
    if (options && isFinite(options.lagMs) && options.lagMs !== null) return at(options.lagMs);
    const { typicalDelay: first, lags } = at(null, 'lags');
    const others = lags.filter(L => Math.abs(L - first) > 0.05).sort((a, b) => Math.abs(a) - Math.abs(b));
    // Compared on some of the notes; then the whole part is measured with the winner, and with any that came close.
    // Level scores (within 1.5%) are lags whose windows hold the same sounds, so the first of them will do.
    let likely = [null].concat(others.map(L => L * 1000));
    if (others.length) {
      const scores = likely.map(lag => pitchMatch(at(lag, 'sample'))), top = Math.max.apply(null, scores);
      const winner = scores.findIndex(s => s >= top * 0.985);
      likely = likely.filter((lag, i) => i === winner || (scores[i] >= top * 0.88 && scores[i] < top * 0.985));
    }
    let best = at(likely[0]), score = pitchMatch(best);
    for (const lag of likely.slice(1)) {
      const x = at(lag), s = pitchMatch(x);
      if (s > score * 1.02) { best = x; score = s; }
    }
    best.tried = shared.tried;
    best.options.lagMs = null; // searched for again next time
    return best;
  }

  /** Runs of 8 notes in a row, spread over the part (single notes at even steps could all be one key of a pattern). */
  function sampleOf(notes) {
    const run = 8, runs = 4;
    if (notes.length <= run * runs) return notes;
    return Array.from({ length: runs }, (_, i) => Math.round(i * (notes.length - run) / (runs - 1))).flatMap(k => notes.slice(k, k + run));
  }

  /**
   * How well notes sound at their own pitches. In a steady rhythm the sound can line up with the next note along
   * as well as with its own: loudness can't tell the two apart, but pitch can. (docs/decisions/0014)
   */
  function pitchMatch(r) {
    return r.measured.reduce((sum, n) => sum + (!n.found || n.atEdge ? 0
      : isFinite(n.harmonicShareDb) && n.measuredOn === 'harmonics' ? Math.pow(10, Math.min(0, n.harmonicShareDb) / 10) : 0.25), 0);
  }

  /** `trying`: 'lags' only finds the likely lags; 'sample' then measures some of the notes, for pitchMatch. */
  function analyseAt(midi, audio, options, shared = { tried: 0 }, trying = null) {
    const o = Object.assign({}, ANALYSE_DEFAULTS, options || {});
    const tm = tempoMap(midi, o.tempoBpm);
    const ts = timeSignature(midi);
    const fs = audio.sampleRate, x = audio.data;
    const off = o.audioOffsetMs / 1000;
    const maxDelay = o.maxDelayMs / 1000, spread = o.spreadMs / 1000;
    const all = collectNotes(midi).filter(n => o.track < 0 || n.track === o.track).map(n => Object.assign(n, {
      t: tm.toSec(n.startTick) + off,
      tEnd: tm.toSec(n.endTick) + off,
      keyswitch: n.pitch <= o.keyswitchMax,
    }));
    // What the test MIDI plays after its test notes, for learnExpression and learnLegato.
    const marked = text => (o.testMidi ? Math.min.apply(null, [Infinity].concat(midi.tracks.flatMap(t => t.events
      .filter(e => e.kind === 'meta' && e.type === 0x06 && String.fromCharCode.apply(null, e.data) === text).map(e => e.tick)))) : Infinity);
    const expressionFrom = marked(EXPRESSION_MARK), legatoFrom = marked(LEGATO_MARK);
    const notes = all.filter(n => !n.keyswitch && n.startTick < legatoFrom);
    const pairNotes = all.filter(n => !n.keyswitch && n.startTick >= legatoFrom);
    const warnings = [];
    if (!notes.length) throw new Error('The MIDI file has no notes to measure.');
    joinNotes(notes); joinNotes(pairNotes);
    const read = (t, n) => { const s = Math.round(t * fs), out = new Float32Array(n); for (let i = Math.max(0, -s); i < n && s + i < x.length; i++) out[i] = x[s + i]; return out; };
    const duration = x.length / fs;
    if (notes[notes.length - 1].t > duration) warnings.push('The audio is shorter than the MIDI part: notes after ' + duration.toFixed(1) + ' s were not measured. Render the whole part.');

    // Notes that sound together with another note are measured on their own harmonics.
    const byStart = notes.slice().sort((a, b) => a.t - b.t);
    for (const n of notes) n.overlapped = false;
    for (let i = 0; i < byStart.length; i++) {
      const a = byStart[i];
      for (let j = i + 1; j < byStart.length; j++) {
        const b = byStart[j];
        if (b.t - a.t >= 0.03 && b.t >= a.tEnd - 0.005) break;
        if (b.t - a.t < 0.03 || b.t < a.tEnd - 0.005) { a.overlapped = true; b.overlapped = true; }
      }
    }
    const polyphonic = notes.some(n => n.overlapped);

    const benv = shared.benv || (shared.benv = envelope(kWeight(x, fs), fs, 0.0005, 0.003));

    // The part's typical delay: the lag at which the note starts best line up with rises in the sound.
    const d = Math.round(0.005 / benv.hop);
    const nE = benv.db.length;
    const rise = new Float32Array(nE);
    for (let k = 0; k < nE; k++) rise[k] = Math.max(0, benv.db[Math.min(nE - 1, k + d)] - benv.db[Math.max(0, k - d)]);
    let typical = 0, bestScore = -1;
    const scores = [];
    for (let L = -0.02; L <= maxDelay; L += benv.hop) {
      let s = 0;
      for (const n of notes) {
        const k = Math.round((n.t + L - benv.t0) / benv.hop);
        if (k >= 1 && k < nE - 1) s += Math.max(rise[k - 1], rise[k], rise[k + 1]);
      }
      scores.push([L, s]);
      if (s > bestScore) { bestScore = s; typical = L; }
    }
    // Other lags that line up nearly as well: in a steady rhythm, whole notes earlier or later.
    const lags = [];
    for (const [L, s] of scores.slice().sort((a, b) => b[1] - a[1])) {
      if (s < bestScore * 0.5 || lags.length === 5) break;
      if (lags.every(q => Math.abs(q - L) > 0.05)) lags.push(L);
    }
    if (trying === 'lags') return { typicalDelay: typical, lags };
    if (o.lagMs !== null) typical = o.lagMs / 1000;

    // A note's own harmonics, band-passed out of the mix: other pitches and the last note's tail mostly fall away.
    const harm = new Map();
    // `apart`: keep out the harmonics of notes sounding with it (chords, held notes, the last note's tail).
    const harmonicEnv = (n, apart) => {
      const key = n.index + (apart ? ':apart' : '');
      if (harm.has(key)) return harm.get(key);
      const f0 = 440 * Math.pow(2, (n.pitch - 69) / 12);
      const s0 = Math.max(0, Math.floor((n.window[0] - 0.12) * fs));
      const s1 = Math.min(x.length, Math.ceil((Math.max(n.limit, n.window[1]) + 0.45) * fs) + 1);
      const pad = Math.round(0.1 * fs);
      const base = Math.max(0, s0 - pad);
      const others = apart ? notes.filter(m => m !== n && m.pitch !== n.pitch && m.t < n.window[1] && m.tEnd + 0.4 > n.window[0])
        .map(m => 440 * Math.pow(2, (m.pitch - 69) / 12)) : [];
      const pow = harmonicPower(x, fs, base, s1 + pad, f0, others);
      const env = envelope(pow, fs, 0.0005, Math.max(0.003, 0.5 / f0), s0 - base, Math.min(pow.length, s1 - base), true);
      env.t0 += base / fs;
      harm.set(key, env);
      return env;
    };
    const ok = r => r && r.riseDb >= o.minRiseDb && r.slope >= 1;

    // Notes starting within 30 ms of each other are a chord: heard as one attack, so measured on the
    // whole sound and moved together. A note entering under held notes is measured apart from them.
    let chordId = 0;
    for (let i = 0; i < byStart.length;) {
      let j = i + 1;
      while (j < byStart.length && byStart[j].t - byStart[i].t < 0.03) j++;
      for (let k = i; k < j; k++) byStart[k].chord = j - i > 1 ? chordId : -1;
      chordId++;
      i = j;
    }
    for (const n of notes) n.under = n.overlapped && n.chord < 0;

    for (const n of notes) {
      // Neighbours bound the search: every other note for the whole sound, the same key for a note under held notes.
      const pool = notes.filter(m => m !== n && (n.chord < 0 || m.chord !== n.chord) && (!n.under || m.pitch === n.pitch));
      let prev = null, next = null;
      for (const m of pool) {
        if (m.t <= n.t && (!prev || m.t > prev.t)) prev = m;
        if (m.t > n.t && (!next || m.t < next.t)) next = m;
      }
      if (prev && n.t - prev.t < 0.03) prev = null;
      let a = Math.max(n.t + typical - spread, n.t + Math.min(0, typical) - 0.01);
      let b = Math.min(n.t + typical + spread, n.t + maxDelay);
      if (prev) a = Math.max(a, (prev.t + n.t) / 2 + typical);
      if (next) b = Math.min(b, (n.t + next.t) / 2 + typical);
      n.limit = next ? next.t + typical - 0.005 : n.t + maxDelay + 0.3;
      n.window = [a, b];
      n.next = next;
    }

    const chordResult = new Map();
    const measure = (n, method) => {
      const [a, b] = n.window;
      if (n.t >= duration || b - a < 0.004) return { r: null, on: 'whole sound' };
      if (n.chord >= 0) {
        if (!chordResult.has(n.chord)) chordResult.set(n.chord, findOnset(benv, a, b, n.limit, o));
        return { r: chordResult.get(n.chord), on: 'chord' };
      }
      if (method === 'whole') return { r: findOnset(benv, a, b, n.limit, o), on: 'whole sound' };
      // Carrying on from a note that ends as it begins, as legato does: when it takes over.
      if (n.under && n.joins && n.joins.tEnd - n.t <= 0.25 && !notes.some(m => m !== n && m !== n.joins && m.t <= n.t && m.tEnd > n.t + 0.005)) {
        const r = takeover(read, fs, n.joins.pitch, n.pitch, n.t, a, b);
        if (r) return { r: Object.assign(r, { startTime: r.onset, attackTime: r.onset, peakTime: r.onset, loudestTime: r.onset, peakDb: NaN, slope: Infinity }), on: 'takeover' };
      }
      // Each note on its own harmonics: the last note's tail and other pitches mostly fall away.
      return { r: findOnset(harmonicEnv(n, n.under), a, b, n.limit, o), on: 'harmonics' };
    };
    const keep = (n, m) => {
      n.measuredOn = m.on;
      n.found = ok(m.r);
      if (!n.found) return;
      n.onset = m.r.onset;
      n.delay = m.r.onset - n.t;
      n.startDelay = m.r.startTime - n.t;
      n.attackDelay = m.r.attackTime - n.t;
      n.peakDelay = m.r.peakTime - n.t;
      n.riseDb = m.r.riseDb;
      n.atEdge = m.r.atEdge;
      if (m.on === 'harmonics') {
        // how much of the sound at its peak is in the note's harmonics
        const k = Math.min(benv.db.length - 1, Math.max(0, Math.round((m.r.loudestTime - benv.t0) / benv.hop)));
        n.harmonicShareDb = m.r.peakDb - benv.db[k];
      }
    };
    const first = o.method === 'whole' ? 'whole' : 'harmonics';
    const measured = trying === 'sample' ? sampleOf(byStart.filter(n => n.startTick < expressionFrom)) : notes;
    for (const n of measured) keep(n, measure(n, first));
    shared.tried += measured.length;
    if (o.method === 'auto') {
      // Mostly not found on harmonics: an unpitched sound, or pitches the MIDI doesn't match. Use the whole sound.
      const single = measured.filter(n => n.chord < 0);
      const onHarm = single.filter(n => n.found).length;
      const share = median(single.filter(n => n.found && n.measuredOn === 'harmonics').map(n => n.harmonicShareDb));
      if (single.length && (onHarm < single.length / 2 || share < -12)) {
        const tries = single.map(n => measure(n, 'whole'));
        if (share < -12 || tries.filter(m => ok(m.r)).length > onHarm) single.forEach((n, i) => keep(n, tries[i]));
      }
    }

    if (trying === 'sample') return { measured };

    // Loudness: from the note's own onset to its end, the next note's onset, or 400 ms, whichever is first.
    // Every note is measured the same way: on its harmonics unless everything was measured on the whole sound.
    const metric = notes.every(n => !n.found || n.measuredOn === 'whole sound') ? 'whole sound' : 'harmonics';
    for (const n of notes) {
      if (!n.found) continue;
      let end = n.onset + Math.min(0.4, Math.max(0.05, n.tEnd - n.t));
      if (n.next && n.next.found) end = Math.min(end, n.next.onset);
      else if (n.next) end = Math.min(end, n.next.t + typical);
      end = Math.max(end, n.onset + 0.01);
      n.loudDb = loudness(metric === 'harmonics' ? harmonicEnv(n, false) : benv, n.onset, end);
    }
    harm.clear();

    // Worth a look: under held notes, at the edge of where it could be, or far from other notes on the same key.
    for (const n of notes) {
      if (!n.found) continue;
      const same = notes.filter(m => m.found && m.pitch === n.pitch && m !== n).map(m => m.delay);
      n.farMs = same.length >= 2 ? Math.abs(n.delay - median(same)) * 1000 : 0;
      const far = n.farMs > 15;
      n.check = !!(n.under || n.atEdge || far);
    }

    // What each note's loudness should be, given its velocity, its pitch and the dynamics CCs.
    // The test MIDI's expression notes tell of CC11 only, and are kept apart. (learnExpression)
    const expression = notes.filter(n => n.startTick >= expressionFrom), main = notes.filter(n => n.startTick < expressionFrom);
    const legato = pairNotes.filter(n => n.joins).map(n => {
      const p = n.joins, r = takeover(read, fs, p.pitch, n.pitch, n.t, n.t - 0.01, n.t + maxDelay);
      const level = (a, b) => { const v = []; for (let k = Math.round((a - benv.t0) / benv.hop); k < (b - benv.t0) / benv.hop; k++) if (k >= 0 && k < nE) v.push(benv.db[k]); return v.length ? median(v) : -Infinity; };
      const heard = level(n.t - 0.1, n.t) > level(p.t - 0.05, p.t) + 10; // else the first note was silent, and this one joined nothing
      return { from: p.pitch, pitch: n.pitch, vel: n.vel, found: !!(r && heard && r.riseDb >= 10 && !r.atEdge), delay: r ? r.onset - n.t : NaN };
    });
    for (const n of expression) n.cc11 = ccValueAt(midi, n.track, n.ch, 11, n.startTick);
    const found = main.filter(n => n.found && isFinite(n.loudDb));
    for (const n of found) {
      n.cc1 = ccValueAt(midi, n.track, n.ch, 1, n.startTick);
      n.cc11 = ccValueAt(midi, n.track, n.ch, 11, n.startTick);
    }
    const model = fitLoudness(found);
    if (model.fitted) {
      found.forEach((n, i) => {
        n.expectedDb = model.expected[i];
        n.deviationDb = n.loudDb - n.expectedDb;
      });
    }
    if (found.length < 6) warnings.push('Fewer than six notes were found, too few to judge which are too loud or too quiet.');

    const delays = found.map(n => n.delay);
    const notFound = main.filter(n => !n.found).length;
    if (notFound) warnings.push(notFound + (notFound === 1 ? ' note was' : ' notes were') + " not found in the audio and won't be changed.");
    // Sound well before the first note means the audio and the MIDI don't start together.
    let loudest = -Infinity;
    for (let k = 0; k < benv.db.length; k++) loudest = Math.max(loudest, benv.db[k]);
    let firstSound = -1;
    for (let k = 0; k < benv.db.length; k++) if (benv.db[k] > loudest - 30) { firstSound = benv.t0 + k * benv.hop; break; }
    const firstNote = Math.min.apply(null, notes.map(n => n.t));
    if (firstSound >= 0 && firstSound < firstNote - 0.02) {
      warnings.unshift('There is sound ' + Math.round((firstNote - firstSound) * 1000) + ' ms before the first note, so the audio probably starts earlier than the MIDI. ' +
        'Render from the start of the clip, or set Audio starts late by to a negative number.');
    } else if (delays.length && quantile(delays, 0.5) < -0.002) {
      warnings.unshift('Most notes sound before their MIDI note. Check that the audio and the MIDI start at the same moment.');
    }

    return {
      version: VERSION,
      options: o,
      midi, tempo: tm, timeSig: ts,
      notes: all,
      measured: main, expression, legato,
      typicalDelay: typical, lags, tried: notes.length,
      polyphonic, metric,
      chords: chordId > 0 ? new Set(notes.filter(n => n.chord >= 0).map(n => n.chord)).size : 0,
      model,
      warnings,
      sampleRate: fs,
      duration,
      envelope: benv,
      stats: {
        notes: main.length,
        found: found.length,
        medianMs: median(delays) * 1000,
        minMs: Math.min.apply(null, delays.concat([Infinity])) * 1000,
        maxMs: Math.max.apply(null, delays.concat([-Infinity])) * 1000,
        spreadMs: (quantile(delays, 0.95) - quantile(delays, 0.05)) * 1000,
        sdMs: stdev(delays) * 1000,
        loudSdDb: stdev(found.filter(n => isFinite(n.deviationDb)).map(n => n.deviationDb)),
      },
    };
  }

  // ------------------------------------------------------------ correction

  const PLAN_DEFAULTS = {
    timingMode: 'note',     // 'note' | 'pitch' | 'part' | 'off'
    timingStrength: 1,
    targetMs: 0,            // where the sound should land relative to the written note
    moveEnds: true,         // move note ends by the same amount (keeps lengths)
    volumeMode: 'note',     // 'note' | 'pitch' | 'off'
    volumeStrength: 1,
    toleranceDb: 1,         // leave notes within this many dB of expected alone
    volumeTarget: 'velocity', // 'velocity' | 'cc11'
    dbPerVelocity: null,    // null: use the fitted value, or 0.25 if none
    dbPerCC: 0.3,
    cc11Base: 100,
    minConfidence: 'low',   // 'low': fix every note | 'medium' | 'high': leave notes rated lower alone
    controlLookbackBeats: 0.25, // keyswitches up to this far before a note move with it
  };

  // ------------------------------------------------------------ confidence
  //
  // How far each correction can be trusted: 'high', 'medium' or 'low', and why. The limits come from the
  // made-up library, where the true delay is known (docs/decisions/0013). npvf_fix.lua has the profile half.

  const CONFIDENCE = {
    level: { low: 0, medium: 1, high: 2 },
    ms: [8, 25],          // doubt about the delay: up to 8 ms is high, up to 25 medium
    db: [2, 5],           // takes' loudness, when the loudness is being corrected
    riseDb: [9, 12],      // how far a note's attack stands out of what was sounding: under 9 low, under 12 medium
    underRiseDb: 25,      // under held notes, one that stands out this much is medium, else low
  };
  const range = a => { const v = a.filter(isFinite); return v.length ? Math.max.apply(null, v) - Math.min.apply(null, v) : 0; };
  const byLimits = (x, l) => (x > l[1] ? 'low' : x > l[0] ? 'medium' : 'high');
  /** The worst of several [rating, why]; the first of equals. */
  function worst(list) {
    let w = { confidence: 'high', why: '' };
    for (const [confidence, why] of list) if (CONFIDENCE.level[confidence] < CONFIDENCE.level[w.confidence]) w = { confidence, why };
    return w;
  }
  const lower = (a, b) => (CONFIDENCE.level[b.confidence] < CONFIDENCE.level[a.confidence] ? b : a);

  /** How far a profile can be trusted for a key and level. `volume`: its loudness is being corrected too. */
  function profileConfidence(p, pitch, vel, volume) {
    const pitches = Array.from(new Set(p.entries.map(e => e.pitch))).sort((a, b) => a - b);
    const first = pitches[0], last = pitches[pitches.length - 1];
    const near = Math.max(first, Math.min(last, pitch));
    let lo = first, hi = last;
    for (const q of pitches) if (q <= near) lo = q;
    for (let i = pitches.length - 1; i >= 0; i--) if (pitches[i] >= near) hi = pitches[i];
    const used = [];
    // between two measurements that differ, the truth could be either: the share of the gap that's in doubt
    const between = (f, a, b) => Math.min(f, 1 - f) * Math.abs(a - b);
    let far = 0;
    const atKey = q => {
      const row = p.entries.filter(e => e.pitch === q).sort((a, b) => a.vel - b.vel);
      const v = Math.max(row[0].vel, Math.min(row[row.length - 1].vel, vel));
      far = Math.max(far, Math.abs(vel - v));
      let a = row[0], b = row[row.length - 1];
      for (const e of row) if (e.vel <= v) a = e;
      for (let i = row.length - 1; i >= 0; i--) if (row[i].vel >= v) b = row[i];
      const f = a.vel === b.vel ? 0 : (v - a.vel) / (b.vel - a.vel);
      used.push(a); if (b !== a) used.push(b);
      return { ms: a.delayMs + f * (b.delayMs - a.delayMs), gap: between(f, a.delayMs, b.delayMs) };
    };
    const A = atKey(lo), B = hi === lo ? A : atKey(hi);
    const gap = Math.max(A.gap, B.gap) + (hi === lo ? 0 : between((near - lo) / (hi - lo), A.ms, B.ms));
    const spread = Math.max.apply(null, used.map(e => e.spreadMs || 0));
    const spreadDb = Math.max.apply(null, used.map(e => e.spreadDb || 0));
    const missed = (p.notFound || []).some(m => used.some(e => e.pitch === m.pitch && e.vel === m.vel));
    const list = [];
    if (pitch < first || pitch > last) list.push(['low', 'it is outside the keys measured']);
    if (used.some(e => e.atEdge)) list.push(['low', 'the test found it at the edge of where it could be']);
    list.push([byLimits(spread + gap, CONFIDENCE.ms), spread >= gap ? 'takes of it differ by ' + Math.round(spread) + ' ms'
      : 'the measurements either side of it differ, by up to ' + Math.round(gap) + ' ms']);
    if (volume) list.push([byLimits(spreadDb, CONFIDENCE.db), 'takes of it differ by ' + spreadDb.toFixed(1) + ' dB']);
    if (missed) list.push(['medium', 'some takes of it were not heard']);
    if (used.some(e => !(e.takes >= 2))) list.push(['medium', 'it was measured only once']);
    // profiles from before 1.2 don't have it: not knowing isn't the same as no difference
    if (volume && used.some(e => !Number.isFinite(e.spreadDb))) list.push(['medium', 'the profile doesn\'t say how much its loudness varies: measure the patch again']);
    if (lo !== hi) list.push(['medium', 'its own key was not measured']);
    if (far > 20) list.push(['medium', 'it is well beyond the levels measured']);
    return worst(list);
  }

  /** How far a note measured in the part's own render can be trusted. */
  function renderConfidence(n, velChanged) {
    const list = [];
    if (n.atEdge) list.push(['low', 'it was found at the edge of where it could be']);
    if (n.measuredOn === 'takeover') list.push([n.riseDb >= CONFIDENCE.riseDb[1] ? 'medium' : 'low', 'it was measured as it took over from the note before']);
    else if (n.under) list.push([n.riseDb >= CONFIDENCE.underRiseDb ? 'medium' : 'low', 'it was measured under other notes']);
    else if (n.riseDb < CONFIDENCE.riseDb[1]) list.push([n.riseDb < CONFIDENCE.riseDb[0] ? 'low' : 'medium', 'its attack is hard to tell from what was already sounding']);
    if (n.farMs > 15) list.push([n.farMs > 40 ? 'low' : 'medium', 'it differs by ' + Math.round(n.farMs) + ' ms from other notes on the same key']);
    if (n.chord >= 0) list.push(['medium', 'its chord was measured as one attack']);
    if (velChanged) list.push(['medium', 'its new velocity could play a different sample']);
    return worst(list);
  }

  // Controllers a player draws or pedals: never taken for an articulation switch.
  const PLAYED_CCS = new Set([1, 2, 4, 5, 6, 7, 8, 10, 11, 38, 64, 65, 66, 67, 68, 69, 71, 72, 73, 74, 91, 92, 93, 94, 95, 96, 97, 98, 99, 100, 101]);

  /**
   * Does a controller choose articulations? Bank select and CC32 (UACC) always do. Any other does if it
   * looks like it: no more than one message between one note start and the next, where a curve has many.
   */
  function isSwitchCC(cc, ticks, starts) {
    if (cc === 0 || cc === 32) return true;
    if (PLAYED_CCS.has(cc) || cc >= 120) return false;
    let last = -1;
    for (const t of ticks) {
      let i = 0;
      while (i < starts.length && starts[i] < t) i++;
      if (i === last) return false;
      last = i;
    }
    return true;
  }

  // -------------------------------------------------------------- legato (docs/decisions/0016)

  // The test: pairs of notes, the second begun just before the first ends. No octaves: an octave up has no
  // harmonic of its own to be told by.
  const LEGATO = { keys: [0.1, 0.3, 0.5, 0.7, 0.9], intervals: [1, -1, 2, -2, 4, -4, 7, -7, 10, -10], velocities: [40, 100], held: 0.7, overlap: 0.06, rest: 0.8, fast: 0.25 };
  const LEGATO_MARK = 'Legato test';

  function legatoPairs(low, high) {
    const pairs = [];
    for (const from of Array.from(new Set(LEGATO.keys.map(f => Math.round(low + f * (high - low))))))
      for (const d of LEGATO.intervals) if (from + d >= low && from + d <= high) pairs.push({ from, to: from + d });
    return pairs;
  }

  /** `n.joins`: the note this one is connected to, the last begun of those still held on its channel. Chords aren't. */
  function joinNotes(notes) {
    const line = notes.slice().sort((a, b) => a.t - b.t);
    for (let i = 0; i < line.length; i++) {
      const n = line[i];
      n.joins = null;
      if ((i && n.t - line[i - 1].t < 0.03 && line[i - 1].ch === n.ch && line[i - 1].track === n.track) || (line[i + 1] && line[i + 1].t - n.t < 0.03 && line[i + 1].ch === n.ch && line[i + 1].track === n.track)) continue;
      for (let j = i - 1; j >= 0 && !n.joins; j--) {
        const p = line[j];
        if (p.ch === n.ch && p.track === n.track && p.pitch !== n.pitch && p.tEnd > n.t + 0.005) n.joins = p;
      }
    }
  }

  function learnLegato(rows) {
    const groups = new Map();
    for (const r of rows) {
      if (!r.found) continue;
      const k = r.from + ':' + r.pitch + ':' + r.vel;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(r);
    }
    const transitions = Array.from(groups.values()).map(g => ({
      from: g[0].from, pitch: g[0].pitch, vel: g[0].vel, delayMs: +(median(g.map(r => r.delay)) * 1000).toFixed(2),
      spreadMs: +(range(g.map(r => r.delay)) * 1000).toFixed(2), takes: g.length,
    })).sort((a, b) => a.from - b.from || a.pitch - b.pitch || a.vel - b.vel);
    return transitions.length >= 4 ? { transitions, heldMs: LEGATO.held * 1000, overlapMs: LEGATO.overlap * 1000 } : undefined;
  }

  /**
   * How late a note connected to one at `from` is heard, between the transitions measured the same way (up or
   * down): by the key it leaves, the velocity and the size of the interval. Null if none were measured. `gap` is
   * the share of the differences between them that's in doubt, as in profileConfidence.
   */
  function legatoAt(p, from, to, vel) {
    const all = (p.legato && Array.isArray(p.legato.transitions) ? p.legato.transitions : []).filter(q => (q.pitch > q.from) === (to > from) && isFinite(q.delayMs));
    if (!all.length) return null;
    const axes = [q => q.from, q => q.vel, q => Math.abs(q.pitch - q.from)], at = [from, vel, Math.abs(to - from)];
    const used = [];
    const mix = (rows, i) => {
      if (i === 3) { used.push(rows[0]); return { ms: rows[0].delayMs, gap: 0 }; }
      const xs = Array.from(new Set(rows.map(axes[i]))).sort((a, b) => a - b);
      const x = Math.max(xs[0], Math.min(xs[xs.length - 1], at[i]));
      let lo = xs[0], hi = xs[xs.length - 1];
      for (const q of xs) if (q <= x) lo = q;
      for (let k = xs.length - 1; k >= 0; k--) if (xs[k] >= x) hi = xs[k];
      const A = mix(rows.filter(q => axes[i](q) === lo), i + 1);
      if (lo === hi) return A;
      const B = mix(rows.filter(q => axes[i](q) === hi), i + 1), f = (x - lo) / (hi - lo);
      return { ms: A.ms + f * (B.ms - A.ms), gap: Math.max(A.gap, B.gap) + Math.min(f, 1 - f) * Math.abs(A.ms - B.ms) };
    };
    const r = mix(all, 0);
    return { delayMs: r.ms, gap: r.gap, spread: Math.max.apply(null, used.map(q => q.spreadMs || 0)), once: used.some(q => !(q.takes >= 2)), widest: Math.max.apply(null, all.map(axes[2])) };
  }

  /** `heldSec`: how long the note before had been held. */
  function legatoConfidence(p, from, to, vel, heldSec) {
    const r = legatoAt(p, from, to, vel), size = Math.abs(to - from), list = [];
    if (profileAt(p, from, vel).outside || profileAt(p, to, vel).outside) list.push(['low', 'it or the note before is outside the keys measured']);
    list.push([byLimits(r.spread + r.gap, CONFIDENCE.ms), r.spread >= r.gap ? 'takes of its transition differ by ' + Math.round(r.spread) + ' ms'
      : 'the transitions measured either side of it differ, by up to ' + Math.round(r.gap) + ' ms']);
    if (size > r.widest) list.push([size > 12 ? 'low' : 'medium', 'its interval is wider than those measured']);
    if (heldSec < LEGATO.fast) list.push(['medium', 'it follows faster than in the test']);
    if (r.once) list.push(['medium', 'its transition was measured only once']);
    return worst(list);
  }

  // ---------------------------------------------------- response to CC11 (docs/decisions/0015)

  const EXPRESSION = { values: [127, 100, 75, 50, 25], keys: [0.1, 0.3, 0.5, 0.7, 0.9], reactsDb: 3 };
  const EXPRESSION_MARK = 'Expression test'; // the marker before those notes in the test MIDI

  /** The keys the expression test plays: spread over the range, since part of it may be silent. */
  function expressionKeys(low, high) {
    return Array.from(new Set(EXPRESSION.keys.map(f => Math.round(low + f * (high - low)))));
  }

  /** What a profile knows of its patch's CC11: null if it wasn't measured, else { points, rangeDb, reacts }. */
  function expressionOf(profile) {
    const e = profile && profile.expression;
    if (!e || !Array.isArray(e.points)) return null;
    const points = e.points.filter(q => isFinite(q.value) && isFinite(q.db)).sort((a, b) => a.value - b.value);
    if (points.length < 2) return null;
    const rangeDb = points[points.length - 1].db - points[0].db;
    return { points, rangeDb, reacts: rangeDb >= EXPRESSION.reactsDb };
  }

  /** The level at CC11 `v` (dB, against 127), straight between the measured points and on past them. */
  function ccDb(points, v) {
    let i = 1;
    while (i < points.length - 1 && points[i].value < v) i++;
    const a = points[i - 1], b = points[i];
    return a.db + (v - a.value) * (b.db - a.db) / (b.value - a.value);
  }

  /** The CC11 value whose level is nearest `db`. */
  function ccAtDb(points, db) {
    let best = 1, off = Infinity;
    for (let v = 1; v <= 127; v++) { const x = Math.abs(ccDb(points, v) - db); if (x < off - 1e-9) { off = x; best = v; } }
    return best;
  }

  /** The response curve from the expression test's notes: how much quieter than at 127, the median of the keys. */
  function learnExpression(rows) {
    const byKey = new Map();
    for (const n of rows) {
      if (!n.found || !isFinite(n.loudDb)) continue;
      if (!byKey.has(n.pitch)) byKey.set(n.pitch, new Map());
      const k = byKey.get(n.pitch);
      if (!k.has(n.cc11)) k.set(n.cc11, []);
      k.get(n.cc11).push(n.loudDb);
    }
    const keys = Array.from(byKey.values()).filter(k => k.has(127));
    const points = [];
    let above = 0;
    for (const value of EXPRESSION.values) {
      const d = keys.filter(k => k.has(value)).map(k => median(k.get(value)) - median(k.get(127)));
      if (!d.length || d.length < keys.length / 2) continue; // too quiet to hear
      above = Math.min(above, median(d)); // never louder than at a higher value: that would be chance
      points.unshift({ value, db: +above.toFixed(2) });
    }
    return points.length >= 2 ? { points, keys: keys.length } : undefined;
  }

  /**
   * A CC11 value `v`, corrected as much as the note that began at `base` and needs `d` more. With the patch's
   * measured response (`points`), `d` is dB, and below the lowest value measured the change is in proportion.
   * Without it `d` is steps: the same above `base`, in proportion below. Either way a fade still reaches silence.
   */
  function correctedCC(v, base, d, points) {
    if (points) {
      if (!d || v <= 0) return Math.max(0, v);
      const low = points[0].value;
      return v >= low ? ccAtDb(points, ccDb(points, v) + d) : Math.min(127, Math.round(v * ccAtDb(points, points[0].db + d) / low));
    }
    const x = v < base ? v * (base + d) / base : (v === 0 ? 0 : v + d);
    return Math.max(0, Math.min(127, Math.round(x)));
  }

  function plan(result, options) {
    const o = Object.assign({}, PLAN_DEFAULTS, options || {});
    const { midi, tempo: tm } = result;
    const notes = result.measured;
    const found = notes.filter(n => n.found);
    const dbPerVel = o.dbPerVelocity || result.model.dbPerVelocity || 0.25;

    const groupMedian = (n, key, sel) => {
      const g = found.filter(m => sel(m) && isFinite(m[key]));
      return g.length ? median(g.map(m => m[key])) : n[key];
    };
    const partDelay = median(found.map(m => m.delay));
    const rate = c => {
      const n = c.note, volume = !!(c.velChange || c.cc11Change);
      let w = n.confidenceAt ? lower(n.confidenceAt(n.level, volume), n.confidenceAt(n.delayAt ? c.newVel : n.level, volume))
        : renderConfidence(n, c.velChange !== 0);
      if (o.timingMode === 'pitch' && !n.connected) {
        const spread = range(found.filter(m => m.pitch === n.pitch && !m.connected && Math.abs(m.vel - n.vel) <= 16).map(m => m.delay * 1000));
        w = lower(w, { confidence: byLimits(spread, CONFIDENCE.ms), why: 'notes on its key differ by ' + Math.round(spread) + ' ms' });
      }
      return w;
    };

    const response = expressionOf(result.profile), curve = response && response.reacts ? response.points : null;
    let deaf = 0; // notes a patch that ignores CC11 leaves as they are
    const changes = [];
    for (const n of notes) {
      const c = { note: n, newStartTick: n.startTick, newEndTick: n.endTick, newVel: n.vel, shiftMs: 0, velChange: 0, cc11: null, cc11Change: null };
      changes.push(c);
      if (!n.found) continue;
      // Volume first: a new velocity can pick a different sample, and a profile knows that sample's delay.
      // A connected note keeps its velocity: legato patches choose the transition's speed by it.
      if (n.connected) c.predictedDeviationDb = n.deviationDb;
      else if (o.volumeMode !== 'off' && isFinite(n.deviationDb)) {
        let dev = n.deviationDb;
        if (o.volumeMode === 'pitch') dev = groupMedian(n, 'deviationDb', m => m.pitch === n.pitch);
        c.deviationUsed = dev;
        if (Math.abs(dev) >= o.toleranceDb) {
          if (o.volumeTarget === 'cc11' && !n.overlapped) {
            if (!response) c.cc11Change = Math.round(-dev * o.volumeStrength / o.dbPerCC);
            else if (response.reacts) c.cc11Change = -dev * o.volumeStrength; // dB
            else deaf++;
          } else {
            c.newVel = Math.max(1, Math.min(127, Math.round(n.vel - dev * o.volumeStrength / dbPerVel)));
            c.velChange = c.newVel - n.vel;
          }
        }
        if (o.volumeTarget === 'cc11' && !n.overlapped && c.cc11Change === null) c.cc11Change = 0;
        c.predictedDeviationDb = n.deviationDb + c.velChange * dbPerVel; // CC11's part is added below
      }
      // Timing
      let delay = n.delayAt ? n.delayAt(c.newVel) : n.delay;
      if (o.timingMode === 'pitch' && !n.connected) {
        delay = groupMedian(n, 'delay', m => m.pitch === n.pitch && !m.connected && Math.abs(m.vel - n.vel) <= 16);
      } else if (o.timingMode === 'part') delay = partDelay;
      if (o.timingMode !== 'off') {
        const shift = -(delay - o.targetMs / 1000) * o.timingStrength;
        if (Math.abs(shift) >= 0.0005) {
          const s = tm.toSec(n.startTick) + shift;
          c.newStartTick = Math.round(tm.toTick(s));
          if (o.moveEnds) c.newEndTick = Math.round(tm.toTick(tm.toSec(n.endTick) + shift));
          if (c.newEndTick <= c.newStartTick) c.newEndTick = c.newStartTick + 1;
          c.shiftMs = (tm.toSec(c.newStartTick) - tm.toSec(n.startTick)) * 1000;
        }
      }
      c.predictedDelayMs = delay * 1000 + c.shiftMs;
      Object.assign(c, rate(c));
    }

    // A note measured well in the render, whose only doubt is what its new velocity will play: move it, and
    // leave its velocity.
    if (o.minConfidence !== 'low') {
      const least = CONFIDENCE.level[o.minConfidence];
      for (const c of changes) {
        if (!c.note.found || c.note.confidenceAt || !c.velChange || CONFIDENCE.level[c.confidence] >= least) continue;
        const without = rate(Object.assign({}, c, { velChange: 0 }));
        if (CONFIDENCE.level[without.confidence] < least) continue;
        Object.assign(c, without, { newVel: c.note.vel, velChange: 0, velocityHeld: true, predictedDeviationDb: c.note.deviationDb });
      }
    }

    // Notes not trusted enough are left alone. Notes that start together are fixed together or not at all, so a
    // chord never comes apart. Whole part is one delay for everything: only its volume changes are held back.
    if (o.minConfidence !== 'low') {
      const least = CONFIDENCE.level[o.minConfidence];
      const line = changes.filter(c => c.note.found).sort((a, b) => a.note.track - b.note.track || a.note.ch - b.note.ch || a.note.startTick - b.note.startTick);
      for (let i = 0; i < line.length;) {
        let j = i + 1;
        while (j < line.length && line[j].note.track === line[i].note.track && line[j].note.ch === line[i].note.ch
          && tm.toSec(line[j].note.startTick) - tm.toSec(line[j - 1].note.startTick) < 0.03) j++;
        const together = line.slice(i, j);
        i = j;
        if (together.every(c => CONFIDENCE.level[c.confidence] >= least)) continue;
        for (const c of together) {
          if (!(c.shiftMs && o.timingMode !== 'part') && !c.velChange && !c.cc11Change) continue; // nothing to hold back
          c.held = true;
          c.newVel = c.note.vel; c.velChange = 0;
          if (c.cc11Change !== null) c.cc11Change = 0;
          if (isFinite(c.predictedDeviationDb)) c.predictedDeviationDb = c.note.deviationDb;
          if (o.timingMode === 'part') continue;
          c.newStartTick = c.note.startTick; c.newEndTick = c.note.endTick; c.shiftMs = 0;
          c.predictedDelayMs = c.note.delay * 1000;
        }
      }
    }

    // Connections stay as written. A note that overlapped the one before still does, or the player would start it
    // afresh; and on a legato patch, notes that were apart don't come to overlap.
    let squeezed = 0;
    const ticks = (tick, sec) => Math.max(1, Math.round(tm.toTick(tm.toSec(tick) + sec)) - tick);
    const changeOf = new Map(changes.map(c => [c.note, c]));
    const inTime = changes.slice().sort((a, b) => a.note.startTick - b.note.startTick);
    inTime.forEach((c, i) => {
      const n = c.note, p = n.joins && changeOf.get(n.joins);
      if (p) {
        const least = p.newStartTick + Math.min(n.startTick - p.note.startTick, ticks(p.newStartTick, 0.02));
        // never past the note it carries on from; on other patches (a rolled chord) nothing is carried on
        const carriesOn = n.measuredOn === 'takeover' || (result.profile && result.profile.legato);
        if (carriesOn && c.newStartTick < least && !c.held) {
          const by = (tm.toSec(least) - tm.toSec(c.newStartTick)) * 1000;
          c.shiftMs += by; c.predictedDelayMs += by;
          c.newStartTick = least;
          c.newEndTick = Math.max(o.moveEnds ? Math.round(tm.toTick(tm.toSec(n.endTick) + c.shiftMs / 1000)) : n.endTick, least + 1);
          squeezed++;
        }
        p.newEndTick = Math.max(p.newEndTick, c.newStartTick + Math.min(p.note.endTick - n.startTick, ticks(c.newStartTick, 0.05)));
      } else if (result.profile && result.profile.legato) {
        for (let j = i - 1; j >= 0 && j >= i - 8; j--) {
          const q = inTime[j];
          if (q.note.track !== n.track || q.note.ch !== n.ch || q.note.endTick > n.startTick || q.newEndTick <= c.newStartTick) continue;
          q.newEndTick = Math.max(q.newStartTick + 1, c.newStartTick);
          q.trimmed = true;
        }
      }
    });

    // A note moved under the end of the same key's previous note would be cut off: end the earlier note there.
    const lanes = new Map();
    for (const c of changes) {
      const k = c.note.track + ':' + c.note.ch + ':' + c.note.pitch;
      if (!lanes.has(k)) lanes.set(k, []);
      lanes.get(k).push(c);
    }
    for (const lane of lanes.values()) {
      lane.sort((a, b) => a.newStartTick - b.newStartTick);
      for (let i = 0; i + 1 < lane.length; i++) {
        const a = lane[i].note, b = lane[i + 1].note;
        if (a.startTick < b.endTick && b.startTick < a.endTick) continue; // they overlapped as written: leave them so
        if (lane[i].newEndTick > lane[i + 1].newStartTick) {
          lane[i].newEndTick = Math.max(lane[i].newStartTick + 1, lane[i + 1].newStartTick);
          lane[i].trimmed = true;
        }
      }
    }

    // Keyswitches and articulation messages travel with the notes they introduce.
    const moves = new Map(); // event order -> new tick
    const lookback = Math.round(o.controlLookbackBeats * midi.division);
    const ksMax = result.options.keyswitchMax;
    const ksByOn = new Map(result.notes.filter(n => n.keyswitch).map(n => [n.on.order, n]));
    const warnings = [];
    let controlsMoved = 0, crossed = 0;
    midi.tracks.forEach((t, ti) => {
      for (let ch = 0; ch < 16; ch++) {
        const own = changes.filter(c => c.note.track === ti && c.note.ch === ch).sort((a, b) => a.note.startTick - b.note.startTick);
        if (!own.length) continue;
        const starts = own.map(c => c.note.startTick);
        // the latest new start among the notes up to i, and the earliest from i on
        const latest = [], earliest = [];
        own.forEach((c, i) => { latest[i] = Math.max(i ? latest[i - 1] : -Infinity, c.newStartTick); });
        for (let i = own.length - 1; i >= 0; i--) earliest[i] = Math.min(i + 1 < own.length ? earliest[i + 1] : Infinity, own[i].newStartTick);
        const evs = t.events.filter(e => e.kind === 'ch' && (e.status & 0x0f) === ch);
        const ccTicks = new Map();
        for (const e of evs) {
          if ((e.status & 0xf0) !== 0xb0) continue;
          if (!ccTicks.has(e.d1)) ccTicks.set(e.d1, []);
          ccTicks.get(e.d1).push(e.tick);
        }
        const distinct = Array.from(new Set(starts));
        const switches = new Set(Array.from(ccTicks.keys()).filter(cc => isSwitchCC(cc, ccTicks.get(cc), distinct)));
        let previous = -Infinity;
        for (const e of evs) {
          const hi = e.status & 0xf0;
          const ks = isNoteOn(e) && e.d1 <= ksMax ? ksByOn.get(e.order) : null;
          if (!ks && hi !== 0xc0 && hi !== 0xb0) continue;
          let i = 0; // the first note at or after this event
          while (i < starts.length && starts[i] < e.tick) i++;
          let to = e.tick;
          if (hi === 0xb0 && !switches.has(e.d1)) {
            // a played controller moves only when it's written on the note, and never past its own curve
            if (i === starts.length || starts[i] !== e.tick) continue;
            let dt = 0;
            for (let j = i; j < own.length && starts[j] === e.tick; j++) dt = Math.min(dt, own[j].newStartTick - starts[j]);
            if (ccTicks.get(e.d1).some(x => x < e.tick && x >= e.tick + dt)) continue;
            to = e.tick + dt;
          } else {
            const before = i ? latest[i - 1] : -Infinity, after = i < own.length ? earliest[i] : Infinity;
            if (i < own.length) {
              let dt = 0;
              for (let j = i; j < own.length && starts[j] === starts[i]; j++) dt = Math.min(dt, own[j].newStartTick - starts[j]);
              if (starts[i] - e.tick <= Math.max(lookback, -dt)) to = e.tick + dt;
            }
            // after the notes before it and the switches before it, but always ahead of the notes after it
            to = Math.max(to, previous, before + 1);
            if (to > after) { to = after; if (before >= after) crossed++; }
            previous = to;
          }
          if (to === e.tick) continue;
          moves.set(e.order, to);
          if (ks && ks.off) moves.set(ks.off.order, ks.off.tick + to - e.tick);
          controlsMoved++;
        }
      }
    });
    if (crossed) warnings.push('In ' + crossed + (crossed === 1 ? ' place' : ' places') + ' a slow note now starts before the note ahead of it, across a change of articulation, so that note may play the wrong one. Lower the strength, or put the articulations on separate tracks.');

    if (squeezed) warnings.push(squeezed + (squeezed === 1 ? ' connected note follows' : ' connected notes follow') + ' too fast to move the whole way without passing the note before, so ' + (squeezed === 1 ? 'it is' : 'they are') + ' still a little late.');
    if (deaf) warnings.push('This patch doesn\'t get louder or quieter with CC11, so ' + deaf + (deaf === 1 ? ' note was' : ' notes were') + ' left as loud as before. Use Velocity, or map CC11 to volume in the player and learn the profile again.');

    // CC11: each note's correction is added to the expression already in the part, and taken off again
    // where the next note doesn't need it. With no CC11 in the part, notes sit at cc11Base.
    const ccValues = new Map(), cc11Inserts = []; // event order -> new value; { tick, value, track, ch, order }
    midi.tracks.forEach((t, ti) => {
      for (let ch = 0; ch < 16; ch++) {
        const own = changes.filter(c => c.note.track === ti && c.note.ch === ch).sort((a, b) => a.newStartTick - b.newStartTick);
        if (!own.some(c => c.cc11Change)) continue;
        const events = t.events.filter(e => e.kind === 'ch' && e.status === (0xb0 | ch) && e.d1 === 11)
          .map(e => ({ e, tick: moves.has(e.order) ? moves.get(e.order) : e.tick })).sort((a, b) => a.tick - b.tick);
        const drawn = events.length > 0;
        const valueAt = tick => { let v = o.cc11Base; for (const x of events) { if (x.tick > tick) break; v = x.e.d2; } return v; };
        const spans = []; // from each tick on, the correction in force
        let d = drawn ? 0 : null, base = 0;
        const put = (tick, order, always) => {
          const value = correctedCC(valueAt(tick), base, d || 0, curve);
          spans.push({ tick, base, d: d || 0 });
          if (always && !events.some(x => x.tick === tick)) cc11Inserts.push({ tick, value, track: ti, ch, order });
          return value;
        };
        for (const c of own) {
          const want = c.cc11Change;
          const original = ccValueAt(midi, ti, ch, 11, c.note.startTick);
          const at = original === null ? o.cc11Base : original;
          if (want === null) {
            if (d) { d = 0; put(c.newStartTick, c.note.on.order - 0.5, true); }
          } else if (!drawn || want || d) {
            d = want; base = at;
            c.cc11 = put(c.newStartTick, c.note.on.order - 0.5, true);
            c.predictedDeviationDb += curve ? ccDb(curve, c.cc11) - ccDb(curve, at) : (correctedCC(at, at, want) - at) * o.dbPerCC;
          }
        }
        if (drawn && d) {
          const end = own.reduce((m, c) => Math.max(m, c.newEndTick), 0) + midi.division;
          d = 0; put(end, 1e11, true);
        }
        for (const x of events) {
          let s = null;
          for (const y of spans) { if (y.tick > x.tick) break; s = y; }
          if (s && s.d) { const v = correctedCC(x.e.d2, s.base, s.d, curve); if (v !== x.e.d2) ccValues.set(x.e.order, v); }
        }
      }
    });

    const full = curve ? changes.filter(c => c.cc11 === 127 && c.predictedDeviationDb <= -Math.max(0.5, o.toleranceDb)).length : 0;
    if (full) warnings.push(full + (full === 1 ? ' note is' : ' notes are') + ' still too quiet with CC11 at the top, 127. Lower CC11 for a correct note under More Settings (or the part\'s own CC11) to leave room, and turn the track up.');

    // Anything earlier than the start of the file: the whole part moves later by whole bars.
    let minTick = 0;
    for (const c of changes) minTick = Math.min(minTick, c.newStartTick);
    for (const tk of moves.values()) minTick = Math.min(minTick, tk);
    const barsAdded = minTick < 0 ? Math.ceil(-minTick / result.timeSig.barTicks) : 0;

    const timed = changes.filter(c => c.note.found);
    const before = timed.map(c => c.note.delay * 1000);
    const after = timed.map(c => c.predictedDelayMs);
    const devBefore = timed.filter(c => isFinite(c.note.deviationDb)).map(c => c.note.deviationDb);
    const devAfter = timed.filter(c => isFinite(c.predictedDeviationDb)).map(c => c.predictedDeviationDb);
    return {
      options: o, result, changes, moves, ccValues, cc11Inserts, barsAdded, controlsMoved, warnings,
      dbPerVelocity: dbPerVel,
      summary: {
        moved: changes.filter(c => c.shiftMs !== 0).length,
        connected: changes.filter(c => c.note.connected).length,
        velocityChanged: changes.filter(c => c.velChange !== 0).length,
        confidence: ['high', 'medium', 'low'].reduce((m, k) => Object.assign(m, { [k]: timed.filter(c => c.confidence === k).length }), {}),
        held: changes.filter(c => c.held).length,
        velocityHeld: changes.filter(c => c.velocityHeld && !c.held).length,
        cc11Written: changes.filter(c => c.cc11 !== null).length,
        timingSpreadBeforeMs: before.length ? quantile(before, 0.95) - quantile(before, 0.05) : 0,
        timingSpreadAfterMs: after.length ? quantile(after, 0.95) - quantile(after, 0.05) : 0,
        timingOffBeforeMs: before.length ? median(before.map(Math.abs)) : 0,
        timingOffAfterMs: after.length ? median(after.map(v => Math.abs(v - o.targetMs))) : 0,
        loudSdBeforeDb: stdev(devBefore),
        loudSdAfterDb: stdev(devAfter),
      },
    };
  }

  /** Write the plan into a copy of the MIDI file. */
  function applyPlan(p) {
    const midi = p.result.midi;
    const byOrder = new Map();
    for (const c of p.changes) {
      byOrder.set(c.note.on.order, { tick: c.newStartTick, vel: c.newVel });
      if (c.note.off) byOrder.set(c.note.off.order, { tick: c.newEndTick });
    }
    for (const [ord, tk] of p.moves) if (!byOrder.has(ord)) byOrder.set(ord, { tick: tk });
    const shift = p.barsAdded * p.result.timeSig.barTicks;
    const keepAtZero = e => e.kind === 'meta' && e.tick === 0 && [0x51, 0x58, 0x59, 0x03, 0x02, 0x01, 0x00, 0x04, 0x21, 0x20].includes(e.type);
    const tracks = midi.tracks.map((t, ti) => {
      const events = [];
      for (const e of t.events) {
        const ne = Object.assign({}, e);
        const m = byOrder.get(e.order);
        if (m) {
          ne.tick = m.tick;
          if (m.vel !== undefined && isNoteOn(e)) ne.d2 = m.vel;
        }
        if (p.ccValues.has(e.order)) ne.d2 = p.ccValues.get(e.order);
        if (!keepAtZero(e) && !isEOT(e)) ne.tick += shift;
        if (isEOT(e)) ne.tick += shift;
        events.push(ne);
      }
      for (const c of p.cc11Inserts) {
        if (c.track === ti) events.push({ tick: c.tick + shift, kind: 'ch', status: 0xb0 | c.ch, d1: 11, d2: c.value, order: c.order });
      }
      return { events };
    });
    return writeMidi({ format: midi.format, division: midi.division, tracks });
  }

  // -------------------------------------------------------------- verifying

  const VERIFY = { landedMs: 10, changeMs: 3, worksMs: 20 };

  /**
   * Did the fix work? `p` is the plan whose file was rendered, `audio` that render. Every note is measured in it
   * afresh, knowing nothing of what was estimated, and compared with where it was written. Times are ms after
   * the written note. (docs/decisions/0014)
   */
  function verify(p, audio, options) {
    const r = p.result, midi = r.midi, target = p.options.targetMs;
    const fixed = parseMidi(applyPlan(p));
    const o = Object.assign({}, r.options, { audioOffsetMs: 0 }, options || {});
    const ftm = tempoMap(fixed, o.tempoBpm);
    const shift = p.barsAdded * r.timeSig.barTicks;
    const measureAt = offsetMs => analyse(fixed, audio, Object.assign({}, o, { audioOffsetMs: offsetMs, lagMs: null }));
    let offset = o.audioOffsetMs, m = measureAt(offset);
    if (p.barsAdded) {
      // The fixed file starts bars early. The render may start where the part always did instead.
      const other = o.audioOffsetMs - ftm.toSec(shift) * 1000;
      const n = measureAt(other);
      if (pitchMatch(n) > pitchMatch(m)) { offset = other; m = n; }
    }

    // each planned note's own measurement
    const pool = new Map();
    for (const n of m.measured) {
      const k = [n.track, n.ch, n.pitch, n.startTick].join(':');
      if (!pool.has(k)) pool.set(k, []);
      pool.get(k).push(n);
    }
    const notes = p.changes.map(c => {
      const n = c.note, q = pool.get([n.track, n.ch, n.pitch, Math.max(0, c.newStartTick + shift)].join(':'));
      const heard = q && q.length ? q.shift() : null;
      const v = { change: c, note: n, moved: Math.abs(c.shiftMs) >= 0.5, judged: false, outcome: 'unsure', why: 'it was not found in the render' };
      if (!n.found) { v.why = 'it was not measured the first time either'; return v; }
      v.estimatedMs = c.predictedDelayMs;
      if (!heard || !heard.found) return v;
      // How well this one could be measured. That it differs from its neighbours is a result, not a doubt.
      const trust = renderConfidence(Object.assign({}, heard, { farMs: 0 }), false);
      if (trust.confidence === 'low') { v.why = trust.why; return v; }
      v.judged = true; v.why = '';
      v.heard = heard;
      v.measuredMs = (heard.onset - ftm.toSec(n.startTick + shift) - offset / 1000) * 1000;
      // Without the fix: as the first render had it, or, from a profile, this same sound had its note not moved.
      v.beforeMs = r.profile ? v.measuredMs - c.shiftMs : n.delay * 1000;
      const off = Math.abs(v.measuredMs - target), was = Math.abs(v.beforeMs - target);
      v.outcome = !v.moved ? 'left' : off <= VERIFY.landedMs ? 'landed' : off < was - VERIFY.changeMs ? 'closer' : off > was + VERIFY.changeMs ? 'further' : 'same';
      return v;
    });
    const judged = notes.filter(v => v.judged), moved = judged.filter(v => v.moved);

    // Loudness, against what each note was written to be: its first velocity and expression, not the new ones.
    const loud = judged.filter(v => isFinite(v.heard.loudDb) && isFinite(v.note.deviationDb));
    const fit = fitLoudness(loud.map(v => ({
      pitch: v.note.pitch, vel: v.note.vel, loudDb: v.heard.loudDb,
      cc1: ccValueAt(midi, v.note.track, v.note.ch, 1, v.note.startTick), cc11: ccValueAt(midi, v.note.track, v.note.ch, 11, v.note.startTick),
    })));
    if (fit.fitted) loud.forEach((v, i) => { v.loudnessDb = v.heard.loudDb - fit.expected[i]; });

    const offBy = (list, key) => median(list.map(v => Math.abs(v[key] - target)));
    const spreadOf = key => (judged.length ? quantile(judged.map(v => v[key]), 0.95) - quantile(judged.map(v => v[key]), 0.05) : NaN);
    const count = k => notes.filter(v => v.outcome === k).length;
    const s = {
      notes: notes.length, judged: judged.length, moved: moved.length, onGrid: judged.filter(v => Math.abs(v.measuredMs - target) <= VERIFY.landedMs).length,
      landed: count('landed'), closer: count('closer'), same: count('same'), further: count('further'), left: count('left'), unsure: count('unsure'),
      offBeforeMs: offBy(judged, 'beforeMs'), offEstimatedMs: offBy(judged, 'estimatedMs'), offMeasuredMs: offBy(judged, 'measuredMs'),
      spreadBeforeMs: spreadOf('beforeMs'), spreadEstimatedMs: spreadOf('estimatedMs'), spreadMeasuredMs: spreadOf('measuredMs'),
      loudBeforeDb: fit.fitted ? stdev(loud.map(v => v.note.deviationDb)) : NaN,
      loudEstimatedDb: fit.fitted ? stdev(loud.map(v => v.change.predictedDeviationDb).filter(isFinite)) : NaN,
      loudMeasuredDb: fit.fitted ? stdev(loud.map(v => v.loudnessDb)) : NaN,
    };
    const out = { notes, summary: s, result: m, offsetMs: offset, problem: null, lagMs: 0, timing: null, volume: null };

    // Something wrong with the test itself comes before any verdict.
    const big = moved.filter(v => Math.abs(v.change.shiftMs) >= 10);
    const apart = (list, a, b) => median(list.map(v => Math.abs(v[a] - v[b])));
    const drift = judged.map(v => v.measuredMs - v.estimatedMs);
    if (judged.length < Math.max(3, notes.filter(v => v.note.found).length / 2)) out.problem = 'few';
    else if (big.length >= 3 && !r.profile && apart(big, 'measuredMs', 'beforeMs') < 0.4 * apart(big, 'measuredMs', 'estimatedMs')) out.problem = 'unfixed';
    // (A profile's delays are known note by note, so the original matches them closely; a fix that fell short only roughly.)
    else if (big.length >= 3 && r.profile && quantile(big.map(v => Math.abs(v.measuredMs - v.note.delay * 1000)), 0.75) < Math.min(10, 0.4 * apart(big, 'measuredMs', 'estimatedMs'))) out.problem = 'unfixed';
    else if (judged.length >= 4 && Math.abs(median(drift)) > 8 && drift.filter(d => Math.abs(d - median(drift)) < 8).length >= 0.9 * drift.length) { out.problem = 'lag'; out.lagMs = median(drift); }
    if (out.problem) return out;
    if (moved.length) {
      const was = offBy(moved, 'beforeMs'), now = offBy(moved, 'measuredMs');
      out.timing = now <= was - Math.max(VERIFY.changeMs, was * 0.2) ? (now <= VERIFY.worksMs ? 'better' : 'partly') : now >= was + VERIFY.changeMs ? 'worse' : 'little';
    }
    if (fit.fitted && p.changes.some(c => c.velChange || c.cc11Change)) {
      out.volume = s.loudMeasuredDb < s.loudBeforeDb * 0.85 ? 'better' : s.loudMeasuredDb > s.loudBeforeDb * 1.15 ? 'worse' : 'little';
    }
    return out;
  }

  // --------------------------------------------------------------- profiles

  /**
   * A learned profile: from the render of calibrationMidi(), every key at every velocity measured
   * on its own. Saved as JSON; used to fix any part played on the same patch without rendering it.
   */
  function learnProfile(result, name) {
    const groups = new Map();
    for (const n of result.measured) {
      if (!n.found) continue;
      const k = n.pitch + ':' + n.vel;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(n);
    }
    const entries = [];
    for (const g of groups.values()) {
      const ms = key => +(median(g.map(n => n[key]).filter(isFinite)) * 1000).toFixed(2);
      entries.push({
        pitch: g[0].pitch, vel: g[0].vel,
        delayMs: +(median(g.map(n => n.delay)) * 1000).toFixed(2),
        startMs: ms('startDelay'), attackMs: ms('attackDelay'), peakMs: ms('peakDelay'),
        loudDb: +median(g.map(n => n.loudDb)).toFixed(2),
        deviationDb: isFinite(median(g.map(n => n.deviationDb))) ? +median(g.map(n => n.deviationDb)).toFixed(2) : 0,
        spreadMs: +(range(g.map(n => n.delay)) * 1000).toFixed(2),
        spreadDb: +range(g.map(n => n.loudDb)).toFixed(2),
        atEdge: g.some(n => n.atEdge) || undefined,
        takes: g.length,
      });
    }
    entries.sort((a, b) => a.pitch - b.pitch || a.vel - b.vel);
    if (!entries.length) throw new Error('No notes were found in the test render.');
    return {
      kind: 'note-position-volume-fixer/profile', version: 1,
      name: name || 'Untitled', created: new Date().toISOString(),
      alignTo: result.options.alignTo,
      dbPerVelocity: result.model.dbPerVelocity,
      notFound: result.measured.filter(n => !n.found).map(n => ({ pitch: n.pitch, vel: n.vel })),
      expression: learnExpression(result.expression || []),
      legato: learnLegato(result.legato || []),
      entries,
    };
  }

  function checkProfile(p) {
    if (!p || p.kind !== 'note-position-volume-fixer/profile' || !Array.isArray(p.entries) || !p.entries.length) {
      throw new Error("This isn't a profile saved by Note Position & Volume Fixer.");
    }
    return p;
  }

  /** Delay and loudness deviation for any key and velocity, between the ones measured. */
  function profileAt(p, pitch, vel) {
    const pitches = Array.from(new Set(p.entries.map(e => e.pitch))).sort((a, b) => a - b);
    let lo = pitches[0], hi = pitches[pitches.length - 1];
    const outside = pitch < lo || pitch > hi;
    for (const q of pitches) { if (q <= pitch) lo = q; }
    for (let i = pitches.length - 1; i >= 0; i--) { if (pitches[i] >= pitch) hi = pitches[i]; }
    if (pitch < pitches[0]) hi = lo = pitches[0];
    if (pitch > pitches[pitches.length - 1]) hi = lo = pitches[pitches.length - 1];
    const atKey = (q) => {
      const row = p.entries.filter(e => e.pitch === q).sort((a, b) => a.vel - b.vel);
      let a = row[0], b = row[row.length - 1];
      for (const e of row) { if (e.vel <= vel) a = e; }
      for (let i = row.length - 1; i >= 0; i--) { if (row[i].vel >= vel) b = row[i]; }
      if (vel < row[0].vel) b = a = row[0];
      if (vel > row[row.length - 1].vel) a = b = row[row.length - 1];
      const f = b.vel === a.vel ? 0 : (vel - a.vel) / (b.vel - a.vel);
      return { delayMs: a.delayMs + f * (b.delayMs - a.delayMs), deviationDb: a.deviationDb + f * (b.deviationDb - a.deviationDb) };
    };
    const A = atKey(lo), B = atKey(hi);
    const f = hi === lo ? 0 : (pitch - lo) / (hi - lo);
    return {
      delayMs: A.delayMs + f * (B.delayMs - A.delayMs),
      // a key's own fault is its own: between measured keys there is nothing to correct
      deviationDb: lo === pitch ? A.deviationDb : (hi === pitch ? B.deviationDb : 0),
      exact: lo === pitch || hi === pitch,
      outside,
    };
  }

  /** The same shape analyse() returns, filled in from a profile instead of a render. */
  function fromProfile(midi, profile, options) {
    checkProfile(profile);
    const o = Object.assign({}, ANALYSE_DEFAULTS, options || {}, { audioOffsetMs: 0, alignTo: profile.alignTo });
    const tm = tempoMap(midi, o.tempoBpm);
    const all = collectNotes(midi).filter(n => o.track < 0 || n.track === o.track).map(n => Object.assign(n, {
      t: tm.toSec(n.startTick), tEnd: tm.toSec(n.endTick), keyswitch: n.pitch <= o.keyswitchMax,
    }));
    const notes = all.filter(n => !n.keyswitch);
    if (!notes.length) throw new Error('The MIDI file has no notes to fix.');
    // A profile measured on CC1 (long notes on the mod wheel) is looked up by each note's CC1, not its velocity.
    const byCC1 = profile.dynamics === 'cc1';
    for (const n of notes) {
      n.level = byCC1 ? ccValueAt(midi, n.track, n.ch, 1, n.startTick) : n.vel;
      if (n.level === null) n.level = 100;
      const at = profileAt(profile, n.pitch, n.level);
      n.found = true;
      n.delay = at.delayMs / 1000;
      n.deviationDb = at.deviationDb;
      if (!byCC1) n.delayAt = v => profileAt(profile, n.pitch, v).delayMs / 1000;
      n.confidenceAt = (level, volume) => profileConfidence(profile, n.pitch, level, volume);
      n.measuredOn = 'profile';
      n.check = at.outside;
      n.overlapped = false;
    }
    // Connected notes: late by their transition, not by the key played on its own.
    joinNotes(notes);
    let oneWay = 0;
    for (const n of notes) {
      const from = n.joins && n.joins.pitch, at = from !== null && legatoAt(profile, from, n.pitch, n.vel);
      if (!at && n.joins && profile.legato) { // no transition heard going this way: as if alone, but not trusted as much
        const alone = n.confidenceAt;
        n.confidenceAt = (level, volume) => lower(alone(level, volume), { confidence: 'medium', why: 'no transition in its direction was heard in the test' });
        oneWay++;
      }
      if (!at) continue;
      n.connected = true;
      n.delay = at.delayMs / 1000;
      n.delayAt = v => legatoAt(profile, from, n.pitch, v).delayMs / 1000;
      n.confidenceAt = () => legatoConfidence(profile, from, n.pitch, n.vel, n.t - n.joins.t);
      n.measuredOn = 'legato';
    }
    // overlapping notes can't take CC11 one at a time
    const byStart = notes.slice().sort((a, b) => a.t - b.t);
    for (let i = 0; i < byStart.length; i++) {
      for (let j = i + 1; j < byStart.length && byStart[j].t < byStart[i].tEnd - 0.005; j++) { byStart[i].overlapped = byStart[j].overlapped = true; }
    }
    const outside = notes.filter(n => n.check).length;
    const warnings = outside ? [outside + (outside === 1 ? ' note is' : ' notes are') + " outside the profile's range and use its nearest key."] : [];
    if (oneWay) {
      warnings.push(oneWay + (oneWay === 1 ? ' connected note goes' : ' connected notes go') + ' up or down where the test heard no transitions that way, so ' +
        (oneWay === 1 ? 'it was' : 'they were') + ' placed as if played alone. Measure the patch again, and listen to ' + (oneWay === 1 ? 'it.' : 'them.'));
    }
    const delays = notes.map(n => n.delay);
    return {
      version: VERSION, options: o, midi, tempo: tm, timeSig: timeSignature(midi),
      notes: all, measured: notes, typicalDelay: median(delays), polyphonic: false, metric: 'profile',
      model: { fitted: false, terms: [], dbPerVelocity: profile.dbPerVelocity },
      warnings, profile, preferCC11: byCC1,
      stats: {
        notes: notes.length, found: notes.length,
        medianMs: median(delays) * 1000,
        minMs: Math.min.apply(null, delays) * 1000, maxMs: Math.max.apply(null, delays) * 1000,
        spreadMs: (quantile(delays, 0.95) - quantile(delays, 0.05)) * 1000,
        sdMs: stdev(delays) * 1000,
        loudSdDb: stdev(notes.map(n => n.deviationDb)),
      },
    };
  }

  // ------------------------------------------------------- test helpers

  /** Seconds a calibration part lasts. */
  function calibrationLength(o) {
    o = Object.assign({ bpm: 120, noteBeats: 0.5, gapBeats: 1.5 }, o || {});
    const pairs = o.legato ? legatoPairs(o.low === undefined ? 48 : o.low, o.high === undefined ? 72 : o.high).length * LEGATO.velocities.length * (o.repeats || 1) : 0;
    return (8 + (calibrationNotes(o) - 2 * pairs) * (o.noteBeats + o.gapBeats) + (pairs ? 3 : 0)) * 60 / o.bpm + pairs * (2 * LEGATO.held + LEGATO.rest);
  }

  /** How many notes it plays. */
  function calibrationNotes(o) {
    o = Object.assign({ low: 48, high: 72, step: 1, velocities: [40, 80, 120], repeats: 1, expression: false, legato: false }, o || {});
    const keys = Math.floor((o.high - o.low) / o.step) + 1;
    return (keys * o.velocities.length + (o.expression ? expressionKeys(o.low, o.high).length * EXPRESSION.values.length : 0)
      + (o.legato ? 2 * legatoPairs(o.low, o.high).length * LEGATO.velocities.length : 0)) * o.repeats;
  }

  /** A calibration part: every pitch in a range at several velocities, each note on its own. */
  function calibrationMidi(o) {
    o = Object.assign({ low: 48, high: 72, step: 1, velocities: [40, 80, 120], repeats: 1, bpm: 120, noteBeats: 0.5, gapBeats: 1.5, ppq: 480, channel: 0, keyswitch: null, expression: false, legato: false }, o || {});
    const events = [];
    let order = 0;
    const uspq = Math.round(60e6 / o.bpm);
    events.push({ tick: 0, kind: 'meta', type: 0x51, data: new Uint8Array([(uspq >> 16) & 255, (uspq >> 8) & 255, uspq & 255]), order: order++ });
    events.push({ tick: 0, kind: 'meta', type: 0x58, data: new Uint8Array([4, 2, 24, 8]), order: order++ });
    events.push({ tick: 0, kind: 'meta', type: 0x03, data: new Uint8Array(Array.from('Test notes', ch => ch.charCodeAt(0))), order: order++ });
    if (o.keyswitch !== null && o.keyswitch !== undefined) {
      // the articulation, chosen during the empty first bar
      events.push({ tick: o.ppq * 2, kind: 'ch', status: 0x90 | o.channel, d1: o.keyswitch, d2: 100, order: order++ });
      events.push({ tick: o.ppq * 2 + o.ppq / 4, kind: 'ch', status: 0x80 | o.channel, d1: o.keyswitch, d2: 64, order: order++ });
    }
    const cc11 = (at, value) => events.push({ tick: at, kind: 'ch', status: 0xb0 | o.channel, d1: 11, d2: value, order: order++ });
    if (o.expression) cc11(o.ppq, 127);
    let tick = o.ppq * 4; // one empty bar first
    const play = (p, v) => {
      for (let r = 0; r < o.repeats; r++) {
        events.push({ tick, kind: 'ch', status: 0x90 | o.channel, d1: p, d2: v, order: order++ });
        events.push({ tick: tick + Math.round(o.noteBeats * o.ppq), kind: 'ch', status: 0x80 | o.channel, d1: p, d2: 64, order: order++ });
        tick += Math.round((o.noteBeats + o.gapBeats) * o.ppq);
      }
    };
    for (const v of o.velocities) for (let p = o.low; p <= o.high; p += o.step) play(p, v);
    if (o.expression) {
      // Loudest first: turned up, CC11 would swell the last note's tail into what looks like a new note.
      const vel = o.velocities[Math.floor(o.velocities.length / 2)];
      events.push({ tick: tick - o.ppq / 2, kind: 'meta', type: 0x06, data: new Uint8Array(Array.from(EXPRESSION_MARK, ch => ch.charCodeAt(0))), order: order++ });
      for (const value of EXPRESSION.values) {
        cc11(tick - o.ppq / 2, value);
        for (const p of expressionKeys(o.low, o.high)) play(p, vel);
      }
      cc11(tick + o.ppq * 2, 127); // the instrument is left at full level
    }
    if (o.legato) {
      const sec = s => Math.round(s * o.bpm / 60 * o.ppq);
      tick += o.ppq * 3;
      events.push({ tick: tick - o.ppq / 2, kind: 'meta', type: 0x06, data: new Uint8Array(Array.from(LEGATO_MARK, ch => ch.charCodeAt(0))), order: order++ });
      const note = (at, p, v, len) => events.push({ tick: at, kind: 'ch', status: 0x90 | o.channel, d1: p, d2: v, order: order++ }, { tick: at + len, kind: 'ch', status: 0x80 | o.channel, d1: p, d2: 64, order: order++ });
      for (const v of LEGATO.velocities) for (const q of legatoPairs(o.low, o.high)) for (let r = 0; r < o.repeats; r++) {
        note(tick, q.from, v, sec(LEGATO.held + LEGATO.overlap));
        note(tick + sec(LEGATO.held), q.to, v, sec(LEGATO.held));
        tick += sec(2 * LEGATO.held + LEGATO.rest);
      }
    }
    events.push({ tick: tick + o.ppq * 4, kind: 'meta', type: 0x2f, data: new Uint8Array(0), order: order++ });
    return writeMidi({ format: 0, division: o.ppq, tracks: [{ events }] });
  }

  function encodeWav(data, fs) {
    const n = data.length;
    const b = new Uint8Array(44 + n * 4);
    const dv = new DataView(b.buffer);
    const s = (p, t) => { for (let i = 0; i < 4; i++) b[p + i] = t.charCodeAt(i); };
    s(0, 'RIFF'); dv.setUint32(4, 36 + n * 4, true); s(8, 'WAVE');
    s(12, 'fmt '); dv.setUint32(16, 16, true); dv.setUint16(20, 3, true); dv.setUint16(22, 1, true);
    dv.setUint32(24, fs, true); dv.setUint32(28, fs * 4, true); dv.setUint16(32, 4, true); dv.setUint16(34, 32, true);
    s(36, 'data'); dv.setUint32(40, n * 4, true);
    for (let i = 0; i < n; i++) dv.setFloat32(44 + i * 4, data[i], true);
    return b;
  }

  return {
    VERSION,
    parseMidi, writeMidi, collectNotes, noteTracks, tempoMap, timeSignature, noteName, position,
    decodeAudio, kWeight, envelope,
    analyse, plan, applyPlan, verify, VERIFY,
    learnProfile, checkProfile, profileAt, profileConfidence, CONFIDENCE, fromProfile,
    takeover, legatoAt,
    calibrationMidi, calibrationLength, calibrationNotes, expressionOf, encodeWav,
    ANALYSE_DEFAULTS, PLAN_DEFAULTS,
    _internal: { median, quantile, stdev, robustFit, findOnset, harmonicPower, loudness },
  };
});
