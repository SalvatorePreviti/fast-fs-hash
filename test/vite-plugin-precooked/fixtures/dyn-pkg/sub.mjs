export const sub = "dyn-sub";
export async function loadInternalFromSub() {
  const m = await import("./lazy.mjs");
  return m.lazy + "-from-sub";
}
