import { createExecutionContext, createScheduledController, env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bunzip2 } from "../../src/himawari/bzip2";
import { albedo, lineColumn, observedAt, parseSegment } from "../../src/himawari/hsd";
import { HIMAWARI_START, readHimawariScans, SCAN_MS } from "../../src/himawari/ingest";
import { SUB_LONGITUDE_DEG, scatteringAngle, viewGeometry } from "../../src/himawari/parallax";
import { irradiance, normalisedReflectance, sunGeometry } from "../../src/himawari/retrieval";
import {
	backgroundKey,
	decodeSlot,
	encodeSlot,
	type HimawariState,
	type IrradianceDay,
	irradianceKey,
	LABEL_DELAY_MS,
	NO_READING,
	PIXELS_KEY,
	readJson,
	REFLECTANCE_SCALE,
	REFLECTANCE_VERSION,
	RETRIEVAL_VERSION,
	type SlotHistory,
	STATE_KEY,
	updateRetrieval,
	writeJson,
} from "../../src/himawari/store";
import worker from "../../src/index";
import { himawariSatellite, type WeatherLocation } from "../../src/production/weather";
import { CRONS } from "../../src/schedule";
import { gxpWeatherPoints, pixelsKey, pointKey } from "../../src/weatherPoints";
import {
	CLEAR_SEGMENT_BZ2,
	CLOUDY_SEGMENT_BZ2,
	COLD_IR_SEGMENT_BZ2,
	fromBase64,
	SOUTH_CLOUD_SEGMENT_BZ2,
	WARM_IR_SEGMENT_BZ2,
} from "./fixtures";

// The fixtures' scan: 1pm in NZ on 2 December 2026.
const SCAN = Date.parse("2026-12-02T00:00:00Z");
const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
const CLEAR = fromBase64(CLEAR_SEGMENT_BZ2);
const CLOUDY = fromBase64(CLOUDY_SEGMENT_BZ2);
const SOUTH_CLOUD = fromBase64(SOUTH_CLOUD_SEGMENT_BZ2);
const WARM_IR = fromBase64(WARM_IR_SEGMENT_BZ2);
const COLD_IR = fromBase64(COLD_IR_SEGMENT_BZ2);
const ISLINGTON_POINTS = gxpWeatherPoints("ISL", { lat: -43.55, long: 172.48 });
const ISLINGTON: WeatherLocation = { id: "ISL", ...ISLINGTON_POINTS, openMeteoPixels: ISLINGTON_POINTS.pixels };
const KEYS = ISLINGTON.pixels.map(pointKey);

// Serves each scan's segment 9 as `scene` has it, a file or a status, and
// band 13's as `infrared` has it.
function mockBucket(
	scene: (scan: number) => Uint8Array | number = () => CLEAR,
	infrared: (scan: number) => Uint8Array | number = () => WARM_IR,
) {
	return vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
		const url = String(input instanceof Request ? input.url : input);
		const [, date, time, band] = url.match(/HS_H09_(\d{8})_(\d{4})_B(02|13)_FLDK_R[12]0_S0910\.DAT\.bz2$/)!;
		const scan = Date.parse(
			`${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6)}T${time.slice(0, 2)}:${time.slice(2)}:00Z`,
		);
		const result = (band === "02" ? scene : infrared)(scan);
		return typeof result === "number" ? new Response("", { status: result }) : new Response(result);
	});
}

// The scans read, leaving out checks for whether one has landed, and band 13.
const scansFetched = (fetch: ReturnType<typeof mockBucket>, band = "02") =>
	fetch.mock.calls
		.filter(([input, init]) => init?.method !== "HEAD" && String(input).includes(`_B${band}_`))
		.map(([input]) => String(input).match(/_(\d{4})_B\d\d_/)![1]);

const run = (now: number, options: { start?: number; maxScans?: number } = {}) =>
	readHimawariScans(env, new Date(now), options);

