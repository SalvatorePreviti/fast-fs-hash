import { isBefore, isSameDay, isValid, parseISO, startOfDay, startOfMonth } from "date-fns";
import { JSDOM } from "jsdom";
import { expect, test } from "vitest";

test("multi-05 exercises both bundles", () => {
  const d1 = new Date(2024, 0, 1);
  const d2 = new Date(2024, 5, 15);
  void d2;
  isBefore(d2, d1);
  isSameDay(d1, d2);
  isValid(d1);
  parseISO("2024-01-01");
  startOfDay(d1);
  startOfMonth(d1);
  const dom = new JSDOM("<!DOCTYPE html><p>Hello</p>");
  expect(dom.window.document.querySelector("p")?.textContent).toBe("Hello");
});
