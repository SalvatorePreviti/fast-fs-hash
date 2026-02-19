import { compute_15 } from "./mod_15.js";
import { compute_25 } from "./mod_25.js";
import { compute_38 } from "./mod_38.js";

export function compute_76(x) {
  let result = x + 76;
  result += compute_38(x);
  result += compute_25(x);
  result += compute_15(x);
  return result;
}

export const DATA_76 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 76) }));
