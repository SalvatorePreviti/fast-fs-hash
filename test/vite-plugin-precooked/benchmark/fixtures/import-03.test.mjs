import { formatISO, formatRFC3339, isAfter, isBefore, isEqual, isSameDay } from "date-fns";
import { expect, test } from "vitest";

test("file-03 exercises 6 date-fns functions", () => {
  const d1 = new Date(2024, 0, 1);
  const d2 = new Date(2024, 5, 15);
  void d2;
  formatISO(d1);
  formatRFC3339(d1);
  isAfter(d2, d1);
  isBefore(d2, d1);
  isEqual(d2, d1);
  isSameDay(d1, d2);
  expect(true).toBe(true);
});
