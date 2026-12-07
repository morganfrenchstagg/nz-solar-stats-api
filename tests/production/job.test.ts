import { createExecutionContext, createScheduledController, env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../../src/index";
import gxpLocations from "../../src/gxpLocations.json";
import type { HimawariReadingsSource } from "../../src/himawari/readings";
import { FORECAST_MODELS, SKY_FACTORS } from "../../src/production/blend";
import { estimateDay, estimateKey, NoCapacityError, runProductionJob } from "../../src/production/job";
import { CRONS } from "../../src/schedule";
import { WeatherFetchError, WeatherUnavailableError } from "../../src/production/weather";
import { nzDate } from "../../src/nzTime";
import { overcastReadings } from "../himawari/overcastReadings";

const ISLINGTON_LAT = -43.5;
// 2pm on Monday 26 October in NZ.
const NOW = Date.parse("2026-10-26T01:00:00Z");
const MINUTE = 60 * 1000;

const FORECAST = "api.open-meteo.com";
const SATELLITE = "satellite-api.open-meteo.com";

// Every step of an NZ day (in daylight saving, like every date tested here).
function dayTimes(date: string, stepSeconds: number): number[] {
	const midnight = Date.parse(`${date}T00:00:00+13:00`) / 1000;
	return Array.from({ length: 86400 / stepSeconds }, (_, i) => midnight + i * stepSeconds);
}

// Islington's points: its substation and where Christchurch's people are around it.
const nearIslington = (lat: string, long: string) =>
	Math.abs(Number(lat) - ISLINGTON_LAT) < 0.15 && Math.abs(Number(long) - 172.5) < 0.15;

// The forecast gives Islington 1000 W/m² at 25 °C all day, all of it diffuse
// so every roof gets the same whatever the sun's position, and everywhere
// else none. Like Open-Meteo, it only has about three months back (to `from`)
// to two weeks ahead; `nulls` mimics it sending a day with every value
// missing. The satellite reads `satellite` W/m² at Islington (or `satelliteAt`
// each pixel), with readings arriving half an hour after they're taken, and
// none taken after `satelliteUntil` (as when Open-Meteo falls behind); like
// the archive, it serves UTC days, and none after today's in UTC.
function mockOpenMeteo({
	// When the forecast models' runs became available, every six hours (null
	// for Open-Meteo not saying): by default, one before any forecast here.
	modelRunsAt = [0] as number[] | null,
	nulls = false,
	status = 200,
	satellite = 1000,
	satelliteAt = (lat: string, long: string) => (nearIslington(lat, long) ? satellite : 0),
	satelliteStatus = 200,
	satelliteUntil = Infinity,
	from = "2026-07-24",
} = {}) {
	return vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
		const url = new URL(String(input instanceof Request ? input.url : input));
		const date = url.searchParams.get("start_date")!;
		const lats = url.searchParams.get("latitude")?.split(",") ?? [];
		const longs = url.searchParams.get("longitude")?.split(",") ?? [];

		if (url.hostname === SATELLITE) {
			if (satelliteStatus !== 200) return new Response("Server error", { status: satelliteStatus });
			const end = url.searchParams.get("end_date")!;
			const today = new Date().toISOString().slice(0, 10);
			if (end > today) {
				return Response.json(
					{ error: true, reason: `Parameter 'end_date' is out of allowed range from 1983-01-01 to ${today}` },
					{ status: 400 },
				);
			}
			const start = Date.parse(`${date}T00:00:00Z`) / 1000;
			const days = (Date.parse(`${end}T00:00:00Z`) / 1000 - start) / 86400 + 1;
			const times = Array.from({ length: days * 144 }, (_, i) => start + i * 600);
			const arrived = (time: number) => time * 1000 <= Math.min(Date.now() - 30 * MINUTE, satelliteUntil);
			return Response.json(
				lats.map((lat, i) => ({
					hourly: sky(
						times,
						times.map((t) => (!arrived(t) ? null : satelliteAt(lat, longs[i]))),
					),
				})),
			);
		}
		if (url.hostname !== FORECAST) return new Response("Not found", { status: 404 });
		if (url.pathname.startsWith("/data/")) {
			const latest = modelRunsAt && Math.max(...modelRunsAt.filter((time) => time <= Date.now()));
			return latest === null
				? new Response("Not found", { status: 404 })
				: Response.json({ last_run_availability_time: latest / 1000, update_interval_seconds: 6 * 3600 });
		}
		if (status !== 200) return Response.json({ error: true, reason: "Too many requests" }, { status });
		if (date < from || date > "2026-11-09") {
			return Response.json(
				{ error: true, reason: `Parameter 'start_date' is out of allowed range from ${from} to 2026-11-09` },
				{ status: 400 },
			);
		}

		const times = dayTimes(date, 900);
		return Response.json(
			lats.map((lat, i) => {
				const sunny = nearIslington(lat, longs[i]);
				return {
					minutely_15: byModel(
						{
							...sky(
								times,
								times.map(() => (nulls ? null : sunny ? 1000 : 0)),
							),
							temperature_2m: times.map(() => (nulls ? null : sunny ? 25 : 12)),
						},
						url,
					),
				};
			}),
		);
	});
}

