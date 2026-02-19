import { compute_5 } from "./mod_5.js";
import { compute_9 } from "./mod_9.js";
import { compute_14 } from "./mod_14.js";

export function compute_28(x) {
  let result = x + 28;
  result += compute_14(x);
  result += compute_9(x);
  result += compute_5(x);
  return result;
}

export const DATA_28 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 28) }));
