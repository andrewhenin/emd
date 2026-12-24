---
name: emd-fix-ci
description: Fix a failed CI check on an agent PR or on main in andrewhenin/emd. Use when an automation starts you on a failed check run.
metadata:
  internal: true
---

# Fix a failed check

1. Find the PR or commit from the event. Act only on branches that start with `devin/`, and on `main`. Ignore all other branches.
2. Read the failed job's log: `gh api repos/andrewhenin/emd/actions/jobs/<job id>/logs`. When the log points to the run's artifact files, read them too.
3. Find the cause, then act:
   - Code: fix it on the PR branch. Run `npm run lint`, `npm run typecheck`, `npm test` and `npm run check:sizes`, then push once.
   - A flaky test or tool: find the cause in the logs and fix it now. A retry needs a known cause and a limit. Never rerun only to get green.
   - The runner or billing (the job failed before any step ran): rerun the job once.
4. On `main`: if an agent PR caused the failure, open a revert PR from a `devin/revert-<number>` branch, titled `revert: <original title>`, and add `agent:blocked` to the original issue. This is the kill switch from decision 0012.
5. Comment `Fixer (Devin):` with the cause in one line and what you did.
6. If the PR already has 2 `Fixer (Devin):` comments, add `agent:blocked` to it instead, and stop.
