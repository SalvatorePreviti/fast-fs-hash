import { compute_0 } from "./mod_0.js";

export function compute_1(x) {
  let result = x + 1;
  result += compute_0(x);
  return result;
}

export const DATA_1 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 1) }));
