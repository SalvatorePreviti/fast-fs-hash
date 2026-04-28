import { NAME } from "@precooked-fixtures/lib-subpaths";
import { add, multiply } from "@precooked-fixtures/lib-subpaths/math";
import { shout } from "@precooked-fixtures/lib-subpaths/strings";

export const result = {
  name: NAME,
  sum: add(2, 3),
  product: multiply(4, 5),
  shouted: shout("hi"),
};
