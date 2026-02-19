import { compute_10 } from "./mod_10.js";
import { compute_17 } from "./mod_17.js";
import { compute_25 } from "./mod_25.js";

export function compute_51(x) {
  let result = x + 51;
  result += compute_25(x);
  result += compute_17(x);
  result += compute_10(x);
  return result;
}

export const DATA_51 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 51) }));
