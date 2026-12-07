// What the Himawari job's tests and its readings' share: the fixtures' scan,
// Islington's pixels, a mock of NOAA's bucket, and a fortnight's history.
import { env } from "cloudflare:test";
import { vi } from "vitest";
import { bunzip2 } from "../../src/himawari/bzip2";
import { albedo, lineColumn, observedAt, parseSegment } from "../../src/himawari/hsd";
import { readHimawariScans, SCAN_MS } from "../../src/himawari/ingest";
import { SUB_LONGITUDE_DEG, scatteringAngle, viewGeometry } from "../../src/himawari/parallax";
import { irradiance, normalisedReflectance, sunGeometry } from "../../src/himawari/retrieval";
import {
	backgroundKey,
	encodeSlot,
	type HimawariState,
	type IrradianceDay,
	irradianceKey,
	PIXELS_KEY,
	readJson,
	REFLECTANCE_SCALE,
	RETRIEVAL_VERSION,
	type SlotHistory,
	STATE_KEY,
	writeJson,
} from "../../src/himawari/store";
import { gxpWeatherPoints, pointKey } from "../../src/weatherPoints";
import { CLEAR_SEGMENT_BZ2, fromBase64, WARM_IR_SEGMENT_BZ2 } from "./fixtures";

// The fixtures' scan: 1pm in NZ on 2 December 2026.
export const SCAN = Date.parse("2026-12-02T00:00:00Z");
export const MINUTE = 60 * 1000;
export const DAY = 24 * 60 * MINUTE;
export const CLEAR = fromBase64(CLEAR_SEGMENT_BZ2);
export const WARM_IR = fromBase64(WARM_IR_SEGMENT_BZ2);
const substation = { lat: -43.55, long: 172.48 };
export const ISLINGTON = { id: "ISL", substation, ...gxpWeatherPoints("ISL", substation) };
export const KEYS = ISLINGTON.pixels.map(pointKey);

// Serves each scan's segment 9 as `scene` has it, a file or a status, and
// band 13's as `infrared` has it.
export function mockBucket(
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

export const run = (now: number, options: { start?: number; maxScans?: number } = {}) =>
	readHimawariScans(env, new Date(now), options);

export const state = () => readJson<HimawariState>(env.DATASET, STATE_KEY);
export const dayOf = async (date = "2026-12-02") => (await readJson<IrradianceDay>(env.DATASET, irradianceKey(date)))!;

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
export function expectedGhi(file: Uint8Array): number {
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
export async function seedHistory() {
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

// No Himawari files, and Islington the only GXP.
export async function resetHimawari() {
	const { objects } = await env.DATASET.list({ prefix: "himawari/" });
	if (objects.length > 0) await env.DATASET.delete(objects.map((object) => object.key));
	await env.DB.batch([
		env.DB.prepare("DELETE FROM gxps"),
		env.DB.prepare(
			"INSERT INTO gxps (site_id, name, type, island, lat, long) VALUES ('ISL', 'Islington', 'ACSTN', 'south', -43.55, 172.48)",
		),
	]);
}
