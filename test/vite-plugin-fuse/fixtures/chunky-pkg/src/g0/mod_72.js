import { compute_14 } from "./mod_14.js";
import { compute_24 } from "./mod_24.js";
import { compute_36 } from "./mod_36.js";

export function compute_72(x) {
  let result = x + 72;
  result += compute_36(x);
  result += compute_24(x);
  result += compute_14(x);
  return result;
}

export const DATA_72 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 72) }));
