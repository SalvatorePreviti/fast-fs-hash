import { Card, JSX_TAG } from "@precooked-fixtures/jsx-pkg";
import { Greet, TSX_TAG } from "@precooked-fixtures/tsx-pkg";

const greetEl = Greet({ name: "world", count: 3 });
const cardEl = Card({ title: "hi", children: greetEl });

export const result = {
  tsxTag: TSX_TAG,
  jsxTag: JSX_TAG,
  // The JSX-runtime returns React-element-shaped objects with a `type`
  // that's the original tag (`section`, `article`, ...). We don't need
  // a real renderer to verify the bundler emitted JSX correctly.
  greetType: greetEl.type,
  cardType: cardEl.type,
  greetIsObject: typeof greetEl === "object" && greetEl !== null,
  cardIsObject: typeof cardEl === "object" && cardEl !== null,
};
