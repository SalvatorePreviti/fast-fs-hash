import { compute_25 } from "./mod_25.js";
import { compute_41 } from "./mod_41.js";
import { compute_62 } from "./mod_62.js";

export function compute_125(x) {
  let result = x + 125;
  result += compute_62(x);
  result += compute_41(x);
  result += compute_25(x);
  return result;
}

export const DATA_125 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 125) }));
