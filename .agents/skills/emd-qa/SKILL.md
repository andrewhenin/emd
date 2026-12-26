---
name: emd-qa
description: Use EMD from main the way a user's agent would, on the fixture apps, and file the real bugs. Use on the nightly QA run, in a macOS session.
metadata:
  internal: true
---

# Nightly QA

1. On the newest main, run `npm ci`, `npm run build`, `node dist/bin.js setup --yes`, then `node dist/bin.js doctor`. Doctor must say `ready`. If it doesn't, that is the bug to file.
2. Pick the fixture by date: `fixtures/expo` on even days (run `npm ci --prefix fixtures/expo` first), `fixtures/ios-native` on odd days.
3. In a scratch copy of the fixture, make one small change a user would ask for: a new button, a new label, or a new screen. Never push fixture changes.
4. Check the change with EMD's CLI (`launch`, `tap`, `type`, `check`, `evidence`), as `skills/emd/SKILL.md` tells an agent to.
5. Compare each EMD verdict with the screenshot and the logs. A bug is any of these:
   - A verdict that the screen or the logs contradict: a false pass or a false fail. This is the worst kind.
   - A crash, a hang, or an error without a useful `fix`.
   - A step that needs a workaround the skill doesn't mention.
6. Reproduce each bug twice. Search open issues first, and comment on a duplicate instead of filing a new one.
7. File at most 3 issues. Title: `fix: <what goes wrong>`. Body: steps, expected, actual, matching log lines, and the EMD, Xcode and iOS versions. Add `agent:ready` only when the bug reproduced twice and the fix fits `docs/vision.md`.

If nothing broke, file nothing.
