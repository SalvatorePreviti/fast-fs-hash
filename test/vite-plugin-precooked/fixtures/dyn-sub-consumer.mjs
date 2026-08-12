import { root } from "@precooked-fixtures/dyn-pkg";
import { loadInternalFromSub, sub } from "@precooked-fixtures/dyn-pkg/sub";
export const result = { root, sub, subLazy: await loadInternalFromSub() };
