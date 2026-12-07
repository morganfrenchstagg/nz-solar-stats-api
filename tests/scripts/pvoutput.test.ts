import { afterEach, describe, expect, it, vi } from "vitest";
import {
	averageWatts,
	parseOutputs,
	parseSearch,
	parseStatus,
	parseSystem,
	PvOutput,
	PvOutputError,
	spreadOrder,
	statusIntervals,
} from "../../scripts/pvoutput.ts";

// Examples from https://pvoutput.org/help/api_specification.html
describe("parseSearch", () => {
	it("reads each system", () => {
		const body = [
			"Albany Creek Enphase,9990,4035,N,181,Today,78641,Longi 370,Enphase IQ7+,NaN,-27.345529,152.968403",
			"Albion Enphase,6660,4010,EW,164,Today,79034,Longi 370,Enphase IQ7+,12,-27.428026,153.045205",
		].join("\n");

		expect(parseSearch(body)).toEqual([
			{
				systemId: "78641",
				name: "Albany Creek Enphase",
				sizeW: 9990,
				orientation: "N",
				outputs: 181,
				lastOutput: "Today",
				distanceKm: null,
				lat: -27.345529,
				long: 152.968403,
			},
			{
				systemId: "79034",
				name: "Albion Enphase",
				sizeW: 6660,
				orientation: "EW",
				outputs: 164,
				lastOutput: "Today",
				distanceKm: 12,
				lat: -27.428026,
				long: 153.045205,
			},
		]);
	});

	it("copes with commas in names", () => {
		const [system] = parseSearch("Smith, Riccarton,5200,8041,NW,90,2 days ago,123456,REC,Fronius,4,-43.53,172.59");
		expect(system).toMatchObject({
			name: "Smith, Riccarton",
			sizeW: 5200,
			orientation: "NW",
			systemId: "123456",
			distanceKm: 4,
		});
	});
});

describe("parseSystem", () => {
	it("reads the system's size, inverter and orientation", () => {
		expect(
			parseSystem(
				"PVOutput Demo,3200,2162,10,320,Enertech,1,5000,Fronius,N,20.0,No,20120228,-33.868135,151.133423,5;;0",
			),
		).toEqual({
			name: "PVOutput Demo",
			sizeW: 3200,
			inverterW: 5000,
			inverter: "Fronius",
			orientation: "N",
			tiltDegrees: 20,
			shade: "No",
			lat: -33.868135,
			long: 151.133423,
			statusIntervalMin: 5,
		});
	});

	it("treats NaN as unknown", () => {
		const system = parseSystem("Shed,4000,8041,10,400,REC,1,NaN,Fronius,NE,NaN,Low,,-43.5,172.6,5");
		expect(system).toMatchObject({ inverterW: null, tiltDegrees: null, orientation: "NE" });
	});
});

describe("parseOutputs", () => {
	it("reads each day's generation", () => {
		expect(
			parseOutputs(
				"20210218,479,0.213,0,0,1500,11:10,Showers,NaN,NaN,NaN,NaN,NaN,NaN;20210217,NaN,NaN,0,0,0,,,NaN,NaN;",
			),
		).toEqual([
			{ date: "2021-02-18", generatedWh: 479 },
			{ date: "2021-02-17", generatedWh: null },
		]);
	});
});

describe("parseStatus", () => {
	it("reads each status, with NaN as unknown", () => {
		expect(
			parseStatus(
				"20200228,10:30,239,0.054,710,708,0.159,70,130,NaN,NaN;20200228,10:35,NaN,NaN,0,NaN,NaN,NaN,NaN,NaN,NaN;",
			),
		).toEqual([
			{ date: "2020-02-28", time: "10:30", energyWh: 239, powerW: 710, averageW: 708 },
			{ date: "2020-02-28", time: "10:35", energyWh: null, powerW: 0, averageW: null },
		]);
	});
});

