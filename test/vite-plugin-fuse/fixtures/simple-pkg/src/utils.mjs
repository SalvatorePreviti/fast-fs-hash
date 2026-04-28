export function capitalize(s) {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
export function lowercase(s) {
  return s.toLowerCase();
}

/** Singleton object — used to verify instance identity across subpath imports. */
export const UTILS_SINGLETON = Object.freeze({ id: "utils-singleton" });
