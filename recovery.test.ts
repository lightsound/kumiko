import { test, expect } from "nsh/test";
import { claimRecovery, resetRecovery } from "./src/recovery";

test("claimRecovery allows a few spaced attempts then stops", () => {
  const t = "tab-a";
  resetRecovery(t);
  const t0 = 1_000_000;
  expect(claimRecovery(t, t0)).toBe(true);
  expect(claimRecovery(t, t0 + 1_000)).toBe(false); // too soon after the last
  expect(claimRecovery(t, t0 + 6_000)).toBe(true);
  expect(claimRecovery(t, t0 + 12_000)).toBe(true);
  expect(claimRecovery(t, t0 + 30_000)).toBe(false); // cap reached
  resetRecovery(t);
  expect(claimRecovery(t, t0 + 31_000)).toBe(true);
});

test("claimRecovery tracks tabs independently", () => {
  resetRecovery("a");
  resetRecovery("b");
  expect(claimRecovery("a", 100)).toBe(true);
  expect(claimRecovery("b", 100)).toBe(true);
  expect(claimRecovery("a", 101)).toBe(false);
  expect(claimRecovery("b", 101)).toBe(false);
});
