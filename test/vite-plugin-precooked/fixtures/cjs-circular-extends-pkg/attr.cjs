// Mirrors jsdom's Attr-impl.js shape: reads `NodeImpl` at the top of
// the body, then declares `class AttrImpl extends NodeImpl`.
const NodeImpl = require("./node.cjs").implementation;

class AttrImpl extends NodeImpl {}
AttrImpl.prototype.tag = "attr";

exports.implementation = AttrImpl;
