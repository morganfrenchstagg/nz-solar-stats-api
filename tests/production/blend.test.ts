import { describe, expect, it } from "vitest";
import {
	averagePixels,
	blendIrradiance,
	BRIDGE_MS,
	meanOfModels,
	pixelsAround,
	resample,
	skyFactors,
	smoothReadings,
	stepsThrough,
	weatherPoints,
} from "../../src/production/blend";

const MINUTE = 60 * 1000;

describe("stepsThrough", () => {
	it("covers a 15-minute forecast's day in 10-minute steps", () => {
		const day = Array.from({ length: 96 }, (_, i) => i * 15 * MINUTE);
		const steps = stepsThrough(day);
		expect(steps).toHaveLength(144);
		expect([steps[0], steps[1], steps[143]]).toEqual([0, 10 * MINUTE, 23 * 60 * MINUTE + 50 * MINUTE]);
	});
});

describe("resample", () => {
	it("interpolates between readings and holds the ends", () => {
		const times = [0, 15 * MINUTE, 30 * MINUTE];
		expect(resample(times, [0, 300, 600], [-MINUTE, 0, 10 * MINUTE, 15 * MINUTE, 20 * MINUTE, 40 * MINUTE])).toEqual([
			0, 0, 200, 300, 400, 600,
		]);
	});
});

describe("pixelsAround", () => {
	it("uses five pixels for bigger GXPs and one for small ones", () => {
		expect(pixelsAround(-43.5, 172.5)).toHaveLength(5);
		expect(pixelsAround(-43.5, 172.5)[0]).toEqual({ lat: -43.5, long: 172.5 });
	});
});

describe("weatherPoints", () => {
	const substation = { lat: -40.58, long: 175.45 };
	const location = {
		population: 35851,
		centre: [-40.58, 175.29],
		pixels: [
			[-40.625, 175.275, 0.46],
			[-40.475, 175.275, 0.09],
			[-40.625, 175.325, 0.08],
		],
	};

	const pixels = [
		{ lat: -40.625, long: 175.275, weight: 0.46 },
		{ lat: -40.475, long: 175.275, weight: 0.09 },
		{ lat: -40.625, long: 175.325, weight: 0.08 },
	];

	it("takes the weather where a GXP's people are, weighted by population", () => {
		expect(weatherPoints(substation, location, 20)).toEqual({
			forecast: { lat: -40.58, long: 175.29 },
			pixels,
			openMeteoPixels: pixels,
		});
	});

	it("reads the scans at every pixel, and asks Open-Meteo for at most five", () => {
		const many = { ...location, pixels: Array.from({ length: 8 }, (_, i) => [-40.625, 175.275 + i * 0.05, 0.1]) };
		const points = weatherPoints(substation, many, 20);
		expect(points.pixels).toHaveLength(8);
		expect(points.openMeteoPixels).toEqual(points.pixels.slice(0, 5));
	});

	it("asks Open-Meteo for only the most-populated pixel for a small GXP", () => {
		const points = weatherPoints(substation, location, 4.8);
		expect(points.pixels).toEqual(pixels);
		expect(points.openMeteoPixels).toEqual([pixels[0]]);
	});

	it("falls back to the substation for a GXP without a population location", () => {
		const points = weatherPoints(substation, undefined, 20);
		expect(points.forecast).toEqual(substation);
		expect(points.pixels).toHaveLength(5);
		expect(points.pixels[0]).toEqual({ ...substation, weight: 1 });
		expect(weatherPoints(substation, undefined, 2).openMeteoPixels).toEqual([{ ...substation, weight: 1 }]);
	});
});

describe("averagePixels", () => {
	it("averages the pixels with readings", () => {
		expect(
			averagePixels([
				[100, null, null],
				[300, 200, null],
			]),
		).toEqual([200, 200, null]);
	});

	it("weights pixels by their share of the people", () => {
		expect(
			averagePixels(
				[
					[100, 100],
					[400, null],
				],
				[3, 1],
			),
		).toEqual([175, 100]);
	});
});

describe("smoothReadings", () => {
	const times = Array.from({ length: 7 }, (_, i) => i * 10 * MINUTE);

	it("spreads a reading over the 20 minutes either side, weighted 1, 2, 3, 2, 1", () => {
		const longer = Array.from({ length: 9 }, (_, i) => i * 10 * MINUTE);
		expect(smoothReadings(longer, [0, 0, 0, 0, 900, 0, 0, 0, 0])).toEqual([0, 0, 100, 200, 300, 200, 100, 0, 0]);
	});

	it("leaves a steady ramp as it is", () => {
		expect(smoothReadings(times, [0, 100, 200, 300, 400, 500, 600]).slice(2, 5)).toEqual([200, 300, 400]);
	});

	it("keeps missing readings missing and skips them in the average", () => {
		expect(smoothReadings(times, [300, null, 300, 300, 300, null, null])).toEqual([
			300,
			null,
			300,
			300,
			300,
			null,
			null,
		]);
	});

	it("averages the latest reading with earlier ones only", () => {
		const smoothed = smoothReadings(times, [100, 200, 300, null, null, null, null]);
		// (300 × 3 + 200 × 2 + 100) / 6
		expect(smoothed[2]).toBeCloseTo(1400 / 6);
	});
});

