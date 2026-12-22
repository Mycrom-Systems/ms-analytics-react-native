/**
 * The React pieces of replay: `MsUnmask` (and the `msUnmask` props) to show a static label's text in recordings,
 * `MsPrivate` (and the `msPrivate` props) to hide a whole area, and `MsReplayRoot` to record taps.
 *
 * How unmasking reaches the native capture: React Native passes `nativeID` to the native view (iOS: the view's
 * `nativeID`; Android: a view tag) and `testID` to iOS's `accessibilityIdentifier` and Android's view tag. The
 * capture module shows a label's text only when the label or one of its ancestors has a `nativeID` or
 * `accessibilityIdentifier` / tag starting with "ms-unmask", and only when the site's "mask text" setting is off.
 * Text inputs and secure fields are never shown, whatever the marker says. The private marker, "ms-private",
 * travels the same way and always wins: the area is one grey box and nothing in it is read.
 */
import type { ReactNode } from "react";
import { View } from "react-native";
import type { GestureResponderEvent, StyleProp, ViewStyle } from "react-native";

import { Analytics } from "./Analytics";

/** The marker the native capture looks for at the start of a `nativeID` or `testID`. */
export const UNMASK_MARKER = "ms-unmask";

/**
 * Props to spread on a single `<Text>` to show its text in replay: `<Text {...msUnmask}>Total</Text>`. Only for
 * static text that is never personal (labels, prices, headings): it replaces the Text's own `nativeID`.
 */
export const msUnmask = { nativeID: UNMASK_MARKER } as const;

/** Props of `MsUnmask`. */
export interface MsUnmaskProps {
  children?: ReactNode;
  style?: StyleProp<ViewStyle>;
  /** Optional suffix so several wrappers keep distinct IDs for UI tests: the ID becomes "ms-unmask-<id>". */
  id?: string;
}

/**
 * Shows the text of the static labels inside it in session replay (everything is masked by default). Wraps its
 * children in a plain View that carries the marker; the View is never flattened away (`collapsable={false}`),
 * or the marker would be lost on Android.
 */
export function MsUnmask({ children, style, id }: MsUnmaskProps) {
  const marker = id ? `${UNMASK_MARKER}-${id}` : UNMASK_MARKER;
  return (
    <View nativeID={marker} testID={marker} collapsable={false} style={style}>
      {children}
    </View>
  );
}

/** The marker of a private area at the start of a `nativeID` or `testID`. */
export const PRIVATE_MARKER = "ms-private";

/** Props to spread on a single view to hide it in replay: `<View {...msPrivate}>`. Replaces its own `nativeID`. */
export const msPrivate = { nativeID: PRIVATE_MARKER, collapsable: false } as const;

/** Props of `MsPrivate`. */
export interface MsPrivateProps {
  children?: ReactNode;
  style?: StyleProp<ViewStyle>;
  /** Optional suffix so several wrappers keep distinct IDs for UI tests: the ID becomes "ms-private-<id>". */
  id?: string;
}

/**
 * Hides everything inside it in session replay: one grey box, and no taps on it. For PIN pads, card and health
 * details, and screens where a choice itself is personal. It wins over `MsUnmask`, inside or around it.
 */
export function MsPrivate({ children, style, id }: MsPrivateProps) {
  const marker = id ? `${PRIVATE_MARKER}-${id}` : PRIVATE_MARKER;
  return (
    <View nativeID={marker} testID={marker} collapsable={false} style={style}>
      {children}
    </View>
  );
}

/** Props of `MsReplayRoot`. */
export interface MsReplayRootProps {
  children?: ReactNode;
  style?: StyleProp<ViewStyle>;
}

/**
 * Wrap the app's root in this to record taps (where on the screen, never what was tapped) for replay. It watches
 * each touch as it starts without taking it, so buttons and gestures work as before. Taps are kept only while a
 * session is being recorded. Without it recordings simply have no taps.
 */
export function MsReplayRoot({ children, style }: MsReplayRootProps) {
  /** Notes the touch and returns false so the touch goes on to its real target. */
  const watch = (e: GestureResponderEvent): boolean => {
    Analytics.replayTap(e.nativeEvent.pageX, e.nativeEvent.pageY);
    return false;
  };
  /** The app reacts now, so a tap that isn't judged yet can't be any more. */
  const ended = (): void => Analytics.replayTapEnd();
  // The capture kind of both, because a view inside can stop the other kind. React Native's types leave out the second.
  return (
    <View
      style={style ?? { flex: 1 }}
      onStartShouldSetResponderCapture={watch}
      onTouchEndCapture={ended}
      {...{ onTouchCancelCapture: ended }}
    >
      {children}
    </View>
  );
}
