# Native build settings (#208)

Measured four build-setting levers for EMD's Debug iOS simulator builds to adopt only those with at least 15% median saving on both test apps.

## Environment

- Runner: GitHub `macos-26` (macOS 26.7.3, arm64, Xcode 26.6, ccache 4.14.4).
- Script: `experiments/build-settings.ts` (`node --experimental-strip-types experiments/build-settings.ts <fixture|with-skia> 3`).
- Apps:
  1. `fixtures/expo` (Expo 58, React Native 0.88) after adding `expo-haptics` (`npm install --no-audit --no-fund expo-haptics`) and re-running `pod install` against a primed DerivedData.
  2. `expo/examples` `with-skia` at commit `7e7b88534844ea21a9d270b1d7db82720d7ebdc0` (more native C/C++/ObjC/Swift code).
- Each lever ran 3 times with `-showBuildTimingSummary -ShowBuildOperationDuration=YES`. Because baseline compile steps (`CompileC` + `SwiftCompile` + `CompileSwiftSources`) exceeded 20% on both apps, lever (d) ccache was measured on both.

## Results

### `fixtures/expo` after adding `expo-haptics` (baseline compile share: 43.1%)

| Lever | Runs (`xcodebuild` s) | Median (s) | Saving vs (a) |
| --- | --- | --- | --- |
| (a) no change | 54.6, 45.2, 59.2 | 54.6 | 0.0% |
| (b) `COMPILATION_CACHE_ENABLE_CACHING=YES` | 46.3, 41.7, 43.1 | 43.1 | 21.0% |
| (c) `DEBUG_INFORMATION_FORMAT=dwarf` | 60.9, 50.7, 46.0 | 50.7 | 7.1% |
| (d) ccache (`USE_CCACHE=1`) | 54.0, 45.3, 59.0 | 54.0 | 1.0% |

### `expo/examples` `with-skia` @ `7e7b8853` (baseline compile share: 92.1%)

| Lever | Runs (`xcodebuild` s) | Median (s) | Saving vs (a) |
| --- | --- | --- | --- |
| (a) no change | 783.8, 456.3, 428.9 | 456.3 | 0.0% |
| (b) `COMPILATION_CACHE_ENABLE_CACHING=YES` | 248.6, 273.8, 425.7 | 273.8 | 40.0% |
| (c) `DEBUG_INFORMATION_FORMAT=dwarf` | 577.3, 369.9, 382.2 | 382.2 | 16.2% |
| (d) ccache (`USE_CCACHE=1`) | 414.4, 510.6, 558.3 | 510.6 | -11.9% |

*Note on variance:* shared GitHub `macos-26` runners have noticeable run-to-run CPU variance (e.g. `with-skia` baseline 428.9–783.8 s, lever (b) 248.6–425.7 s). Both the median and the fastest individual runs favored lever (b).

## Decision

- **Ship (b) `COMPILATION_CACHE_ENABLE_CACHING=YES`** in `src/core/isolate.ts` (`xcodebuildShim`) for Debug simulator builds only (21.0% and 40.0% median savings, both >= 15%).
- **Reject (c) `DEBUG_INFORMATION_FORMAT=dwarf`** (7.1% on `fixtures/expo`, below 15%).
- **Reject (d) ccache** (1.0% on `fixtures/expo`, -11.9% on `with-skia`; do not install ccache in `setup`).