// Overcast light: all diffuse, none direct.
function sky(time: number[], irradiance: (number | null)[]) {
	return {
		time,
		shortwave_radiation_instant: irradiance,
		direct_normal_irradiance_instant: irradiance.map((value) => (value === null ? null : 0)),
		diffuse_radiation_instant: irradiance,
	};
}

// Open-Meteo suffixes each variable with its model when asked for several.
function byModel(series: Record<string, unknown>, url: URL) {
	const models = url.searchParams.get("models")?.split(",");
	if (!models) return series;
	const { time, ...values } = series;
	return {
		time,
		...Object.fromEntries(
			models.flatMap((model) => Object.entries(values).map(([key, value]) => [`${key}_${model}`, value])),
		),
	};
}

// Calls to an Open-Meteo API, leaving out asking when the models last ran.
function callsTo(fetch: ReturnType<typeof mockOpenMeteo>, hostname: string) {
	return fetch.mock.calls.filter(([input]) => {
		const url = new URL(String(input));
		return url.hostname === hostname && !url.pathname.startsWith("/data/");
	});
}

// Satellite requests for every pixel, and those for one, checking for newer readings.
const pixelCount = (input: unknown) => new URL(String(input)).searchParams.get("latitude")!.split(",").length;
function satelliteCalls(fetch: ReturnType<typeof mockOpenMeteo>) {
	const calls = callsTo(fetch, SATELLITE);
	return {
		fetches: calls.filter(([input]) => pixelCount(input) > 1).length,
		checks: calls.filter(([input]) => pixelCount(input) === 1).length,
	};
}

// The first request for every pixel's readings.
function pixelFetch(fetch: ReturnType<typeof mockOpenMeteo>): URLSearchParams {
	const [input] = callsTo(fetch, SATELLITE).find(([input]) => pixelCount(input) > 1)!;
	return new URL(String(input)).searchParams;
}

// A day's estimate, made at the mocked time, today's by default, with no
// Himawari readings unless given some.
function estimate(date?: string, himawari: HimawariReadingsSource = async () => null): Promise<any> {
	const now = new Date();
	return estimateDay(env.DB, himawari, date ?? nzDate(now), now);
}

// Himawari readings of today the same as the satellite's from Open-Meteo
// (see mockOpenMeteo), up to the scan starting 40 minutes before NOW.
const sameAsOpenMeteo = (version?: string) =>
	overcastReadings(
		"2026-10-26",
		(gxp, time) => (time > NOW - 30 * MINUTE ? null : gxp === "ISL" ? 1000 : 0),
		version ? { version } : {},
	);

async function stored(date: string) {
	return (await env.DATASET.get(estimateKey(date)))?.json<any>();
}

// The satellite's readings are used as they are in these tests: the correction
// for the sky has its own, and without it the sums here stay simple.
const skyFactors = SKY_FACTORS.map((row) => [...row]);
const restoreSkyFactors = () => SKY_FACTORS.forEach((row, i) => row.splice(0, row.length, ...skyFactors[i]));
// Likewise each forecast model is taken at its own level, so the mocked
// forecast's sunlight comes through as it is.
const forecastLevels = { ...FORECAST_MODELS };

