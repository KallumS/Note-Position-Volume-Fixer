# 0014 - Verify a correction from a new render

The results are predictions. *Verify Correction* measures a render of the
downloaded file (`verify`) and compares. It is in the page only, where a
whole part with overlapping notes can be measured.

- **The estimates never help the measuring.** Choosing the alignment that
  best fits the estimates would find every fix a success. They are only
  compared afterwards.
- **It checks the file that was downloaded**, not the settings now showing.
- **Problems with the test come before a verdict**: too few notes measured,
  a render of the unfixed part, or every note out by the same amount (which
  can't be told from a render started at another moment).
- **Notes rated low by 0013 aren't judged**, and are counted. A note far from
  where it was expected can end up among them, so the page says to listen.
- **Loudness is judged against the velocity and expression first written.**
  Against the new velocity, a corrected note would look wrong again.
- **"A render of the original"** needs three quarters of the notes to match the
  profile's own delays within 10 ms. A fix that falls short can leave about as
  much lateness as there was, and was once mistaken for it.
  "Out by the same amount" needs nine notes in ten to agree.
- *Works* needs typical notes within 20 ms as well as an improvement.

**Limits of the check:** it uses the same detector as the first measurement,
so an error the detector makes both times stays hidden. The tests compare it
with the made-up library's true delays instead. "Without the fix" is measured
when the part was fixed from its render, and worked out from the move when it
was fixed from a profile.

**Found on the way:** in a steady rhythm the lag that best fits loudness can be
a whole note out. In 2 of 32 made-up parts the first measurement matched
nearly every sound to the wrong note. `analyse` now tries the other likely
lags and keeps the one where notes sound at their own pitches (`pitchMatch`).
Unpitched sounds and repeated notes can't be told apart this way.
The lags are compared on four runs of eight notes, then the whole part is
measured once, and again for a lag 1.5-12% behind the best (closer ones
hear the same sounds) (1.2.1): measuring everything at each lag took three times as long.
