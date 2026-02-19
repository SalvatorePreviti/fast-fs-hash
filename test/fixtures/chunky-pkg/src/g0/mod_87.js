import { compute_17 } from "./mod_17.js";
import { compute_29 } from "./mod_29.js";
import { compute_43 } from "./mod_43.js";

export function compute_87(x) {
  let result = x + 87;
  result += compute_43(x);
  result += compute_29(x);
  result += compute_17(x);
  return result;
}

export const DATA_87 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 87) }));
