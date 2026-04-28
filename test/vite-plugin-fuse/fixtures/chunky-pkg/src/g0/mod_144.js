import { compute_28 } from "./mod_28.js";
import { compute_48 } from "./mod_48.js";
import { compute_72 } from "./mod_72.js";

export function compute_144(x) {
  let result = x + 144;
  result += compute_72(x);
  result += compute_48(x);
  result += compute_28(x);
  return result;
}

export const DATA_144 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 144) }));
