import { compute_24 } from "./mod_24.js";
import { compute_41 } from "./mod_41.js";
import { compute_61 } from "./mod_61.js";

export function compute_123(x) {
  let result = x + 123;
  result += compute_61(x);
  result += compute_41(x);
  result += compute_24(x);
  return result;
}

export const DATA_123 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 123) }));
