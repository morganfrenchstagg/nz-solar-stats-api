import { afterEach, describe, expect, it } from "vitest";
import { modelFingerprint, referenceDay } from "../../src/aggregates/model";
import gxpLocations from "../../src/production/gxpLocations.json";
import { SKY_FACTORS } from "../../src/production/blend";
import { FARM, ROOFTOP } from "../../src/production/estimate";

const rooftop = { ...ROOFTOP };
const farm = { ...FARM };
const skyFactors = SKY_FACTORS.map((row) => [...row]);

afterEach(() => {
	Object.assign(ROOFTOP, rooftop);
	Object.assign(FARM, farm);
	SKY_FACTORS.forEach((row, i) => row.splice(0, row.length, ...skyFactors[i]));
});

describe("modelFingerprint", () => {
	it("is the same every time the model is", async () => {
		expect(await modelFingerprint()).toBe(await modelFingerprint());
	});

	it("changes with the rooftop model", async () => {
		const before = await modelFingerprint();
		ROOFTOP.efficiency = 0.86;
		expect(await modelFingerprint()).not.toBe(before);
	});

	it("changes with the farm model", async () => {
		const before = await modelFingerprint();
		FARM.tiltDeg = 30;
		expect(await modelFingerprint()).not.toBe(before);
	});

	it("changes with the correction for the sky", async () => {
		const before = await modelFingerprint();
		SKY_FACTORS[1][2] = 1.06;
		expect(await modelFingerprint()).not.toBe(before);
	});
});

describe("referenceDay", () => {
	it("is a day with rooftops and a farm, in sun and cloud, from the satellite and the forecast", () => {
		const { locations, estimate, energy } = referenceDay();

		// Himawari's scans are read at every pixel each GXP's people are in; for
		// Open-Meteo, Islington is big enough for five, Blenheim isn't.
		expect(locations.map((location) => [location.id, location.pixels.length, location.openMeteoPixels.length])).toEqual(
			[
				["ISL", gxpLocations.gxps.ISL.pixels.length, 5],
				["BLN", gxpLocations.gxps.BLN.pixels.length, 1],
			],
		);
		expect(estimate.gxps.map((gxp) => [gxp.gxp, gxp.farmMw])).toEqual([
			["ISL", 5],
			["BLN", 0],
		]);
		// The satellite's last reading was at 5:50pm; the forecast bridges after it.
		expect(estimate.observedUntil).toBe("2026-01-15T04:50:00.000Z");
		expect(estimate.total.profileMw).toHaveLength(144);
		expect(energy.totalMwh).toBeGreaterThan(0);
	});
});
