import type { WatchBackend } from "fast-fs-hash";

/** The backend `"default"` resolves to on this platform. */
export const DEFAULT_BACKEND: WatchBackend =
  process.platform === "darwin"
    ? "fsevents"
    : process.platform === "linux"
      ? "inotify"
      : process.platform === "win32"
        ? "windows"
        : ["freebsd", "openbsd"].includes(process.platform)
          ? "kqueue"
          : "poll";

/** A backend name this platform cannot run: it must resolve to the default. */
export const UNSUPPORTED_BACKEND: WatchBackend = process.platform === "linux" ? "fsevents" : "inotify";

/** Backends the watch suites run against: the platform's own, poll, and kqueue where it is an opt-in. */
export const WATCH_BACKENDS: readonly WatchBackend[] =
  process.platform === "darwin" ? ["default", "poll", "kqueue"] : ["default", "poll"];
