import { getB } from "./folder/circular-b.mts";
export const A_VALUE = "from-a";
export function getA(): string {
  return A_VALUE;
}
export function getAB(): string {
  return getA() + "-" + getB();
}
