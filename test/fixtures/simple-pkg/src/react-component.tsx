import React from "react";

export function Greeting({ name }: { name: string }) {
  return React.createElement("h1", { "data-testid": "greeting" }, "Hello, " + name + "!");
}

export function Counter({ initial = 0 }: { initial?: number }) {
  const [count, setCount] = React.useState(initial);
  return React.createElement(
    "button",
    { "data-testid": "counter", type: "button", onClick: () => setCount((c: number) => c + 1) },
    "Count: " + count
  );
}

export const COMPONENT_VERSION = "1.0.0";
