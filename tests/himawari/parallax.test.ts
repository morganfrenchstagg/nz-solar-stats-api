import { describe, expect, it } from "vitest";
import { parseSegment } from "../../src/himawari/hsd";
import {
	CLOUD_HEIGHT_KM,
	cloudShift,
	cloudTopKm,
	MAX_CLOUD_TOP_KM,
	SUB_LONGITUDE_DEG,
	scatteringAngle,
	viewGeometry,
} from "../../src/himawari/parallax";
import { buildSegment, countFor } from "./segment";

const segment = parseSegment(buildSegment(countFor(0.3), Date.parse("2026-12-02T00:08:00Z")));
const CHRISTCHURCH = { lat: -43.53, long: 172.63 };

describe("viewGeometry", () => {
	it("has the satellite seeing New Zealand steeply from the north-west", () => {
		const { zenithDeg, towards } = viewGeometry(CHRISTCHURCH.lat, CHRISTCHURCH.long, 140.7);
		expect(zenithDeg).toBeGreaterThan(55);
		expect(zenithDeg).toBeLessThan(62);
		expect(towards[0]).toBeLessThan(0);
		expect(towards[1]).toBeGreaterThan(0);
	});
});

describe("cloudTopKm", () => {
	const january = Date.parse("2027-01-15T00:00:00Z");
	const july = Date.parse("2026-07-15T00:00:00Z");

	it("puts a cloud's top higher the colder it is than the month's air", () => {
		// 19 °C in January.
		expect(cloudTopKm(292.15 - 13, january)).toBeCloseTo(2, 5);
		expect(cloudTopKm(292.15 - 26, january)).toBeCloseTo(4, 5);
		// July's air is 8 °C colder, so the same cloud is lower.
		expect(cloudTopKm(292.15 - 26, july)).toBeCloseTo(4 - 8.1 / 6.5, 5);
	});

	it("keeps tops between the ground and MAX_CLOUD_TOP_KM", () => {
		expect(cloudTopKm(300, january)).toBe(0);
		expect(cloudTopKm(210, january)).toBe(MAX_CLOUD_TOP_KM);
	});
});

describe("cloudShift", () => {
	// 1am and 7:30am in Christchurch.
	const night = Date.parse("2026-11-30T12:00:00Z");
	const morning = Date.parse("2026-11-30T18:30:00Z");

	it("leaves the box where it is for cloud at the ground", () => {
		expect(cloudShift(segment, CHRISTCHURCH.lat, CHRISTCHURCH.long, morning, 0)).toEqual([0, 0]);
	});

	it("moves it away from the satellite, south and east", () => {
		const [lines, columns] = cloudShift(segment, CHRISTCHURCH.lat, CHRISTCHURCH.long, night, 4);
		expect(lines).toBeGreaterThan(0);
		expect(columns).toBeGreaterThan(0);
	});

	it("moves it towards the sun too, where the cloud shading the ground is", () => {
		const [, nightColumns] = cloudShift(segment, CHRISTCHURCH.lat, CHRISTCHURCH.long, night, 4);
		const [, morningColumns] = cloudShift(segment, CHRISTCHURCH.lat, CHRISTCHURCH.long, morning, 4);
		expect(morningColumns).toBeGreaterThan(nightColumns + 3);
	});

	it("takes clouds as 1.5 km up unless told otherwise", () => {
		expect(CLOUD_HEIGHT_KM).toBe(1.5);
		expect(cloudShift(segment, CHRISTCHURCH.lat, CHRISTCHURCH.long, night)).toEqual(
			cloudShift(segment, CHRISTCHURCH.lat, CHRISTCHURCH.long, night, 1.5),
		);
	});
});

describe("scatteringAngle", () => {
	const view = viewGeometry(CHRISTCHURCH.lat, CHRISTCHURCH.long, SUB_LONGITUDE_DEG);
	const angle = (time: string) => scatteringAngle(view, Date.parse(time), CHRISTCHURCH.lat, CHRISTCHURCH.long);

	it("is small on summer mornings, with the sun low in the east and Himawari in the west-north-west", () => {
		expect(angle("2026-11-30T18:30:00Z")).toBeLessThan(60);
	});

	it("is larger on summer evenings, with the sun in the west-south-west", () => {
		expect(angle("2026-12-01T07:30:00Z")).toBeGreaterThan(90);
	});

	it("is largest with the sun towards the satellite: at noon, and on winter evenings", () => {
		expect(angle("2026-12-01T00:20:00Z")).toBeGreaterThan(130);
		expect(angle("2026-06-15T04:30:00Z")).toBeGreaterThan(145);
	});
});
