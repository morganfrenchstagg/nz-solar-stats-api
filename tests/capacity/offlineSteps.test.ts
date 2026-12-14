import { describe, expect, it } from "vitest";
import type { CapacityStep } from "../../src/capacity/dispatchedSolar";
import { offlineParts } from "../../src/capacity/offlineSteps";

const step: CapacityStep = { nsp: "MTO0331NPOWGN", monthEnd: "2024-05-31", mw: 4.5 };
const off = { nsp: "MTO0331NPOWGN", monthEnd: "2024-05-31", from: "2026-10-04" };

describe("offlineParts", () => {
	it("takes a step offline from the month end before it stopped", () => {
		expect(offlineParts([step], [off])).toEqual({
			offline: [{ nsp: "MTO0331NPOWGN", monthEnd: "2026-09-30", mw: 4.5 }],
			steps: [{ nsp: "MTO0331NPOWGN", monthEnd: "2026-09-30", mw: -4.5 }],
			unmatched: [],
		});
	});

	it("stops once the registry takes the step off itself", () => {
		const { offline, steps } = offlineParts([{ ...step, removedMonthEnd: "2027-02-28" }], [off]);
		expect(offline).toEqual([
			{ nsp: "MTO0331NPOWGN", monthEnd: "2026-09-30", mw: 4.5 },
			{ nsp: "MTO0331NPOWGN", monthEnd: "2027-02-28", mw: -4.5 },
		]);
		// With the registry's own -4.5 that month, step_mw nets to nothing.
		expect(steps.map((part) => part.mw)).toEqual([-4.5, 4.5]);
		expect(offlineParts([{ ...step, removedMonthEnd: "2026-08-31" }], [off]).offline).toEqual([]);
	});

	it("reports an offline step the registry has no step for", () => {
		expect(offlineParts([], [off])).toEqual({ offline: [], steps: [], unmatched: [off] });
	});
});
