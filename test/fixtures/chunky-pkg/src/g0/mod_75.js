import { compute_15 } from "./mod_15.js";
import { compute_25 } from "./mod_25.js";
import { compute_37 } from "./mod_37.js";

export function compute_75(x) {
  let result = x + 75;
  result += compute_37(x);
  result += compute_25(x);
  result += compute_15(x);
  return result;
}

export const DATA_75 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 75) }));
