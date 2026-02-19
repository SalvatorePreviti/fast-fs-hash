import { addDays } from "date-fns";
import { something } from "some-external";
export function useSomething() {
  return typeof something;
}
export function useAddDays(date, days) {
  return addDays(date, days);
}
