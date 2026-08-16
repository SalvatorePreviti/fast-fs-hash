import { state as byName } from "@precooked-fixtures/barrel-path";
// The same entry, spelled as a path. `resolveId` cannot see that this lands in a precooked
// package — only `load` can, once the id is resolved.
import { state as byPath } from "./barrel-path/index.mjs";

export const result = { sameInstance: byName === byPath, loads: byName.loads };
