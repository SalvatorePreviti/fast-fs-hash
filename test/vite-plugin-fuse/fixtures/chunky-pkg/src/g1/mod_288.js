import { compute_57 } from "../g0/mod_57.js";
import { compute_96 } from "../g0/mod_96.js";
import { compute_144 } from "../g0/mod_144.js";

export function compute_288(x) {
  let result = x + 288;
  result += compute_144(x);
  result += compute_96(x);
  result += compute_57(x);
  return result;
}

export const DATA_288 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 288) }));
