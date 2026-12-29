# 0015 - Learn each patch's response to CC11

CC11 fixes assumed 0.3 dB a step for every patch. Players differ, and none is
straight: Apple's own synth loses 4 dB from 127 to 100 and 12 dB from 50 to
25. In the made-up library the fixed step left notes up to 3.9 dB out.

- **The test**: after the usual notes, five keys spread over the range (part
  of it may be silent) at CC11 127, 100, 75, 50 and 25, at the middle level.
  About 9% more notes in REAPER's default test.
- **Loudest first.** Turning CC11 up swells the last note's tail into what
  looks like a new note. The rest of the test plays at 127, and it ends at
  127 so the next articulation, or the user's instrument, isn't left quiet.
- **Kept apart**: those notes never reach the entries, the counts or the
  loudness fit.
- **Used in dB**: each note's correction, and any drawn CC11 under it, moves
  along the curve. Below 25 the curve is carried on for the target, and drawn
  values are scaled in proportion, so a fade still reaches silence. A fix that
  ends below 25 can be 1-2 dB out, and its estimate won't show it.
- **Under 3 dB from 25 to 127 is "doesn't react"**: nothing is written, and
  the user is told, rather than silently switching to velocity.
- **At 127 there's no more**: the notes left too quiet are counted in a message.

The Mac app always measures it; it has no switch for it yet. A profile without
`expression` works as before.

Not covered: patches whose volume follows another CC, and CC11 that changes
the attack or the delay as well as the level.
