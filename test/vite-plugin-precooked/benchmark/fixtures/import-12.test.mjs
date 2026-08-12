import { format, formatDistance, formatDistanceStrict, formatDuration, formatISO, formatRFC3339 } from "date-fns";
import { expect, test } from "vitest";

test("file-12 exercises 6 date-fns functions", () => {
  const d1 = new Date(2024, 0, 1);
  const d2 = new Date(2024, 5, 15);
  void d2;
  format(d1, "yyyy-MM-dd");
  formatDistance(d1, d2);
  formatDistanceStrict(d1, d2);
  formatDuration({ days: 5 });
  formatISO(d1);
  formatRFC3339(d1);
  expect(true).toBe(true);
});
