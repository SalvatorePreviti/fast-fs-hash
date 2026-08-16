// The "B": local source depending on the installed package.
import { shared } from "vendor-lib";

const SOURCE_MARKER = "pkg-b-inlined-source";

export const fromB = { marker: SOURCE_MARKER, shared };
