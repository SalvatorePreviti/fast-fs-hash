import { loadInternal as loadB, root as rootB } from "@precooked-fixtures/dyn-alias";
import { loadInternal as loadA, root as rootA } from "@precooked-fixtures/dyn-pkg";
export const result = {
  sameRoot: rootA === rootB,
  internalA: await loadA(),
  internalB: await loadB(),
};
