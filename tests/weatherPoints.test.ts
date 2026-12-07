import { describe, expect, it } from "vitest";
import { pixelsAround, pixelsKey, pointKey, weatherPoints } from "../src/weatherPoints";

describe("pixelsAround", () => {
	it("takes a substation's own pixel and the next one over each way", () => {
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

	it("takes the weather where a GXP's people are, weighted by population", () => {
		expect(weatherPoints(substation, location)).toEqual({
			forecast: { lat: -40.58, long: 175.29 },
			pixels: [
				{ lat: -40.625, long: 175.275, weight: 0.46 },
				{ lat: -40.475, long: 175.275, weight: 0.09 },
				{ lat: -40.625, long: 175.325, weight: 0.08 },
			],
		});
	});

	it("reads the scans at every pixel a GXP's people are in", () => {
		const many = { ...location, pixels: Array.from({ length: 8 }, (_, i) => [-40.625, 175.275 + i * 0.05, 0.1]) };
		expect(weatherPoints(substation, many).pixels).toHaveLength(8);
	});

	it("falls back to the substation for a GXP without a population location", () => {
		const points = weatherPoints(substation, undefined);
		expect(points.forecast).toEqual(substation);
		expect(points.pixels).toHaveLength(5);
		expect(points.pixels[0]).toEqual({ ...substation, weight: 1 });
	});
});

// Stored days are kept against these keys, so they must never change.
describe("pointKey and pixelsKey", () => {
	it("name a point to four decimal places", () => {
		expect(pointKey({ lat: -43.5, long: 172.48 })).toBe("-43.5000,172.4800");
	});

	it("name a GXP's pixels with their weights, in order", () => {
		expect(
			pixelsKey([
				{ lat: -40.625, long: 175.275, weight: 0.46 },
				{ lat: -40.475, long: 175.275, weight: 0.09 },
			]),
		).toBe("-40.6250,175.2750,0.46;-40.4750,175.2750,0.09");
	});
});
