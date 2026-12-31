# Handover

Where things stood on 31 December 2026: scripts 1.2.1 are live in ReaPack, after
an outside review's findings were fixed, its suggestions built (decisions 0012
to 0016), and 1.2 reviewed again.
Read this, then `CLAUDE.md`, before changing anything. The whole first
conversation is in [`chat/2026-11-13-chat.md`](chat/2026-11-13-chat.md), and the
one that made 1.2 and 1.2.1 in [`chat/2026-12-29-chat.md`](chat/2026-12-29-chat.md).

## Who it's for

A composer, not a developer, working with older orchestral sample libraries
whose notes speak late (the sample starts before the attack) and unevenly,
key by key and dynamic by dynamic, and some of whose notes are louder or
quieter than their neighbours. Main DAW Ableton Live; Cubase and REAPER too;
measuring in REAPER or on the Mac. Libraries: SINE, Kontakt, Spitfire,
Engine, Synchron Player. Has BabylonWaves Art Conductor maps. Wants
everything measured kept, for scripts to come. Follows Apple's HIG and the
house colours of their other repositories (Good Idea's `docs/COLOUR.md`).
Explain in plain words; show pictures.

## What exists

| Part | State | Tested by |
| --- | --- | --- |
| The page (`Note-Position-Volume-Fixer.html`): fix a MIDI file from its render or from a profile, rate each correction, verify the result | Done | 82 engine tests; `ui_test.js` has checks added on 29 December that haven't been run |
| *Note Fixer - Measure Libraries* (REAPER): captures an instrument, imports its articulations from a map, plays every key on a new track offline, legato and CC11 response included, saves profiles | Done, 1.2.1 | Lua tests, Lua against the page's engine, both windows in a mock REAPER |
| *Note Fixer - Fix Selected Items* (REAPER): each note fixed by its own articulation's profile, connected notes by their transitions | Done, 1.2.1 | as above |
| Map import: Cubase expression maps, Logic articulation sets (Art Conductor), Reaticulate banks | Done | Fixtures, and 242 real maps from public repositories (not committed) |
| *Note Fixer for Mac*: hosts Audio Unit instruments, measures offline, same Lua via a C bridge | Done, 1.0 | The bridge here; on GitHub's macos-15: build, a self-test with Apple's DLS synth, the app starts |
| Profile format version 2 and `Library.json` | Done | `docs/profile-format.md` |

All of it is on `main`, with no open pull requests, and the ReaPack link in the
README works. `release-1.2` and `release-1.2.1` are merged; nothing is only there.

## Never tried for real

Everything above was tested against a made-up library (`tests/synth.js`),
a mock REAPER, and, for the Mac app, Apple's own synth. **Nobody has yet run
any of it with a real player or a real DAW.** The first real tries should
be small (one patch, two articulations, a short key range). The open
questions:

- REAPER: whether *Apply FX as new take* waits for samples a player is
  still streaming; whether each player restores its patch from a copied FX
  chain; render speed; a take audio accessor's time origin.
- Mac: whether each player's window shows (`requestViewController`, else
  the Cocoa view), whether *Remember This Patch* (`fullState`) brings the
  patch back, and whether players load samples before an offline render.
- Both: real libraries' reverb and noisy attacks; legato transitions,
  confidence limits and CC11 response (0013, 0015, 0016), all set on made-up
  sound; and what *Verify Correction* (0014) says of a real fix.
- Logic sets using program changes or channels (no example seen).

## Next, if the user wants it

- The first real test, and fixing what it shows.
- A Max for Live device that applies a profile to a clip in place (the
  research's option C), so Ableton needs no export.
- A setting in the Mac app for measuring expression and legato (it always does
  the first, and the second by name).
- Studio One, Dorico, Digital Performer, Cakewalk maps.
- A text size choice in the REAPER windows.
- Notarising the Mac app (needs the user's Apple Developer account).
- The user's ScaleView workflow still asks for `macos-14`, which GitHub no
  longer offers (found here on 15 November).

## How to work here

- `sh tools/test.sh` runs everything that runs here (Lua: `apt-get update &&
  apt-get install -y lua5.4` in a fresh container).
- Swift is built only on GitHub: push, then read the *Mac app* run's log.
  GitHub often drops the run after 15-30 minutes with no Mac free (no steps in
  the job): that says nothing about the code, so rerun it.
- To release: push a `release-x` branch, wait for the Mac build, check that the
  pinned files download, then add the `index.xml` block and move `main` to it.
- A measuring change goes into `src/engine.js` and `reaper/npvf_measure.lua`
  both; the parity and bridge tests hold them together.
- A profile field is a promise: add, never rename or drop.
- Prove a new test bites by breaking the code in a scratch copy.
