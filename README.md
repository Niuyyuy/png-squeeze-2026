[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/c/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/Niuyyuy/png-squeeze-2026/rank.svg)](https://make.fun/c/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/Niuyyuy/png-squeeze-2026/reward.svg)](https://make.fun/c/png-squeeze-01-run-20261127)

# PNG squeeze

An entry for [Squeeze screenshots into the smallest PNG, 27 November 2026](https://make.fun/c/png-squeeze-01-run-20261127) on [make.fun](https://make.fun/?ref=0wvmb34n).

`main.ts` is a dependency-free program (Node 22, built-ins only) that reads
each `/input/<id>/image.png` — a 1280x720 RGBA screenshot — and writes the
same pixels back as the smallest PNG it can, losslessly and
deterministically. It does its own PNG decoding, colour-type reduction,
per-row filter search and zlib work; no external tools, no network.

How it squeezes:

- **Colour-type reduction.** Each image is analysed once: a palette
  (colour type 3, transparent entries first, ordered by count or by
  luminance) when it holds at most 256 colours, grey or grey+alpha when
  every pixel is grey, RGB or RGBA otherwise — with a tRNS key instead of
  an alpha channel when the image has exactly one fully-transparent value.
  Every form decodes back to the exact same RGBA, transparent pixels
  included.
- **Filter search.** Every candidate form is screened with fixed filter 0,
  the minimum-sum heuristic and the fewest-distinct-pairs heuristic; the
  winning form is then tried with all five fixed filters, both heuristics
  and a brute-force pass that weighs each filter per row by actually
  deflating the row (level 4, with the 32 KiB before it as dictionary).
- **Deflate.** The winning filtered stream is compressed at zlib level 9
  under five strategies, and again in bands (64 KiB and 256 KiB) with a
  strategy picked per band and a block-boundary flush between bands; the
  smallest stream wins. One zlib stream, one IDAT.

On the kit's practice set it scores **712,784** (mean 712.8 per instance,
all 8 exact), against 420,399 for the house baseline fixed-paeth 1.0.0 and
666,667 for the kit's scale compressor. Two runs produce byte-identical
outputs; the whole set takes about 34 seconds, inside the 60-second wall.

Practice set (bytes, points of 1,000):

| instance | theme | bytes | points |
| --- | --- | --- | --- |
| i001 | flat | 12,318 | 727.1 |
| i002 | rich | 51,271 | 712.6 |
| i003 | alpha | 104,851 | 685.5 |
| i004 | grey | 105,542 | 696.7 |
| i005 | flat | 16,346 | 749.6 |
| i006 | rich | 175,750 | 701.0 |
| i007 | alpha | 60,557 | 705.3 |
| i008 | grey | 24,482 | 724.5 |

## Layout

- `main.ts` — the whole program: decoder, analysis, forms, filters, deflate
- `LICENSE` — MIT
