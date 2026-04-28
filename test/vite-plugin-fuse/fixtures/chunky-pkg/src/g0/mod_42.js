import { compute_8 } from "./mod_8.js";
import { compute_14 } from "./mod_14.js";
import { compute_21 } from "./mod_21.js";

export function compute_42(x) {
  let result = x + 42;
  result += compute_21(x);
  result += compute_14(x);
  result += compute_8(x);
  return result;
}

export const DATA_42 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 42) }));
