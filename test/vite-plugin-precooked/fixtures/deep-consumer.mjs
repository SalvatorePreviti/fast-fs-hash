import { marker } from "@precooked-fixtures/deep-pkg";
// Reaches past the barrel into the package source, the way a test patching an
// internal does. `exports` does not declare this path, so only the chunk can serve it.
import { marker as deep } from "./deep-pkg/internal/thing.mjs";

export const result = { sameInstance: marker === deep, id: deep.id };
