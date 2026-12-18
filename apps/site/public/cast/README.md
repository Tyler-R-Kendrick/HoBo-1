# The cast

The hobits who are not Bo. Bo walks the trail; these are the travelers who turn
up around him — asleep by the road, on a handcar, racing past, and poking out
from behind the page's own cards (`src/lib/stage/landing.ts`).

They are their own characters with their own sheets. **Nothing here is Bo's art
and none of Bo's sheets are used for them** — a second character played by the
first one's drawings is the same character.

## The contract

One PNG per character, and every sheet has the same shape, so the machinery
never has to know who it is animating:

| | |
|---|---|
| Grid | 6 columns × 2 rows, 12 cells |
| Cell | 256 × 256 px, grayscale + alpha, 8 levels per channel |
| Feet baseline | 94% down the cell, in every cell |
| Body centre | the cell's centre column, in every cell |
| Standing height | up to 62% of the cell — eased down if a pose would not fit |

`cast.json`, beside the sheets, records the contract and each character's own
numbers (standing height, and how far down a peek must reveal to clear the
eyes). The build writes it and `src/lib/stage/landing.ts` reads it, so the
geometry the page plays and the geometry on disk cannot drift apart.

## Who they are

| Sheet | | |
|---|---|---|
| `tuck.png` | Tuck | stout, in a patched bowler; about Bo's size |
| `pip.png` | Pip | the small one, all striped scarf and one curled tuft |
| `mags.png` | Mags | tall and narrow under a newsboy cap, polka-dot neckerchief |
| `cog.png` | Cog | a wind-up tin hobot — rivets, a visor, a key in the back |

The same pose is in the same cell on every sheet:

| Cell | Pose | |
|---|---|---|
| 0 | stand | facing the viewer; every other size is taken from this one |
| 1 | look left | **derived** from stand |
| 2 | look right | **derived** from stand |
| 3 | blink | **derived** from stand |
| 4 | wave | |
| 5 | startled | |
| 6 | doze | sitting, eyes shut |
| 7 | walk A | side view, heading right |
| 8 | walk pass | legs together, body high |
| 9 | walk B | the other leg leading |
| 10 | run | |
| 11 | run B | the run's second beat (the high walk pose, if only one run was drawn) |

**Anchor at the feet.** A pose swap that changes the character's height must
not move the ground under him, so sprites are positioned by the feet baseline
and the body column, never by their bounding box.

**The three derived cells share the standing pose's silhouette exactly.** They
are made by moving colour only — pupils slid sideways inside their own whites;
eyes closed down to the lower lid they already have — so a character can look
around without his outline boiling. The build fails if a derived cell changes a
single pixel of coverage.

**They only ever face right.** Side views are drawn heading right and are never
mirrored. Some of the cast are asymmetric, and a flip is how a character ends up
with his scarf on the other shoulder — the same mistake as mirroring Bo's bindle.
