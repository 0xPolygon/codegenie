import { expect, it } from "vitest";
import { candidateTestPaths } from "../src/repo/likely-tests.js";

it("keeps dotted module names distinct when looking up nearby and shared tests", () => {
  const paths = [
    "src/billing.service.ts",
    "src/billing.service.spec.ts",
    "src/billing.spec.ts",
    "tests/billing.controller.test.ts",
    "tests/billing.service.test.ts"
  ];
  expect(candidateTestPaths("src/billing.service.ts", paths, "typescript")).toEqual([
    "src/billing.service.spec.ts",
    "tests/billing.service.test.ts"
  ]);
});