const state = () => readJson<HimawariState>(env.DATASET, STATE_KEY);
const dayOf = async (date = "2026-12-02") => (await readJson<IrradianceDay>(env.DATASET, irradianceKey(date)))!;

// Each of Islington's pixels' normalised reflectance in a scene, as stored.
function reflectances(file: Uint8Array) {
	const segment = parseSegment(bunzip2(file));
	const observed = observedAt(segment, lineColumn(segment, -41, 174).line);
	return ISLINGTON.pixels.map(({ lat, long }) => {
		const sun = sunGeometry(observed, lat, long);
		const reflectance = normalisedReflectance(albedo(segment, 75, 100)!, sun)!;
		const scattering = scatteringAngle(viewGeometry(lat, long, SUB_LONGITUDE_DEG), observed, lat, long);
		return { sun, scattering, stored: Math.round(reflectance * REFLECTANCE_SCALE) };
	});
}

// What Islington should read in a scene, its pixels weighted by their
// people, where every pixel's background is as the clear scene has it.
function expectedGhi(file: Uint8Array): number {
	const clear = reflectances(CLEAR);
	const scene = reflectances(file);
	let total = 0;
	let weight = 0;
	ISLINGTON.pixels.forEach((pixel, i) => {
		const { ghiWm2 } = irradiance(
			scene[i].stored / REFLECTANCE_SCALE,
			clear[i].stored / REFLECTANCE_SCALE,
			scene[i].sun,
			scene[i].scattering,
		);
		total += ghiWm2 * pixel.weight;
		weight += pixel.weight;
	});
	return Math.round(total / weight);
}

// The fortnight of scans before SCAN within half an hour of its time of day,
// all read, with each of Islington's pixels as the clear scene has them.
async function seedHistory() {
	const clear = reflectances(CLEAR).map(({ stored }) => stored);
	await writeJson(env.DATASET, PIXELS_KEY, KEYS);
	const slots = new Map<string, SlotHistory>();
	for (let offset = -3; offset <= 3; offset++) {
		for (let back = 1; back < 14; back++) {
			const iso = new Date(SCAN + offset * SCAN_MS - back * DAY).toISOString();
			const time = iso.slice(11, 16).replace(":", "");
			const slot = slots.get(time) ?? new Map();
			slot.set(iso.slice(0, 10), Int16Array.from(clear));
			slots.set(time, slot);
		}
	}
	await Promise.all([...slots].map(([time, slot]) => env.DATASET.put(backgroundKey(time), encodeSlot(slot))));
	const seeded: HimawariState = {
		start: SCAN - 20 * DAY,
		live: SCAN - SCAN_MS,
		pending: [],
		failures: {},
		incomplete: [],
		retrieval: RETRIEVAL_VERSION,
	};
	await writeJson(env.DATASET, STATE_KEY, seeded);
}

// As if what's kept of each scan was kept as now, but the sunlight was worked
// out from it differently.
async function onlyWorkedOutDifferently() {
	const before = { ...(await state())!, retrieval: RETRIEVAL_VERSION - 1 };
	updateRetrieval(before, RETRIEVAL_VERSION, RETRIEVAL_VERSION - 1);
	await writeJson(env.DATASET, STATE_KEY, before);
}

beforeEach(async () => {
	const { objects } = await env.DATASET.list({ prefix: "himawari/" });
	if (objects.length > 0) await env.DATASET.delete(objects.map((object) => object.key));
	await env.DB.batch([
		env.DB.prepare("DELETE FROM gxps"),
		env.DB.prepare(
			"INSERT INTO gxps (site_id, name, type, island, lat, long) VALUES ('ISL', 'Islington', 'ACSTN', 'south', -43.55, 172.48)",
		),
	]);
});
afterEach(() => {
	vi.restoreAllMocks();
});

