import { endOfDay, endOfMonth, endOfWeek, startOfMonth, startOfWeek, startOfYear } from "date-fns";
import { expect, test } from "vitest";

test("file-15 exercises 6 date-fns functions", () => {
  const d1 = new Date(2024, 0, 1);
  const d2 = new Date(2024, 5, 15);
  void d2;
  startOfMonth(d1);
  startOfWeek(d1);
  startOfYear(d1);
  endOfDay(d1);
  endOfMonth(d1);
  endOfWeek(d1);
  expect(true).toBe(true);
});
