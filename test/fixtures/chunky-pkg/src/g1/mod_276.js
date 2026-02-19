import { compute_55 } from "../g0/mod_55.js";
import { compute_92 } from "../g0/mod_92.js";
import { compute_138 } from "../g0/mod_138.js";

export function compute_276(x) {
  let result = x + 276;
  result += compute_138(x);
  result += compute_92(x);
  result += compute_55(x);
  return result;
}

export const DATA_276 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 276) }));
