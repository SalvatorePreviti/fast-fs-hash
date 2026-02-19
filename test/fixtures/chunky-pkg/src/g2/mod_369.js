import { compute_73 } from "../g0/mod_73.js";
import { compute_123 } from "../g0/mod_123.js";
import { compute_184 } from "../g1/mod_184.js";

export function compute_369(x) {
  let result = x + 369;
  result += compute_184(x);
  result += compute_123(x);
  result += compute_73(x);
  return result;
}

export const DATA_369 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 369) }));
