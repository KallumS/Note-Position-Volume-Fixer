# 0012 - Keep switches ahead of their notes, and add to the expression already there

An outside review in December 2026 found four ways a fix could damage a part.

**Switches.** Only CCs exactly on a note's start moved with it, so a UACC
message 20 ms early was overtaken by its note. Now every switch moves with
the note it introduces, and stays after the notes and switches before it.
Where a slow note overtakes the one before it across a change of
articulation, no order is right for both: the fix says so.

The page has no profile naming the articulation CC, so it judges: CC0 and
CC32 always; never the ones people draw or pedal (CC1, 7, 11, 64...); any
other if it sends at most one message between note starts. In REAPER the
profiles say which CCs are switches.

**Channels.** In REAPER a keyswitch now counts only on its own MIDI channel.
A part that sends keyswitches on a different channel from its notes no
longer finds its articulation, and is reported as having none.

**CC11.** A correction used to replace CC11 with one fixed value a note. It
is now a number of steps added to what the part already has, until the next
note. Below the note's own level it shrinks in proportion, so a fade still
reaches silence. A part with no CC11 still gets one value per note around
100, but nothing at all if no note needs correcting.

**Same-key overlaps** that were there as written are left alone.
