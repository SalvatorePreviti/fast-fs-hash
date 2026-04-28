import { add, greeting } from "@precooked-fixtures/hello-pkg";

export const result = {
  greeting,
  sum: add(3, 4),
};
