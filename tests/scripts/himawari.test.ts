import { describe, expect, it } from "vitest";
import {
	brightnessTemperature,
	cachedAlbedo,
	decodeIrScan,
	decodeScan,
	encodeIrScan,
	encodeScan,
	scanFile,
	trackerFacing,
} from "../../scripts/himawari.ts";
import { parseSegment } from "../../src/himawari/hsd";
import { buildSegment, countFor, countForKelvin } from "../himawari/segment";

const SCANNED_AT = Date.parse("2026-12-02T00:08:00Z");
const segment = parseSegment(buildSegment(countFor(0.3), SCANNED_AT));

describe("the scan cache", () => {
	it("keeps a scan's calibration, line times and counts at the kept pixels", () => {
		const scan = decodeScan(encodeScan(segment, [0, 1, 5000]));
		expect(scan.observed).toEqual(segment.observed);
		expect(scan.counts).toHaveLength(3);
		expect(cachedAlbedo(scan, 2)).toBeCloseTo(0.3, 3);
	});

	it("files scans by when they start", () => {
		expect(scanFile(Date.parse("2026-12-01T03:20:00Z"))).toBe("scans/20261201/0320.bin");
	});
});

describe("the infrared scan cache", () => {
	const infrared = (count: number) => parseSegment(buildSegment(count, SCANNED_AT, { infrared: true }));

	it("keeps an infrared band's calibration and reads brightness temperatures", () => {
		for (const kelvin of [220, 260, 300]) {
			const scan = decodeIrScan(encodeIrScan(infrared(countForKelvin(kelvin)), [0, 7, 4000]));
			expect(scan.observed).toHaveLength(2);
			expect(brightnessTemperature(scan, 2)).toBeCloseTo(kelvin, 1);
		}
	});

	it("reads flagged pixels as no temperature", () => {
		expect(brightnessTemperature(decodeIrScan(encodeIrScan(infrared(4095), [0])), 0)).toBeNaN();
	});
});

describe("trackerFacing", () => {
	const sun = (elevationDeg: number, azimuthDeg: number) => ({ elevationDeg, azimuthDeg, extraterrestrialWm2: 1361 });

	it("faces the sun across the sky", () => {
		expect(trackerFacing(sun(45, 90))).toEqual({ tiltDeg: expect.closeTo(45, 5), azimuthDeg: 90 });
		expect(trackerFacing(sun(45, 270))).toEqual({ tiltDeg: expect.closeTo(45, 5), azimuthDeg: 270 });
		expect(trackerFacing(sun(70, 0)).tiltDeg).toBeCloseTo(0, 5);
	});

	it("turns back from a low sun so its rows don't shade each other", () => {
		// It would face 80° east; rows at 35% ground cover would shade.
		expect(trackerFacing(sun(10, 90)).tiltDeg).toBeCloseTo(19.7, 1);
	});
});
