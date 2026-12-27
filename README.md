# Metric Sensei Analytics for React Native

Screens, events, sessions and revenue from a React Native app into Metric Sensei Analytics, plus privacy-first
session replay (a wireframe of the screen, never pixels). TypeScript; the event logic is the same as the iOS and
Android SDKs 1.3.0. React Native 0.71+, iOS 13.4+, Android 6.0 (API 23)+.

## Install
Until it's published to npm, install it from GitHub (a tag), with its one peer dependency:

```sh
npm install github:Mycrom-Systems/ms-analytics-react-native#v1.1.0 @react-native-async-storage/async-storage
cd ios && pod install
```

Android links itself (React Native autolinking). Events work everywhere AsyncStorage does, Expo Go included; replay
needs the native capture module, so in Expo use a development build (`npx expo prebuild` / EAS), not Expo Go.
Without the module replay stays off and nothing else changes.

## Use
1. In Metric Sensei, add the app twice under the client's Data sources > Websites & Apps: once as an iOS app (its
   bundle ID) and once as an Android app (its package name), and turn Analytics on for both. Note each site ID
   (`MS-XXXXXXXX`).
2. In the app, once at start (e.g. in `index.js` or the root component):

```ts
import { Analytics } from "@metricsensei/analytics-react-native";

Analytics.configure({
  ios: { siteId: "MS-AAAAAAAA", appId: "com.acme.shop" },
  android: { siteId: "MS-BBBBBBBB", appId: "com.acme.shop" },
});
Analytics.screen("Home");
Analytics.track("Purchase", { plan: "pro" }, { revenue: 49.9, currency: "USD" });
```

