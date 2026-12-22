/**
 * Tests that `MsReplayRoot` hears of every finger that goes down, leaves or is taken over, whatever the views inside it
 * do: React Native's own list of events must know the handlers as the capture kind, which runs before any view inside.
 */
/** Node's own, whose types this package doesn't install. */
const node = require as unknown as { (name: "fs"): { readFileSync(p: string, enc: string): string }; resolve(p: string): string };

const calls: string[] = [];

jest.mock("react-native", () => ({ View: "View", Text: "Text" }), { virtual: true });
jest.mock("../Analytics", () => ({
  Analytics: {
    replayTap: (x: number, y: number) => calls.push(`down ${x} ${y}`),
    replayTapEnd: () => calls.push("end"),
  },
}));

import { MsReplayRoot } from "../components";

/** The handlers `MsReplayRoot` puts on its view. */
const props = (MsReplayRoot({}) as { props: Record<string, (e?: unknown) => unknown> }).props;

test("a finger is noted when it goes down, without taking it, and when it leaves or is taken over", () => {
  expect(props.onStartShouldSetResponderCapture({ nativeEvent: { pageX: 10, pageY: 20 } })).toBe(false);
  props.onTouchEndCapture();
  props.onTouchCancelCapture();
  expect(calls).toEqual(["down 10 20", "end", "end"]);
});

test.each(["android", "ios"])("React Native on %s runs these handlers before any view inside", (os) => {
  const config = node("fs").readFileSync(node.resolve(`react-native/Libraries/NativeComponent/BaseViewConfig.${os}.js`), "utf8");
  for (const name of Object.keys(props).filter((p) => p.startsWith("onTouch"))) {
    expect(config).toContain(`captured: '${name}'`);
  }
});
