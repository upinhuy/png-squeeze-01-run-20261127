[![PNG Squeeze](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![Rank](https://make.fun/badge/png-squeeze-01-run-20261127/upinhuy/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![Reward](https://make.fun/badge/png-squeeze-01-run-20261127/upinhuy/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

# PNG Squeeze — smallest lossless PNG for screenshots

A single Node 22 program (`main.ts`, builtins only, nothing installed) that rewrites
each 1280×720 RGBA screenshot as the smallest lossless PNG it can: colour-type
reduction (palette with three index orderings / grey / grey+alpha / RGB / RGBA,
with a tRNS key when one transparent colour exists), filter choice by measured
size (brute-force per-row filters, a fast sum-of-abs filter, and fixed filter 0,
ranked with zlib level 9 and the winner fed to the parser), and an
optimal-parsing DEFLATE — a shortest-path parse with real bit costs, iterated
three times (fixed Huffman costs, then dynamic codes rebuilt from the previous
parse), in 128 KiB blocks that each pick fixed or dynamic Huffman by exact
emitted size, with zlib level 9 kept as a fallback when smaller. Deterministic:
every choice is by measured byte size, never by the clock, so two runs write
identical bytes. One run answers all 8 instances in ~37 seconds (limit 60 s).

Practice score (kit manifest, mean of 8 instances): **728.810**, up from
707.843 for v1 — every instance except one rich RGB image is smaller, with the
largest gains on the rich and grey images (+42.5 / +38.6 / +35.8 points).

Play it / join the bounty: https://make.fun/r/hv9zk8y5
