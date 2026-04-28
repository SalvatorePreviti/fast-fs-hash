//#region \0rolldown/runtime.js
var __defProp = Object.defineProperty,
  barrel_entry_exports = /* @__PURE__ */ ((all, no_symbols) => {
    const target = {};
    for (var name in all)
      __defProp(target, name, {
        get: all[name],
        enumerable: !0,
      });
    return no_symbols || __defProp(target, Symbol.toStringTag, { value: "Module" }), target;
  })({
    X: () => X,
    createX: () => createX,
    custom: () => barrel_entry_exports,
    default: () => barrel_entry_exports,
  }),
  X = class {
    value = 42;
  };
function createX() {
  return new X();
}

//#endregion
export { barrel_entry_exports as custom, barrel_entry_exports as default, createX, X };

//# sourceMappingURL=barrel-pkg.mjs.map
