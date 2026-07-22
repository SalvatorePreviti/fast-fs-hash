import { loadExternal, loadInternal, root } from "@precooked-fixtures/dyn-pkg";
export const result = { root, internal: await loadInternal(), external: await loadExternal() };
