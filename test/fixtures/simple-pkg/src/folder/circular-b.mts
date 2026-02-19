import { getA } from "../circular-a.mts";
export const B_VALUE = "from-b";
export function getB(): string {
  return B_VALUE;
}
export function getBA(): string {
  return getB() + "-" + getA();
}
