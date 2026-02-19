import { compute_17 } from "./mod_17.js";
import { compute_28 } from "./mod_28.js";
import { compute_43 } from "./mod_43.js";

export function compute_86(x) {
  let result = x + 86;
  result += compute_43(x);
  result += compute_28(x);
  result += compute_17(x);
  return result;
}

export const DATA_86 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 86) }));
