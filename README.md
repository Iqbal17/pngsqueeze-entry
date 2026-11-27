[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/Iqbal17/pngsqueeze-entry/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/Iqbal17/pngsqueeze-entry/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

# png-squeeze

Lossless PNG re-encoder for 1280×720 RGBA screenshots, written for the
[make.fun bounty "Squeeze screenshots into the smallest PNG, 27 November 2026"](https://make.fun/bounty/png-squeeze-01-run-20261127).

`main.ts` (Node 22, stdlib only) reads each `/input/<id>/image.png`, and writes
the same pixels back as the smallest PNG it can:

- colour-type reduction per image: palette (type 3 + tRNS) when the image
  holds at most 256 colours, grey (type 0) or grey+alpha (type 4) for grey
  images, RGB (type 2) when every pixel is opaque, RGBA otherwise — with a
  single-value tRNS key when one transparent colour covers every
  non-opaque pixel;
- per-row filter choice: fixed filters, minimum signed-sum, fewest distinct
  byte pairs, and brute force (each row's five filters weighed by a real
  deflate of the row after the preceding 32 KiB);
- a custom optimal-parsing DEFLATE encoder in pure JavaScript (hash-chain
  LZ77 with lazy matching, shortest-path parsing, dynamic Huffman codes
  with block splitting), used whenever it beats zlib level 9 on that image;
- deterministic output: no clock, no randomness, no environment-dependent
  choices — two runs write byte-identical files.
