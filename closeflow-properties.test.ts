import { test, expect } from "nsh/test";
import { runCloseflowProperty } from "./closeflow-property-fixtures";

test("seeded close operation sequences preserve probe guard and close invariants", async () => {
  const outcome = await runCloseflowProperty();
  expect(outcome.failure).toBe(null);
  expect(outcome.stats.begins >= 100).toBe(true);
  expect(outcome.stats.protectedAnswers >= 15).toBe(true);
  expect(outcome.stats.unprotectedAnswers >= 20).toBe(true);
  expect(outcome.stats.malformedAnswers >= 5).toBe(true);
  expect(outcome.stats.nativeErrors >= 5).toBe(true);
  expect(outcome.stats.invalidations >= 5).toBe(true);
  expect(outcome.stats.staleAnswers >= 5).toBe(true);
  expect(outcome.stats.protectedRaces >= 3).toBe(true);
  expect(outcome.stats.confirmations >= 5).toBe(true);
  expect(outcome.stats.closedTabs >= 20).toBe(true);
});
