import { JSDOM } from "jsdom";

const dom = new JSDOM("<!DOCTYPE html><p>hello from jsdom</p><span>world</span>");

export const result = {
  paragraphText: dom.window.document.querySelector("p")?.textContent,
  spanText: dom.window.document.querySelector("span")?.textContent,
  isJSDOM: dom instanceof JSDOM,
  // The window has a real Document constructor — proves the IDL chain
  // (Node-impl ↔ Attr-impl, etc.) wired up correctly. If the circular
  // CJS / nested-`whatwg-mimetype` resolution bugs were still present,
  // we'd never reach this point — `new JSDOM(...)` would throw.
  hasDocument: typeof dom.window.Document === "function",
};
