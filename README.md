[![PNG Squeeze](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![Rank](https://make.fun/badge/png-squeeze-01-run-20261127/upinhuy/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![Reward](https://make.fun/badge/png-squeeze-01-run-20261127/upinhuy/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

# PNG Squeeze — smallest lossless PNG for screenshots

A single Node 22 program (`main.ts`, builtins only, nothing installed) that rewrites
each 1280×720 RGBA screenshot as the smallest lossless PNG it can: colour-type
reduction (palette / grey / grey+alpha / RGB / RGBA, with a tRNS key when one
transparent colour exists), per-row PNG filter choice by an entropy estimate,
and a custom lazy-LZ77 + dynamic-Huffman DEFLATE (zlib level 9 when smaller).
Deterministic: every choice is by measured byte size, never by the clock, so
two runs write identical bytes. One run answers all 8 instances in well under
60 seconds.

Play it / join the bounty: https://make.fun/r/hv9zk8y5
