import { compute_46 } from "../g0/mod_46.js";
import { compute_77 } from "../g0/mod_77.js";
import { compute_115 } from "../g0/mod_115.js";

export function compute_231(x) {
  let result = x + 231;
  result += compute_115(x);
  result += compute_77(x);
  result += compute_46(x);
  return result;
}

export const DATA_231 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 231) }));
