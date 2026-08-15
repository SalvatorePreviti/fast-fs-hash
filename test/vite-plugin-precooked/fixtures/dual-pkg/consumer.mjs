// A bare self-reference from inside the bundle: this is the edge that used to bypass the declared
// entry and resolve through node, inlining a second copy of the package alongside the first.
export { build as consumedBuild } from "@precooked-fixtures/dual-pkg";
