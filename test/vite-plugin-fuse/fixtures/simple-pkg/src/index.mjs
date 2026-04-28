import { add, multiply } from "./folder/math.mts";
import { greet } from "./greet.mjs";
import { secret } from "./renamed.mjs";
import { GREETING_TEXT } from "./text.mjs";
import { capitalize, lowercase, UTILS_SINGLETON } from "./utils.mjs";

export { add, capitalize, GREETING_TEXT, greet, lowercase, multiply, secret as renamedSecret, UTILS_SINGLETON };
export const VERSION = "1.0.0";
export default { add, greet, VERSION };
export * from "./ts-entry";
