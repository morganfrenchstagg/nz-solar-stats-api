import { describe, expect, it } from "vitest";
import {
	background,
	clearSkyGhi,
	irradiance,
	MIN_BACKGROUND_READINGS,
	normalisedReflectance,
	percentile,
	sunGeometry,
} from "../../src/himawari/retrieval";

// Christchurch near solar noon in early December, and an hour after sunset.
const NOON = sunGeometry(Date.parse("2026-12-02T00:20:00Z"), -43.53, 172.64);
const NIGHT = sunGeometry(Date.parse("2026-12-02T09:30:00Z"), -43.53, 172.64);

describe("sunGeometry", () => {
	it("has the sun about 69° up at noon in early December", () => {
		expect(Math.acos(NOON.cosZenith) * (180 / Math.PI)).toBeCloseTo(21.5, 0);
		expect(NOON.earthSun).toBeCloseTo(1.03, 2);
	});

	it("has it down at night", () => {
		expect(NIGHT.cosZenith).toBeLessThan(0);
	});
});

describe("clearSkyGhi", () => {
	it("gives about 1,000 W/m² at noon in summer, and none at night", () => {
		expect(clearSkyGhi(NOON)).toBeGreaterThan(950);
		expect(clearSkyGhi(NOON)).toBeLessThan(1100);
		expect(clearSkyGhi(NIGHT)).toBe(0);
	});
});

describe("percentile", () => {
	it("interpolates between ranks, as numpy does", () => {
		expect(percentile([4, 1, 3, 2], 50)).toBe(2.5);
		expect(
			percentile(
				Array.from({ length: 100 }, (_, i) => i),
				2,
			),
		).toBeCloseTo(1.98, 10);
	});
});

describe("background", () => {
	it("needs enough readings", () => {
		const readings = Array.from({ length: MIN_BACKGROUND_READINGS }, (_, i) => 0.1 + i / 100);
		expect(background(readings.slice(1))).toBeNull();
		expect(background(readings)).toBeCloseTo(0.1038, 4);
	});
});

describe("normalisedReflectance", () => {
	it("is null with the sun too low", () => {
		expect(normalisedReflectance(0.1, { cosZenith: 0.04, earthSun: 1 })).toBeNull();
		expect(normalisedReflectance(0.1, { cosZenith: 0.5, earthSun: 1 })).toBe(0.2);
	});
});

describe("irradiance", () => {
	it("gives clear-sky sunlight, mostly direct, where the pixel looks as it does under a clear sky", () => {
		const { ghiWm2, dniWm2, dhiWm2 } = irradiance(0.1, 0.1, NOON, 120);
		expect(ghiWm2 / clearSkyGhi(NOON)).toBeGreaterThan(0.95);
		expect(ghiWm2 / clearSkyGhi(NOON)).toBeLessThan(1.1);
		expect(dhiWm2 / ghiWm2).toBeLessThan(0.3);
		expect(dhiWm2 + dniWm2 * NOON.cosZenith).toBeCloseTo(ghiWm2, 6);
	});

	it("gives little, all diffuse, under thick cloud", () => {
		const { ghiWm2, dhiWm2 } = irradiance(0.95, 0.1, NOON, 120);
		expect(ghiWm2 / clearSkyGhi(NOON)).toBeLessThan(0.15);
		expect(dhiWm2 / ghiWm2).toBeGreaterThan(0.95);
	});

	it("reads thick cloud with the sun low as thinner when it's lit from behind", () => {
		const low = sunGeometry(Date.parse("2026-12-01T18:00:00Z"), -43.53, 172.64);
		const behind = irradiance(0.95, 0.1, low, 40).ghiWm2;
		const sunBehindSatellite = irradiance(0.95, 0.1, low, 160).ghiWm2;
		expect(behind).toBeGreaterThan(1.5 * sunBehindSatellite);
		// The factor fades out with the sun higher, and for clear readings.
		expect(irradiance(0.95, 0.1, NOON, 40).ghiWm2).toBeCloseTo(irradiance(0.95, 0.1, NOON, 160).ghiWm2, 6);
		expect(irradiance(0.1, 0.1, low, 40).ghiWm2).toBeCloseTo(irradiance(0.1, 0.1, low, 160).ghiWm2, 6);
	});

	it("gives less the brighter the cloud", () => {
		const readings = [0.1, 0.3, 0.5, 0.7].map((reflectance) => irradiance(reflectance, 0.1, NOON, 120).ghiWm2);
		expect(readings).toEqual([...readings].sort((a, b) => b - a));
	});
});