describe("readHimawariScans", () => {
	it("runs from its own cron trigger, from a fortnight before Open-Meteo's outage", async () => {
		mockBucket();
		const controller = createScheduledController({ cron: CRONS.himawari, scheduledTime: new Date(SCAN + 27 * MINUTE) });
		await worker.scheduled(controller, env, createExecutionContext());
		expect(await state()).toMatchObject({ start: HIMAWARI_START, live: SCAN + SCAN_MS });
		expect(HIMAWARI_START).toBe(Date.parse("2026-11-05T17:00:00Z"));
	});

	it("does nothing until the first scan should be there", async () => {
		const fetch = mockBucket();
		expect(await run(SCAN + 13 * MINUTE, { start: SCAN })).toMatchObject({ read: 0 });
		expect(fetch).not.toHaveBeenCalled();
		expect(await state()).toBeNull();
	});

	it("reads the newest scan first, then works back through the rest", async () => {
		const fetch = mockBucket();
		expect(await run(SCAN + 30 * MINUTE, { start: SCAN - 60 * MINUTE })).toEqual({
			read: 8,
			recomputed: 0,
			live: "2026-12-02T00:10:00.000Z",
			backlog: null,
			rework: null,
		});
		expect(scansFetched(fetch)).toEqual(["0010", "0000", "2350", "2340", "2330", "2320", "2310", "2300"]);
		const day = await dayOf();
		expect(day.times.map((time) => new Date(time).toISOString().slice(11, 16))).toEqual([
			"23:10",
			"23:20",
			"23:30",
			"23:40",
			"23:50",
			"00:00",
			"00:10",
			"00:20",
		]);
		expect(Object.keys(day.gxps)).toEqual(["ISL"]);
		expect(day.gxps.ISL.pixels).toBe(pixelsKey(ISLINGTON.pixels));
		// Too little history yet for a background.
		expect(day.gxps.ISL.ghi.every((value) => value === null)).toBe(true);
	});

	it("keeps up with the newest scans every run, before the backlog", async () => {
		const fetch = mockBucket();
		await run(SCAN + 30 * MINUTE, { start: SCAN - 2 * DAY, maxScans: 3 });
		expect(scansFetched(fetch)).toEqual(["0010", "0000", "2350"]);
		fetch.mockClear();
		expect(await run(SCAN + 40 * MINUTE, { maxScans: 3 })).toMatchObject({
			live: "2026-12-02T00:20:00.000Z",
			backlog: "2026-12-01T23:20:00.000Z",
		});
		expect(scansFetched(fetch)).toEqual(["0020", "2340", "2330"]);
	});

	it("puts scans it has fallen behind on in the backlog, behind the newest", async () => {
		const fetch = mockBucket();
		await run(SCAN + 20 * MINUTE, { start: SCAN, maxScans: 1 });
		fetch.mockClear();
		// Down for an hour.
		await run(SCAN + 80 * MINUTE, { maxScans: 5 });
		expect(scansFetched(fetch)).toEqual(["0040", "0050", "0100", "0030", "0020"]);
		expect((await state())!.pending).toEqual([[SCAN + SCAN_MS, SCAN + SCAN_MS]]);
	});

	it("passes over scans while New Zealand's dark without fetching them", async () => {
		const fetch = mockBucket();
		// 10pm to 1am in NZ.
		const start = Date.parse("2026-12-01T09:00:00Z");
		expect(await run(start + 3 * 60 * MINUTE, { start })).toMatchObject({ read: 0, backlog: null });
		expect(fetch).not.toHaveBeenCalled();
	});

	it("waits for a new scan that isn't there yet, and passes over an older one", async () => {
		// Nothing's landed since 23:50, and 00:00 and 22:00 never will.
		let landedUntil = SCAN - SCAN_MS;
		const fetch = mockBucket((scan) =>
			scan > landedUntil || scan === SCAN || scan === SCAN - 2 * 60 * MINUTE ? 404 : CLEAR,
		);
		await run(SCAN + 20 * MINUTE, { start: SCAN - 2 * 60 * MINUTE });
		expect(scansFetched(fetch)[0]).toBe("0000");
		expect(scansFetched(fetch).at(-1)).toBe("2200");
		expect(await state()).toMatchObject({ live: SCAN - SCAN_MS, pending: [] });

		// After an hour it's missing, and the newest three come first.
		landedUntil = Infinity;
		fetch.mockClear();
		await run(SCAN + 70 * MINUTE);
		expect(scansFetched(fetch)).toEqual(["0030", "0040", "0050", "0020", "0010", "0000"]);
		expect(await state()).toMatchObject({ live: SCAN + 5 * SCAN_MS, pending: [] });
	});

	it("passes over a scan JMA skipped as soon as the next one has landed", async () => {
		let landedUntil = SCAN - SCAN_MS;
		const fetch = mockBucket((scan) => (scan > landedUntil || scan === SCAN ? 404 : CLEAR));
		await run(SCAN + 20 * MINUTE, { start: SCAN - 30 * MINUTE });
		expect(await state()).toMatchObject({ live: SCAN - SCAN_MS });

		// 00:10's landed, so 00:00 isn't coming: no waiting out the hour.
		landedUntil = SCAN + SCAN_MS;
		fetch.mockClear();
		await run(SCAN + 30 * MINUTE);
		expect(scansFetched(fetch)).toEqual(["0000", "0010"]);
		expect(await state()).toMatchObject({ live: SCAN + SCAN_MS });
	});

	it("tries a scan that fails three times, then passes it over", async () => {
		mockBucket((scan) => (scan === SCAN - SCAN_MS ? 500 : CLEAR));
		const now = SCAN + 20 * MINUTE;
		const options = { start: SCAN - 30 * MINUTE };
		await run(now, options);
		expect(await state()).toMatchObject({
			failures: { [SCAN - SCAN_MS]: 1 },
			pending: [[SCAN - 30 * MINUTE, SCAN - SCAN_MS]],
		});
		await run(now, options);
		expect(await run(now, options)).toMatchObject({ read: 2, backlog: null });
		expect((await state())!.failures).toEqual({});
	});

	it("works out each GXP's sunlight over its pixels, against each pixel's background", async () => {
		await seedHistory();
		mockBucket();
		await run(SCAN + 20 * MINUTE);
		const day = await dayOf();
		expect(day.times).toEqual([SCAN + LABEL_DELAY_MS]);
		expect(day.history).toEqual([14]);
		expect(day.gxps.ISL.ghi).toEqual([expectedGhi(CLEAR)]);
		// Clear sky, about 1,000 W/m² at 1pm in December.
		expect(day.gxps.ISL.ghi[0]).toBeGreaterThan(900);
		expect((await state())!.incomplete).toEqual([]);
	});

	it("reads cloud as less sunlight", async () => {
		await seedHistory();
		mockBucket(() => CLOUDY);
		await run(SCAN + 20 * MINUTE);
		const { ghi } = (await dayOf()).gxps.ISL;
		expect(ghi).toEqual([expectedGhi(CLOUDY)]);
		// Albedo 0.6 lets through about a third of the clear sky's.
		expect(ghi[0]! / expectedGhi(CLEAR)).toBeLessThan(0.4);
	});

	it("reads each pixel's box where the cloud shading it would be seen, as high as band 13 has its top", async () => {
		// Cloud just south of every box read straight down, so reading straight
		// down would see clear sky. Seen from the north-west, cloud 1.5 km over
		// Islington shows a line south and a column east, so its two southern
		// pixels see some of it; cloud 6 km up, further still.
		const ghiWith = async (infrared: Uint8Array | number) => {
			await seedHistory();
			mockBucket(
				() => SOUTH_CLOUD,
				() => infrared,
			);
			await run(SCAN + 20 * MINUTE);
			vi.restoreAllMocks();
			return (await dayOf()).gxps.ISL.ghi[0]!;
		};
		// As warm as the air: the ground, read straight down.
		expect(await ghiWith(WARM_IR)).toBe(expectedGhi(CLEAR));
		// No band 13: CLOUD_HEIGHT_KM up.
		const lower = await ghiWith(404);
		expect(lower).toBeLessThan(expectedGhi(CLEAR));
		expect(lower).toBeGreaterThan(expectedGhi(CLOUDY));
		const higher = await ghiWith(COLD_IR);
		expect(higher).toBeLessThan(lower);
		expect(higher).toBeGreaterThanOrEqual(expectedGhi(CLOUDY));
	});

	it("reads band 13 with each scan", async () => {
		const fetch = mockBucket();
		await run(SCAN + 30 * MINUTE, { start: SCAN - 20 * MINUTE });
		expect(scansFetched(fetch, "13")).toEqual(scansFetched(fetch));
		expect(scansFetched(fetch)).toEqual(["0010", "0000", "2350", "2340"]);
	});

	it("reads every scan again, newest first, when the way it reads them changes", async () => {
		const fetch = mockBucket();
		// As the job left it before it read boxes where the cloud's seen.
		await writeJson(env.DATASET, STATE_KEY, {
			start: SCAN - 30 * MINUTE,
			live: SCAN,
			pending: [],
			failures: {},
			incomplete: [],
		});
		expect(await run(SCAN + 20 * MINUTE, { maxScans: 1000 })).toMatchObject({ read: 4, backlog: null });
		expect(scansFetched(fetch)).toEqual(["0000", "2350", "2340", "2330"]);
		expect(await state()).toMatchObject({ live: SCAN, pending: [], retrieval: RETRIEVAL_VERSION });
		expect((await state())!.stale).toBeUndefined();
	});

	it("keeps up readings while it reads every scan again, from what it kept of them before", async () => {
		await seedHistory();
		await writeJson(env.DATASET, STATE_KEY, { ...(await state())!, retrieval: REFLECTANCE_VERSION - 1 });
		mockBucket();
		// Just the newest scan, before any of the days before have been read again.
		await run(SCAN + 20 * MINUTE, { maxScans: 1 });

		const day = await dayOf();
		const row = day.times.indexOf(SCAN + LABEL_DELAY_MS);
		expect(day.gxps.ISL.ghi[row]).toBe(expectedGhi(CLEAR));
		// To be worked out again once enough of them have been.
		expect(day.history[row]).toBe(1);
		expect(await state()).toMatchObject({
			stale: [SCAN - 20 * DAY, SCAN - SCAN_MS],
			pending: [[SCAN - 20 * DAY, SCAN - SCAN_MS]],
			incomplete: ["2026-12-02"],
		});
	});

	it("works the sunlight out again from what it kept, reading nothing again, when only that changes", async () => {
		await seedHistory();
		const fetch = mockBucket();
		await run(SCAN + 20 * MINUTE);
		// As worked out before.
		const before = await dayOf();
		const row = before.times.indexOf(SCAN + LABEL_DELAY_MS);
		before.gxps.ISL.ghi[row] = 1;
		await writeJson(env.DATASET, irradianceKey("2026-12-02"), before);
		await onlyWorkedOutDifferently();
		fetch.mockClear();

		expect(await run(SCAN + 20 * MINUTE)).toMatchObject({ read: 0, recomputed: 1, rework: null });
		expect(scansFetched(fetch)).toEqual([]);
		expect((await dayOf()).gxps.ISL.ghi[row]).toBe(expectedGhi(CLEAR));
		expect(await state()).toMatchObject({ pending: [], retrieval: RETRIEVAL_VERSION });
		expect((await state())!.rework).toBeUndefined();
	});

	it("works the newest scans out again first, a run's worth at a time", async () => {
		await seedHistory();
		const seeded = (await state())!;
		await writeJson(env.DATASET, STATE_KEY, { ...seeded, live: SCAN - 3 * SCAN_MS });
		mockBucket();
		await run(SCAN + 20 * MINUTE, { maxScans: 1000 });
		await onlyWorkedOutDifferently();

		const reworked = await readHimawariScans(env, new Date(SCAN + 20 * MINUTE), { maxRecomputed: 2 });
		expect(reworked).toMatchObject({ recomputed: 2, rework: "2026-12-01T23:40:00.000Z" });
		expect(await run(SCAN + 20 * MINUTE)).toMatchObject({ recomputed: 1, rework: null });
	});

	it("leaves a row as it was when what was kept of its scan has gone", async () => {
		await seedHistory();
		mockBucket();
		await run(SCAN + 20 * MINUTE);
		// As worked out before; what was kept of its scan since dropped.
		const before = await dayOf();
		const row = before.times.indexOf(SCAN + LABEL_DELAY_MS);
		before.gxps.ISL.ghi[row] = 1;
		await writeJson(env.DATASET, irradianceKey("2026-12-02"), before);
		const slot = decodeSlot(await (await env.DATASET.get(backgroundKey("0000")))!.arrayBuffer());
		slot.delete("2026-12-02");
		await env.DATASET.put(backgroundKey("0000"), encodeSlot(slot));
		await onlyWorkedOutDifferently();

		expect(await run(SCAN + 20 * MINUTE)).toMatchObject({ read: 0, recomputed: 0, rework: null });
		expect((await dayOf()).gxps.ISL.ghi[row]).toBe(1);
	});

	it("works rows out again only as far back as it keeps what it read, leaving older ones as they were", async () => {
		await seedHistory();
		// A row from a month back, as worked out then, on too little background.
		const old = SCAN - 30 * DAY;
		const oldDate = "2026-11-02";
		await writeJson(env.DATASET, irradianceKey(oldDate), {
			revision: 0,
			times: [old + LABEL_DELAY_MS],
			observed: [old],
			history: [2],
			gxps: { ISL: { pixels: pixelsKey(ISLINGTON.pixels), ghi: [5], dni: [5], dhi: [5] } },
		});
		await writeJson(env.DATASET, STATE_KEY, { ...(await state())!, start: old - DAY, incomplete: [oldDate] });
		mockBucket();
		await run(SCAN + 20 * MINUTE);
		await onlyWorkedOutDifferently();

		expect(await run(SCAN + 20 * MINUTE)).toMatchObject({ recomputed: 1, rework: null });
		expect((await dayOf(oldDate)).gxps.ISL.ghi).toEqual([5]);
		expect((await dayOf()).gxps.ISL.ghi).toEqual([expectedGhi(CLEAR)]);
		expect((await state())!.incomplete).not.toContain(oldDate);
	});

	it("works out early readings again once their backgrounds fill in", async () => {
		mockBucket();
		// The newest scan first, with no history yet; then two days back, not
		// yet enough for a reading.
		await run(SCAN + 20 * MINUTE, { start: SCAN - 2 * DAY, maxScans: 1000 });
		const noon = (await dayOf()).times.indexOf(SCAN + LABEL_DELAY_MS);
		expect((await dayOf()).history[noon]).toBe(1);
		expect((await dayOf()).gxps.ISL.ghi[noon]).toBeNull();
		expect((await state())!.incomplete).toContain("2026-12-02");

		// Once more days back have been read, it's worked out again.
		const seeded = (await state())!;
		await writeJson(env.DATASET, STATE_KEY, {
			...seeded,
			start: SCAN - 5 * DAY,
			pending: [[SCAN - 5 * DAY, SCAN - 2 * DAY - SCAN_MS]],
		});
		await run(SCAN + 20 * MINUTE, { maxScans: 1000 });
		const today = await dayOf();
		expect(today.history[noon]).toBe(6);
		expect(today.gxps.ISL.ghi[noon]).not.toBeNull();
		// The oldest day's readings had the days after it.
		expect((await dayOf("2026-11-27")).history[0]).toBe(6);
	});

	it("keeps a time of day's history for a fortnight and a bit once there's no backlog", async () => {
		await seedHistory();
		const slot = decodeSlot(await (await env.DATASET.get(backgroundKey("0000")))!.arrayBuffer());
		slot.set("2026-11-01", Int16Array.from(KEYS.map(() => 1000)));
		await env.DATASET.put(backgroundKey("0000"), encodeSlot(slot));
		mockBucket();
		await run(SCAN + 20 * MINUTE);
		const kept = [...decodeSlot(await (await env.DATASET.get(backgroundKey("0000")))!.arrayBuffer()).keys()].sort();
		expect(kept[0]).toBe("2026-11-19");
		expect(kept.at(-1)).toBe("2026-12-02");
	});

	it("adds pixels it hasn't read before after those it has", async () => {
		await writeJson(env.DATASET, PIXELS_KEY, ["-40.0000,175.0000", KEYS[3]]);
		mockBucket();
		await run(SCAN + 20 * MINUTE, { start: SCAN });
		const registry = (await readJson<string[]>(env.DATASET, PIXELS_KEY))!;
		expect(registry.slice(0, 2)).toEqual(["-40.0000,175.0000", KEYS[3]]);
		expect(new Set(registry.slice(2))).toEqual(new Set(KEYS.filter((key) => key !== KEYS[3])));
		const row = decodeSlot(await (await env.DATASET.get(backgroundKey("0000")))!.arrayBuffer()).get("2026-12-02")!;
		expect(row[0]).toBe(NO_READING);
		expect(row[1]).not.toBe(NO_READING);
	});

	it("doesn't read scans before there are GXPs to read them for", async () => {
		await env.DB.prepare("DELETE FROM gxps").run();
		const fetch = mockBucket();
		expect(await run(SCAN + 30 * MINUTE, { start: SCAN - 30 * MINUTE })).toMatchObject({ read: 0 });
		expect(fetch).not.toHaveBeenCalled();
	});
});

