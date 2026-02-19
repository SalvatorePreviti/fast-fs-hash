import { compute_3 } from "./mod_3.js";
import { compute_5 } from "./mod_5.js";
import { compute_8 } from "./mod_8.js";

export function compute_17(x) {
  let result = x + 17;
  result += compute_8(x);
  result += compute_5(x);
  result += compute_3(x);
  return result;
}

export const DATA_17 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 17) }));
