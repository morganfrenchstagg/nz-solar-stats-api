import { describe, expect, it } from "vitest";
import { distanceKm, nearbyGroups, windowMiss } from "../../scripts/shared.ts";

describe("windowMiss", () => {
	const observed = [1, 3, 2, 2];
	const modelled = [2, 2, 2, 2];

	it("sums each value's miss as a share of the output when each has its own window", () => {
		expect(windowMiss([0, 1, 2, 3], observed, modelled, 1)).toBe(0.25);
	});

	it("lets misses within a window cancel", () => {
		expect(windowMiss([0, 0, 1, 1], observed, modelled, 1)).toBe(0);
		expect(windowMiss(["2026-12-01", "2026-12-01", "2026-12-02", "2026-12-02"], observed, modelled, 1)).toBe(0);
	});

	it("scales the model by the ratio", () => {
		expect(windowMiss([0, 1], [2, 4], [1, 2], 2)).toBe(0);
	});
});

describe("nearbyGroups", () => {
	// Along the equator, 0.1° is about 11 km.
	const at = (long: number, lat = 0) => ({ lat, long });

	it("starts with the place with the most others nearby, and leaves out lone places", () => {
		// The second is within 15 km of both others, which are 17 km apart.
		expect(nearbyGroups([at(0), at(0.1), at(0.15), at(10, 10)], 15)).toEqual([[1, 0, 2]]);
	});

	it("groups what's left after each group", () => {
		expect(nearbyGroups([at(0), at(5), at(0.1), at(5.1), at(5.05)], 15)).toEqual([
			[1, 3, 4],
			[0, 2],
		]);
	});
});

describe("distanceKm", () => {
	it("measures along the earth's surface", () => {
		expect(distanceKm({ lat: -41, long: 174 }, { lat: -42, long: 174 })).toBeCloseTo(111.2, 1);
	});
});
