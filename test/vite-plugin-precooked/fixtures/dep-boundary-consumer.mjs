import { depMarker, marker } from "@precooked-fixtures/dep-boundary";
// Past the barrel into the DECLARED package's own source, the way a test patching an internal
// does. `exports` does not declare this path, so only the chunk can serve it — and if it serves a
// second copy instead, `sameInstance` is false.
import { marker as own } from "./dep-boundary/internal/own.mjs";

export const result = { sameInstance: marker === own, dep: depMarker.id };
