import { compute_20 } from "./mod_20.js";
import { compute_34 } from "./mod_34.js";
import { compute_52 } from "./mod_52.js";

export function compute_104(x) {
  let result = x + 104;
  result += compute_52(x);
  result += compute_34(x);
  result += compute_20(x);
  return result;
}

export const DATA_104 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 104) }));
