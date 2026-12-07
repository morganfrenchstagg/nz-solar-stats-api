import { describe, expect, it } from "vitest";
import { bunzip2 } from "../../src/himawari/bzip2";
import {
	albedo,
	brightnessTemperature,
	latLong,
	lineColumn,
	observedAt,
	parseSegment,
	pixelsInBox,
} from "../../src/himawari/hsd";
import {
	CLEAR_SEGMENT_BZ2,
	COLD_IR_SEGMENT_BZ2,
	fromBase64,
	SOUTH_CLOUD_SEGMENT_BZ2,
	WARM_IR_SEGMENT_BZ2,
} from "./fixtures";
import {
	buildSegment,
	countFor,
	countForKelvin,
	SEGMENT_COLUMNS,
	SEGMENT_FIRST_COLUMN,
	SEGMENT_FIRST_LINE,
	SEGMENT_LINES,
	SOUTH_CLOUD_FROM_ROW,
} from "./segment";

const SCANNED_AT = Date.parse("2026-12-02T00:08:00Z");
const segment = parseSegment(buildSegment(countFor(0.08), SCANNED_AT));

describe("parseSegment", () => {
	it("reads the header", () => {
		expect(segment).toMatchObject({
			columns: SEGMENT_COLUMNS,
			lines: SEGMENT_LINES,
			firstLine: SEGMENT_FIRST_LINE,
			subLongitude: 140.7,
			columnFactor: 40932549,
			band: 2,
			validBits: 11,
		});
		expect(segment.observed).toEqual([
			[SEGMENT_FIRST_LINE, SCANNED_AT],
			[SEGMENT_FIRST_LINE + SEGMENT_LINES, SCANNED_AT + 60000],
		]);
	});

	it("is what the bzip2'd fixtures hold", () => {
		expect(bunzip2(fromBase64(CLEAR_SEGMENT_BZ2))).toEqual(buildSegment(countFor(0.08), SCANNED_AT));
		expect(bunzip2(fromBase64(SOUTH_CLOUD_SEGMENT_BZ2))).toEqual(
			buildSegment((row) => (row >= SOUTH_CLOUD_FROM_ROW ? countFor(0.6) : countFor(0.08)), SCANNED_AT),
		);
	});

	it("is what the bzip2'd band 13 fixtures hold", () => {
		expect(bunzip2(fromBase64(WARM_IR_SEGMENT_BZ2))).toEqual(
			buildSegment(countForKelvin(292), SCANNED_AT, { infrared: true }),
		);
		expect(bunzip2(fromBase64(COLD_IR_SEGMENT_BZ2))).toEqual(
			buildSegment(countForKelvin(230), SCANNED_AT, { infrared: true }),
		);
	});

	it("rejects a file cut short", () => {
		expect(() => parseSegment(buildSegment(1, SCANNED_AT).subarray(0, 5000))).toThrow("cut short");
	});
});

describe("albedo", () => {
	it("calibrates counts", () => {
		expect(albedo(segment, 10, 20)).toBeCloseTo(0.08, 3);
	});

	it("is null for error counts", () => {
		expect(albedo(parseSegment(buildSegment(2046, SCANNED_AT)), 0, 0)).toBeNull();
	});
});

describe("brightnessTemperature", () => {
	const infrared = (count: number) => parseSegment(buildSegment(count, SCANNED_AT, { infrared: true }));

	it("calibrates an infrared band's counts to temperatures", () => {
		for (const kelvin of [220, 260, 300])
			expect(brightnessTemperature(infrared(countForKelvin(kelvin)), 5, 7)).toBeCloseTo(kelvin, 1);
	});

	it("is null for error counts", () => {
		expect(brightnessTemperature(infrared(4095), 0, 0)).toBeNull();
	});

	it("is only for infrared bands", () => {
		expect(() => brightnessTemperature(segment, 0, 0)).toThrow("isn't infrared");
	});

	it("puts band 13's 2 km grid over the same ground as band 2's", () => {
		const coarse = lineColumn(infrared(0), -43.53, 172.64);
		const fine = lineColumn(segment, -43.53, 172.64);
		expect(coarse.line * 2).toBeCloseTo(fine.line, -0.5);
		expect((coarse.column + 3849) * 2).toBeCloseTo(fine.column + SEGMENT_FIRST_COLUMN - 1, -0.5);
	});
});

describe("projection", () => {
	it("puts Auckland where Himawari-9's 1 km grid has it", () => {
		const { line, column } = lineColumn(segment, -36.85, 174.76);
		expect(line).toBeCloseTo(9067, -0.5);
		// The test segment's columns start at 7700.
		expect(column + SEGMENT_FIRST_COLUMN - 1).toBeCloseTo(8195, -0.5);
	});

	it("goes back to the same latitude and longitude", () => {
		const { line, column } = lineColumn(segment, -43.53, 172.64);
		const point = latLong(segment, line, column)!;
		expect(point.lat).toBeCloseTo(-43.53, 4);
		expect(point.long).toBeCloseTo(172.64, 4);
	});

	it("is null off the Earth's edge", () => {
		expect(latLong(segment, 1, 1)).toBeNull();
	});

	it("interpolates when a line was scanned", () => {
		expect(observedAt(segment, SEGMENT_FIRST_LINE + SEGMENT_LINES / 2)).toBe(SCANNED_AT + 30000);
		expect(observedAt(segment, 1)).toBe(SCANNED_AT);
	});
});

describe("pixelsInBox", () => {
	it("finds the pixels whose centres are in a 0.05° box", () => {
		const pixels = pixelsInBox(segment, -43.525, 172.575, 0.025);
		// About 1.6 × 1.3 km pixels this far south and east.
		expect(pixels.length).toBeGreaterThanOrEqual(8);
		expect(pixels.length).toBeLessThanOrEqual(30);
		for (const pixel of pixels) {
			const row = Math.floor(pixel / segment.columns);
			const point = latLong(segment, segment.firstLine + row, (pixel % segment.columns) + 1)!;
			expect(Math.abs(point.lat + 43.525)).toBeLessThan(0.025);
			expect(Math.abs(point.long - 172.575)).toBeLessThan(0.025);
		}
	});

	it("finds none off the segment", () => {
		expect(pixelsInBox(segment, -36.85, 174.76, 0.025)).toEqual([]);
	});
});
