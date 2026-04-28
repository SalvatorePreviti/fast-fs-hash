import { compute_16 } from "./mod_16.js";
import { compute_27 } from "./mod_27.js";
import { compute_40 } from "./mod_40.js";

export function compute_81(x) {
  let result = x + 81;
  result += compute_40(x);
  result += compute_27(x);
  result += compute_16(x);
  return result;
}

export const DATA_81 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 81) }));
