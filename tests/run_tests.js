#!/usr/bin/env node
/*
 * The engine's tests. No dependencies: `node tests/run_tests.js`.
 *
 * Most use the made-up library in synth.js, whose right answers are known:
 * each test renders a part, measures it, fixes it, renders the fixed part and
 * checks the sound now lands on the grid ("true after" below is measured
 * against the library's own numbers, not against the tool's opinion of
 * itself).
 */
'use strict';
const NPVF = require('../src/engine.js');
const S = require('./synth.js');

let passed = 0, failed = 0;
// `node run_tests.js 2/3` runs every third test from the second: all three together are the whole suite.
const [part_, parts_] = (process.argv[2] || '1/1').split('/').map(Number);
let turn_ = 0;
function test(name, fn) {
  if (turn_++ % parts_ !== part_ - 1) return;
  try { fn(); passed++; console.log('  ok   ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e && e.message)); }
}
function ok(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
function near(a, b, tol, msg) { ok(Math.abs(a - b) <= tol, (msg || '') + ' expected ' + b + ' ± ' + tol + ', got ' + a); }
const med = a => { const s = a.slice().sort((x, y) => x - y); return s.length ? s[s.length >> 1] : NaN; };
const max = a => a.reduce((m, v) => Math.max(m, v), -Infinity);

const LINE = [60, 62, 64, 65, 67, 69, 71, 72, 71, 69, 67, 65, 64, 62, 60, 64, 67, 72, 67, 64];
const eighths = (shift) => LINE.map((p, i) => ({ beat: 4 + i * 0.5, beats: 0.25, pitch: p + (shift || 0), vel: [70, 90, 110][i % 3] }));
const trueAfter = p => p.changes.filter(c => c.note.found).map(c => Math.abs(c.shiftMs + S.expectedOnsetMs(c.note.pitch, c.newVel)));
const CHORDS = [[48, 52, 55], [50, 53, 57], [52, 55, 59], [53, 57, 60], [55, 59, 62], [48, 52, 55]];
const chordPart = () => { const l = []; CHORDS.forEach((c, i) => c.forEach(p => l.push({ beat: 4 + i * 2, beats: 1.5, pitch: p, vel: 90 }))); return l; };

console.log('MIDI');

test('a file reads back exactly as written', () => {
  const bytes = S.part(eighths());
  const again = NPVF.writeMidi(NPVF.parseMidi(bytes));
  ok(Buffer.compare(Buffer.from(bytes), Buffer.from(again)) === 0, 'bytes differ');
});

test('running status, format 1 and several tracks are read', () => {
  const b = [0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 1, 0, 2, 0, 96,
    0x4d, 0x54, 0x72, 0x6b, 0, 0, 0, 11, 0, 0xff, 0x51, 3, 0x07, 0xa1, 0x20, 0, 0xff, 0x2f, 0,
    0x4d, 0x54, 0x72, 0x6b, 0, 0, 0, 17, 0, 0x90, 60, 100, 48, 62, 90, 48, 60, 0, 0, 62, 0, 0, 0xff, 0x2f, 0];
  const midi = NPVF.parseMidi(Uint8Array.from(b));
  const notes = NPVF.collectNotes(midi);
  ok(notes.length === 2, 'two notes, got ' + notes.length);
  ok(notes[0].pitch === 60 && notes[0].endTick === 96 && notes[1].pitch === 62 && notes[1].startTick === 48, 'pairs');
  near(NPVF.tempoMap(midi).bpmAtStart, 120, 1e-9);
});

test('ticks and seconds convert both ways across a tempo change', () => {
  const ev = [
    { tick: 0, kind: 'meta', type: 0x51, data: Uint8Array.from([0x07, 0xa1, 0x20]), order: 0 }, // 120
    { tick: 960, kind: 'meta', type: 0x51, data: Uint8Array.from([0x0f, 0x42, 0x40]), order: 1 }, // 60
  ];
  const tm = NPVF.tempoMap({ division: 480, tracks: [{ events: ev }] });
  near(tm.toSec(960), 1, 1e-9);
  near(tm.toSec(1440), 2, 1e-9);
  near(tm.toTick(1.5), 1200, 1e-6);
  near(tm.toTick(-0.1), -96, 1e-6, 'before the start');
});

test('note names follow Ableton and Cubase (middle C is C3)', () => {
  ok(NPVF.noteName(60) === 'C3' && NPVF.noteName(21) === 'A-1' && NPVF.noteName(61) === 'C#3');
});

console.log('Audio files');

function wav(bits, float, channels, frames) {
  const bps = bits / 8, n = frames * channels;
  const b = Buffer.alloc(44 + n * bps);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * bps, 4); b.write('WAVE', 8); b.write('fmt ', 12);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(float ? 3 : 1, 20); b.writeUInt16LE(channels, 22);
  b.writeUInt32LE(44100, 24); b.writeUInt32LE(44100 * channels * bps, 28); b.writeUInt16LE(channels * bps, 32); b.writeUInt16LE(bits, 34);
  b.write('data', 36); b.writeUInt32LE(n * bps, 40);
  for (let i = 0; i < frames; i++) for (let c = 0; c < channels; c++) {
    const v = (c === 0 ? 0.5 : -0.25) * (i % 2 ? -1 : 1), p = 44 + (i * channels + c) * bps;
    if (float) b.writeFloatLE(v, p);
    else if (bits === 16) b.writeInt16LE(Math.round(v * 32767), p);
    else if (bits === 24) b.writeIntLE(Math.round(v * 8388607), p, 3);
  }
  return b;
}

test('WAV: 16-bit, 24-bit and float, stereo mixed to mono', () => {
  for (const [bits, float] of [[16, false], [24, false], [32, true]]) {
    const a = NPVF.decodeAudio(wav(bits, float, 2, 10));
    ok(a.sampleRate === 44100 && a.data.length === 10, bits + '-bit length');
    near(a.data[0], 0.125, 1e-3, bits + '-bit value');
    near(a.data[1], -0.125, 1e-3, bits + '-bit value');
  }
});

test('AIFF: 16-bit big-endian at 48 kHz', () => {
  const frames = 4, b = Buffer.alloc(12 + 26 + 16 + frames * 2);
  b.write('FORM', 0); b.writeUInt32BE(b.length - 8, 4); b.write('AIFF', 8);
  b.write('COMM', 12); b.writeUInt32BE(18, 16); b.writeUInt16BE(1, 20); b.writeUInt32BE(frames, 22); b.writeUInt16BE(16, 26);
  Buffer.from([0x40, 0x0e, 0xbb, 0x80, 0, 0, 0, 0, 0, 0]).copy(b, 28); // 48000
  b.write('SSND', 38); b.writeUInt32BE(8 + frames * 2, 42); b.writeUInt32BE(0, 46); b.writeUInt32BE(0, 50);
  for (let i = 0; i < frames; i++) b.writeInt16BE(i * 8192, 54 + i * 2);
  const a = NPVF.decodeAudio(b);
  ok(a.sampleRate === 48000, 'rate ' + a.sampleRate);
  near(a.data[2], 0.5, 1e-4);
});

test('anything else is refused with a reason', () => {
  let msg = '';
  try { NPVF.decodeAudio(Buffer.from('ID3 not a wav at all')); } catch (e) { msg = e.message; }
  ok(/WAV or AIFF/.test(msg), msg);
});

console.log('Finding notes in a render');

const line = S.part(eighths());
const lineAudio = S.render(line);
const lineResult = NPVF.analyse(NPVF.parseMidi(line), lineAudio);

test('a staccato line: nearly every note found, to within a few ms', () => {
  ok(lineResult.stats.found >= 19, 'found ' + lineResult.stats.found);
  const err = lineResult.measured.filter(n => n.found).map(n => Math.abs(n.delay * 1000 - S.expectedOnsetMs(n.pitch, n.vel)));
  ok(med(err) <= 2, 'median error ' + med(err));
  ok(max(err) <= 10, 'worst error ' + max(err));
});

test('the fixed line, rendered again, lands on the grid', () => {
  const p = NPVF.plan(lineResult);
  const t = trueAfter(p);
  ok(med(t) <= 3, 'median ' + med(t));
  ok(max(t) <= 12, 'worst ' + max(t));
  const again = NPVF.analyse(NPVF.parseMidi(line), S.render(NPVF.applyPlan(p)));
  ok(Math.abs(again.stats.medianMs) <= 3, 'measured median after ' + again.stats.medianMs);
});

test('the louder and quieter keys are the ones flagged, by about the right amount', () => {
  for (const [pitch, fault] of Object.entries(S.LIBRARY.faults)) {
    const devs = lineResult.measured.filter(n => n.found && n.pitch === +pitch).map(n => n.deviationDb);
    ok(devs.length, 'key ' + pitch + ' measured');
    near(med(devs), fault, 1.5, 'key ' + pitch);
  }
  const clean = lineResult.measured.filter(n => n.found && !S.LIBRARY.faults[n.pitch]).map(n => Math.abs(n.deviationDb));
  ok(med(clean) < 1, 'clean keys median ' + med(clean));
});

test('velocity changes even the loudness out when rendered again', () => {
  const p = NPVF.plan(lineResult, { timingMode: 'off' });
  ok(p.summary.velocityChanged >= 8, 'changed ' + p.summary.velocityChanged);
  const again = NPVF.analyse(NPVF.parseMidi(line), S.render(NPVF.applyPlan(p)));
  ok(again.stats.loudSdDb < lineResult.stats.loudSdDb / 3, lineResult.stats.loudSdDb + ' -> ' + again.stats.loudSdDb);
});

test('low and high registers', () => {
  for (const shift of [-24, 19]) {
    const m = S.part(eighths(shift));
    const r = NPVF.analyse(NPVF.parseMidi(m), S.render(m));
    ok(r.stats.found >= 18, 'shift ' + shift + ' found ' + r.stats.found);
    const t = trueAfter(NPVF.plan(r));
    ok(med(t) <= 4 && max(t) <= 20, 'shift ' + shift + ' median ' + med(t) + ' worst ' + max(t));
  }
});

test('fast sixteenths, each sound starting after the next note is written', () => {
  const list = LINE.concat(LINE).map((p, i) => ({ beat: 4 + i * 0.25, beats: 0.125, pitch: p, vel: [70, 90, 110][i % 3] }));
  const m = S.part(list, { bpm: 140 });
  const r = NPVF.analyse(NPVF.parseMidi(m), S.render(m));
  ok(r.stats.found >= 30, 'found ' + r.stats.found);
  const t = trueAfter(NPVF.plan(r));
  ok(med(t) <= 4, 'median ' + med(t));
});

test('legato, each note overlapping the next', () => {
  const m = S.part(LINE.map((p, i) => ({ beat: 4 + i, beats: 1.05, pitch: p, vel: [70, 90, 110][i % 3] })));
  const r = NPVF.analyse(NPVF.parseMidi(m), S.render(m));
  ok(r.stats.found >= 18, 'found ' + r.stats.found);
  const t = trueAfter(NPVF.plan(r));
  ok(med(t) <= 8 && max(t) <= 15, 'median ' + med(t) + ' worst ' + max(t));
});

test('a chord is heard as one attack and its notes move together', () => {
  const m = S.part(chordPart());
  const r = NPVF.analyse(NPVF.parseMidi(m), S.render(m));
  ok(r.chords === CHORDS.length, 'chords ' + r.chords);
  const p = NPVF.plan(r);
  for (let i = 0; i < CHORDS.length; i++) {
    const cs = p.changes.filter(c => c.note.chord === p.changes[i * 3].note.chord);
    const heard = cs.map(c => c.note.onset * 1000 + c.shiftMs);
    ok(max(heard) - Math.min.apply(null, heard) < 0.6, 'chord ' + i + ' notes land together');
    const first = Math.min.apply(null, cs.map(c => c.shiftMs + S.expectedOnsetMs(c.note.pitch, c.newVel)));
    ok(Math.abs(first) <= 10, 'chord ' + i + ' first attack at ' + first);
  }
});

test('repeated notes on one key', () => {
  const m = S.part(Array.from({ length: 16 }, (_, i) => ({ beat: 4 + i * 0.5, beats: 0.2, pitch: 62, vel: [60, 100][i % 2] })));
  const r = NPVF.analyse(NPVF.parseMidi(m), S.render(m));
  ok(r.stats.found === 16, 'found ' + r.stats.found);
  ok(max(trueAfter(NPVF.plan(r))) <= 3);
});

test('an unpitched sound is measured on the whole sound', () => {
  const m = S.part(Array.from({ length: 12 }, (_, i) => ({ beat: 4 + i * 0.5, beats: 0.2, pitch: 60, vel: 100 })));
  const fs = 48000, out = new Float32Array(fs * 6);
  let s = 7;
  const rnd = () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff - 0.5; };
  for (let i = 0; i < 12; i++) {
    const t0 = 2 + i * 0.25 + 0.06 + 0.002 * i;
    for (let k = 0; k < fs * 0.1; k++) out[Math.floor(t0 * fs) + k] += rnd() * Math.exp(-k / fs * 40);
  }
  const r = NPVF.analyse(NPVF.parseMidi(m), { sampleRate: fs, data: out });
  ok(r.stats.found === 12, 'found ' + r.stats.found);
  r.measured.forEach((n, i) => near(n.delay * 1000, 60 + 2 * i, 2, 'note ' + i));
});

test('"Start of sound" finds the earliest sound, before the attack', () => {
  const r = NPVF.analyse(NPVF.parseMidi(line), lineAudio, { alignTo: 'start' });
  const diffs = r.measured.filter(n => n.found).map(n => n.delay * 1000 - S.LIBRARY.delayMs(n.pitch, n.vel));
  ok(med(diffs) >= -1 && med(diffs) <= 8, 'median after sample start ' + med(diffs));
  const att = lineResult.measured.filter(n => n.found).map(n => n.delay);
  ok(med(r.measured.filter(n => n.found).map(n => n.delay)) < med(att), 'earlier than the attack');
});

test('audio that starts later than the MIDI can be lined up', () => {
  const pad = Math.round(0.5 * lineAudio.sampleRate);
  const data = new Float32Array(lineAudio.data.length + pad);
  data.set(lineAudio.data, pad);
  const r = NPVF.analyse(NPVF.parseMidi(line), { sampleRate: lineAudio.sampleRate, data }, { audioOffsetMs: 500 });
  near(r.stats.medianMs, lineResult.stats.medianMs, 0.5);
});

test('audio that starts too early gets a warning', () => {
  const cut = Math.round(0.15 * lineAudio.sampleRate);
  const r = NPVF.analyse(NPVF.parseMidi(line), { sampleRate: lineAudio.sampleRate, data: lineAudio.data.subarray(cut) }, { maxDelayMs: 400 });
  ok(r.warnings.some(w => /before the first note/.test(w)), r.warnings.join(' | '));
});

console.log('Writing the fixed file');

test('notes moved before the start push the part later by whole bars', () => {
  const m = S.part([{ beat: 0, beats: 0.5, pitch: 60, vel: 90 }, { beat: 1, beats: 0.5, pitch: 62, vel: 90 }]);
  const r = NPVF.analyse(NPVF.parseMidi(m), S.render(m));
  const p = NPVF.plan(r);
  ok(p.barsAdded === 1, 'bars ' + p.barsAdded);
  const out = NPVF.parseMidi(NPVF.applyPlan(p));
  const notes = NPVF.collectNotes(out);
  ok(notes[0].startTick > 0 && notes[0].startTick < 1920, 'first note ' + notes[0].startTick);
  const tempo = out.tracks[0].events.find(e => e.kind === 'meta' && e.type === 0x51);
  ok(tempo.tick === 0, 'tempo stays at the start');
});

test('a keyswitch moves ahead of the note it switches', () => {
  const m = S.part([{ beat: 4, beats: 0.5, pitch: 60, vel: 90 }, { beat: 4, beats: 0.1, pitch: 12, vel: 100 }, { beat: 6, beats: 0.5, pitch: 62, vel: 90 }]);
  const r = NPVF.analyse(NPVF.parseMidi(m), S.render(m), { keyswitchMax: 23 });
  ok(r.measured.length === 2, 'keyswitch not measured');
  const out = NPVF.collectNotes(NPVF.parseMidi(NPVF.applyPlan(NPVF.plan(r))));
  const ks = out.find(n => n.pitch === 12), n60 = out.find(n => n.pitch === 60);
  ok(n60.startTick < 1920, 'note moved');
  ok(ks.startTick <= n60.startTick, 'keyswitch at ' + ks.startTick + ', note at ' + n60.startTick);
});

test('an articulation CC on the note moves with it; a CC1 curve elsewhere stays', () => {
  const extra = [{ beat: 4, kind: 'ch', status: 0xb0, d1: 32, d2: 5 }, { beat: 3.9, kind: 'ch', status: 0xb0, d1: 1, d2: 64 }];
  const m = S.part([{ beat: 4, beats: 0.5, pitch: 60, vel: 90 }, { beat: 6, beats: 0.5, pitch: 62, vel: 90 }], { extra });
  const r = NPVF.analyse(NPVF.parseMidi(m), S.render(m));
  const outMidi = NPVF.parseMidi(NPVF.applyPlan(NPVF.plan(r)));
  const evs = outMidi.tracks[0].events;
  const cc32 = evs.find(e => e.kind === 'ch' && e.d1 === 32 && (e.status & 0xf0) === 0xb0);
  const cc1 = evs.find(e => e.kind === 'ch' && e.d1 === 1 && (e.status & 0xf0) === 0xb0);
  const on = evs.find(e => e.kind === 'ch' && (e.status & 0xf0) === 0x90 && e.d1 === 60);
  ok(cc32.tick === on.tick && evs.indexOf(cc32) < evs.indexOf(on), 'CC32 with and before the note');
  ok(cc1.tick === Math.round(3.9 * 480), 'CC1 left alone');
});

test('a note moved under the same key\'s previous note shortens that note', () => {
  const fake = {
    options: Object.assign({}, NPVF.ANALYSE_DEFAULTS), model: { dbPerVelocity: 0.25 },
    midi: NPVF.parseMidi(S.part([{ beat: 0, beats: 1, pitch: 60, vel: 90 }, { beat: 1, beats: 1, pitch: 60, vel: 90 }])),
  };
  fake.tempo = NPVF.tempoMap(fake.midi); fake.timeSig = NPVF.timeSignature(fake.midi);
  fake.notes = fake.measured = NPVF.collectNotes(fake.midi).map((n, i) => Object.assign(n, { found: true, delay: i ? 0.2 : 0, deviationDb: 0 }));
  const p = NPVF.plan(fake);
  ok(p.changes[0].newEndTick <= p.changes[1].newStartTick, 'end ' + p.changes[0].newEndTick + ' start ' + p.changes[1].newStartTick);
  const out = NPVF.collectNotes(NPVF.parseMidi(NPVF.applyPlan(p)));
  ok(out.length === 2, 'both notes survive: ' + out.length);
});

test('CC11 instead of velocity: one value per note, lower on the loud key', () => {
  const p = NPVF.plan(lineResult, { volumeTarget: 'cc11', timingMode: 'off' });
  ok(p.summary.velocityChanged === 0, 'velocities untouched');
  ok(p.summary.cc11Written === lineResult.stats.found, 'one CC11 a note');
  const loud = p.changes.find(c => c.note.pitch === 64 && c.note.found);
  ok(loud.cc11 < 100 - 10, 'key 64 turned down: ' + loud.cc11);
  const evs = NPVF.parseMidi(NPVF.applyPlan(p)).tracks[0].events;
  const i = evs.findIndex(e => e.kind === 'ch' && (e.status & 0xf0) === 0x90 && e.d1 === 64);
  ok(evs[i - 1].d1 === 11 && (evs[i - 1].status & 0xf0) === 0xb0, 'CC11 just before the note');
});

test('velocities stay between 1 and 127', () => {
  const p = NPVF.plan(lineResult, { dbPerVelocity: 0.01 });
  ok(p.changes.every(c => c.newVel >= 1 && c.newVel <= 127));
});

test('Each key and Whole part modes', () => {
  const pk = NPVF.plan(lineResult, { timingMode: 'pitch' });
  const same = pk.changes.filter(c => c.note.pitch === 62 && c.note.vel === 90 && c.note.found).map(c => c.shiftMs);
  ok(same.length >= 2 && max(same) - Math.min.apply(null, same) < 1.1, 'one shift per key and velocity');
  const whole = NPVF.plan(lineResult, { timingMode: 'part' });
  const shifts = whole.changes.filter(c => c.note.found).map(c => c.shiftMs);
  ok(max(shifts) - Math.min.apply(null, shifts) < 1.1, 'one shift for all');
});

test('only the chosen track is measured and moved', () => {
  const a = NPVF.parseMidi(line);
  const other = NPVF.parseMidi(S.part([{ beat: 4.25, beats: 0.25, pitch: 40, vel: 90 }]));
  const two = NPVF.parseMidi(NPVF.writeMidi({ format: 1, division: 480, tracks: [a.tracks[0], { events: other.tracks[0].events.filter(e => e.kind === 'ch' || e.type === 0x2f) }] }));
  ok(NPVF.noteTracks(two).length === 2, 'two tracks with notes');
  const r = NPVF.analyse(two, lineAudio, { track: 0 });
  ok(r.measured.length === LINE.length, 'measured ' + r.measured.length);
  const out = NPVF.collectNotes(NPVF.parseMidi(NPVF.applyPlan(NPVF.plan(r))));
  ok(out.find(n => n.pitch === 40).startTick === Math.round(4.25 * 480), 'other track untouched');
});

test('a part played at another tempo than its file says', () => {
  const at90 = S.part(eighths(), { bpm: 90 });
  const audio90 = S.render(at90);
  const r = NPVF.analyse(NPVF.parseMidi(line), audio90, { tempoBpm: 90 }); // the file says 120
  ok(r.stats.found >= 19, 'found ' + r.stats.found);
  near(r.stats.medianMs, lineResult.stats.medianMs, 3);
  const out = NPVF.collectNotes(NPVF.parseMidi(NPVF.applyPlan(NPVF.plan(r))));
  const tm90 = NPVF.tempoMap(NPVF.parseMidi(line), 90);
  const c = NPVF.plan(r).changes[0];
  near((tm90.toSec(out[0].startTick) - tm90.toSec(c.note.startTick)) * 1000, c.shiftMs, 1.2, 'shift at 90 BPM');
});

console.log('Learned profiles');

const cal = NPVF.calibrationMidi({ low: 36, high: 84, velocities: [40, 80, 120] });
const calResult = NPVF.analyse(NPVF.parseMidi(cal), S.render(cal));
const profile = NPVF.learnProfile(calResult, 'Test strings');

test('the test render is measured completely and accurately', () => {
  ok(calResult.stats.found === calResult.stats.notes, calResult.stats.found + '/' + calResult.stats.notes);
  const err = profile.entries.map(e => Math.abs(e.delayMs - S.expectedOnsetMs(e.pitch, e.vel)));
  ok(med(err) < 1 && max(err) < 6, 'median ' + med(err) + ' worst ' + max(err));
});

test('the profile names the faulty keys', () => {
  for (const [pitch, fault] of Object.entries(S.LIBRARY.faults)) {
    for (const e of profile.entries.filter(e => e.pitch === +pitch)) near(e.deviationDb, fault, 0.5, 'key ' + pitch);
  }
  ok(profile.entries.filter(e => !S.LIBRARY.faults[e.pitch]).every(e => Math.abs(e.deviationDb) < 0.6), 'clean keys clean');
});

test('a profile survives saving as JSON', () => {
  const back = NPVF.checkProfile(JSON.parse(JSON.stringify(profile)));
  ok(back.entries.length === profile.entries.length && back.name === 'Test strings');
  let msg = '';
  try { NPVF.checkProfile({ hello: 1 }); } catch (e) { msg = e.message; }
  ok(/isn't a profile/.test(msg), msg);
});

test('in between the measured velocities, values are interpolated', () => {
  const a = NPVF.profileAt(profile, 60, 40).delayMs, b = NPVF.profileAt(profile, 60, 80).delayMs;
  near(NPVF.profileAt(profile, 60, 60).delayMs, (a + b) / 2, 1e-9);
  ok(NPVF.profileAt(profile, 100, 80).outside, 'beyond the range');
});

test('a profile fixes lines, legato and chords without rendering them', () => {
  const parts = {
    line: eighths(),
    legato: LINE.map((p, i) => ({ beat: 4 + i, beats: 1.05, pitch: p, vel: [70, 90, 110][i % 3] })),
    chords: chordPart(),
  };
  for (const [name, list] of Object.entries(parts)) {
    const p = NPVF.plan(NPVF.fromProfile(NPVF.parseMidi(S.part(list)), profile));
    const t = p.changes.map(c => Math.abs(c.shiftMs + S.expectedOnsetMs(c.note.pitch, c.newVel)));
    ok(max(t) <= 3, name + ' worst ' + max(t));
    const loud = p.changes.map(c => S.LIBRARY.gainDb(c.note.pitch, c.newVel) - (-34 + 0.25 * c.note.vel - 0.08 * (c.note.pitch - 60)));
    ok(max(loud.map(Math.abs)) <= 0.5, name + ' loudness off by ' + max(loud.map(Math.abs)));
  }
});

test('a profile measured on CC1 is looked up by each note\'s CC1, not its velocity', () => {
  const cc1Profile = Object.assign({}, profile, { dynamics: 'cc1' });
  const extra = [{ beat: 3.5, kind: 'ch', status: 0xb0, d1: 1, d2: 40 }, { beat: 5.5, kind: 'ch', status: 0xb0, d1: 1, d2: 120 }];
  const m = NPVF.parseMidi(S.part([{ beat: 4, beats: 1, pitch: 64, vel: 100 }, { beat: 6, beats: 1, pitch: 64, vel: 100 }], { extra }));
  const r = NPVF.fromProfile(m, cc1Profile);
  ok(r.preferCC11, 'asks for CC11');
  near(r.measured[0].delay * 1000, NPVF.profileAt(profile, 64, 40).delayMs, 1e-9, 'CC1 40');
  near(r.measured[1].delay * 1000, NPVF.profileAt(profile, 64, 120).delayMs, 1e-9, 'CC1 120');
  const p = NPVF.plan(r, { volumeTarget: 'cc11' });
  ok(p.changes.every(c => c.newVel === 100) && p.changes.every(c => c.cc11 < 100), 'velocity kept, CC11 down on the loud key');
});

console.log('Keeping what was already right');

// A result as analyse() gives, with each note's delay (s) and loudness (dB) said outright. 480 ticks = 500 ms.
function given(list, extra) {
  const midi = NPVF.parseMidi(S.part(list, { extra: extra || [] }));
  const r = { options: Object.assign({}, NPVF.ANALYSE_DEFAULTS, { keyswitchMax: 23 }), model: { dbPerVelocity: 0.25 }, midi, warnings: [] };
  r.tempo = NPVF.tempoMap(midi); r.timeSig = NPVF.timeSignature(midi);
  r.notes = NPVF.collectNotes(midi);
  for (const n of r.notes) {
    const l = list.find(x => x.pitch === n.pitch && Math.round(x.beat * 480) === n.startTick);
    Object.assign(n, { keyswitch: n.pitch <= 23, found: true, delay: l.delay || 0, deviationDb: l.dev || 0 });
  }
  r.measured = r.notes.filter(n => !n.keyswitch);
  for (const a of r.measured) a.overlapped = r.measured.some(b => b !== a && b.startTick < a.endTick && a.startTick < b.endTick);
  return r;
}
const cc = (beat, d1, d2) => ({ beat, kind: 'ch', status: 0xb0, d1, d2 });
const outEvents = (r, o) => NPVF.parseMidi(NPVF.applyPlan(NPVF.plan(r, o))).tracks[0].events;
const ccs = (evs, d1) => evs.filter(e => e.kind === 'ch' && (e.status & 0xf0) === 0xb0 && e.d1 === d1);
const onOf = (evs, pitch) => evs.find(e => e.kind === 'ch' && (e.status & 0xf0) === 0x90 && e.d2 > 0 && e.d1 === pitch);

test('an articulation CC just before a note stays before it', () => {
  // the note at 1000 ms... CC32 20 ms before it, moved 120 ms earlier
  const evs = outEvents(given([{ beat: 4, beats: 1, pitch: 60, vel: 90, delay: 0.12 }], [cc(3.96, 32, 5)]));
  const c = ccs(evs, 32)[0], n = onOf(evs, 60);
  ok(evs.indexOf(c) < evs.indexOf(n), 'CC at ' + c.tick + ', note at ' + n.tick);
  near(n.tick - c.tick, 0.04 * 480, 1.01, 'the same distance ahead');
});

test('any switch a note would overtake stays before it, however far back it was', () => {
  const list = [{ beat: 3.7, beats: 0.1, pitch: 12, vel: 100 }, { beat: 4, beats: 1, pitch: 60, vel: 90, delay: 0.25 }];
  const evs = outEvents(given(list, [cc(3.6, 32, 5), { beat: 3.65, kind: 'ch', status: 0xc0, d1: 3, d2: 0 }]));
  const at = [ccs(evs, 32)[0], evs.find(e => e.kind === 'ch' && (e.status & 0xf0) === 0xc0), onOf(evs, 12), onOf(evs, 60)].map(e => evs.indexOf(e));
  ok(at.every((x, i) => !i || at[i - 1] < x), 'CC, program, keyswitch, note: ' + at);
});

test('a switch moved ahead never reaches the note before it', () => {
  const list = [{ beat: 4, beats: 0.4, pitch: 60, vel: 90, delay: 0.02 }, { beat: 4.5, beats: 0.4, pitch: 62, vel: 90, delay: 0.24 }];
  const evs = outEvents(given(list, [cc(3, 32, 1), cc(4.45, 32, 2)]));
  const c = ccs(evs, 32)[1];
  ok(evs.indexOf(onOf(evs, 60)) < evs.indexOf(c) && evs.indexOf(c) < evs.indexOf(onOf(evs, 62)), 'between the two notes');
  const p = NPVF.plan(given([list[0], Object.assign({}, list[1], { delay: 0.35 })], [cc(3, 32, 1), cc(4.45, 32, 2)]));
  ok(p.warnings.length === 1 && /articulation/.test(p.warnings[0]), 'says so when it can\'t: ' + p.warnings);
});

test('a drawn curve is not taken for a switch, and keeps its order', () => {
  const curve = [];
  for (let i = 0; i <= 20; i++) curve.push(cc(3.5 + i * 0.05, 1, 40 + i), cc(3.5 + i * 0.05, 21, 40 + i));
  const evs = outEvents(given([{ beat: 4, beats: 1, pitch: 60, vel: 90, delay: 0.12 }], curve));
  for (const k of [1, 21]) ok(ccs(evs, k).every((e, i) => e.d2 === 40 + i && Math.abs(e.tick - (3.5 + i * 0.05) * 480) <= 1), 'CC' + k + ' as drawn');
});

test('CC11 corrections ride on the expression already there', () => {
  const swell = [cc(0, 11, 60), cc(4.5, 11, 70), cc(5, 11, 0), cc(6, 11, 80), cc(6.5, 11, 90)];
  const evs = outEvents(given([{ beat: 4, beats: 1.2, pitch: 64, vel: 90, dev: 3 }, { beat: 6, beats: 1, pitch: 60, vel: 90 }], swell), { volumeTarget: 'cc11' });
  const got = ccs(evs, 11).map(e => Math.round(e.tick / 48) / 10 + ':' + e.d2).join(' ');
  ok(got === '0:60 4:50 4.5:60 5:0 6:80 6.5:90', got);
});

test('with nothing too loud or quiet, no CC11 is written', () => {
  const evs = outEvents(given([{ beat: 4, beats: 1, pitch: 60, vel: 90 }], []), { volumeTarget: 'cc11' });
  ok(ccs(evs, 11).length === 0);
});

test('a corrected note\'s CC11 is put back before overlapping notes', () => {
  const list = [{ beat: 4, beats: 1, pitch: 64, vel: 90, dev: 6 }, { beat: 6, beats: 2, pitch: 60, vel: 90 }, { beat: 7, beats: 2, pitch: 67, vel: 90 }];
  let c = ccs(outEvents(given(list), { volumeTarget: 'cc11' }), 11);
  ok(c.length === 2 && c[0].d2 === 80 && c[1].d2 === 100 && c[1].tick === 6 * 480, JSON.stringify(c.map(e => [e.tick, e.d2])));
  c = ccs(outEvents(given(list, [cc(0, 11, 90)]), { volumeTarget: 'cc11' }), 11);
  ok(c.map(e => e.d2).join() === '90,70,90', 'back to the part\'s own 90: ' + c.map(e => e.d2));
});

test('overlapping notes on one key keep their lengths', () => {
  const list = [{ beat: 4, beats: 1.5, pitch: 60, vel: 90 }, { beat: 5, beats: 1, pitch: 60, vel: 80 }];
  for (const o of [{ timingMode: 'off' }, {}]) {
    const p = NPVF.plan(given(list), o);
    ok(p.changes[0].newEndTick === p.changes[0].note.endTick && !p.changes[0].trimmed, 'ends at ' + p.changes[0].newEndTick);
  }
});

console.log('Confidence');

const entry = (pitch, vel, delayMs, more) => Object.assign({ pitch, vel, delayMs, deviationDb: 0, spreadMs: 3, spreadDb: 0.5, takes: 2 }, more || {});
const rated = entries => ({ kind: 'note-position-volume-fixer/profile', name: 'x', alignTo: 'attack', dbPerVelocity: 0.25, notFound: [], entries });

test('takes that agree are high, that differ medium or low, and it says why', () => {
  const p = rated([entry(60, 90, 82), entry(61, 90, 94, { spreadMs: 12 }), entry(62, 90, 107, { spreadMs: 48 }), entry(63, 90, 80, { takes: 1, spreadMs: 0 }), entry(64, 90, 80, { spreadDb: 4 }), entry(67, 90, 80)]);
  const c = (k, vol) => NPVF.profileConfidence(p, k, 90, vol);
  ok(c(60).confidence === 'high' && c(60).why === '', 'C3');
  ok(c(61).confidence === 'medium' && /12 ms/.test(c(61).why), 'C#3: ' + c(61).why);
  ok(c(62).confidence === 'low' && /48 ms/.test(c(62).why), 'D3: ' + c(62).why);
  ok(c(63).confidence === 'medium' && /only once/.test(c(63).why), 'one take: ' + c(63).why);
  ok(c(64).confidence === 'high' && c(64, true).confidence === 'medium', 'loudness counts only when it is corrected');
  ok(c(65).confidence === 'medium' && c(80).confidence === 'low', 'between keys, and outside them');
});

test('a level between two that differ a lot is doubted; on a measured level it is not', () => {
  const p = rated([entry(60, 40, 140), entry(60, 80, 60)]);
  const at = v => NPVF.profileConfidence(p, 60, v).confidence;
  ok(at(40) === 'high' && at(80) === 'high' && at(60) === 'low' && at(74) === 'medium', [40, 74, 60, 80].map(at).join());
});

test('only trusted notes are fixed, and a chord stays together', () => {
  const p = rated([entry(60, 90, 80), entry(62, 90, 80, { spreadMs: 48 }), entry(64, 90, 80, { spreadMs: 12, deviationDb: 4 }), entry(65, 90, 80)]);
  const midi = NPVF.parseMidi(S.part([60, 62, 64, 65].map((k, i) => ({ beat: 4 + i, beats: 0.5, pitch: k, vel: 90 }))
    .concat([60, 62].map(k => ({ beat: 9, beats: 0.5, pitch: k, vel: 90 })))));
  const run = minConfidence => NPVF.plan(NPVF.fromProfile(midi, p), { minConfidence });
  const moved = q => q.changes.map(c => (c.shiftMs ? 1 : 0)).join('');
  ok(moved(run('low')) === '111111' && run('low').summary.held === 0, 'every note');
  ok(moved(run('medium')) === '101100', 'medium: ' + moved(run('medium')));
  const h = run('high');
  ok(moved(h) === '100100' && h.summary.held === 4, 'high: ' + moved(h) + ', held ' + h.summary.held);
  ok(h.changes[2].newVel === 90 && h.changes[2].predictedDelayMs === 80, 'left alone altogether');
  ok(h.summary.confidence.high === 3 && h.summary.confidence.medium === 1 && h.summary.confidence.low === 2, JSON.stringify(h.summary.confidence));
});

test('High only still moves a well-measured note, and leaves its velocity', () => {
  const p = NPVF.plan(lineResult, { minConfidence: 'high' });
  const loud = p.changes.filter(c => c.note.pitch === 64 && c.note.found && c.confidence === 'high');
  ok(loud.length >= 3 && loud.every(c => c.velocityHeld && !c.held && c.shiftMs < 0 && c.newVel === c.note.vel && c.confidence === 'high'), JSON.stringify(loud.map(c => [c.confidence, c.why, c.shiftMs, c.newVel])));
  ok(p.summary.velocityHeld >= loud.length && p.summary.velocityChanged === 0, 'counted');
});

test('in a render, notes rated high really are measured well', () => {
  const errs = { high: [], medium: [], low: [] };
  const held = LINE.flatMap((p, i) => (i % 4 ? [{ beat: 4 + i, beats: 0.5, pitch: p, vel: 90 }] : [{ beat: 4 + i, beats: 4, pitch: p - 24, vel: 90 }]));
  const sixteenths = LINE.map((p, i) => ({ beat: 4 + i * 0.25, beats: 0.2, pitch: p, vel: 90 }));
  for (const list of [eighths(), eighths(7), sixteenths, held]) {
    const m = S.part(list);
    const p = NPVF.plan(NPVF.analyse(NPVF.parseMidi(m), S.render(m)), { volumeMode: 'off' });
    for (const c of p.changes) if (c.note.found) errs[c.confidence].push(Math.abs(c.note.delay * 1000 - S.expectedOnsetMs(c.note.pitch, c.note.vel)));
  }
  console.log('       ' + ['high', 'medium', 'low'].map(k => k + ' ' + errs[k].length + ' notes, worst ' + max(errs[k]).toFixed(1) + ' ms').join('; '));
  ok(errs.high.length > 25 && max(errs.high) <= 8, 'worst high ' + max(errs.high));
  ok(med(errs.low) > med(errs.high) * 2, 'low is worse');
});

console.log('Verifying');

// The plan's file rendered by `lib`, and what verify() makes of it. `truth`: where each note really lands.
function verified(p, opts, vo) {
  const bytes = NPVF.applyPlan(p);
  const v = NPVF.verify(p, S.render(bytes, opts), vo);
  const lib = (opts || {}).lib;
  for (const n of v.notes) n.truth = n.change.shiftMs + S.expectedOnsetMs(n.note.pitch, n.change.newVel, lib);
  return v;
}
const lineOf = (list, o) => { const m = S.part(list); return NPVF.plan(NPVF.analyse(NPVF.parseMidi(m), S.render(m)), o); };

test('a fix that works is found to work, and each note is where it really is', () => {
  const v = verified(lineOf(eighths()));
  const s = v.summary;
  ok(v.problem === null && v.timing === 'better' && v.volume === 'better', JSON.stringify([v.problem, v.timing, v.volume, s]));
  const err = v.notes.filter(n => n.judged).map(n => Math.abs(n.measuredMs - n.truth));
  ok(s.judged >= 16 && max(err) <= 8 && med(err) < 2, s.judged + ' judged, worst ' + max(err));
  ok(s.offMeasuredMs < 5 && s.offBeforeMs > 60 && s.further === 0, 'off by ' + s.offBeforeMs + ' then ' + s.offMeasuredMs);
  ok(s.loudMeasuredDb < 0.7 && s.loudBeforeDb > 2, 'loudness ' + s.loudBeforeDb + ' then ' + s.loudMeasuredDb);
});

test('the render of the unfixed part is recognised', () => {
  const m = S.part(eighths());
  for (const p of [lineOf(eighths()), NPVF.plan(NPVF.fromProfile(NPVF.parseMidi(m), profile))]) {
    const v = NPVF.verify(p, S.render(m));
    ok(v.problem === 'unfixed' && v.timing === null, v.problem + ' ' + v.timing);
  }
});

test('a library that plays otherwise than estimated is caught, and called worse when it is', () => {
  // every key far later than it was, by an amount of its own
  const later = Object.assign({}, S.LIBRARY, { delayMs: (k, v) => S.LIBRARY.delayMs(k, v) + 190 + 60 * S.hash(k * 3) });
  const v = verified(lineOf(eighths(), { volumeMode: 'off' }), { lib: later });
  ok(v.problem === null && v.timing === 'worse', JSON.stringify([v.problem, v.lagMs, v.timing, v.summary]));
  ok(v.summary.further > v.summary.judged * 0.8 && v.summary.landed === 0, 'note by note: ' + JSON.stringify(v.summary));
  ok(v.summary.offEstimatedMs < 1 && v.summary.offMeasuredMs > 150, 'whatever was estimated');
  const err = v.notes.filter(n => n.judged).map(n => Math.abs(n.measuredMs - n.truth));
  ok(med(err) < 3, 'and says where they are: ' + med(err));
});

test('one key that changed is the one named', () => {
  const odd = Object.assign({}, S.LIBRARY, { delayMs: (k, v) => S.LIBRARY.delayMs(k, v) + (k === 67 ? 60 : 0) });
  const v = verified(lineOf(eighths(), { volumeMode: 'off' }), { lib: odd });
  ok(v.timing === 'better', String(v.timing));
  const off = v.notes.filter(n => n.judged && n.outcome !== 'landed');
  ok(off.length >= 2 && off.every(n => n.note.pitch === 67), off.map(n => n.note.pitch + ' ' + n.outcome).join());
});

test('in a steady rhythm, a sound is never taken for the next note\'s', () => {
  // true delays up to more than a whole note late, in two registers and at two speeds
  for (const [name, list] of [['eighths', eighths()], ['low', eighths(-24)], ['quarters', LINE.map((p, i) => ({ beat: 4 + i * 0.75, beats: 0.4, pitch: p, vel: 90 }))]]) {
    const p = lineOf(list, { volumeMode: 'off' });
    for (const add of [0, 130, 220]) {
      const v = verified(p, { lib: Object.assign({}, S.LIBRARY, { delayMs: (k, vel) => S.LIBRARY.delayMs(k, vel) + add }) });
      const wrong = v.notes.filter(n => n.judged && Math.abs(n.measuredMs - n.truth) > 20).length;
      ok(wrong === 0, name + ' +' + add + ' ms: ' + wrong + ' of ' + v.summary.judged + ' taken for another note');
    }
  }
});

test('the first measurement is not fooled by a steady rhythm either', () => {
  for (const [tr, step, add] of [[-12, 0.5, 0], [0, 0.25, 60], [0, 0.5, 0]]) {
    const lib = Object.assign({}, S.LIBRARY, { delayMs: (k, vel) => S.LIBRARY.delayMs(k, vel) + add });
    const m = S.part(LINE.map((p, i) => ({ beat: 4 + i * step, beats: step * 0.6, pitch: p + tr, vel: 90 })));
    const f = NPVF.analyse(NPVF.parseMidi(m), S.render(m, { lib })).measured.filter(n => n.found);
    const wrong = f.filter(n => Math.abs(n.delay * 1000 - S.expectedOnsetMs(n.pitch, n.vel, lib)) > 40).length;
    ok(f.length > 10 && wrong <= 2, [tr, step, add] + ': ' + wrong + ' of ' + f.length + ' taken for another note');
  }
});

test('closer but still far out is not called working', () => {
  const p = lineOf(eighths(), { volumeMode: 'off' });
  const v = verified(p, { lib: Object.assign({}, S.LIBRARY, { delayMs: (k, vel) => S.LIBRARY.delayMs(k, vel) + 20 + 40 * S.hash(k * 3) }) });
  ok(v.timing !== 'better' && v.summary.offMeasuredMs > 20, v.problem + ' ' + v.timing + ' ' + v.summary.offMeasuredMs);
});

test('a render that starts late is taken for that, not for a bad fix', () => {
  const p = lineOf(eighths());
  const a = S.render(NPVF.applyPlan(p));
  const late = new Float32Array(a.data.length + 1440); late.set(a.data, 1440); // 30 ms
  const v = NPVF.verify(p, { sampleRate: a.sampleRate, data: late });
  ok(v.problem === 'lag', String(v.problem)); near(v.lagMs, 30, 2);
  ok(NPVF.verify(p, { sampleRate: a.sampleRate, data: late }, { audioOffsetMs: 30 }).timing === 'better', 'and can be allowed for');
});

test('a part that now starts bars early can be rendered from either place', () => {
  const list = LINE.map((p, i) => ({ beat: i * 0.5, beats: 0.25, pitch: p, vel: 90 }));
  const p = lineOf(list, { volumeMode: 'off' });
  ok(p.barsAdded === 1, 'a bar added');
  const a = S.render(NPVF.applyPlan(p));
  const whole = NPVF.verify(p, a);
  ok(whole.timing === 'better' && whole.offsetMs === 0, 'from the fixed file\'s start');
  // from just where the part always started, the first note's early start cut off
  const cut = NPVF.verify(p, { sampleRate: a.sampleRate, data: a.data.slice(2 * a.sampleRate) });
  ok(cut.offsetMs === -2000 && cut.timing === 'better', cut.offsetMs + ' ' + cut.timing);
});

test('fixed from a profile: legato, chords and notes left alone are judged fairly', () => {
  const legato = NPVF.plan(NPVF.fromProfile(NPVF.parseMidi(S.part(LINE.map((p, i) => ({ beat: 4 + i, beats: 1.05, pitch: p, vel: 90 })))), profile));
  const chords = NPVF.plan(NPVF.fromProfile(NPVF.parseMidi(S.part(chordPart())), profile));
  for (const [name, p] of [['legato', legato], ['chords', chords]]) {
    const v = verified(p);
    ok(v.problem === 'few' || (v.problem === null && v.timing === 'better' && v.summary.further === 0), name + ': ' + JSON.stringify([v.problem, v.timing, v.summary]));
    console.log('       ' + name + ': ' + v.summary.judged + ' of ' + v.summary.notes + ' judged, ' + (v.problem || v.timing));
  }
  const m = NPVF.parseMidi(S.part(eighths()));
  const shaky = Object.assign({}, profile, { entries: profile.entries.map(e => Object.assign({}, e, { takes: 2, spreadMs: e.pitch === 60 ? 60 : 2 })) });
  const v = verified(NPVF.plan(NPVF.fromProfile(m, shaky), { minConfidence: 'medium' }));
  ok(v.notes.filter(n => n.judged && n.note.pitch === 60).every(n => n.outcome === 'left') && v.summary.left > 0, 'left alone is not called a failure');
});

console.log('CC11 response');

// How two sorts of player answer CC11: a steep curve, and a gentler one that never falls below -20 dB.
const CURVES = { steep: v => 40 * Math.log10(v / 127), gentle: v => 20 * Math.log10(0.1 + 0.9 * v / 127) };
const CAL = { low: 55, high: 79, velocities: [50, 90], repeats: 2, bpm: 120, expression: true };
function learnedWith(curve, opts, cal) {
  const midi = NPVF.calibrationMidi(Object.assign({}, CAL, cal));
  const r = NPVF.analyse(NPVF.parseMidi(midi), S.render(midi, Object.assign({ expression: curve }, opts)), { maxDelayMs: 400, spreadMs: 400, testMidi: true });
  return { r, p: NPVF.learnProfile(r, 'x') };
}
const learnt = {};
for (const k in CURVES) learnt[k] = learnedWith(CURVES[k]).p;

test('the response to CC11 is learnt as the library plays it', () => {
  for (const k in CURVES) {
    const e = learnt[k].expression;
    ok(e && e.keys === 5 && e.points.map(q => q.value).join() === '25,50,75,100,127', k + ': ' + JSON.stringify(e));
    for (const q of e.points) near(q.db, CURVES[k](q.value) - CURVES[k](127), 0.4, k + ' at ' + q.value);
  }
});

test('the expression notes change nothing else in the profile', () => {
  const plain = learnedWith(null, {}, { expression: false }).p, e = learnt.steep;
  ok(plain.expression === undefined && e.entries.length === plain.entries.length, 'the same keys and levels');
  e.entries.forEach((x, i) => {
    const y = plain.entries[i];
    ok(x.pitch === y.pitch && x.vel === y.vel && x.takes === y.takes, 'the same entry');
    near(x.delayMs, y.delayMs, 0.5, 'delay'); near(x.deviationDb, y.deviationDb, 0.2, 'loudness');
  });
});

test('the test MIDI leaves the instrument at full level', () => {
  const m = NPVF.parseMidi(NPVF.calibrationMidi(CAL));
  const cc = m.tracks[0].events.filter(e => e.kind === 'ch' && (e.status & 0xf0) === 0xb0 && e.d1 === 11);
  ok(cc[0].d2 === 127 && cc[cc.length - 1].d2 === 127, 'first and last');
  ok(NPVF.collectNotes(m).length === NPVF.calibrationNotes(CAL), 'counted');
  const vals = cc.slice(1, -1).map(e => e.d2);
  ok(vals.every((v, i) => !i || v < vals[i - 1]), 'only ever turned down while notes play: ' + vals);
});

// How far each note's true level is from what it was written to be (dB), with CC11 as `curve` answers it.
function levelErrors(p, curve) {
  const f = NPVF.parseMidi(NPVF.applyPlan(p)), was = p.result.midi;
  const at = (midi, tick) => { let v = 100, t = -1; for (const e of midi.tracks[0].events) if (e.kind === 'ch' && (e.status & 0xf0) === 0xb0 && e.d1 === 11 && e.tick <= tick && e.tick >= t) { v = e.d2; t = e.tick; } return v; };
  return p.changes.map(c => (S.LIBRARY.faults[c.note.pitch] || 0) + curve(at(f, c.newStartTick)) - curve(at(was, c.note.startTick)));
}

test('CC11 fixes land on the right loudness, at any expression level', () => {
  for (const k in CURVES) for (const level of [null, 40, 70, 95]) {
    const extra = level === null ? [] : [{ beat: 0, kind: 'ch', status: 0xb0, d1: 11, d2: level }];
    const m = NPVF.parseMidi(S.part(eighths(), { extra }));
    const o = { volumeTarget: 'cc11', toleranceDb: 0.5 };
    const p = NPVF.plan(NPVF.fromProfile(m, learnt[k]), o);
    const err = max(levelErrors(p, CURVES[k]).map(Math.abs));
    const old = max(levelErrors(NPVF.plan(NPVF.fromProfile(m, Object.assign({}, learnt[k], { expression: undefined })), o), CURVES[k]).map(Math.abs));
    console.log('       ' + k + ' at ' + (level || 'no CC11') + ': worst ' + err.toFixed(2) + ' dB, by the fixed 0.3 dB a step ' + old.toFixed(2));
    // Every note within 1 dB, but for two kinds: at 127 there's no more to give, and the message counts those;
    // under 25, the lowest value measured, the curve is only carried on.
    const errs = levelErrors(p, CURVES[k]);
    const full = p.changes.filter((c, i) => c.cc11 === 127 && errs[i] < -0.7).length;
    p.changes.forEach((c, i) => ok(Math.abs(errs[i]) < (c.cc11 === 127 && errs[i] < 0 ? 3 : c.cc11 !== null && c.cc11 < 25 ? 2 : 1), k + ' ' + level + ' key ' + c.note.pitch + ' CC11 ' + c.cc11 + ': ' + errs[i]));
    ok(full === +((/(\d+) notes? (?:is|are) still too quiet with CC11 at the top/.exec(p.warnings.join()) || [0, 0])[1]), full + ' at the top; it says: ' + p.warnings);
    ok(err < old, 'better than before');
    p.changes.forEach((c, i) => (c.cc11 !== null && c.cc11 < 25) || near(c.predictedDeviationDb, levelErrors(p, CURVES[k])[i], 0.7, 'and the estimate says so'));
  }
});

test('lowering the base leaves room to get louder', () => {
  const p = NPVF.plan(NPVF.fromProfile(NPVF.parseMidi(S.part(eighths())), learnt.gentle), { volumeTarget: 'cc11', toleranceDb: 0.5, cc11Base: 70 });
  const f = NPVF.parseMidi(NPVF.applyPlan(p)).tracks[0].events.filter(e => e.kind === 'ch' && (e.status & 0xf0) === 0xb0 && e.d1 === 11);
  const err = p.changes.map(c => (S.LIBRARY.faults[c.note.pitch] || 0) + CURVES.gentle(f.filter(e => e.tick <= c.newStartTick).pop().d2) - CURVES.gentle(70));
  ok(max(err.map(Math.abs)) < 0.5 && !/at the top/.test(p.warnings.join()), 'worst ' + max(err.map(Math.abs)));
});

test('a drawn fade keeps its shape and still reaches silence', () => {
  const extra = []; for (let i = 0; i <= 40; i++) extra.push({ beat: 4 + i * 0.25, kind: 'ch', status: 0xb0, d1: 11, d2: Math.round(120 * (1 - i / 40)) });
  const p = NPVF.plan(NPVF.fromProfile(NPVF.parseMidi(S.part([64, 67, 64, 67, 64].map((q, i) => ({ beat: 4 + i * 2, beats: 1.5, pitch: q, vel: 90 })), { extra })), learnt.steep), { volumeTarget: 'cc11', timingMode: 'off' });
  const f = NPVF.parseMidi(NPVF.applyPlan(p));
  const cc = f.tracks[0].events.filter(e => e.kind === 'ch' && (e.status & 0xf0) === 0xb0 && e.d1 === 11);
  ok(cc.length >= 41 && cc[cc.length - 1].d2 === 0, 'ends silent');
  for (let i = 0; i < 5; i++) { // under one note, always downwards
    const v = cc.filter(e => e.tick >= (4 + i * 2) * 480 && e.tick < (6 + i * 2) * 480).map(e => e.d2);
    ok(v.every((x, j) => !j || x <= v[j - 1]), 'note ' + i + ': ' + v);
  }
});

test('a patch that ignores CC11 is left alone, and it says so', () => {
  const { p } = learnedWith(null);
  ok(NPVF.expressionOf(p) && !NPVF.expressionOf(p).reacts, JSON.stringify(p.expression));
  const m = NPVF.parseMidi(S.part(eighths()));
  const c = NPVF.plan(NPVF.fromProfile(m, p), { volumeTarget: 'cc11' });
  ok(c.summary.cc11Written === 0 && c.cc11Inserts.length === 0 && /doesn't get louder or quieter with CC11/.test(c.warnings.join()), c.warnings.join());
  ok(NPVF.plan(NPVF.fromProfile(m, p), {}).summary.velocityChanged > 0, 'velocity still works');
});

test('part of the range silent, or CC11 25 too quiet to hear, still gives a curve', () => {
  const e = learnedWith(CURVES.steep, { lib: Object.assign({}, S.LIBRARY, { gainDb: (k, v) => (k < 64 ? -200 : S.LIBRARY.gainDb(k, v)) }) }).p.expression;
  ok(e && e.keys >= 2 && e.keys < 5, 'keys ' + (e && e.keys)); near(e.points.find(q => q.value === 50).db, CURVES.steep(50), 0.5);
  const q = learnedWith(v => (v < 40 ? -200 : CURVES.steep(v))).p.expression;
  ok(q.points[0].value === 50, JSON.stringify(q));
});

console.log('Legato');

const LCAL = { low: 50, high: 80, velocities: [90], repeats: 2, bpm: 120, legato: true };
function legatoProfile(cal, opts) {
  const midi = NPVF.calibrationMidi(Object.assign({}, LCAL, cal));
  return NPVF.learnProfile(NPVF.analyse(NPVF.parseMidi(midi), S.render(midi, Object.assign({ legato: S.LEGATO }, opts)), { maxDelayMs: 400, spreadMs: 400, testMidi: true }), 'Legato');
}
const legatoP = legatoProfile();

test('every transition is learnt, each as late as the library makes it', () => {
  const T = legatoP.legato.transitions;
  const err = T.map(q => Math.abs(q.delayMs - S.expectedLegatoMs(q.from, q.pitch, q.vel)));
  ok(T.length >= 80 && T.every(q => q.takes === 2), T.length + ' transitions');
  ok(med(err) < 1 && max(err) < 5, 'median ' + med(err) + ', worst ' + max(err));
});

test('the legato notes change nothing else in the profile, and none are made up', () => {
  const plain = legatoProfile({ legato: false });
  ok(plain.legato === undefined && JSON.stringify(plain.entries) === JSON.stringify(legatoP.entries), 'the same entries');
  const both = legatoProfile({ expression: true }, { expression: CURVES.steep });
  ok(both.legato.transitions.length === legatoP.legato.transitions.length && both.expression.points.length === 5, 'with expression too');
  const half = legatoProfile({}, { lib: Object.assign({}, S.LIBRARY, { gainDb: (k, v) => (k < 65 ? -200 : S.LIBRARY.gainDb(k, v)) }) });
  ok(half.legato.transitions.every(q => q.from >= 65 && q.pitch >= 65) && half.legato.transitions.length > 10, 'silent keys leave no transitions');
  const m = NPVF.parseMidi(NPVF.calibrationMidi(LCAL)), tm = NPVF.tempoMap(m), ns = NPVF.collectNotes(m);
  ok(ns.length === NPVF.calibrationNotes(LCAL), 'counted'); near(NPVF.calibrationLength(LCAL), tm.toSec(max(ns.map(n => n.endTick))), 5, 'its length');
});

// Phrases of connected notes, with a rest between them, at `step` beats a note.
const PHRASE = [62, 64, 67, 65, 60, 72, 71, 69, 64, 66, 73, 70];
const phrases = (step, over) => PHRASE.concat(PHRASE.map(p => p - 3)).map((p, i) => ({ beat: 4 + i * step + Math.floor(i / 6), beats: i % 6 === 5 ? step : step + (over || 0.1), pitch: p, vel: [60, 90, 75][i % 3] }));

// Where each note of a fixed file is truly heard, after where it was written: by its real connections there.
function legatoTruth(p) {
  const f = NPVF.parseMidi(NPVF.applyPlan(p)), tm = NPVF.tempoMap(f), ns = NPVF.collectNotes(f), from = S.connections(ns), was = p.result.tempo;
  const shift = p.barsAdded * p.result.timeSig.barTicks;
  return p.changes.map(c => {
    const n = ns.find(m => m.pitch === c.note.pitch && m.startTick === c.newStartTick + shift), prev = from.get(n);
    const late = prev ? S.expectedLegatoMs(prev.pitch, n.pitch, n.vel) : S.expectedOnsetMs(n.pitch, n.vel);
    return { note: c.note, connected: !!prev, ms: (tm.toSec(n.startTick) - was.toSec(c.note.startTick + shift)) * 1000 + late };
  });
}

test('a legato line fixed from a profile lands on the grid, still connected as written', () => {
  for (const step of [1, 2]) {
    const midi = NPVF.parseMidi(S.part(phrases(step)));
    const p = NPVF.plan(NPVF.fromProfile(midi, legatoP)), t = legatoTruth(p);
    ok(t.every((x, i) => x.connected === (i % 6 !== 0)), 'connections: ' + t.map(x => +x.connected).join(''));
    const err = t.map(x => Math.abs(x.ms));
    const plain = legatoTruth(NPVF.plan(NPVF.fromProfile(midi, Object.assign({}, legatoP, { legato: undefined })))).map(x => Math.abs(x.ms));
    console.log('       step ' + step + ': median ' + med(err).toFixed(1) + ' ms, worst ' + max(err).toFixed(1) + '; without legato ' + med(plain).toFixed(1) + ', worst ' + max(plain).toFixed(1));
    ok(med(err) < 6 && max(err) < 20 && med(plain) > 40, 'median ' + med(err) + ' worst ' + max(err));
    ok(p.changes.every((c, i) => i % 6 === 0 || c.velChange === 0), 'connected notes keep their velocity');
  }
});

test('notes that only touch are not joined up by the fix', () => {
  const list = phrases(1).map(n => Object.assign(n, { beats: 1 }));
  const t = legatoTruth(NPVF.plan(NPVF.fromProfile(NPVF.parseMidi(S.part(list)), legatoP)));
  ok(t.every(x => !x.connected), 'connected: ' + t.filter(x => x.connected).length);
});

test('a fast run keeps its order and its connections, and says what it could not do', () => {
  const list = PHRASE.map((p, i) => ({ beat: 4 + i * 0.12, beats: 0.16, pitch: p, vel: i === 1 ? 40 : 100 }));
  const p = NPVF.plan(NPVF.fromProfile(NPVF.parseMidi(S.part(list)), legatoP)), t = legatoTruth(p);
  ok(t.every((x, i) => x.connected === (i > 0)), t.map(x => +x.connected).join(''));
  ok(p.changes.every((c, i) => !i || c.newStartTick > p.changes[i - 1].newStartTick), 'in order');
  ok(/too fast to move the whole way/.test(p.warnings.join()), p.warnings.join());
  ok(p.changes.slice(1).every(c => c.confidence !== 'high' ), 'and none is called sure');
});

test('a legato line measured from its own render, low notes too', () => {
  for (const down of [0, 24]) {
    const list = phrases(1).map(n => Object.assign(n, { pitch: n.pitch - down }));
    const m = S.part(list), r = NPVF.analyse(NPVF.parseMidi(m), S.render(m, { legato: S.LEGATO }), { spreadMs: 200 });
    const err = r.measured.filter(n => n.found && n.joins && Math.abs(n.pitch - n.joins.pitch) !== 12).map(n => Math.abs(n.delay * 1000 - S.expectedLegatoMs(n.joins.pitch, n.pitch, n.vel)));
    ok(err.length >= 17 && med(err) < 3 && max(err) < 15, 'down ' + down + ': ' + err.length + ' found, median ' + med(err) + ', worst ' + max(err));
  }
});

test('a fix that fell short on legato is called that, not a render of the original', () => {
  const midi = NPVF.parseMidi(S.part(phrases(1)));
  // delays that happen to match what's left over, as they can
  const alone = Object.assign({}, legatoP, { legato: undefined, entries: legatoP.entries.map(e => Object.assign({}, e, { delayMs: 75 })) });
  const leg = Object.assign({}, S.LEGATO, { delayMs: (a, b) => 118 + 5 * Math.abs(b - a) });
  const p = NPVF.plan(NPVF.fromProfile(midi, alone), { volumeMode: 'off' });
  const v = NPVF.verify(p, S.render(NPVF.applyPlan(p), { legato: leg }), { spreadMs: 200 });
  ok(v.problem === null && v.timing === 'partly', JSON.stringify([v.problem, v.timing, v.summary.offBeforeMs, v.summary.offMeasuredMs]));
  const u = NPVF.verify(p, S.render(S.part(phrases(1)), { lib: Object.assign({}, S.LIBRARY, { delayMs: () => 68, attackMs: () => 20 }) }), { spreadMs: 200 });
  ok(u.problem === 'unfixed', 'and a render of the original still is: ' + u.problem);
});

test('the takeover is found through vibrato and noise', () => {
  const p = legatoProfile({}, { vibrato: 20, noiseDb: -60 });
  const err = p.legato.transitions.map(q => Math.abs(q.delayMs - S.expectedLegatoMs(q.from, q.pitch, q.vel)));
  console.log('       vibrato: ' + err.length + ' transitions, median ' + med(err).toFixed(1) + ' ms, worst ' + max(err).toFixed(1));
  ok(err.length >= 70 && med(err) < 4 && max(err) < 20, 'median ' + med(err) + ', worst ' + max(err));
});

console.log('After the review of 1.2');

// Notes that start `gap` seconds apart and are held; at 120 BPM a beat is half a second.
const heldPart = (keys, gapSec, endSec) => NPVF.parseMidi(S.part(keys.map((k, i) => ({ beat: 4 + i * gapSec * 2, beats: (endSec - i * gapSec) * 2, pitch: k, vel: 90 }))));
const trans = list => ({ transitions: list.map(([from, pitch, delayMs]) => ({ from, pitch, vel: 90, delayMs, spreadMs: 0, takes: 2 })) });
const sure = { spreadMs: 0, spreadDb: 0 };

test('a rolled chord on an ordinary patch is moved the whole way', () => {
  const p = NPVF.plan(NPVF.fromProfile(heldPart([60, 63, 67], 0.05, 2), rated([entry(60, 90, 30, sure), entry(63, 90, 130, sure), entry(67, 90, 130, sure)])));
  p.changes.forEach((c, i) => near(c.shiftMs, [-30, -130, -130][i], 0.6, 'note ' + (i + 1)));
  ok(!p.warnings.length, p.warnings.join());
});

test('a rolled chord measured in its own render is moved the whole way too', () => {
  const lib = Object.assign({}, S.LIBRARY, { delayMs: k => (k === 48 ? 20 : 130), attackMs: () => 10, gainDb: () => 0 });
  const m = S.part([0, 1, 2, 3].flatMap(i => [48, 55, 64].map((k, j) => ({ beat: 4 + i * 6 + j * 0.12, beats: 3 - j * 0.12, pitch: k, vel: 90 }))));
  const p = NPVF.plan(NPVF.analyse(NPVF.parseMidi(m), S.render(m, { lib }), {}), { volumeMode: 'off' });
  ok(!/too fast/.test(p.warnings.join()), p.warnings.join());
  p.changes.filter(c => c.note.found).forEach(c => near(c.predictedDelayMs, 0, 1, c.note.pitch + ' lands'));
});

test('a connected note held back keeps its length', () => {
  const midi = NPVF.parseMidi(S.part([{ beat: 4, beats: 0.2, pitch: 60, vel: 90 }, { beat: 4.1, beats: 1.9, pitch: 64, vel: 90 }]));
  const prof = Object.assign(rated([entry(60, 90, 10, sure), entry(64, 90, 10, sure)]), { legato: trans([[60, 64, 130], [64, 60, 130]]) });
  const c = NPVF.plan(NPVF.fromProfile(midi, prof)).changes[1], was = c.note.endTick - c.note.startTick;
  ok(c.shiftMs > -45, 'held back: ' + c.shiftMs);
  near(c.newEndTick - c.newStartTick, was, 1, 'its length in ticks');
  ok(NPVF.plan(NPVF.fromProfile(midi, prof), { moveEnds: false }).changes[1].newEndTick === c.note.endTick, 'with Move note ends off, its end stays');
});

test('connected notes outside the keys measured are rated low, and counted', () => {
  const prof = Object.assign(rated([entry(48, 90, 50, sure), entry(72, 90, 50, sure)]), { legato: trans([[60, 62, 150], [62, 60, 150]]) });
  const r = NPVF.fromProfile(heldPart([90, 92], 1, 2), prof), c = NPVF.plan(r).changes[1];
  ok(c.note.connected && c.confidence === 'low' && /outside the keys measured/.test(c.why), c.confidence + ': ' + c.why);
  ok(/^2 notes are outside/.test(r.warnings[0]), r.warnings.join());
});

test('a connection in a direction the test never heard says so, and isn\'t rated high', () => {
  const prof = Object.assign(rated([entry(60, 90, 50, sure), entry(64, 90, 50, sure)]), { legato: trans([[60, 64, 150]]) });
  const r = NPVF.fromProfile(heldPart([64, 60], 1, 2), prof), c = NPVF.plan(r).changes[1];
  ok(!c.note.connected && c.confidence === 'medium' && /direction/.test(c.why), c.confidence + ': ' + c.why);
  ok(r.warnings.length === 1 && /^1 connected note goes/.test(r.warnings[0]), r.warnings.join());
  ok(!NPVF.fromProfile(heldPart([60, 64], 1, 2), prof).warnings.length, 'the way it did hear is fine');
});

test('a volume fix from a profile that never saved how loudness varies isn\'t rated high', () => {
  const p = rated([entry(60, 90, 50, { spreadMs: 2, deviationDb: 6 })]);
  delete p.entries[0].spreadDb;
  const c = NPVF.profileConfidence(p, 60, 90, true);
  ok(c.confidence === 'medium' && /measure the patch again/.test(c.why), c.confidence + ': ' + c.why);
  ok(NPVF.profileConfidence(p, 60, 90, false).confidence === 'high', 'its timing alone still is');
});

test('two alignments that nearly tie are told apart on the whole part', () => {
  // found by comparing 60 made-up parts with measuring everything at every lag: 32 notes alone chose wrongly here
  const c = JSON.parse(require('fs').readFileSync(require('path').join(__dirname, 'fixtures/near_tie.json'), 'utf8')), lib = Object.assign({}, S.LIBRARY, { delayMs: (k, v) => S.LIBRARY.delayMs(k, v) + c.addMs });
  const m = S.part(c.notes.map(([beat, beats, pitch, vel]) => ({ beat, beats, pitch, vel })));
  const r = NPVF.analyse(NPVF.parseMidi(m), S.render(m, { lib, fs: 24000 }), {});
  const wrong = r.measured.filter(n => n.found && Math.abs(n.delay * 1000 - S.expectedOnsetMs(n.pitch, n.vel, lib)) > 40).length;
  ok(wrong === 0, wrong + ' taken for another note');
});

test('a steady part isn\'t measured several times over', () => {
  const m = S.part(Array.from({ length: 240 }, (_, i) => ({ beat: 4 + i * 0.5, beats: 0.4, pitch: 55 + (i * 7) % 19, vel: 60 + (i * 13) % 60 })));
  const midi = NPVF.parseMidi(m), a = S.render(m);
  const took = o => { const s = Date.now(), r = NPVF.analyse(midi, a, o); return [Date.now() - s, r]; };
  const [all, r] = took({}), [once, r1] = took({ lagMs: r.typicalDelay * 1000 });
  console.log('       240 notes: ' + Math.round(all) + ' ms, against ' + Math.round(once) + ' for one pass; ' + r.lags.length + ' alignments likely');
  ok(r.lags.length > 1, 'there is something to choose between');
  ok(r.tried < 1.6 * 240 && r1.tried === 240, 'notes measured to get there: ' + r.tried); // counted, not timed: a busy computer can't change it
  ok(r.measured.every((n, i) => n.delay === r1.measured[i].delay && n.loudDb === r1.measured[i].loudDb), 'and it is that one pass, whole');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
