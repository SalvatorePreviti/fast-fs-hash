import * as exported from "./export-all.mjs";

export default { names: Object.keys(exported).sort(), value: exported.value };
