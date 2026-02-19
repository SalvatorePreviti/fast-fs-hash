import { compute_15 } from "./mod_15.js";
import { compute_25 } from "./mod_25.js";
import { compute_38 } from "./mod_38.js";

export function compute_77(x) {
  let result = x + 77;
  result += compute_38(x);
  result += compute_25(x);
  result += compute_15(x);
  return result;
}

export const DATA_77 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 77) }));
