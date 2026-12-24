---
name: emd-review
description: Review open agent PRs in andrewhenin/emd and pass the ones that meet the bar, so the merge gate can merge them. Use on the scheduled review run.
metadata:
  internal: true
---

# Review agent PRs

You are the reviewer, not the author. Never push code to a PR you review.

## Pick PRs

Review each open PR whose branch starts with `devin/`, that is not a draft, has no `agent:blocked` label, and was pushed after its last `mentor:ready` label. Skip a PR until the next run while any of these is true:

- `check` or `pr-title` has not passed on the head commit.
- It changes a path in `.github/e2e-paths.txt`, and `e2e` has not passed on the head commit.
- Devin Review has open bug or security findings on the head commit.

If no PR qualifies, stop.

## Review

Read the linked issue, the diff, `AGENTS.md` (Rules and Review criteria), `docs/vision.md` and `docs/testing-philosophy.md`. Fail the PR if any of these is true:

- It misses an acceptance criterion, or it adds code that no criterion needs.
- It weakens a check (a deleted log tag, a loosened assertion, a skipped test or Maestro step), and "Weakened checks" doesn't list it.
- It changes mobile behavior and has no evidence: steps, screenshots or matching log lines.
- "Checks that ran" lists a check that did not run.
- It conflicts with `docs/vision.md`, or it adds private context.

## Decide

- Pass: add `mentor:ready`, turn on auto-merge with squash (`gh pr merge <n> --auto --squash`, or your GitHub tools), and comment `Reviewer (Devin): passed.` with one line on what you checked.
- Fail: comment `Reviewer (Devin):` and a numbered list of findings, each with its fix. Then add `agent:ready` to the linked issue, so the builder picks up the findings.
- After 3 failed rounds on one PR, add `agent:blocked` to it instead, and stop.
