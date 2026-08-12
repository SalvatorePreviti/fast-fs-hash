import { lastDayOfMonth, lastDayOfWeek, lastDayOfYear, setDate, setMonth, setYear } from "date-fns";
import { expect, test } from "vitest";

test("file-18 exercises 6 date-fns functions", () => {
  const d1 = new Date(2024, 0, 1);
  const d2 = new Date(2024, 5, 15);
  void d2;
  setDate(d1, 5);
  setMonth(d1, 5);
  setYear(d1, 5);
  lastDayOfMonth(d1);
  lastDayOfWeek(d1);
  lastDayOfYear(d1);
  expect(true).toBe(true);
});