describe("statusIntervals", () => {
	const status = (date: string, time: string, averageW: number | null, powerW: number | null = null) => ({
		date,
		time,
		energyWh: null,
		powerW,
		averageW,
	});

	it("reads NZ clocks with daylight saving, and fixed ones without", () => {
		// 10:00 NZDT is 21:00 UTC the day before; 10:00 NZST is 22:00.
		const summer = [status("2026-01-15", "10:00", 500)];
		expect(statusIntervals(summer, "NZ")[0].end).toBe(Date.parse("2026-01-14T21:00:00Z"));
		expect(statusIntervals(summer, "NZST")[0].end).toBe(Date.parse("2026-01-14T22:00:00Z"));
		const winter = [status("2026-07-15", "10:00", 500)];
		expect(statusIntervals(winter, "NZ")[0].end).toBe(Date.parse("2026-07-14T22:00:00Z"));
		expect(statusIntervals(winter, "NZDT")[0].end).toBe(Date.parse("2026-07-14T21:00:00Z"));
	});

	it("starts each interval at the status before, or the interval earlier after a gap", () => {
		const intervals = statusIntervals(
			[
				status("2026-07-15", "10:00", 100),
				status("2026-07-15", "10:05", null, 200),
				status("2026-07-15", "10:30", 300),
				status("2026-07-15", "10:40", null),
			],
			"NZST",
		);
		const at = (time: string) => Date.parse(`2026-07-14T${time}:00Z`);
		expect(intervals).toEqual([
			{ start: at("21:55"), end: at("22:00"), watts: 100 },
			{ start: at("22:00"), end: at("22:05"), watts: 200 },
			{ start: at("22:25"), end: at("22:30"), watts: 300 },
		]);
	});
});

describe("averageWatts", () => {
	const minutes = (m: number) => m * 60_000;
	const intervals = [
		{ start: minutes(0), end: minutes(5), watts: 100 },
		{ start: minutes(5), end: minutes(10), watts: 300 },
		{ start: minutes(20), end: minutes(25), watts: 500 },
	];

	it("averages over the window, weighted by overlap", () => {
		expect(averageWatts(intervals, minutes(0), minutes(10))).toBe(200);
		expect(averageWatts(intervals, minutes(2.5), minutes(10))).toBeCloseTo((100 * 2.5 + 300 * 5) / 7.5);
	});

	it("is null when too little of the window is covered", () => {
		expect(averageWatts(intervals, minutes(5), minutes(15))).toBeNull();
		expect(averageWatts(intervals, minutes(5), minutes(15), 0.5)).toBe(300);
		expect(averageWatts(intervals, minutes(30), minutes(40))).toBeNull();
	});
});

describe("spreadOrder", () => {
	it("visits every index once", () => {
		expect([...spreadOrder(183)].sort((a, b) => a - b)).toEqual(Array.from({ length: 183 }, (_, i) => i));
	});

	it("spreads the first few across the range", () => {
		expect(spreadOrder(8)).toEqual([0, 4, 2, 6, 1, 5, 3, 7]);
		expect(spreadOrder(6)).toEqual([0, 4, 2, 1, 5, 3]);
	});
});

describe("PvOutput", () => {
	afterEach(() => vi.restoreAllMocks());

	it("asks for other systems with sid1 but its own without", async () => {
		const fetch = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async () => new Response("20261001,1000,0.2,0,0,500,12:00,Fine;"));
		const client = new PvOutput("key", "111");

		await client.outputs("111", "2026-10-01", "2026-10-01");
		await client.outputs("222", "2026-10-01", "2026-10-01");

		const urls = fetch.mock.calls.map(([input]) => new URL(String(input)));
		expect(urls[0].searchParams.has("sid1")).toBe(false);
		expect(urls[1].searchParams.get("sid1")).toBe("222");
		expect(fetch.mock.calls[0][1]?.headers).toMatchObject({ "X-Pvoutput-Apikey": "key", "X-Pvoutput-SystemId": "111" });
	});

	it("splits long ranges into 50-day requests", async () => {
		const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(""));
		await new PvOutput("key", "111").outputs("111", "2026-08-01", "2026-10-25");

		const ranges = fetch.mock.calls.map(([input]) => {
			const params = new URL(String(input)).searchParams;
			return [params.get("df"), params.get("dt")];
		});
		expect(ranges).toEqual([
			["20260801", "20260919"],
			["20260920", "20261025"],
		]);
	});

	it("reads a day's statuses, or null on a day with none", async () => {
		const fetch = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(new Response("20261120,05:30,0,0,12,10,0.001,NaN,NaN,NaN,NaN"))
			.mockResolvedValueOnce(new Response("Bad request 400: No status found", { status: 400 }));
		const client = new PvOutput("key", "111");

		expect(await client.status("222", "2026-11-20")).toContain("05:30");
		expect(await client.status("222", "2026-11-21")).toBeNull();
		const params = new URL(String(fetch.mock.calls[0][0])).searchParams;
		expect(Object.fromEntries(params)).toEqual({ sid1: "222", d: "20261120", h: "1", limit: "288", asc: "1" });
	});

	it("recognises a refusal for want of Donation mode", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("Forbidden 403: Donation Mode", { status: 403 }));
		const error = await new PvOutput("key", "111").system("222").catch((e) => e);

		expect(error).toBeInstanceOf(PvOutputError);
		expect(error.needsDonationMode).toBe(true);
	});
});
