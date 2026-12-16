import { test, expect } from "nsh/test";
import { ownershipPropertyFailure, snapshotPrivacyPropertyFailure } from "./windows-property-fixtures";

test("randomized ownership normalization preserves uniqueness ownership and idempotence invariants", () => {
  expect(ownershipPropertyFailure()).toBe(null);
});

test("randomized session snapshots never persist private tabs and normalize cleanly", () => {
  expect(snapshotPrivacyPropertyFailure()).toBe(null);
});
