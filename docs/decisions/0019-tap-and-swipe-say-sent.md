# 0019: `tap` and `swipe` return `sent`, not `ok`

Status: Accepted (2026-12-26)
Date: 2026-12-26

Supersedes the `tap` and `swipe` paragraph of decision 0013.

## Context

On Xcode 27, AXe's default tap exited 0 and the app's button never fired,
while `tap` returned `ok` (#284). Agents and `check` read `ok` as "it worked".
No backend can say whether the app reacted; only a check can.

## Options

### A: keep `ok`, explain it in the tool text
No change for callers. The result still reads as success for a tap that
did nothing.

### B: return `sent`
The result says what EMD knows: the gesture was sent. Callers that tested
for `ok` must also accept `sent`.

## Decision

B. `tap` and `swipe` return `sent` when the backend sent the gesture, and
`failed` when it could not. `type` keeps `ok` (decision 0013). A check's
actions stop only on `failed`; the CLI exits 1 only on `failed`.

## Consequences

- A tap that reached nothing still says `sent`; the next check shows it.
- MCP clients that matched `verdict: "ok"` for taps must match `sent`.