describe("updateRetrieval", () => {
	const read = (retrieval?: number): HimawariState => ({
		start: SCAN - 10 * DAY,
		live: SCAN,
		pending: [[SCAN - 2 * DAY, SCAN - DAY]],
		failures: {},
		incomplete: [],
		retrieval,
	});

	it("reads every scan again when what's kept of them has changed since", () => {
		const state = read(2);
		updateRetrieval(state, 4, 4);
		expect(state).toMatchObject({ pending: [[SCAN - 10 * DAY, SCAN]], stale: [SCAN - 10 * DAY, SCAN], retrieval: 4 });
		expect(state.rework).toBeUndefined();
		// From before it kept a version.
		const unversioned = read();
		updateRetrieval(unversioned, 4, 4);
		expect(unversioned.pending).toEqual([[SCAN - 10 * DAY, SCAN]]);
	});

	it("only works the sunlight out again when what's kept hasn't changed", () => {
		const state = read(4);
		updateRetrieval(state, 5, 4);
		expect(state).toMatchObject({
			pending: [[SCAN - 2 * DAY, SCAN - DAY]],
			rework: [SCAN - 10 * DAY, SCAN],
			retrieval: 5,
		});
		expect(state.stale).toBeUndefined();
	});

	it("leaves a state read as now alone", () => {
		const state = read(RETRIEVAL_VERSION);
		updateRetrieval(state);
		expect(state).toEqual(read(RETRIEVAL_VERSION));
	});
});

