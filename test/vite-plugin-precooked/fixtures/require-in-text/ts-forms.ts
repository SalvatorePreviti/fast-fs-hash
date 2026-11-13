// `require` in TypeScript-only positions, beside the module's own `require` called with a computed specifier.
declare global {
  var require: NodeJS.Require;
}
declare const require: NodeJS.Require;
type Loader = (require: string) => string;
namespace Inner {
  var require = (n: string): string => `ns:${n}`;
  export const value = require("z");
}
interface Host {
  load(require: string): string;
}
class Holder implements Host {
  public readonly first: string;
  public constructor(private require: Loader) {
    this.first = require("y");
  }
  public load(n: string): string {
    return this.require(n);
  }
}
const name: string = process.env.PRECOOKED_PROBE_MISSING ?? "./dep.cjs";
export default {
  value: (require(name) as { value: string }).value,
  parameterProperty: new Holder((n) => `local:${n}`).first,
  namespaceVar: Inner.value,
};
