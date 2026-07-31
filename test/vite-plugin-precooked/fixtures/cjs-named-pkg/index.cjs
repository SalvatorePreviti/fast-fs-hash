// Transpiled-ESM CJS form (Babel/tsc/esbuild output, and what React ships):
// `__esModule` marker + `exports.x =` assignments. rolldown surfaces these as
// named ESM exports through the proxy, exactly as Node's interop would.
Object.defineProperty(exports, "__esModule", { value: true });
const VERSION = "1.2.3";
function greet(name) {
  return "hi " + name;
}
exports.VERSION = VERSION;
exports.greet = greet;
exports.EXTRA = "extra-named";
