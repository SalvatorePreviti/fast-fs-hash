import { endOfMonth, endOfWeek, endOfYear, subDays, subMonths, subWeeks } from "date-fns";
import { expect, test } from "vitest";

test("file-06 exercises 6 date-fns functions", () => {
  const d1 = new Date(2024, 0, 1);
  const d2 = new Date(2024, 5, 15);
  void d2;
  endOfMonth(d1);
  endOfWeek(d1);
  endOfYear(d1);
  subDays(d1, 3);
  subMonths(d1, 3);
  subWeeks(d1, 3);
  expect(true).toBe(true);
});
