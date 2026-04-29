import * as React from "react";

const el = React.createElement("h1", null, "from react");

export const result = {
  // React's named exports survive the bundle.
  hasCreateElement: typeof React.createElement === "function",
  hasUseState: typeof React.useState === "function",
  hasUseEffect: typeof React.useEffect === "function",
  hasFragment: React.Fragment !== undefined,
  // createElement returns an object with `type` set to the tag.
  elementType: el.type,
  // React's `version` is a string like "19.2.5".
  versionShape: typeof React.version === "string" && /^\d+\.\d+\.\d+/.test(React.version),
};
