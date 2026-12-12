/**
 * The package's entry point: `Analytics` and its types, the replay components and the SDK version.
 * See README.md for how to use it.
 */
export { Analytics, DEFAULT_HOST } from "./Analytics";
export type { ConfigureOptions, Revenue, SiteConfig } from "./Analytics";
export { MsReplayRoot, MsUnmask, UNMASK_MARKER, msUnmask } from "./components";
export type { MsReplayRootProps, MsUnmaskProps } from "./components";
export { SDK_VERSION } from "./version";
