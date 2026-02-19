import { compute_52 } from "../g0/mod_52.js";
import { compute_88 } from "../g0/mod_88.js";
import { compute_132 } from "../g0/mod_132.js";

export function compute_264(x) {
  let result = x + 264;
  result += compute_132(x);
  result += compute_88(x);
  result += compute_52(x);
  return result;
}

export const DATA_264 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 264) }));
