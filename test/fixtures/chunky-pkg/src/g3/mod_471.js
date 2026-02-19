import { compute_94 } from "../g0/mod_94.js";
import { compute_157 } from "../g1/mod_157.js";
import { compute_235 } from "../g1/mod_235.js";

export function compute_471(x) {
  let result = x + 471;
  result += compute_235(x);
  result += compute_157(x);
  result += compute_94(x);
  return result;
}

export const DATA_471 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 471) }));
