// Each local `require` below is the file's own binding: calling it, even with a literal, must never reach the
// module's `require`.
const name = process.env.PRECOOKED_PROBE_MISSING ?? "x";
const own = (n) => `local:${n}`;

function viaParam(require) {
  return require("x");
}
const viaArrow = (require) => require("x");
const viaExpressionName = function require(n) {
  return n === "1" ? `local:${n}` : require("1");
};
function viaHoistedVar() {
  if (name) {
    var require = own;
  }
  return require("x");
}
function viaBlock() {
  {
    const require = own;
    return require("x");
  }
}
function viaCatch() {
  try {
    throw own;
  } catch (require) {
    return require("x");
  }
}
function viaSwitch() {
  switch (name) {
    default:
      const require = own;
      return require("x");
  }
}
function viaFor() {
  for (const require of [own]) {
    return require("x");
  }
}
const viaExpressionVar = function () {
  var require = own;
  return require("x");
};
const viaArrowVar = () => {
  var require = own;
  return require("x");
};
const viaKey = { require: own };
// An array hole is a null in the AST's element list.
exports.holes = [1, , 2];
// The module's own `require` inside a function that binds none.
function viaFree() {
  return require(process.env.PRECOOKED_PROBE_MISSING ?? "./dep.cjs").value;
}
const ViaClassName = class require {
  static of(n) {
    return `local:${n}`;
  }
};

module.exports = {
  forms: [
    viaParam(own),
    viaArrow(own),
    viaExpressionName("a"),
    viaHoistedVar(),
    viaBlock(),
    viaCatch(),
    viaSwitch(),
    viaFor(),
    viaExpressionVar(),
    viaArrowVar(),
    viaKey.require("x"),
    ViaClassName.of(name),
  ],
  computed: require(process.env.PRECOOKED_PROBE_MISSING ?? "./dep.cjs").value,
  inFunction: viaFree(),
  inArgument: require(require(process.env.PRECOOKED_PROBE_MISSING ?? "./dep2.cjs").next).value,
  inMemberKey: { "from-dep": "found" }[require(process.env.PRECOOKED_PROBE_MISSING ?? "./dep.cjs").value],
  // The module's own `require`, read as a shorthand property and called with a computed specifier.
  shorthand: { require }.require(process.env.PRECOOKED_PROBE_MISSING ?? "./dep.cjs").value,
};
