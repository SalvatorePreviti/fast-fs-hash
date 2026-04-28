import { compute_40 } from "../g0/mod_40.js";
import { compute_66 } from "../g0/mod_66.js";
import { compute_100 } from "../g0/mod_100.js";

export function compute_200(x) {
  let result = x + 200;
  result += compute_100(x);
  result += compute_66(x);
  result += compute_40(x);
  return result;
}

export const DATA_200 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 200) }));
