import { compute_25 } from "./mod_25.js";
import { compute_43 } from "./mod_43.js";
import { compute_64 } from "./mod_64.js";

export function compute_129(x) {
  let result = x + 129;
  result += compute_64(x);
  result += compute_43(x);
  result += compute_25(x);
  return result;
}

export const DATA_129 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 129) }));