beforeEach(async () => {
	SKY_FACTORS.forEach((row) => row.fill(1));
	for (const model of Object.keys(FORECAST_MODELS) as (keyof typeof FORECAST_MODELS)[]) FORECAST_MODELS[model] = 1;
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(NOW);
	// D1 and R2 state are shared between tests, so start each one from the same data.
	const { objects } = await env.DATASET.list();
	if (objects.length > 0) await env.DATASET.delete(objects.map((object) => object.key));
	await env.DB.batch([
		env.DB.prepare("DELETE FROM gxps"),
		env.DB.prepare("DELETE FROM solar_capacity"),
		env.DB.prepare("DELETE FROM weather_forecasts"),
		env.DB.prepare("DELETE FROM satellite_irradiance"),
		env.DB.prepare(
			`INSERT INTO gxps (site_id, name, type, island, lat, long) VALUES
			('ISL', 'Islington', 'ACSTN', 'south', ${ISLINGTON_LAT}, 172.5),
			('ASB', 'Ashburton', 'ACSTN', 'south', -43.9, 171.8),
			('WAI', 'Waiotahe', 'ACSTN', 'north', -38.0, 177.0)`,
		),
		// WAI's solar is all a dispatched farm, so it has nothing to estimate.
		// Capacity is flat from August to September, so it isn't grown.
		env.DB.prepare(
			`INSERT INTO solar_capacity (nsp, gxp, month_end, icp_count, installed_mw, dispatched_mw) VALUES
			('ISL0661ORONGN', 'ISL', '2026-08-31', 6838, 209.694, 160.12),
			('ISL0661ORONGN', 'ISL', '2026-09-30', 6958, 209.694, 160.12),
			('ISL0331ORONGN', 'ISL', '2026-08-31', 800, 9.213, 0),
			('ISL0331ORONGN', 'ISL', '2026-09-30', 800, 9.213, 0),
			('ASB0661EASHGN', 'ASB', '2026-08-31', 966, 73.055, 48.281),
			('ASB0661EASHGN', 'ASB', '2026-09-30', 966, 73.055, 48.281),
			('WAI0331HEDLGN', 'WAI', '2026-09-30', 1, 5, 5)`,
		),
	]);
});
afterEach(() => {
	restoreSkyFactors();
	Object.assign(FORECAST_MODELS, forecastLevels);
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("estimateDay", () => {
	it("estimates each GXP's output now and through today", async () => {
		mockOpenMeteo();
		const result = await estimate();

		expect(result).toMatchObject({
			date: "2026-10-26",
			capacityMonthEnd: "2026-09-30",
			attribution: `Weather data by Open-Meteo.com (CC BY 4.0); satellite data from JMA's Himawari via NOAA Open Data Dissemination, and JAXA; population from ${gxpLocations.source}`,
			// 58.787 MW of rooftops under 1000 W/m² of overcast at 25 °C
			total: { distributedMw: 83.561, productionMw: 49.414 },
		});
		expect(result.profileTimes).toHaveLength(144);
		expect(result.total.profileMw).toEqual(Array(144).fill(49.414));
		expect(result.gxps.map((gxp: any) => [gxp.gxp, gxp.distributedMw, gxp.productionMw])).toEqual([
			["ISL", 58.787, 49.414],
			["ASB", 24.774, 0],
		]);
		// A panel tilted 20° sees 97.6% of an overcast sky.
		expect(result.gxps[0]).toMatchObject({ irradianceWm2: 975.9, temperatureC: 25 });
	});

	it("asks Open-Meteo for today's NZ forecast of direct and diffuse sunlight at each GXP's population centre", async () => {
		const fetch = mockOpenMeteo();
		await estimate();

		const url = new URL(String(callsTo(fetch, FORECAST)[0][0]));
		expect(Object.fromEntries(url.searchParams)).toMatchObject({
			latitude: [gxpLocations.gxps.ISL.centre[0], gxpLocations.gxps.ASB.centre[0]]
				.map((lat) => lat.toFixed(4))
				.join(","),
			minutely_15:
				"shortwave_radiation_instant,direct_normal_irradiance_instant,diffuse_radiation_instant,temperature_2m",
			models: "best_match,ecmwf_aifs025_single,icon_global",
			start_date: "2026-10-26",
			end_date: "2026-10-26",
			timeformat: "unixtime",
		});
	});

	it("reuses today's forecast until a model has run since, for up to three hours", async () => {
		const fetch = mockOpenMeteo();
		await estimate();
		vi.setSystemTime(NOW + 179 * MINUTE);
		await estimate();
		expect(callsTo(fetch, FORECAST)).toHaveLength(1);

		vi.setSystemTime(NOW + 181 * MINUTE);
		await estimate();
		expect(callsTo(fetch, FORECAST)).toHaveLength(2);
	});

	it("fetches today's forecast again once a model's new run has had time to reach every server", async () => {
		// A run ready 10 minutes after the forecast's first fetched, six hours
		// after the last.
		const fetch = mockOpenMeteo({ modelRunsAt: [NOW + 10 * MINUTE - 6 * 60 * MINUTE, NOW + 10 * MINUTE] });
		await estimate();
		vi.setSystemTime(NOW + 15 * MINUTE);
		await estimate();
		expect(callsTo(fetch, FORECAST)).toHaveLength(1);
		vi.setSystemTime(NOW + 20 * MINUTE);
		await estimate();
		expect(callsTo(fetch, FORECAST)).toHaveLength(2);
		// Not again for the same run, and Open-Meteo's not asked till the next is due.
		const asked = () =>
			fetch.mock.calls.filter(([input]) => new URL(String(input)).pathname.startsWith("/data/")).length;
		const askedBefore = asked();
		vi.setSystemTime(NOW + 40 * MINUTE);
		await estimate();
		expect([callsTo(fetch, FORECAST).length, asked()]).toEqual([2, askedBefore]);
	});

	it("fetches today's forecast every three hours when Open-Meteo can't say when the models ran", async () => {
		const fetch = mockOpenMeteo({ modelRunsAt: null });
		await estimate();
		vi.setSystemTime(NOW + 179 * MINUTE);
		await estimate();
		expect(callsTo(fetch, FORECAST)).toHaveLength(1);
		vi.setSystemTime(NOW + 181 * MINUTE);
		await estimate();
		expect(callsTo(fetch, FORECAST)).toHaveLength(2);
	});

	it("doesn't ask when the models ran for a forecast fetched after its day was over", async () => {
		const fetch = mockOpenMeteo({ modelRunsAt: [0, Date.parse("2026-10-27T01:00:00+13:00")] });
		vi.setSystemTime(Date.parse("2026-10-27T00:30:00+13:00"));
		await estimate("2026-10-26");
		fetch.mockClear();
		vi.setSystemTime(Date.parse("2026-10-27T01:30:00+13:00"));
		await estimate("2026-10-26");
		expect(fetch).not.toHaveBeenCalled();
	});

	it("refreshes the satellite every half hour from 10am to 4pm, and hourly otherwise", async () => {
		const fetch = mockOpenMeteo();
		const satelliteCallsAt = async (clock: string) => {
			vi.setSystemTime(Date.parse(`2026-10-26T${clock}:00+13:00`));
			await estimate();
			return satelliteCalls(fetch).fetches;
		};

		expect(await satelliteCallsAt("09:00")).toBe(1);
		expect(await satelliteCallsAt("09:45")).toBe(1);
		expect(await satelliteCallsAt("10:05")).toBe(2);
		expect(await satelliteCallsAt("10:30")).toBe(2);
		expect(await satelliteCallsAt("10:40")).toBe(3);
		expect(await satelliteCallsAt("15:50")).toBe(4);
		expect(await satelliteCallsAt("16:25")).toBe(4);
		expect(await satelliteCallsAt("16:55")).toBe(5);
	});

	it("only refetches the satellite once Open-Meteo has newer readings, checking every run till then", async () => {
		// Open-Meteo has fallen behind, with nothing after 11:30am.
		const fetch = mockOpenMeteo({ satelliteUntil: Date.parse("2026-10-26T11:30:00+13:00") });
		const observedUntilAt = async (clock: string) => {
			vi.setSystemTime(Date.parse(`2026-10-26T${clock}:00+13:00`));
			return (await estimate()).observedUntil;
		};

		expect(await observedUntilAt("12:00")).toBe("2026-10-25T22:30:00.000Z");
		expect(await observedUntilAt("12:30")).toBe("2026-10-25T22:30:00.000Z");
		expect(await observedUntilAt("12:40")).toBe("2026-10-25T22:30:00.000Z");
		// One check first, as nothing was cached.
		expect(satelliteCalls(fetch)).toEqual({ fetches: 1, checks: 3 });

		// Its readings since arrive all at once, and are fetched at the next run.
		vi.restoreAllMocks();
		const caughtUp = mockOpenMeteo();
		expect(await observedUntilAt("12:50")).toBe("2026-10-25T23:20:00.000Z");
		expect(await observedUntilAt("13:00")).toBe("2026-10-25T23:20:00.000Z");
		expect(satelliteCalls(caughtUp)).toEqual({ fetches: 1, checks: 1 });
	});

	it("checks one pixel rather than fetching every one until the day has any readings", async () => {
		// Himawari is down, with nothing since the day before yesterday.
		const fetch = mockOpenMeteo({ satelliteUntil: Date.parse("2026-10-24T12:00:00+13:00") });
		const observedUntilAt = async (clock: string) => {
			vi.setSystemTime(Date.parse(`2026-10-26T${clock}:00+13:00`));
			return (await estimate()).observedUntil;
		};

		expect(await observedUntilAt("12:00")).toBeNull();
		expect(await observedUntilAt("12:10")).toBeNull();
		expect(await observedUntilAt("12:20")).toBeNull();
		expect(satelliteCalls(fetch)).toEqual({ fetches: 0, checks: 3 });

		vi.restoreAllMocks();
		const back = mockOpenMeteo();
		expect(await observedUntilAt("12:30")).toBe("2026-10-25T23:00:00.000Z");
		expect(satelliteCalls(back)).toEqual({ fetches: 1, checks: 1 });
	});

	it("refreshes a past day's satellite until its readings run past the last sunlight, however late they arrive", async () => {
		// Islington's sun never sets here, and Open-Meteo has nothing after 10pm.
		const fetch = mockOpenMeteo({ satelliteUntil: Date.parse("2026-10-25T22:00:00+13:00") });
		expect((await estimate("2026-10-25")).observedUntil).toBe("2026-10-25T09:00:00.000Z");
		vi.setSystemTime(NOW + 30 * MINUTE);
		await estimate("2026-10-25");
		expect(satelliteCalls(fetch)).toEqual({ fetches: 1, checks: 2 });

		vi.restoreAllMocks();
		const caughtUp = mockOpenMeteo();
		vi.setSystemTime(NOW + 40 * MINUTE);
		expect((await estimate("2026-10-25")).observedUntil).toBe("2026-10-25T10:50:00.000Z");
		// Final now, so never asked for again.
		vi.setSystemTime(NOW + 5 * 60 * MINUTE);
		await estimate("2026-10-25");
		expect(satelliteCalls(caughtUp)).toEqual({ fetches: 1, checks: 1 });
	});

	it("uses satellite readings for what has already happened, fading into the forecast", async () => {
		// The satellite sees half the forecast's sun; its readings to 1:30pm have arrived.
		mockOpenMeteo({ satellite: 500 });
		const result = await estimate();
		const isl = result.gxps[0];
		const at = (clock: string) =>
			isl.profileMw[result.profileTimes.indexOf(new Date(`2026-10-26T${clock}:00+13:00`).toISOString())];

		expect(result.observedUntil).toBe("2026-10-26T00:30:00.000Z");
		expect(at("13:30")).toBe(at("09:00"));
		expect(at("13:30")).toBeLessThan(at("18:00"));
		// Half an hour after the last reading, the satellite's half fading as e^(-¼):
		// 1000 × (1 - 0.5 × 0.779) = 611 W/m² of overcast, of which a panel tilted 20° gets 97.6%.
		expect(isl.irradianceWm2).toBe(595.9);
		expect(at("15:30")).toBeGreaterThan(at("13:30"));
		expect(at("15:30")).toBeLessThan(49.414); // two hours on, still short of the forecast's own
	});

	it("estimates the day from the forecast alone as well, to compare with the satellite's", async () => {
		mockOpenMeteo({ satellite: 500 });
		const result = await estimate();
		const nineAm = result.profileTimes.indexOf(new Date("2026-10-26T09:00:00+13:00").toISOString());

		expect(result.total.forecastProfileMw).toEqual(Array(144).fill(49.414));
		expect(result.gxps.map((gxp: any) => [gxp.gxp, gxp.forecastProfileMw[nineAm]])).toEqual([
			["ISL", 49.414],
			["ASB", 0],
		]);
		expect(result.total.profileMw[nineAm]).toBeLessThan(49.414 / 1.9);
	});

	it("scales the satellite's readings for the sky once the sun is well up", async () => {
		restoreSkyFactors();
		mockOpenMeteo();
		const result = await estimate("2026-10-25");
		const at = (clock: string) =>
			result.total.profileMw[result.profileTimes.indexOf(new Date(`2026-10-25T${clock}:00+13:00`).toISOString())];

		// 1000 W/m² is as clear as the table goes: up 3% with the sun 40° high, down 4% at its highest, 58°.
		expect(at("07:30")).toBe(49.414);
		expect(at("10:10")).toBeGreaterThan(49.414 * 1.015);
		expect(at("13:30")).toBeLessThan(49.414 * 0.97);
		expect(at("19:00")).toBe(49.414);
	});

	it("uses the satellite's readings on an NZ morning, while it's still yesterday in UTC", async () => {
		// 10:30am in NZ, 9:30pm the day before in UTC.
		vi.setSystemTime(Date.parse("2026-10-25T21:30:00Z"));
		const fetch = mockOpenMeteo({ satellite: 500 });
		const result = await estimate();

		const url = new URL(String(callsTo(fetch, SATELLITE)[0][0]));
		expect(Object.fromEntries(url.searchParams)).toMatchObject({ start_date: "2026-10-25", end_date: "2026-10-25" });
		expect(url.searchParams.has("timezone")).toBe(false);
		expect(result).toMatchObject({ date: "2026-10-26", observedUntil: "2026-10-25T21:00:00.000Z" });
		expect(result.profileTimes[0]).toBe("2026-10-25T11:00:00.000Z");
	});

	it("asks Open-Meteo for each GXP's five most-populated pixels when it's 5 MW or more", async () => {
		const fetch = mockOpenMeteo();
		await estimate();

		const latitudes = pixelFetch(fetch).get("latitude")!.split(",");
		expect(latitudes).toEqual(
			[...gxpLocations.gxps.ISL.pixels.slice(0, 5), ...gxpLocations.gxps.ASB.pixels.slice(0, 5)].map(([lat]) =>
				lat.toFixed(4),
			),
		);
	});

	it("asks once for a pixel neighbouring GXPs share, and gives its readings to both", async () => {
		// Bromley's and Kaiapoi's people both live in the pixel at (-43.475, 172.625).
		await env.DB.batch([
			env.DB.prepare(
				`INSERT INTO gxps (site_id, name, type, island, lat, long) VALUES
				('BRY', 'Bromley', 'ACSTN', 'south', -43.53, 172.67),
				('KAI', 'Kaiapoi', 'ACSTN', 'south', -43.41, 172.64)`,
			),
			env.DB.prepare(
				`INSERT INTO solar_capacity (nsp, gxp, month_end, icp_count, installed_mw, dispatched_mw) VALUES
				('BRY0661ORONGN', 'BRY', '2026-09-30', 1000, 10, 0),
				('KAI0111ORONGN', 'KAI', '2026-09-30', 1000, 10, 0)`,
			),
		]);
		// Only the shared pixel sees any sun.
		const fetch = mockOpenMeteo({ satelliteAt: (lat, long) => (`${lat},${long}` === "-43.4750,172.6250" ? 1000 : 0) });
		const result = await estimate();

		const params = pixelFetch(fetch);
		const longs = params.get("longitude")!.split(",");
		const asked = params
			.get("latitude")!
			.split(",")
			.map((lat, i) => `${lat},${longs[i]}`);
		const locations: Record<string, { pixels: number[][] }> = gxpLocations.gxps;
		const wanted = ["ISL", "ASB", "BRY", "KAI"].flatMap((gxp) =>
			locations[gxp].pixels.slice(0, 5).map(([lat, long]) => `${lat.toFixed(4)},${long.toFixed(4)}`),
		);
		expect(satelliteCalls(fetch).fetches).toBe(1);
		expect(asked).toHaveLength(19);
		expect(new Set(asked)).toEqual(new Set(wanted));

		const nineAm = result.profileTimes.indexOf("2026-10-25T20:00:00.000Z");
		const outputs = Object.fromEntries(result.gxps.map((gxp: any) => [gxp.gxp, gxp.profileMw[nineAm]]));
		expect(outputs).toMatchObject({ ISL: 0, ASB: 0 });
		expect(outputs.BRY).toBeGreaterThan(0);
		expect(outputs.KAI).toBeGreaterThan(0);
	});

	it("takes the satellite's readings from Himawari's scans when it has them, rather than from Open-Meteo", async () => {
		const fetch = mockOpenMeteo();
		const fromOpenMeteo = await estimate();
		await env.DB.prepare("DELETE FROM satellite_irradiance").run();
		fetch.mockClear();

		// The same readings, worked out from the scans up to the one starting
		// 40 minutes ago, as Open-Meteo's arrive 30 minutes after they're taken.
		const fromScans = await estimate(undefined, sameAsOpenMeteo());
		expect(callsTo(fetch, SATELLITE)).toHaveLength(0);
		expect(fromScans.observedUntil).toBe(fromOpenMeteo.observedUntil);
		expect(fromScans.gxps.map((gxp: any) => gxp.productionMw)).toEqual(
			fromOpenMeteo.gxps.map((gxp: any) => gxp.productionMw),
		);
		const stored = await env.DB.prepare(
			"SELECT data FROM satellite_irradiance WHERE nz_date = '2026-10-26'",
		).first<string>("data");
		expect(JSON.parse(stored!).times).toHaveLength(144);
	});

	it("keeps the satellite's day from Himawari's readings until they change", async () => {
		mockOpenMeteo();
		const fetchedAt = async () => {
			const stored = await env.DB.prepare(
				"SELECT data FROM satellite_irradiance WHERE nz_date = '2026-10-26'",
			).first<string>("data");
			return JSON.parse(stored!).fetchedAt;
		};
		await estimate(undefined, sameAsOpenMeteo("1 81"));
		const first = await fetchedAt();

		vi.setSystemTime(NOW + 10 * MINUTE);
		await estimate(undefined, sameAsOpenMeteo("1 81"));
		expect(await fetchedAt()).toBe(first);
		await estimate(undefined, sameAsOpenMeteo("1 82"));
		expect(await fetchedAt()).not.toBe(first);
	});

	it("falls back to the forecast when the satellite fails", async () => {
		mockOpenMeteo({ satellite: 500, satelliteStatus: 500 });
		const result = await estimate();

		expect(result).toMatchObject({ observedUntil: null, total: { productionMw: 49.414 } });
	});

	it("estimates the whole of yesterday, with no live values", async () => {
		const fetch = mockOpenMeteo();
		const result = await estimate("2026-10-25");

		expect(new URL(String(callsTo(fetch, FORECAST)[0][0])).searchParams.get("start_date")).toBe("2026-10-25");
		expect(result).toMatchObject({
			date: "2026-10-25",
			total: { distributedMw: 83.561, productionMw: null },
		});
		expect(result.total.profileMw).toEqual(Array(144).fill(49.414));
		expect(result.gxps[0]).toMatchObject({
			gxp: "ISL",
			productionMw: null,
			irradianceWm2: null,
			temperatureC: null,
		});
	});

	it("keeps a past day's weather once the day is over, all from the satellite", async () => {
		const fetch = mockOpenMeteo();
		await estimate("2026-10-20");
		vi.setSystemTime(NOW + 5 * 60 * MINUTE);
		const result = await estimate("2026-10-20");

		expect([callsTo(fetch, FORECAST).length, satelliteCalls(fetch).fetches]).toEqual([1, 1]);
		expect(result).toMatchObject({
			date: "2026-10-20",
			observedUntil: "2026-10-20T10:50:00.000Z",
			total: { productionMw: null },
		});
	});

	it("refetches a past day's weather once a GXP's points have moved", async () => {
		const fetch = mockOpenMeteo();
		await estimate("2026-10-20");
		// As if gxpLocations.json had been rebuilt with Islington somewhere else.
		await env.DB.batch([
			env.DB.prepare("UPDATE weather_forecasts SET forecast = json_set(forecast, '$.points.ISL', '-43.5000,172.5000')"),
			env.DB.prepare("UPDATE satellite_irradiance SET data = json_set(data, '$.pixels.ISL', '-43.5000,172.5000,1')"),
		]);
		await estimate("2026-10-20");
		expect([callsTo(fetch, FORECAST).length, satelliteCalls(fetch).fetches]).toEqual([2, 2]);

		// Taken in the right places again, it's kept for good.
		await estimate("2026-10-20");
		expect([callsTo(fetch, FORECAST).length, satelliteCalls(fetch).fetches]).toEqual([2, 2]);
	});

	it("refetches weather cached before it recorded where it was taken", async () => {
		const fetch = mockOpenMeteo();
		await estimate("2026-10-20");
		await env.DB.batch([
			env.DB.prepare("UPDATE weather_forecasts SET forecast = json_remove(forecast, '$.points')"),
			env.DB.prepare("UPDATE satellite_irradiance SET data = json_remove(data, '$.pixels')"),
		]);
		await estimate("2026-10-20");
		expect([callsTo(fetch, FORECAST).length, satelliteCalls(fetch).fetches]).toEqual([2, 2]);
	});

	it("keeps a day's forecast from a GXP's old points once Open-Meteo no longer has the day", async () => {
		mockOpenMeteo();
		const before = await estimate("2026-10-20");
		await env.DB.prepare(
			"UPDATE weather_forecasts SET forecast = json_set(forecast, '$.points.ISL', '-43.5000,172.5000')",
		).run();

		vi.restoreAllMocks();
		const fetch = mockOpenMeteo({ from: "2026-10-21" });
		const result = await estimate("2026-10-20");

		expect(callsTo(fetch, FORECAST)).toHaveLength(1);
		expect(result.total.profileMw).toEqual(before.total.profileMw);
	});

	it("uses satellite readings from a GXP's old pixels when a refetch fails, if they cover every GXP", async () => {
		mockOpenMeteo({ satellite: 500 });
		await estimate();
		await env.DB.prepare(
			"UPDATE satellite_irradiance SET data = json_set(data, '$.pixels.ISL', '-43.5000,172.5000,1')",
		).run();
		vi.restoreAllMocks();
		mockOpenMeteo({ satelliteStatus: 500 });
		expect((await estimate()).observedUntil).toBe("2026-10-26T00:30:00.000Z");

		// Without Islington's readings there's nothing to fall back to but the forecast.
		await env.DB.prepare("UPDATE satellite_irradiance SET data = json_remove(data, '$.locations.ISL')").run();
		const result = await estimate();
		expect(result).toMatchObject({ observedUntil: null, total: { productionMw: 49.414 } });
	});

	it("fetches a day cached in an older format again, and never falls back to it", async () => {
		const fetch = mockOpenMeteo();
		await estimate("2026-10-20");
		const stripFormat = env.DB.prepare("UPDATE weather_forecasts SET forecast = json_remove(forecast, '$.format')");
		await stripFormat.run();
		await estimate("2026-10-20");
		expect(callsTo(fetch, FORECAST)).toHaveLength(2);

		// Once Open-Meteo no longer has the day, an old copy can't stand in.
		await stripFormat.run();
		vi.restoreAllMocks();
		mockOpenMeteo({ from: "2026-10-21" });
		await expect(estimate("2026-10-20")).rejects.toThrow(WeatherUnavailableError);
	});

	it("forecasts a future day without the satellite, refreshing every three hours", async () => {
		const fetch = mockOpenMeteo();
		const result = await estimate("2026-10-30");
		expect(result).toMatchObject({
			date: "2026-10-30",
			capacityMonthEnd: "2026-09-30",
			observedUntil: null,
			total: { productionMw: null },
		});

		vi.setSystemTime(NOW + 181 * MINUTE);
		await estimate("2026-10-30");
		expect([callsTo(fetch, FORECAST).length, callsTo(fetch, SATELLITE).length]).toEqual([2, 0]);
	});

	it("builds on the last month-end snapshot before the date", async () => {
		mockOpenMeteo();
		const result = await estimate("2026-09-15");

		expect(result.capacityMonthEnd).toBe("2026-08-31");
		expect(result.gxps.map((gxp: any) => [gxp.gxp, gxp.distributedMw])).toEqual([
			["ISL", 58.787],
			["ASB", 24.774],
		]);
	});

	it("grows each GXP's capacity since its last snapshot at its recent rate", async () => {
		// Islington grew 2 MW from August to September.
		await env.DB.prepare(
			"UPDATE solar_capacity SET installed_mw = 207.694 WHERE nsp = 'ISL0661ORONGN' AND month_end = '2026-08-31'",
		).run();
		mockOpenMeteo();
		const result = await estimate();
		const isl = result.gxps.find((gxp: any) => gxp.gxp === "ISL");

		expect(isl.growthMwPerMonth).toBe(2);
		// 26 days after the 30 September snapshot.
		expect(isl.distributedMw).toBe(Math.round((58.787 + 2 * (26 / (365.25 / 12))) * 1000) / 1000);
		expect(result.gxps.find((gxp: any) => gxp.gxp === "ASB")).toMatchObject({
			distributedMw: 24.774,
			growthMwPerMonth: 0,
		});
	});

	it("models a GXP's farm-sized steps as a farm", async () => {
		await env.DB.prepare(
			"UPDATE solar_capacity SET step_mw = 10 WHERE nsp = 'ISL0331ORONGN' AND month_end = '2026-08-31'",
		).run();
		mockOpenMeteo();
		const result = await estimate();

		expect(result.total).toMatchObject({ distributedMw: 83.561, farmMw: 10 });
		// 48.787 MW of rooftops and a 10 MW farm, which puts out more per MW.
		expect(result.gxps[0]).toMatchObject({ gxp: "ISL", distributedMw: 58.787, farmMw: 10, productionMw: 50.748 });
	});

	it("fails with Open-Meteo's range for a date it has no weather for", async () => {
		mockOpenMeteo();
		await expect(estimate("2026-12-25")).rejects.toThrow(
			new WeatherUnavailableError(
				"Open-Meteo has no weather for 2026-12-25: Parameter 'start_date' is out of allowed range from 2026-07-24 to 2026-11-09",
			),
		);
	});

	it("fails without caching when Open-Meteo sends weather with gaps", async () => {
		mockOpenMeteo({ nulls: true });
		await expect(estimate("2026-10-20")).rejects.toThrow(
			new WeatherFetchError("Open-Meteo sent weather with gaps for 2026-10-20; try again later"),
		);

		// The day is over, so a cached copy would never be refetched.
		vi.restoreAllMocks();
		mockOpenMeteo();
		const retry = await estimate("2026-10-20");
		expect(retry.total.profileMw[0]).toBeGreaterThan(0);
	});

	it("keeps the last forecast when refreshing it fails", async () => {
		mockOpenMeteo();
		const before = await estimate();
		vi.restoreAllMocks();
		const fetch = mockOpenMeteo({ status: 429 });
		vi.setSystemTime(NOW + 181 * MINUTE);
		const result = await estimate();

		expect(callsTo(fetch, FORECAST)).toHaveLength(1);
		expect(result.weatherFetchedAt).toBe(before.weatherFetchedAt);
		expect(result.total.profileMw).toEqual(before.total.profileMw);
	});

	it("fails when Open-Meteo does", async () => {
		mockOpenMeteo({ status: 429 });
		await expect(estimate()).rejects.toThrow(WeatherFetchError);
	});

	it("fails for a date before any capacity data, without asking Open-Meteo", async () => {
		const fetch = mockOpenMeteo();
		await expect(estimate("2020-01-01")).rejects.toThrow(new NoCapacityError("No solar capacity as at 2020-01-01"));
		expect(fetch).not.toHaveBeenCalled();
	});

	it("fails before the capacity job has run", async () => {
		await env.DB.prepare("DELETE FROM solar_capacity").run();
		await expect(estimate()).rejects.toThrow(NoCapacityError);
	});
});

describe("runProductionJob", () => {
	it("stores yesterday's and today's estimates in R2, one file per NZ date", async () => {
		mockOpenMeteo();
		expect(await runProductionJob(env, new Date())).toEqual(["2026-10-25", "2026-10-26"]);

		expect(await stored("2026-10-26")).toEqual(await estimate());
		expect(await stored("2026-10-26")).toMatchObject({
			time: "2026-10-26T01:00:00.000Z",
			total: { productionMw: 49.414 },
		});
		expect(await stored("2026-10-25")).toMatchObject({ date: "2026-10-25", total: { productionMw: null } });
		expect((await env.DATASET.head(estimateKey("2026-10-26")))!.httpMetadata!.contentType).toBe("application/json");
	});

	it("finishes yesterday once it's over, and leaves the days before it alone", async () => {
		mockOpenMeteo();
		vi.setSystemTime(Date.parse("2026-10-26T23:50:00+13:00"));
		await runProductionJob(env, new Date());
		const dayBefore = await stored("2026-10-25");

		vi.setSystemTime(Date.parse("2026-10-27T00:00:00+13:00"));
		expect(await runProductionJob(env, new Date())).toEqual(["2026-10-26", "2026-10-27"]);
		expect(await stored("2026-10-26")).toMatchObject({
			time: "2026-10-26T11:00:00.000Z",
			total: { productionMw: null },
		});
		expect(await stored("2026-10-25")).toEqual(dayBefore);
	});

	it("stores what it can when a day fails, then fails naming it", async () => {
		// Open-Meteo has no weather for yesterday.
		mockOpenMeteo({ from: "2026-10-26" });
		await expect(runProductionJob(env, new Date())).rejects.toThrow(
			"Couldn't estimate 2026-10-25: Open-Meteo has no weather for 2026-10-25",
		);

		expect(await stored("2026-10-26")).toMatchObject({ date: "2026-10-26" });
		expect(await env.DATASET.head(estimateKey("2026-10-25"))).toBeNull();
	});

	it("runs every 10 minutes from its cron trigger, as at the time it was due", async () => {
		const fetch = mockOpenMeteo();
		// Cron triggers start a few seconds late, by more some times than others.
		const runAt = async (clock: string, lateMs: number) => {
			const due = new Date(`2026-10-26T${clock}:00+13:00`);
			vi.setSystemTime(due.getTime() + lateMs);
			const controller = createScheduledController({ cron: CRONS.production, scheduledTime: due });
			await worker.scheduled(controller, env, createExecutionContext());
		};

		await runAt("10:06", 5000);
		expect(await stored("2026-10-26")).toMatchObject({ time: "2026-10-25T21:06:00.000Z" });
		expect(satelliteCalls(fetch).fetches).toBe(2);
		// Half an hour after it was last due, so today's satellite is refreshed.
		await runAt("10:36", 2000);
		expect(satelliteCalls(fetch).fetches).toBe(3);
	});
});
