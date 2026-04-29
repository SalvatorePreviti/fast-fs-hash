// Three lines of padding so the throw lands on a distinct, easy-to-assert
// line number after bundling.
//
//
export function explode() {
  throw new Error("boom from throwing-pkg");
}
