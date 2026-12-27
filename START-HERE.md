# Start here: ms-analytics-react-native

Read this first instead of exploring the code. It is short on purpose.

## What it is
Metric Sensei Analytics for React Native (npm package `@metricsensei/analytics-react-native`, installed from GitHub
tags until npm publishing starts). Sends app events to ms-analytics' `/v1/app` and `/v1/errors`, and session replay
wireframes to `/v1/app/replay`.

## Layout
- `src/tracker.ts` event logic (a port of the Android SDK's `Tracker.kt` 1.3.0), `src/replay.ts` replay controller,
  `src/privacy.ts` keypad detection and the tap rule, `src/hash.ts` sampling hash: no React Native import,
  tested with fakes in `src/__tests__/`.
- `src/Analytics.ts` the public object (AsyncStorage, fetch, AppState, timers), `src/components.tsx` `MsUnmask`,
  `MsPrivate`, `MsReplayRoot`; `src/version.ts` the `sv` constant.
- Native capture module `MsReplayCapture`: `ios/` (Swift + ObjC bridge, podspec at the root) and
  `android/src/main/java/com/metricsensei/analytics/reactnative/` (Kotlin module + package).

## Build and tests
- Node 22: `npm ci`, `npx tsc --noEmit`, `npx jest` (CI: `.github/workflows/test.yml`).
- The native code is compiled by the app that installs the package. The workflow compiles it as a check: Kotlin with
  `gradle -p dev/android-check testDebugUnitTest` (needs the Android SDK; tests the screen walk with Robolectric), Swift with `swiftc -typecheck` and `dev/ios-check` (its tests need an iPhone simulator, so a Mac or CI).

## Release
- Raise the version in both places (README "Releasing"); the platform's next prod release tags `v<version>`.

## Gotchas
- Every field sent must be one ms-analytics reads (wire contract wv 1); change both together. Body keys are written
  quoted (`"site": ...`) so a source scan can find them.
- Recording data never goes to disk: only replay settings and the consent flag are stored.
- Consent withdrawal, `optOut`/`optIn` and `reset()` change replay synchronously (like `replayTap`), not on the
  `run()` chain, which can wait minutes behind a slow events send; only their storage writes and the events side
  queue there (`src/__tests__/analytics.test.ts`, which fakes React Native and AsyncStorage).
- Taps (since 1.1.0): `addTap` reads the screen again at the touch and drops the tap when it lands on anything grey or
  the screen can't be read. `src/privacy.ts` must stay the same as the other three SDKs' copies; the shared cases are
  `src/__tests__/data/tap_vectors.json` (master copy: ms-analytics `tests/data/app_sdk/`). The server drops all taps
  sent by versions before this.
- Android views that must stay grey are known by class name; `android/consumer-rules.pro` keeps those names in apps that
  shrink their code. A name added to `GREY_NAMES` goes there too.
- Replay `flush()` closes the open chunk even while a tick is busy, then uploads once that tick ends.
- Event behaviour must stay identical to the iOS/Android SDKs; port test cases when they change.
- iOS React Native text views are `RCTTextView` / `RCTParagraphComponentView` (not UILabel): their text is read from
  `accessibilityLabel`, and only when unmasked.

## Read next
- `README.md`: Use, Session replay, Delivery, Releasing.
- Keep this note current: change it in the same commit when the layout, a test command or a gotcha changes.
