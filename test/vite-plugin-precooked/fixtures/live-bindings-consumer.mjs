// Mutate the `counter` binding via lib-base's subpath, observe it
// via lib-extended's re-export. This works only if rolldown wires
// cross-chunk live bindings correctly through our virtual ids.
import { bump } from "@precooked-fixtures/lib-base/mutable";
import * as ext from "@precooked-fixtures/lib-extended";

const before = ext.counter;
bump();
bump();
bump();
const after = ext.counter;

export const result = { before, after };
