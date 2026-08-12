import { alphaFn, alphaOne, alphaTwo, betaConst, betaGreet, gammaPi, gammaSum } from "@precooked-fixtures/barrel-pkg";

export const result = {
  alphaOne,
  alphaTwo,
  alphaCalled: alphaFn("x"),
  betaConst,
  betaGreeting: betaGreet(),
  gammaSum: gammaSum(2, 3),
  gammaPi,
};
