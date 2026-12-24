---
name: emd-scout
description: Find what peers and research learned this week that moves EMD toward its vision, file it as issues, and write the weekly agent digest for andrewhenin/emd. Use on the weekly scout run.
metadata:
  internal: true
---

# Weekly scout and digest

## Scout

1. Read what changed this week in MobileBuildMCP (getsentry), agent-device (callstack), Android CLI, Expo CLI, AXe, Maestro and the Xcode release notes.
2. Read new primary sources on how to verify changes that agents make. Start from the sources that `docs/testing-philosophy.md` cites.
3. File at most 3 issues, only for ideas that move EMD toward `docs/vision.md`. Prefer glue to a maintained tool over new code (decision 0008). Search open and closed issues first.
4. Each issue has the problem, a primary source link, acceptance criteria, and one line on how it fits the vision.
5. Add `agent:ready` only to an issue that needs 400 changed lines or fewer and changes no file on the `needsPerson` list in `scripts/merge-gate.ts`. Leave the rest for a person.

## Digest

Open one issue titled `Agent digest <YYYY-MM-DD>`, and close the previous digest. List, one line each, with links:

- PRs merged, reverted and still open, with their `merge-gate` status.
- Items with `agent:blocked`, and why.
- The open release PR, and what it would ship.
- Flaky tests seen this week.
- Issues the scout filed.

Keep the digest under 40 lines.
