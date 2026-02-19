import { compute_29 } from "./mod_29.js";
import { compute_49 } from "./mod_49.js";
import { compute_73 } from "./mod_73.js";

export function compute_147(x) {
  let result = x + 147;
  result += compute_73(x);
  result += compute_49(x);
  result += compute_29(x);
  return result;
}

export const DATA_147 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 147) }));
