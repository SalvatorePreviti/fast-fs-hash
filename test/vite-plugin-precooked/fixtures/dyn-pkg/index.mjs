export const root = "dyn-root";
// Internal dynamic import: must be inlined into the one merged chunk.
export async function loadInternal() {
  const m = await import("./lazy.mjs");
  return m.lazy;
}
// External dynamic import: must stay external (a runtime import(), not bundled).
export async function loadExternal() {
  const m = await import("date-fns");
  return typeof m.addDays;
}
