import {
  differenceInWeeks,
  differenceInYears,
  format,
  formatDistance,
  formatDistanceStrict,
  formatDuration,
} from "date-fns";
import { expect, test } from "vitest";

test("file-02 exercises 6 date-fns functions", () => {
  const d1 = new Date(2024, 0, 1);
  const d2 = new Date(2024, 5, 15);
  void d2;
  differenceInWeeks(d2, d1);
  differenceInYears(d2, d1);
  format(d1, "yyyy-MM-dd");
  formatDistance(d1, d2);
  formatDistanceStrict(d1, d2);
  formatDuration({ days: 5 });
  expect(true).toBe(true);
});
