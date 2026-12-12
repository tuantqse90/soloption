# Protocol specification

This folder holds the **specification** of soloption: what the protocol does
and why it is safe, written as plain text (Markdown) for people to read.
Nothing in it is executed or built.

Use it to design a change before writing program code, and to review changes
against: if the code and the spec disagree, one of them is wrong.

## Conventions

- One document per protocol or feature (e.g. `solo.md`). Add new ones next to
  it and list them below.
- Each document describes **actors**, **assets**, **accounts** (seeds, fields),
  **instructions** (signers, checks, effects) and the **invariants** the
  protocol must keep.
- Keep the spec in step with the code: a change to the program updates its
  spec in the same change.

## Documents

- [`solo.md`](solo.md): the SOLOPTION protocol. Short-term Higher/Lower options
  against a liquidity vault, as one Anchor program: its accounts, the oracle's
  messages, the instructions, the invariants and the known limits.
