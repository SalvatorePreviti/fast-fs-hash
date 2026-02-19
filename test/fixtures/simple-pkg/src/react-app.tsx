import React from "react";
import { createRoot } from "react-dom/client";

export function Greeting({ name }: { name: string }) {
  return React.createElement("h1", { "data-testid": "greeting" }, "Hello, " + name + "!");
}

export function renderGreeting(container: HTMLElement, name: string): { unmount: () => void } {
  const root = createRoot(container);
  root.render(React.createElement(Greeting, { name }));
  return { unmount: () => root.unmount() };
}

export { React };
