import { compute_75 } from "../g0/mod_75.js";
import { compute_126 } from "../g0/mod_126.js";
import { compute_189 } from "../g1/mod_189.js";

export function compute_378(x) {
  let result = x + 378;
  result += compute_189(x);
  result += compute_126(x);
  result += compute_75(x);
  return result;
}

export const DATA_378 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 378) }));
