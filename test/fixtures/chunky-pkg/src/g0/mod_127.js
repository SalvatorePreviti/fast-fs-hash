import { compute_25 } from "./mod_25.js";
import { compute_42 } from "./mod_42.js";
import { compute_63 } from "./mod_63.js";

export function compute_127(x) {
  let result = x + 127;
  result += compute_63(x);
  result += compute_42(x);
  result += compute_25(x);
  return result;
}

export const DATA_127 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 127) }));