describe("skyFactors", () => {
	// Christchurch on 15 January 2026: the sun is 18° up at 8am, 34° at 9:30am, 40° at 10am and 68° at 1:30pm.
	const at = (clock: string) => Date.parse(`2026-01-15T${clock}:00+13:00`);
	const factor = (clock: string, ghiWm2: number | null) => skyFactors([at(clock)], [ghiWm2], -43.53, 172.63)[0];

	it("scales cloud up and clear sky down once the sun is high", () => {
		// At 1:30pm there's 1,300 W/m² above the atmosphere, on flat ground.
		expect(factor("13:30", 377)).toBeCloseTo(1.05, 2); // clearness 0.29
		expect(factor("13:30", 960)).toBeCloseTo(0.94, 2); // 0.74
		expect(factor("13:30", 1100)).toBe(factor("13:30", 960)); // as clear as the table goes
	});

	it("reads between the table's entries", () => {
		const [darker, between, clearer] = [377, 468, 558].map((ghi) => factor("13:30", ghi));
		expect(clearer).toBeCloseTo(1.02, 2);
		expect(between).toBeCloseTo((darker + clearer) / 2, 3);
	});

	it("leaves readings alone while the sun is under 30°, fading in over the next 10°", () => {
		expect(factor("08:00", 150)).toBe(1);
		expect(factor("05:00", 0)).toBe(1);
		// The table has 11% for this much cloud with the sun 40° up; at 34° not half of it yet.
		expect(factor("10:00", 261)).toBeCloseTo(1.11, 2);
		expect(factor("09:30", 230)).toBeGreaterThan(1.03);
		expect(factor("09:30", 230)).toBeLessThan(1.055);
	});

	it("gives a missing reading nothing to scale", () => {
		expect(factor("13:30", null)).toBe(1);
	});
});

