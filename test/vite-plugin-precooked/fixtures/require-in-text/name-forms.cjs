// `require` as a label, a class expression's name, a static block's `var` and a shorthand default, beside the
// module's own `require` called with a computed specifier.
const name = process.env.PRECOOKED_PROBE_MISSING ?? "./dep.cjs";
let labelled = 0;
require: for (;;) {
  labelled = 1;
  break require;
}
let blockLabel = 0;
require: {
  const require = 1;
  blockLabel = require;
  break require;
}
const Named = class require {
  static self() {
    return require === Named;
  }
};
class WithStatic {
  static {
    var require = (n) => `static:${n}`;
    WithStatic.value = require("2");
  }
}
const value = require(name).value;
const wrap = (r) => (n) => `wrapped:${typeof r(name).value}:${n}`;
({ require = wrap(require) } = {});
const shorthandDefault = require(String(1));
const holder = { require: (n) => `holder:${n}` };
({ require = null } = holder);
const asValue = { load: require }.load(String(3));
module.exports = {
  value,
  labelled,
  blockLabel,
  classSelf: Named.self(),
  staticVar: WithStatic.value,
  shorthandDefault,
  asValue,
};
