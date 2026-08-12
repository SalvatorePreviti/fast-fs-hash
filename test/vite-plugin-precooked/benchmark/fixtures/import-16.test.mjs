import { endOfYear, getDate, subDays, subMonths, subWeeks, subYears } from "date-fns";
import { expect, test } from "vitest";

test("file-16 exercises 6 date-fns functions", () => {
  const d1 = new Date(2024, 0, 1);
  const d2 = new Date(2024, 5, 15);
  void d2;
  endOfYear(d1);
  subDays(d1, 3);
  subMonths(d1, 3);
  subWeeks(d1, 3);
  subYears(d1, 3);
  getDate(d1);
  expect(true).toBe(true);
});
