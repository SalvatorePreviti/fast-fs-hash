// Mirrors how a package loads an optional native addon: a relative `require` of a `.node`, guarded so
// a missing or unloadable binary degrades instead of throwing. jsdom does exactly this for `canvas`.
let addon = null;
try {
  addon = require("./addon.node");
} catch {
  addon = null;
}
exports.hasAddon = addon !== null;

// Unguarded, because the guard above cannot tell "resolved, but not a loadable binary" from
// "resolved to a path that does not exist" — and that is the whole difference to prove.
exports.loadAddon = () => require("./addon.node");
