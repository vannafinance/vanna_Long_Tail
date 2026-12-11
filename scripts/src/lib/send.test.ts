import assert from "node:assert/strict";
import { test } from "node:test";
import { SimulationFailed } from "./send";
import { ORACLE, PROGRAM_ID, VALIDATOR } from "./pda";

const OURS = [PROGRAM_ID, ORACLE, VALIDATOR];
const failure = (...logs: string[]) => new SimulationFailed({}, logs);

test("a venue that refuses its own quote is told apart from a margin that refuses the swap", () => {
  const core = `Program ${PROGRAM_ID.toBase58()} failed: custom program error: 0x1787`;
  const venue = "Program whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc failed: custom program error: 0x1787";
  assert.equal(failure(venue, core).failedOutside(OURS), true);
  // The same code from the margin's own program is HealthTooLow: another quote would not help.
  assert.equal(failure(core).failedOutside(OURS), false);
  assert.equal(failure(`Program ${ORACLE.toBase58()} failed: custom program error: 0x1771`, core).failedOutside(OURS), false);
});