The SDK picks the site for the platform it runs on. `host` is only for testing environments
(for example `host: "https://analytics.test.example.com"`). Property values can be text, numbers or true/false; anything
else (and numbers JSON can't hold, like NaN) is left out. `configure()` can be called again; one send timer runs.

| Call | What it does |
| --- | --- |
| `configure({ ios, android, host? })` | Start sending (see above). |
| `screen(name)` | A screen view, counted like a page view (`/<name>`, spaces become `-`). |
| `track(name, props?, { revenue?, currency? })` | A named event. |
| `reset()` | Forget the visitor ID and end the session (call it when someone signs out). |
| `flush()` | Send now (also done by itself when the app goes to the background). |
| `optOut()` / `optIn()` | The person's opt-out: drops waiting events and unsent replay, sends and records nothing until `optIn()`. Kept between app runs. |
| `setReplayConsent(bool)` | The person's consent to session replay (see below). Kept between app runs. |
| `getVisitorId()` | A promise of the random visitor ID, so a privacy request (access or erasure) can name it. |

Every call returns at once, runs in order in the background and never throws.

## Session replay
Replay shows how people move through the app: about once a second, when the screen changed, the SDK sends a
wireframe of it (each visible view's box, colours, and image and text placeholders), the screen's name and where
the person tapped. Never a screenshot, never pixels.

It records only when all of these hold:
1. The site has Session replay switched on in Metric Sensei (an app site's setting; off by default). The SDK learns
   the setting from the answers to its event batches, so the **first launch records nothing**.
2. The app called `Analytics.setReplayConsent(true)` in this run or an earlier one. Without it nothing is captured.
   Ask the person in your own consent screen, then:

   ```ts
   Analytics.setReplayConsent(true);  // they agreed
   Analytics.setReplayConsent(false); // they withdrew: recording stops at once, unsent recording is dropped
   ```
3. The person hasn't opted out (`optOut()` stops replay too), and the session falls in the site's sample.

`reset()` also stops the current recording and drops what wasn't sent. Recording data lives only in memory (at
most 3 unsent chunks) and is never written to disk; the only replay values kept on the phone are the site's
settings and the consent flag.

### What is masked
Everything is masked by default, on the phone, before anything is sent:
- **All text** is a box without its text, unless the app unmasks a static label (below) and the site's
  "mask text" setting is off.
- **Text inputs** are always an empty box; **password and secure fields** are always an empty "secure" box. They
  can never be unmasked.
- **Images** are placeholder boxes. **Web views, maps, video, camera, GPU views, system sheets shown inside the
  app and the keyboard** are grey boxes. A payment sheet drawn by a library inside the app is recorded like any
  screen: its fields are inputs (never their text) and its labels masked unless unmasked. Apple Pay and Google Pay
  sheets are system windows and are never recorded.
- **Private areas** (below) and **number pads the app draws itself** (a PIN pad, a letter keyboard) are one grey box.
- Areas drawn with **SwiftUI or Jetpack Compose** are one grey box.
- React Native **Modals** on Android are separate windows and are not recorded (nothing is captured while one is
  open).

### Hiding private areas
Wrap anything whose layout or taps could be personal in `MsPrivate`: PIN and passcode pads, card and health details,
and screens where the choice itself is personal. It is recorded as one grey box, nothing in it is read, and no tap on
it is recorded. It wins over `MsUnmask`.

```tsx
import { MsPrivate, msPrivate } from "@metricsensei/analytics-react-native";

<MsPrivate>
  <PinPad />
</MsPrivate>

<View {...msPrivate}>{/* the same for one view, using its nativeID */}</View>
```

A number pad or keyboard the app draws itself from buttons or labels is found by its layout and shown as one grey
box. Don't rely on that alone. Not found: keys in a ring (a dial), a turned pad, rows shifted sideways or a middle
column set lower, fewer than seven keys on screen at once, keys taller than a fifth of the screen, keys that are
images, digits with letters of the same size beside them, digits in only two columns that aren't all there, and a pad
on a canvas that has other views in it. Wrap every PIN pad.

The same rule makes many ordinary screens grey, in part or as a whole, and no tap on the grey is recorded: a feed
with three buttons under each post, a list with three values in a row (name, quantity, price) from about four rows
on, a product grid in three columns, wrapped tag chips, tables, calendars, and often a settings list with a label and
a value in each row. That is the safe side, but heatmaps of such screens will be nearly empty.

A canvas or native view that draws itself can't be read. No tap is recorded on one that is over 100 x 100 points and
has nothing in it.

### Unmasking static labels
After an app start no text is sent until the service has answered with the site's settings.
Only for text that is never personal (headings, button labels, prices):

```tsx
import { MsUnmask, msUnmask } from "@metricsensei/analytics-react-native";

<MsUnmask>
  <Text>Your basket</Text>
  <Text>Checkout</Text>
</MsUnmask>

<Text {...msUnmask}>Free delivery over $50</Text>
```

How it works: the native capture shows a label's text when the label or any ancestor has a `nativeID` or
`testID` starting with `ms-unmask` (`MsUnmask` sets both on a wrapper View that is never flattened; `msUnmask`
sets `nativeID` on one Text and replaces its own). `<MsUnmask id="cart">` gives `ms-unmask-cart` if your UI tests
need distinct IDs.

### Taps
Wrap the app's root in `MsReplayRoot` to record where taps land (never what was tapped). It watches touches without
taking them. Without it recordings simply have no taps.

A tap is dropped, not recorded, when it lands on a password field or on anything shown grey: a keypad, a private
area, a web view, a map, a SwiftUI or Compose area. The screen is checked again at each touch, so this also holds for
the first tap on a PIN pad that has just opened. A tap is also dropped when the finger is up again before that check
is done, when the screen has 400 boxes or more on it or too many labels to look through for keypads (about 200 of
different widths can be enough; it is one grey box then), when more than one React Native root is on screen, as while
a `Modal` is shown over the page on iOS, and until the service has answered in this app run.

One case is left. React Native hears of a touch a moment after the phone does. An area that opened after the last
recorded frame, and that native code or an `onPressIn` closes at that same touch before the check, is on neither
screen the tap is judged by. Where one tap is the whole secret (a yes or no about health, say), that tap would be
recorded. Mark such an area private from the start, on the view that is always there and holds it.

```tsx
<MsReplayRoot><App /></MsReplayRoot>
```

### App Store and Google Play privacy forms
You answer these for your app; this is what the SDK itself collects, to help you fill them in:
- **App Store (App Privacy):** *Usage Data > Product Interaction* (screens, events, taps and, with replay, the
  screen wireframes); *Identifiers > Device ID* (the random visitor ID made by the SDK; it is not the advertising
  ID or any hardware ID); *Purchases > Purchase History* if you track revenue. Purpose: *Analytics*. Not used for
  tracking across other companies' apps (no ATT prompt needed for this SDK). Whether it is linked to the person
  depends on your app: the SDK never sends who they are.
- **Google Play (Data safety):** *App activity > App interactions* (and *Other actions* for replay); *Device or
  other IDs* (the random visitor ID); *Financial info > Purchase history* if you track revenue. Purpose:
  *Analytics*. Collected, not shared; encrypted in transit; people can ask for deletion (name the ID from
  `getVisitorId()`).
- With replay on, mention session recording (wireframes, no screenshots) in your privacy policy, and ask for
  consent before calling `setReplayConsent(true)`.

## Delivery
Events go to `POST /v1/app` every 10 seconds, at once when 20 are waiting, and when the app goes to the background
(`AppState`). When the phone is offline or the service is busy (HTTP 408, 409, 429 or 5xx), the events stay queued
and the SDK tries again after 10 seconds, doubling up to 5 minutes, and never sooner than the service's
`Retry-After` (at most an hour). At most 1,000 events wait (the oldest go first), and an event more than 86,000
seconds (about 24 hours) old is dropped when sent, because the service dates app events at most a day back.
Waiting events are kept in AsyncStorage (`@metricsensei/analytics:queue`), so they survive the app being closed;
that copy holds only what the SDK sends anyway and is removed once everything is sent.

Each event carries a random ID (`id`) and each batch one (`b`). A batch keeps its ID and its events on every retry,
also after a restart (a new batch's ID is written to storage before it is first sent), so when the service took a
batch but its answer was lost, the retry is counted once. Any 2xx answer, including "duplicate", finishes a batch;
another 4xx drops it.

Replay chunks go to `POST /v1/app/replay` every 10 seconds (or at 30 frames) and when the app goes to the
background, at most 256 KB each and 300 per recording. A chunk that gets no answer, 408, 429 or 5xx is tried once
more after 10 seconds, then dropped; 400/413 drop it; 410 stops the session's recording; 404 stops replay for the
app run.

If the SDK itself fails (the service refuses a batch, or fails with a 5xx), it sends Metric Sensei a short report
to `/v1/errors`: at most 3 an app run, with the SDK version, the step, the error and the OS version. Never the
visitor ID, events or anything about the person; being offline is never reported.

No advertising ID, device ID or personal data is read. MIT license.

## Build and test
Node 22: `npm ci`, `npx tsc --noEmit`, `npx jest`. The logic is in `src/tracker.ts` (events), `src/replay.ts`
(replay) and `src/hash.ts` (sampling), with no React Native import, so Jest runs them with a fake clock, sender
and storage. `src/Analytics.ts` wires them to the device. The native capture is `ios/MsReplayCapture.swift` and
`android/src/main/java/com/metricsensei/analytics/reactnative/`; they are built by the app (`pod install`,
Gradle), not here.

## Releasing
The version is written in two places that must agree: `version` in `package.json` and `SDK_VERSION` in
`src/version.ts` (a unit test fails otherwise; the podspec reads `package.json`). Raise it with any change. After
the platform's next production release, the platform's package publishing tags `v<version>`, which is what apps
install from GitHub until npm publishing starts. Every field the SDK sends must be one ms-analytics reads (see the
wire contract); change both together.
