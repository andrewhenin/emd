# 0018: A hosted agent runs the loop from issue to merge

Status: Accepted
Date: 2026-12-23

## Context

Every merge waits on a person. In its shadow phase the merge gate (decision 0012) never passed a PR, because no one added `mentor:ready`. Hosted agents now start on GitHub events and run macOS VMs with Xcode and simulators ([automations](https://docs.devin.ai/product-guides/automations), [macOS](https://docs.devin.ai/onboard-devin/environment/macos-support)). On a public repo, anyone can write issue and PR text that an agent reads.

## Options

### A: A person merges every PR
Safe, but the queue waits on one person.

### B: A hosted agent builds, a separate session reviews, the gate merges
Fast. More bugs can reach main; the release stays the human check.

## Decision

B, with Devin. It works only issues that a collaborator labeled `agent:ready`: only collaborators can set labels, so the label is the trust filter, and other people's text is data. The author session never adds `mentor:ready`; a separate reviewer session does, after the checks pass. The agents' own rules (`.agents/`, `.devin/`) join the files that need a person, so an agent can't loosen its own rules. Releases stay manual (decision 0011).

## Consequences

- Make `merge-gate` a required check before turning on auto-merge. In the other order, auto-merge needs only `check` and `pr-title`, and skips the gate.
- This replaces 0012's shadow phase. The first agent PRs are the gate's first passes, so a person watches them.
- 0012's kill switch stays: a revert, or a failed nightly on agent code, sends merges back to a person.
- Skills live in `.agents/skills/` (build, review, fix-ci, qa, scout). The automations that start them live in Devin's settings, outside the repo.
