# Warm simulator base (#206)

Measured whether cloning each worktree's iOS simulator from an EMD-owned warm base (booted once, settled, shut down) saves at least 20 s on a new worktree's first `fixtures/expo` launch, and whether writing `ApplicationAccessibilityEnabled=true` before the base's first boot speeds up AXe's first read on iOS 26 without unreadable screens.

## Environment

- **GitHub `macos-26` runner**: macOS 26.7.3, Apple M1 (Virtual, 3 cores, 7 GB RAM), Xcode 26.6, iOS 26.5 (`iPhone 17`), AXe 1.8.0.
- **Local Mac**: macOS 26.6.2, Apple M4 Pro (Virtual, 12 cores, 16 GB RAM), Xcode 26.6, iOS 26.5 (`iPhone 17`), AXe 1.8.0 (`fixtures/ios-native`; CocoaPods unavailable offline).

## Results

### GitHub `macos-26` — `fixtures/expo` (3 runs each, #203 phases)

| Condition | Runs (s) | Median (s) | Saving vs cold | `clone` med | `boot` med | `server` med | `build` med | `open` med | `screen` med (`waited`) | Readable | Base disk |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| cold (never-booted) | 760.4, 667.2, 680.5 | 680.5 | — | 0.3 s | 173.6 s | 25.9 s | 479.6 s | 4.4 s | 13.3 s (11.5 s) | 3/3 | 18 MB |
| warm (settled) | 485.8, 496.4, 651.7 | 496.4 | **184.1 s (27.1%)** | 5.3 s | 92.8 s | 12.5 s | 368.6 s | 3.1 s | 18.7 s (17.4 s) | 3/3 | 1761 MB |
| warm + pre-boot a11y | 512.7, 432.3, 572.5 | 512.7 | **167.8 s (24.7%)** | 5.5 s | 119.6 s | 18.6 s | 325.7 s | 4.9 s | **6.0 s (4.8 s)** | **3/3** | 1794–1834 MB |

### Local M4 Pro (12 cores) — `fixtures/ios-native` (1 run each)

| Condition | Total (s) | `boot` | `build` | `screen` (`waited`) | Readable | Base disk | Settle time |
| --- | --- | --- | --- | --- | --- | --- | --- |
| cold | 76.4 | 47.7 s | 17.9 s | 4.8 s (3.7 s) | 1/1 | 18 MB | — |
| warm | 27.5 | 5.9 s | 9.9 s | 3.8 s (3.6 s) | 1/1 | 819 MB | 56 s |
| warm + pre-boot a11y | 28.2 | 9.7 s | 10.8 s | 0.8 s (0.5 s) | 1/1 | 835 MB | 61 s |

## How "done" is decided

After `simctl bootstatus -b`, `launchd_sim` children burned 700–1078% CPU on the 12-core Mac (dropping under 15% by 46–51 s) and 150–260% CPU on the 3-core `macos-26` runner. EMD polls `ps -axo pid,ppid,pcpu,args` every 5 s and stops once `launchd_sim` children total CPU stays under 15% for 3 consecutive checks after at least 10 s, capped at 120 s.

## Decision

- **Ship warm base** (median saving 184.1 s on `macos-26`, 48.9 s on M4 Pro — well above the 20 s threshold). Owned in the ledger as `simulatorBase` (`emd-base-<key>`), removed by unscoped `gc` when no active worktrees remain.
- **Ship pre-boot `ApplicationAccessibilityEnabled=true`** (3/3 readable on iOS 26.5, cutting median `screen.waited` from 17.4 s to 4.8 s on `macos-26` and 3.6 s to 0.5 s on M4 Pro).

Reproduce: `experiments/warm-base.sh [fixture-dir] [runs] [device-type] [runtime]` (requires macOS, Xcode, and `npm run build`).
