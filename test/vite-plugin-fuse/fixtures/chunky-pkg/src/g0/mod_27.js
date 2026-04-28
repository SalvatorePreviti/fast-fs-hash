import { compute_5 } from "./mod_5.js";
import { compute_9 } from "./mod_9.js";
import { compute_13 } from "./mod_13.js";

export function compute_27(x) {
  let result = x + 27;
  result += compute_13(x);
  result += compute_9(x);
  result += compute_5(x);
  return result;
}

export const DATA_27 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 27) }));
