import { isSameMonth, isSameYear, isValid, isWeekend, parse, parseISO } from "date-fns";
import { expect, test } from "vitest";

test("file-04 exercises 6 date-fns functions", () => {
  const d1 = new Date(2024, 0, 1);
  const d2 = new Date(2024, 5, 15);
  void d2;
  isSameMonth(d1, d2);
  isSameYear(d1, d2);
  isValid(d1);
  isWeekend(d1);
  parse("2024-01-01", "yyyy-MM-dd", new Date());
  parseISO("2024-01-01");
  expect(true).toBe(true);
});
