import data, { items, title } from "@precooked-fixtures/json-pkg";

export const result = {
  defaultTitle: data.title,
  defaultItemCount: data.items.length,
  namedTitle: title,
  itemSum: items.reduce((acc, n) => acc + n, 0),
};
