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
import { buildSegment, countFor } from "../himawari/segment";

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
	// Band 13's calibration on 15 January 2026.
	const B13 = {
		wavelength: 10.4074,
		gain: -0.0037525074318633814,
		constant: 15.197657722429469,
		c0: -0.118260812197365,
		c1: 1.00101143081895,
		c2: -1.80800453227613e-6,
	};
	const [c, h, k] = [299792458, 6.62606957e-34, 1.3806488e-23];
	// The count band 13 reads at a brightness temperature: the band's
	// correction undone, then Planck's law at its central wavelength.
	const countAt = (kelvin: number) => {
		const effective = (-B13.c1 + Math.sqrt(B13.c1 ** 2 - 4 * B13.c2 * (B13.c0 - kelvin))) / (2 * B13.c2);
		const metres = B13.wavelength * 1e-6;
		const radiance = (2 * h * c * c) / (metres ** 5 * (Math.exp((h * c) / (metres * k * effective)) - 1)) / 1e6;
		return Math.round((radiance - B13.constant) / B13.gain);
	};
	const infrared = (count: number) => {
		const bytes = buildSegment(count, SCANNED_AT);
		const view = new DataView(bytes.buffer);
		let block = 0;
		while (view.getUint8(block) !== 5) block += view.getUint16(block + 1, true);
		view.setUint16(block + 3, 13, true);
		view.setUint16(block + 13, 12, true);
		const set = (offset: number, value: number) => view.setFloat64(block + offset, value, true);
		[
			[5, B13.wavelength],
			[19, B13.gain],
			[27, B13.constant],
			[35, B13.c0],
			[43, B13.c1],
			[51, B13.c2],
			[83, c],
			[91, h],
			[99, k],
		].forEach(([o, v]) => set(o, v));
		return parseSegment(bytes);
	};

	it("keeps an infrared band's calibration and reads brightness temperatures", () => {
		for (const kelvin of [220, 260, 300]) {
			const scan = decodeIrScan(encodeIrScan(infrared(countAt(kelvin)), [0, 7, 4000]));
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
