// Reaches INSIDE `deep-lib` by a subpath its `exports` only covers with a `./*` pattern — the shape
// that used to be inlined here, giving this bundle a second copy of the package.
import { state } from "deep-lib/state";

export { state };
