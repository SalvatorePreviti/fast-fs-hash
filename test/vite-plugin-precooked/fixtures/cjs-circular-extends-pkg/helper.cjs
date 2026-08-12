// The link in the cycle that closes the loop.
//
// jsdom's Node-impl requires `../attributes.js` which requires
// `../helpers/...` which (somewhere down the chain) re-enters
// Attr-impl. We emulate the same: helper.cjs requires attr.cjs.
//
// Crucially, this re-entry happens DURING node.cjs's evaluation —
// before node.cjs's bottom-of-file `module.exports = {...}` line
// runs. So when attr.cjs reads `require("./node.cjs").implementation`,
// it reads the still-empty `module.exports` (`{}`).
require("./attr.cjs");

module.exports = {};
