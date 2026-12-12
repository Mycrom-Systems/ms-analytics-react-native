/**
 * The React pieces of replay: `MsUnmask` (and the `msUnmask` props) to show a static label's text in recordings,
 * and `MsReplayRoot` to record taps.
 *
 * How unmasking reaches the native capture: React Native passes `nativeID` to the native view (iOS: the view's
 * `nativeID`; Android: a view tag) and `testID` to iOS's `accessibilityIdentifier` and Android's view tag. The
 * capture module shows a label's text only when the label or one of its ancestors has a `nativeID` or
 * `accessibilityIdentifier` / tag starting with "ms-unmask", and only when the site's "mask text" setting is off.
 * Text inputs and secure fields are never shown, whatever the marker says.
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
  return (
    <View style={style ?? { flex: 1 }} onStartShouldSetResponderCapture={watch}>
      {children}
    </View>
  );
}
