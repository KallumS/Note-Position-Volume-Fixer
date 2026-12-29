# 0016 - Measure real legato transitions

A note begun while another is held plays a transition sample on a legato
patch. It was fixed by the delay of the same key on its own: a median of
112 ms out in the made-up legato library, 6 ms now.

- **What's measured is the takeover**: the middle of the crossover, where the
  new note reaches half its level. The older method (12 dB below the peak, on
  narrow bands) read low legato notes 70-200 ms early: the bands needed to
  keep the old note out smear the sound in time. The middle doesn't move when
  smeared evenly. Median error 0.2 ms on made-up notes, 0.6 ms with vibrato.
  `takeover` follows only the harmonics the two notes don't share, so there
  are **no octaves in the test**: an octave up has none of its own.
- **In a part's own render** the page uses it too, for a note that overlaps a
  single held note by up to 250 ms. Octaves up fall back to the older method.
- **The test**: five keys over the range, up and down by 1, 2, 4, 7 and 10, at
  velocities 40 and 100, held 0.7 s, overlapping by 60 ms. A pair whose first
  note was silent is dropped: its second joined nothing.
- **Which articulations**: by name in REAPER and the Mac app (REAPER can choose
  All or Off), a tick box on the page. It adds about 7 minutes, so not always.
- **Connected** means overlapping by more than 5 ms, on the same channel, at
  another pitch, and not within 30 ms of another start. Touching notes aren't.
- **Velocity is left alone** on connected notes: it often sets the
  transition's speed, so changing it would change the delay.
- **Connections stay as written.** Ends are lengthened to keep an overlap of
  up to 50 ms, in every mode. With a legato profile, ends are shortened so
  notes that were apart don't join. A connected note never passes 20 ms after
  the start of the one before it; a message counts those held back. That last
  rule is only for profiles with legato, and notes measured as a takeover: on
  a piano or harp it left rolled chords late (1.2.1).
- **Confidence**: as 0013, and never high when the note before was held under
  250 ms, since many patches play fast notes with other samples. Low when either key is
  outside those measured. A note going a way the test heard no transitions is
  fixed as if alone, medium at best, and counted in a message (1.2.1).

Not covered: patches that choose transitions by playing speed or by a CC, glides
(portamento) whose pitch slides, connections by the sustain pedal, and any real
legato library: none has been tried.
