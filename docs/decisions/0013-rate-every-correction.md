# 0013 - Rate every correction high, medium or low

Asked for by the outside review of December 2026. Each correction gets the
worst of several simple tests, and the reason in words. No score: a
composer can act on "takes of it differ by 48 ms", not on 0.63.

**From a profile** (`profileConfidence`, `F.confidence`; the two must agree):
how far takes differ, plus the share of the gap in doubt when a level or key
falls between two measurements that differ. Up to 8 ms is high, up to 25
medium. One take can't be high. Loudness between takes counts only when the
loudness is being corrected.

**From a render** (`renderConfidence`) there is one take, so it is how
clearly the attack stands out (`riseDb`). In the made-up library, notes
measured 8-19 ms wrong nearly all rose less than 9 dB; under held notes, only
those rising 25 dB or more were reliably right. The limits were chosen on
that library, so they are a starting point: check them against the first
real ones.

**The default still fixes every note.** With a stricter choice, notes that
start within 30 ms of each other are fixed together or not at all: half a
chord moving is worse than none. A note measured well in a
render, whose only doubt is its new velocity, still moves and keeps its old
velocity. *Whole part* timing is one delay, so only
its volume changes are held back.

Ratings aren't saved in profiles, so the limits can change without measuring
again. The entries gained `spreadDb` and `atEdge` for them.
An older profile without `spreadDb` can't have a volume fix rated high: not
knowing how much takes differ isn't the same as no difference (1.2.1).