describe("himawariSatellite", () => {
	it("gives a day's readings at each location, reading 0 at night once it's been read", async () => {
		await seedHistory();
		// Read from midnight in NZ.
		const seeded = (await state())!;
		await writeJson(env.DATASET, STATE_KEY, { ...seeded, live: Date.parse("2026-12-01T11:00:00Z") - SCAN_MS });
		mockBucket();
		const now = new Date(SCAN + 20 * MINUTE);
		await run(now.getTime(), { maxScans: 1000 });

		const day = (await himawariSatellite(env.DATASET, [ISLINGTON], "2026-12-02", now))!;
		expect(day.times).toHaveLength(144);
		const at = (iso: string) => day.locations.ISL.ghiWm2[day.times.indexOf(Date.parse(iso))];
		// 1am in NZ.
		expect(at("2026-12-01T12:00:00Z")).toBe(0);
		expect(at("2026-12-02T00:10:00Z")).toBe(expectedGhi(CLEAR));
		// Not scanned yet.
		expect(at("2026-12-02T00:20:00Z")).toBeNull();
		expect(day.pixels.ISL).toBe(pixelsKey(ISLINGTON.pixels));
	});

	it("reads 0 at night while the backlog reads the day again", async () => {
		await seedHistory();
		const seeded = (await state())!;
		await writeJson(env.DATASET, STATE_KEY, { ...seeded, live: Date.parse("2026-12-01T11:00:00Z") - SCAN_MS });
		mockBucket();
		const now = new Date(SCAN + 20 * MINUTE);
		await run(now.getTime(), { maxScans: 1000 });
		// As when RETRIEVAL_VERSION changes: every scan so far is to be read again.
		const read = (await state())!;
		await writeJson(env.DATASET, STATE_KEY, { ...read, pending: [[read.start, read.live]] });

		const day = (await himawariSatellite(env.DATASET, [ISLINGTON], "2026-12-02", now))!;
		const at = (iso: string) => day.locations.ISL.ghiWm2[day.times.indexOf(Date.parse(iso))];
		expect(at("2026-12-01T12:00:00Z")).toBe(0);
		expect(at("2026-12-02T00:10:00Z")).toBe(expectedGhi(CLEAR));
		// Tonight hasn't been scanned yet.
		expect(at("2026-12-02T10:00:00Z")).toBeNull();
	});

	it("gives back the day it's given while the readings of it haven't changed", async () => {
		await seedHistory();
		mockBucket();
		const now = new Date(SCAN + 20 * MINUTE);
		await run(now.getTime());
		const first = (await himawariSatellite(env.DATASET, [ISLINGTON], "2026-12-02", now))!;
		expect(await himawariSatellite(env.DATASET, [ISLINGTON], "2026-12-02", now, { previous: first })).toBe(first);

		const later = new Date(now.getTime() + 10 * MINUTE);
		await run(later.getTime());
		const second = (await himawariSatellite(env.DATASET, [ISLINGTON], "2026-12-02", later, { previous: first }))!;
		expect(second).not.toBe(first);
		expect(second.himawari).not.toBe(first.himawari);
	});

	it("only gives a day whose backgrounds are all complete when asked to", async () => {
		mockBucket();
		const now = new Date(SCAN + 20 * MINUTE);
		await run(now.getTime(), { start: SCAN - 4 * DAY, maxScans: 1000 });
		expect(await himawariSatellite(env.DATASET, [ISLINGTON], "2026-12-02", now)).not.toBeNull();
		expect(await himawariSatellite(env.DATASET, [ISLINGTON], "2026-12-02", now, { complete: true })).toBeNull();
	});

	it("is null for a day with no readings yet, and at a location whose pixels have moved", async () => {
		mockBucket();
		const now = new Date(SCAN + 20 * MINUTE);
		await run(now.getTime(), { start: SCAN - 30 * MINUTE });
		expect(await himawariSatellite(env.DATASET, [ISLINGTON], "2026-12-02", now)).toBeNull();
		expect(await himawariSatellite(env.DATASET, [ISLINGTON], "2026-12-03", now)).toBeNull();

		await seedHistory();
		await run(now.getTime());
		const moved = { ...ISLINGTON, pixels: ISLINGTON.pixels.slice(0, 3) };
		expect(await himawariSatellite(env.DATASET, [moved], "2026-12-02", now)).toBeNull();
	});
});
