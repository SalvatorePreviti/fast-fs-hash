import { compute_15 } from "./mod_15.js";
import { compute_26 } from "./mod_26.js";
import { compute_39 } from "./mod_39.js";

export function compute_78(x) {
  let result = x + 78;
  result += compute_39(x);
  result += compute_26(x);
  result += compute_15(x);
  return result;
}

export const DATA_78 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 78) }));
