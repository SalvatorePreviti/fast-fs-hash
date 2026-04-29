// Mirrors jsdom's Node-impl shape: declares the class first, sets
// `exports.implementation = NodeImpl` early, and only THEN does the
// transitive require that triggers the cycle. In raw Node, this works:
// by the time helper.cjs runs (and re-enters attr.cjs through the
// cycle), Node-impl has already published `exports.implementation`,
// so attr.cjs reads NodeImpl as a real class.
class NodeImpl {}
NodeImpl.prototype.kind = "node";

exports.implementation = NodeImpl;

// Mid-body cycle-trigger AFTER the export is published.
require("./helper.cjs");
