//#region fixtures/simple-pkg/src/folder/math.mts
function add(a, b) {
  return a + b;
}
function multiply(a, b) {
  return a * b;
}
//#endregion
//#region fixtures/simple-pkg/src/greet.mjs
function greet(name) {
  return `Hello, ${name}!`;
}
//#endregion
//#region fixtures/simple-pkg/src/renamed.mjs
const secret = "hidden-value",
  GREETING_TEXT = "Hello from a text file!";
//#endregion
//#region fixtures/simple-pkg/src/utils.mjs
function capitalize(s) {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
function lowercase(s) {
  return s.toLowerCase();
}
/** Singleton object — used to verify instance identity across subpath imports. */
const UTILS_SINGLETON = Object.freeze({ id: "utils-singleton" }),
  TcsEntry = {
    name: "entry",
    value: 123,
  };
//#endregion
//#region fixtures/simple-pkg/src/ts-entry.ts
function createConfig(name, value) {
  return {
    name,
    value,
  };
}
const DEFAULT_CONFIG = {
  name: "default",
  value: 0,
};
var TypedService = class {
  prefix;
  constructor(prefix) {
    this.prefix = prefix;
  }
  format(input) {
    return `${this.prefix}: ${input}`;
  }
};
//#endregion
//#region fixtures/simple-pkg/src/index.mjs
const VERSION = "1.0.0";
var src_default = {
  add,
  greet,
  VERSION,
};

//#endregion
export {
  add,
  capitalize,
  createConfig,
  DEFAULT_CONFIG,
  GREETING_TEXT,
  greet,
  lowercase,
  multiply,
  secret as renamedSecret,
  src_default as default,
  TcsEntry,
  TypedService,
  UTILS_SINGLETON,
  VERSION,
};

//# sourceMappingURL=simple-pkg.mjs.map