describe("blendIrradiance", () => {
	// Forecast every 15 minutes, satellite every 10, from time 0.
	const forecastTimes = Array.from({ length: 33 }, (_, i) => i * 15 * MINUTE); // 8 hours
	const flatForecast = forecastTimes.map(() => 800);
	const satelliteTimes = Array.from({ length: 49 }, (_, i) => i * 10 * MINUTE);

	it("uses the forecast when the satellite has nothing", () => {
		const satellite = satelliteTimes.map(() => null);
		expect(blendIrradiance(satelliteTimes, satellite, forecastTimes, flatForecast)).toEqual({
			irradianceWm2: flatForecast,
			observedUntil: null,
		});
	});

	it("follows the satellite up to its latest reading, interpolating to the forecast's instants", () => {
		// Readings for the first hour, rising 10 W/m² a minute, then nothing yet.
		const satellite = satelliteTimes.map((time) => (time <= 60 * MINUTE ? (time / MINUTE) * 10 : null));
		const { irradianceWm2, observedUntil } = blendIrradiance(satelliteTimes, satellite, forecastTimes, flatForecast);

		expect(observedUntil).toBe(60 * MINUTE);
		expect(irradianceWm2.slice(0, 5)).toEqual([0, 150, 300, 450, 600]);
	});

	it("fades the satellite's last cloudiness into the forecast", () => {
		// Cloud halves the sun at the last reading, an hour in.
		const satellite = satelliteTimes.map((time) => (time <= 60 * MINUTE ? 400 : null));
		const { irradianceWm2 } = blendIrradiance(satelliteTimes, satellite, forecastTimes, flatForecast);
		const at = (minutes: number) => irradianceWm2[minutes / 15];

		expect(at(60)).toBe(400);
		// A third of the way from the forecast after BRIDGE_MS, a seventh after twice it.
		expect(at(60 + BRIDGE_MS / MINUTE)).toBeCloseTo(800 - 400 * Math.exp(-1), 6);
		expect(at(60 + (2 * BRIDGE_MS) / MINUTE)).toBeCloseTo(800 - 400 * Math.exp(-2), 6);
		expect(at(480)).toBeCloseTo(800 - 400 * Math.exp(-3.5), 6);
	});

	it("lets the satellite read up to 2.5 times the forecast before it fades", () => {
		const dim = forecastTimes.map(() => 100);
		const satellite = satelliteTimes.map((time) => (time <= 60 * MINUTE ? 400 : null));
		const { irradianceWm2 } = blendIrradiance(satelliteTimes, satellite, forecastTimes, dim);

		expect(irradianceWm2[60 / 15 + 1]).toBeCloseTo(100 * (1 + 1.5 * Math.exp(-(15 * MINUTE) / BRIDGE_MS)), 6);
	});

	it("carries on from the latest reading as read, not as smoothed", () => {
		const smoothed = satelliteTimes.map((time) => (time <= 60 * MINUTE ? 400 : null));
		const asRead = satelliteTimes.map((time) => (time < 60 * MINUTE ? 400 : time === 60 * MINUTE ? 600 : null));
		const { irradianceWm2 } = blendIrradiance(satelliteTimes, smoothed, forecastTimes, flatForecast, asRead);

		expect(irradianceWm2[60 / 15]).toBe(400); // up to it, the smoothed readings
		expect(irradianceWm2[60 / 15 + 1]).toBeCloseTo(800 - 200 * Math.exp(-(15 * MINUTE) / BRIDGE_MS), 6);
	});

	it("bridges gaps in the satellite readings", () => {
		const satellite = satelliteTimes.map((time) => (time === 20 * MINUTE ? null : time <= 60 * MINUTE ? 500 : null));
		expect(blendIrradiance(satelliteTimes, satellite, forecastTimes, flatForecast).irradianceWm2[1]).toBe(500);
	});

	it("uses the forecast before the first reading, not the reading held back", () => {
		// Dark for the first two hours, with no readings until four hours in.
		const dawn = forecastTimes.map((time) => (time < 120 * MINUTE ? 0 : 800));
		const satellite = satelliteTimes.map((time) => (time >= 240 * MINUTE ? 400 : null));
		const { irradianceWm2, observedUntil } = blendIrradiance(satelliteTimes, satellite, forecastTimes, dawn);
		const at = (minutes: number) => irradianceWm2[minutes / 15];

		expect(observedUntil).toBe(480 * MINUTE);
		expect(at(0)).toBe(0);
		expect(at(105)).toBe(0);
		// Fading into the first reading's cloudiness, as after the latest.
		expect(at(240 - BRIDGE_MS / MINUTE)).toBeCloseTo(800 - 400 * Math.exp(-1), 6);
		expect(at(240)).toBe(400);
	});

	it("joins readings up to an hour apart by a straight line", () => {
		const satellite = satelliteTimes.map((time) => (time <= 60 * MINUTE ? 400 : time >= 120 * MINUTE ? 200 : null));
		const { irradianceWm2 } = blendIrradiance(satelliteTimes, satellite, forecastTimes, flatForecast);
		expect(irradianceWm2[90 / 15]).toBe(300);
	});

	it("fills hours without readings from the forecast, not a straight line between them", () => {
		// Night, then readings at dawn, then none until nightfall, which reads 0.
		const day = forecastTimes.map((time) => (time >= 60 * MINUTE && time < 420 * MINUTE ? 800 : 0));
		const satellite = satelliteTimes.map((time) =>
			time < 60 * MINUTE || time >= 430 * MINUTE ? 0 : time <= 90 * MINUTE ? 100 : null,
		);
		const { irradianceWm2 } = blendIrradiance(satelliteTimes, satellite, forecastTimes, day);
		const at = (minutes: number) => irradianceWm2[minutes / 15];

		expect(at(90)).toBe(100);
		// The dawn reading's cloudiness fading, and counting less towards nightfall,
		// whose reading in the dark says nothing about the sky.
		const share = (240 - 90) / (430 - 90);
		expect(at(240)).toBeCloseTo(800 * (1 + (100 / 800 - 1) * Math.exp(-(150 * MINUTE) / BRIDGE_MS) * (1 - share)), 6);
		expect(at(240)).toBeGreaterThan(600);
		expect(at(435)).toBe(0);
	});

	it("doesn't scale the forecast by a reading taken in the dark", () => {
		const darkForecast = forecastTimes.map((time) => (time <= 60 * MINUTE ? 10 : 800));
		const satellite = satelliteTimes.map((time) => (time <= 60 * MINUTE ? 0 : null));
		const { irradianceWm2 } = blendIrradiance(satelliteTimes, satellite, forecastTimes, darkForecast);

		expect(irradianceWm2[8]).toBe(800);
	});
});

describe("meanOfModels", () => {
	const series = {
		time: [0, 1],
		shortwave_radiation_instant_best_match: [100.7, 201.4],
		shortwave_radiation_instant_ecmwf_aifs025_single: [97.9, 195.8],
		shortwave_radiation_instant_icon_global: [96, 192],
	};

	it("averages the models, each divided by its level", () => {
		const mean = meanOfModels(series, "shortwave_radiation_instant")!;
		expect(mean[0]).toBeCloseTo(100, 6);
		expect(mean[1]).toBeCloseTo(200, 6);
	});

	it("leaves out a model with gaps", () => {
		const gappy = { ...series, shortwave_radiation_instant_icon_global: [null, 500] };
		expect(meanOfModels(gappy, "shortwave_radiation_instant")![1]).toBeCloseTo(200, 6);
	});

	it("gives nothing if best_match has gaps", () => {
		const gappy = { ...series, shortwave_radiation_instant_best_match: [null, null] };
		expect(meanOfModels(gappy, "shortwave_radiation_instant")).toBeNull();
	});
});
