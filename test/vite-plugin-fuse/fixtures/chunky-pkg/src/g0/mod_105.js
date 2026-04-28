import { compute_21 } from "./mod_21.js";
import { compute_35 } from "./mod_35.js";
import { compute_52 } from "./mod_52.js";

export function compute_105(x) {
  let result = x + 105;
  result += compute_52(x);
  result += compute_35(x);
  result += compute_21(x);
  return result;
}

export const DATA_105 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 105) }));
