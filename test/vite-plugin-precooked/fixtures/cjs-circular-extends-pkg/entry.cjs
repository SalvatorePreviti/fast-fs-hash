// Entry point: requires Attr first (the leaf), exactly as jsdom's
// chain of requires arrives at Attr-impl before Node-impl finishes.
//
// In raw Node this works: Node CJS handles partial-exports cycles by
// completing parent's body (which sets `exports.implementation = ...`)
// before control returns to Attr-impl's `const NodeImpl = ...`.
//
// Under a CJS-to-ESM bundler that lifts module bodies into thunks,
// the order of evaluation can end up reading NodeImpl while it's
// still undefined — `class AttrImpl extends undefined` throws
// "Class extends value undefined is not a constructor or null".
// Note: order matters. `node.cjs` first triggers the cycle:
//   node.cjs → helper.cjs → attr.cjs → node.cjs (cycle, half-built)
// At the half-built point, node.cjs's bottom-of-file
// `module.exports = {...}` has not run yet, so attr.cjs reads
// `require("./node.cjs").implementation` as undefined.
const { implementation: NodeImpl } = require("./node.cjs");
const { implementation: AttrImpl } = require("./attr.cjs");

const attr = new AttrImpl();

module.exports = {
  attrTag: attr.tag,
  attrKind: attr.kind,
  attrIsAttr: attr instanceof AttrImpl,
  attrIsNode: attr instanceof NodeImpl,
  // Both class identities should be stable across the cycle.
  sameNodeImpl: Object.getPrototypeOf(AttrImpl) === NodeImpl,
};
