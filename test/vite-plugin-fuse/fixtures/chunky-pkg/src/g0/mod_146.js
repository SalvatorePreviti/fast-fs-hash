import { compute_29 } from "./mod_29.js";
import { compute_48 } from "./mod_48.js";
import { compute_73 } from "./mod_73.js";

export function compute_146(x) {
  let result = x + 146;
  result += compute_73(x);
  result += compute_48(x);
  result += compute_29(x);
  return result;
}

export const DATA_146 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 146) }));
