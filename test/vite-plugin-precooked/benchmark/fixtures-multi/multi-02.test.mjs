import { endOfDay, isValid, parseISO, startOfDay, startOfMonth, subDays } from "date-fns";
import { JSDOM } from "jsdom";
import { expect, test } from "vitest";

test("multi-02 exercises both bundles", () => {
  const d1 = new Date(2024, 0, 1);
  const d2 = new Date(2024, 5, 15);
  void d2;
  isValid(d1);
  parseISO("2024-01-01");
  startOfDay(d1);
  startOfMonth(d1);
  endOfDay(d1);
  subDays(d1, 3);
  const dom = new JSDOM("<!DOCTYPE html><p>Hello</p>");
  expect(dom.window.document.querySelector("p")?.textContent).toBe("Hello");
});
