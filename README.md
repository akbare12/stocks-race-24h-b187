# stocks-race-24h b187 — rotation

[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/akbare12/stocks-race-24h-b187/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/akbare12/stocks-race-24h-b187/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

A long-only rotation bot for the 24h stocks race across NVDAX, QQQX, SPYX
and TSLAX. A $231 SPYX sleeve is bought early and held, while a $389 leg
rotates toward whichever symbol shows the strongest 164-bar momentum,
checked every 181 bars and only switching when the challenger beats the
incumbent by more than 36 bps. The old leg is sold in full before the new
one is bought on a following bar. A small $6 SPYX pacer flips every 45
bars, backed by a fenced $42 cash reserve, until 26 trades have filled.
No symbol ever exceeds half of equity, and every leg is flattened near
the end of the window. Fully deterministic: no clock, no randomness.
