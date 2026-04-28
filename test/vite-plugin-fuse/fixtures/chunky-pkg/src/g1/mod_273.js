import { compute_54 } from "../g0/mod_54.js";
import { compute_91 } from "../g0/mod_91.js";
import { compute_136 } from "../g0/mod_136.js";

export function compute_273(x) {
  let result = x + 273;
  result += compute_136(x);
  result += compute_91(x);
  result += compute_54(x);
  return result;
}

export const DATA_273 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 273) }));
