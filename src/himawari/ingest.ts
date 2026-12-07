// Reads Himawari-9's scans of New Zealand from NOAA's copy of JMA's data on
// AWS (https://registry.opendata.aws/noaa-himawari/) and works out the
// sunlight across every GXP's people (see retrieval.ts). The full disk is
// scanned every 10 minutes in 10 segments, of which the 9th covers all of New
// Zealand; band 2 (green, 1 km) does as well as the 0.5 km red band at a
// quarter of the size, about 8 MB a scan, bzip2'd. A scan's files land 13–14
// minutes after it starts, against the half hour or more Open-Meteo's copy of
// JAXA's irradiance took.
//
// Each pixel's box is read where the cloud shading it would be seen (see
// parallax.ts), rather than straight down, as high as band 13 (10.4 µm
// infrared, 2 km) has the cloud's top. Its segment 9 is another 2 MB a scan,
// and lands with band 2's; without it, clouds are taken as CLOUD_HEIGHT_KM up.
//
// Each run reads the newest scans first, so today's readings stay current,
// then works back through those it hasn't read yet, newest first. A pixel's
// background is its readings over the fortnight nearest the scan that's been
// read: the one before it, once the job is up to date, or the one after it,
// going back. Rows worked out before enough of either had been read are
// worked out again once it has. When the way readings are worked out changes
// (RETRIEVAL_VERSION), every row read so far is worked out again, newest
// first, from the reflectances kept: those of the last fortnight and a bit,
// once the backlog's read, so older rows stay as they were (rather than
// emptied, as they were before 8 December 2026). If what's kept has changed
// too (REFLECTANCE_VERSION), every scan is read again, newest first, the old
// reflectances standing in for backgrounds until enough have been. Before,
// every scan was read again with backgrounds only from those that had been,
// which left the day's readings empty for the hour it took to read four days.
import { gxpWeatherPoints } from "../production/locations";
import { himawariPixels, nzDate } from "../production/weather";
import { bunzip2 } from "./bzip2";
import { albedo, brightnessTemperature, lineColumn, observedAt, parseSegment, pixelsInBox, type Segment } from "./hsd";
import {
	CLOUD_HEIGHT_KM,
	cloudShift,
	cloudTopKm,
	SUB_LONGITUDE_DEG,
	scatteringAngle,
	type View,
	viewGeometry,
} from "./parallax";
import {
	background,
	BACKGROUND_DAYS,
	BOX_HALF_DEGREES,
	type Irradiance,
	irradiance,
	normalisedReflectance,
	sunGeometry,
} from "./retrieval";
import {
	backgroundKey,
	dealtWith,
	decodeSlot,
	encodeSlot,
	type HimawariState,
	type IrradianceDay,
	irradianceKey,
	isStale,
	LABEL_DELAY_MS,
	NO_READING,
	PIXELS_KEY,
	pixelKey,
	readJson,
	REFLECTANCE_SCALE,
	RETRIEVAL_VERSION,
	SCAN_MS,
	type SlotHistory,
	STATE_KEY,
	updateRetrieval,
	writeJson,
} from "./store";

export { SCAN_MS };

const BUCKET_URL = "https://noaa-himawari9.s3.amazonaws.com/AHI-L1b-FLDK";
// A segment's size decompressed: its header and 11,000 × 1,100 counts, and
// band 13's, 5,500 × 550.
const SEGMENT_BYTES = 24_201_523;
const IR_SEGMENT_BYTES = 6_051_523;
// The first scan read: a fortnight before Open-Meteo's Himawari outage from
// 20 November 2026, so the backgrounds are ready for it.
export const HIMAWARI_START = Date.parse("2026-11-05T17:00:00Z");
const DAY_MS = 24 * 60 * 60 * 1000;
// When a scan's segment 9 should be there, and when one that isn't is taken
// as missing. JMA skips two scans a day for housekeeping, at 02:40 and 14:40
// UTC (3:40pm and 3:40am in NZ in summer), and the odd other one, so a scan
// whose next one has landed is taken as missing straight away, rather than
// holding up the newest readings for the hour.
const AVAILABLE_AFTER_MS = 14 * 60 * 1000;
const MISSING_AFTER_MS = 60 * 60 * 1000;
const MAX_ATTEMPTS = 3;
// A run reads at most this many of the newest scans: any older ones it has
// fallen behind on join the backlog.
const LIVE_SCANS = 3;
// Each scan takes about a second of CPU to decompress, and a quarter more
// with band 13's, so a run reads at most this many in all (inside the CPU
// limit in wrangler.jsonc), and stops starting new ones after RUN_BUDGET_MS.
const MAX_SCANS_PER_RUN = 60;
const RUN_BUDGET_MS = 3 * 60 * 1000;
// Rows worked out again in a run, as backgrounds fill in or after only the
// sunlight's working out changes: about 25 ms of CPU each, so the ~1,500
// rows whose reflectances are kept are worked out again in five runs or so,
// the newest first.
const MAX_RECOMPUTED_PER_RUN = 300;
// Scans this far either side of the time of day count towards the background.
const POOLED_SCANS = 3;
// A row is worked out again once its background has this many days, the
// fewest that give it MIN_BACKGROUND_READINGS even when the scans just after
// it haven't happened yet, and again once it has all BACKGROUND_DAYS.
const MIN_BACKGROUND_DAYS = 4;
// A scan is read if the sun's up at any of these, spanning New Zealand, when
// it's scanned (about nine minutes in).
const NZ_EXTREMES = [
	[-34.8, 173.1],
	[-37.7, 178.5],
	[-41.3, 174.8],
	[-46.4, 168.3],
];
const NZ_SCANNED_AFTER_MS = 9 * 60 * 1000;
// Where a scan's time is taken, for the sun's position at every pixel.
const NZ_MIDDLE = { lat: -41, long: 174 };
// How long backgrounds keep a day's readings, once the backlog's read.
const KEEP_DAYS = BACKGROUND_DAYS + 2;
// Times of day whose history a run holds at once, least recently used
// written back first: about 280 KB each across 3,000 pixels and the six
// weeks kept while the backlog's read, inside Workers' 128 MB.
const MAX_CACHED_SLOTS = 48;

export interface HimawariRun {
	read: number;
	recomputed: number;
	// The newest scan dealt with, the newest still to read behind it, and the
	// newest whose sunlight is still to be worked out again, ISO.
	live: string | null;
	backlog: string | null;
	rework: string | null;
}

// The Himawari job (see CRONS.himawari).
export async function runHimawariJob(env: Env, now: Date): Promise<HimawariRun> {
	const run = await readHimawariScans(env, now);
	console.log(JSON.stringify({ message: "Himawari job finished", ...run }));
	return run;
}

// Reads the newest scans, then those still to read, newest first, up to a
// run's worth, and works out again rows whose backgrounds have filled in.
// `start` is the first scan, if the job hasn't run before.
export async function readHimawariScans(
	env: Env,
	now: Date,
	{ start = HIMAWARI_START, maxScans = MAX_SCANS_PER_RUN, maxRecomputed = MAX_RECOMPUTED_PER_RUN } = {},
): Promise<HimawariRun> {
	const bucket = env.DATASET;
	const latest = Math.floor((now.getTime() - AVAILABLE_AFTER_MS) / SCAN_MS) * SCAN_MS;
	let state = await readJson<HimawariState>(bucket, STATE_KEY);
	if (!state) {
		if (latest < start) return summary(null, 0, 0);
		const behind = latest - SCAN_MS;
		state = {
			start,
			live: behind,
			pending: behind >= start ? [[start, behind]] : [],
			failures: {},
			incomplete: [],
			retrieval: RETRIEVAL_VERSION,
		};
	} else {
		updateRetrieval(state);
	}
	const gxps = await gxpPixels(env.DB);
	// Before the capacity job has listed the GXPs there's nothing to read for.
	if (gxps.length === 0) return summary(state, 0, 0);

	const run = new Run(bucket, state, now, gxps, maxRecomputed);
	await run.registerPixels();
	await run.readLive(latest);
	await run.flush();
	await run.readBacklog(maxScans);
	await run.rework();
	await run.recompute();
	await run.flush();
	await writeJson(bucket, STATE_KEY, state);
	return summary(state, run.read, run.recomputed);
}

function summary(state: HimawariState | null, read: number, recomputed: number): HimawariRun {
	const iso = (time: number) => new Date(time).toISOString();
	return {
		read,
		recomputed,
		live: state ? iso(state.live) : null,
		backlog: state?.pending.length ? iso(state.pending[0][1]) : null,
		rework: state?.rework ? iso(state.rework[1]) : null,
	};
}

// A scan's segment 9 in band 2 (green, 1 km), or band 13 (10.4 µm infrared,
// 2 km).
export function scanUrl(scan: number, band: 2 | 13 = 2): string {
	const iso = new Date(scan).toISOString();
	const [date, time] = [iso.slice(0, 10).replaceAll("-", ""), iso.slice(11, 16).replace(":", "")];
	const file = band === 2 ? "B02_FLDK_R10" : "B13_FLDK_R20";
	return `${BUCKET_URL}/${date.slice(0, 4)}/${date.slice(4, 6)}/${date.slice(6)}/${time}/HS_H09_${date}_${time}_${file}_S0910.DAT.bz2`;
}

// Whether a scan's segment 9 is in the bucket.
async function landed(scan: number): Promise<boolean> {
	try {
		return (await fetch(scanUrl(scan), { method: "HEAD" })).ok;
	} catch {
		return false;
	}
}

// A scan's band 13 file, fetched alongside its band 2's, or why it can't be
// had.
async function infraredBytes(scan: number): Promise<Uint8Array | string> {
	try {
		const res = await fetch(scanUrl(scan, 13));
		if (res.ok) return new Uint8Array(await res.arrayBuffer());
		await res.body?.cancel();
		return String(res.status);
	} catch (error) {
		return (error as Error).message;
	}
}

// Band 13's segment, or null (and why) if it can't be read: clouds are then
// taken as CLOUD_HEIGHT_KM up.
function infraredSegment(when: string, file: Uint8Array | string): Segment | null {
	try {
		if (typeof file === "string") throw new Error(file);
		return parseSegment(bunzip2(file, IR_SEGMENT_BYTES));
	} catch (error) {
		console.warn(`Couldn't read Himawari's ${when} scan in band 13: ${(error as Error).message}`);
		return null;
	}
}

function isDaylight(scan: number): boolean {
	return NZ_EXTREMES.some(([lat, long]) => sunGeometry(scan + NZ_SCANNED_AFTER_MS, lat, long).cosZenith > 0.03);
}

interface GxpPixels {
	id: string;
	// As stored with its readings (see himawariPixels).
	takenAt: string;
	pixels: { lat: number; long: number; weight: number }[];
}

// Every GXP's pixels: where its people are, or around its substation.
async function gxpPixels(db: D1Database): Promise<GxpPixels[]> {
	const { results } = await db
		.prepare("SELECT site_id AS gxp, lat, long FROM gxps ORDER BY site_id")
		.all<{ gxp: string; lat: number; long: number }>();
	return results.map(({ gxp, lat, long }) => {
		const location = { id: gxp, ...gxpWeatherPoints(gxp, { lat, long }, Infinity) };
		return { id: gxp, takenAt: himawariPixels(location), pixels: location.pixels };
	});
}

type Outcome = "dealt with" | "stop";

class Run {
	read = 0;
	recomputed = 0;
	private readonly bucket: R2Bucket;
	private readonly state: HimawariState;
	private readonly now: Date;
	private readonly started = Date.now();
	private readonly maxRecomputed: number;
	private readonly gxps: (GxpPixels & { indices: number[] })[] = [];
	// Every pixel the GXPs have, once each, by where it is in the stored order.
	private points: { lat: number; long: number; index: number }[] = [];
	private registryLength = 0;
	private readonly slots = new Map<string, SlotHistory>();
	private readonly days = new Map<string, IrradianceDay>();
	private readonly dirtySlots = new Set<string>();
	private readonly dirtyDays = new Set<string>();
	private boxes: { projection: string; pixels: number[][]; views: View[] } | null = null;
	private irBoxes: { projection: string; pixels: number[][] } | null = null;
	// How the satellite sees each point, for the scattering angle.
	private views: View[] | null = null;
	private readonly scratch = new Float64Array((2 * POOLED_SCANS + 1) * BACKGROUND_DAYS);

	constructor(bucket: R2Bucket, state: HimawariState, now: Date, gxps: GxpPixels[], maxRecomputed: number) {
		this.bucket = bucket;
		this.maxRecomputed = maxRecomputed;
		this.state = state;
		this.now = now;
		this.gxps = gxps.map((gxp) => ({ ...gxp, indices: [] }));
	}

	// Gives any pixel not read before its place at the end of the stored order.
	async registerPixels(): Promise<void> {
		const registry = (await readJson<string[]>(this.bucket, PIXELS_KEY)) ?? [];
		const known = registry.length;
		const index = new Map(registry.map((key, i) => [key, i]));
		const points = new Map<string, { lat: number; long: number; index: number }>();
		for (const gxp of this.gxps) {
			for (const pixel of gxp.pixels) {
				const key = pixelKey(pixel);
				if (!index.has(key)) {
					index.set(key, registry.length);
					registry.push(key);
				}
				gxp.indices.push(index.get(key)!);
				if (!points.has(key)) points.set(key, { lat: pixel.lat, long: pixel.long, index: index.get(key)! });
			}
		}
		this.points = [...points.values()];
		this.views = null;
		this.registryLength = registry.length;
		if (registry.length > known) await writeJson(this.bucket, PIXELS_KEY, registry);
	}

	// The newest scans, oldest of them first; any older ones the job has fallen
	// behind on join the backlog.
	async readLive(latest: number): Promise<void> {
		const { state } = this;
		if (state.live >= latest) return;
		const first = latest - (LIVE_SCANS - 1) * SCAN_MS;
		if (state.live + SCAN_MS < first) {
			state.pending.unshift([Math.max(state.live + SCAN_MS, state.start), first - SCAN_MS]);
			state.live = first - SCAN_MS;
		}
		for (let scan = state.live + SCAN_MS; scan <= latest; scan += SCAN_MS) {
			if ((await this.deal(scan)) === "stop") break;
			state.live = scan;
		}
	}

	// The backlog, newest first.
	async readBacklog(maxScans: number): Promise<void> {
		const { state } = this;
		const { pending } = state;
		while (pending.length > 0 && this.read < maxScans && Date.now() - this.started < RUN_BUDGET_MS) {
			const range = pending[0];
			if ((await this.deal(range[1])) === "stop") break;
			range[1] -= SCAN_MS;
			if (range[1] < range[0]) pending.shift();
		}
		const { stale } = state;
		if (stale && !pending.some(([from, to]) => from <= stale[1] && to >= stale[0])) delete state.stale;
	}

	// Works out again, newest first, the sunlight of scans already read, from
	// the reflectances kept of them. Scans still to be read are worked out
	// when they are, and those from before keepFrom() stay as they were.
	async rework(): Promise<void> {
		const { state } = this;
		const range = state.rework;
		if (!range) return;
		const keepFrom = this.keepFrom();
		while (range[1] >= range[0] && this.recomputed < this.maxRecomputed && Date.now() - this.started < RUN_BUDGET_MS) {
			const scan = range[1];
			if (utcDate(scan) < keepFrom) break;
			if (isDaylight(scan) && dealtWith(state, scan)) {
				const label = scan + LABEL_DELAY_MS;
				const date = nzDate(new Date(label));
				const row = (await this.day(date)).times.indexOf(label);
				if (row !== -1 && (await this.workOut(date, row))) this.recomputed++;
			}
			range[1] -= SCAN_MS;
		}
		if (range[1] < range[0] || utcDate(range[1]) < keepFrom) delete state.rework;
	}

	// Works out again, newest first, rows whose backgrounds have filled in
	// enough since: to MIN_BACKGROUND_DAYS, or all BACKGROUND_DAYS.
	async recompute(): Promise<void> {
		const { state } = this;
		const keepFrom = this.keepFrom();
		for (const date of [...state.incomplete].sort().reverse()) {
			const day = await this.day(date);
			let short = false;
			for (let row = 0; row < day.times.length; row++) {
				const scan = day.times[row] - LABEL_DELAY_MS;
				// Too old to work out again: it stays as it is.
				if (day.history[row] >= BACKGROUND_DAYS || utcDate(scan) < keepFrom) continue;
				// A row whose scan is to be read again is worked out when it is.
				if (!dealtWith(state, scan)) {
					short = true;
					continue;
				}
				const days = this.backgroundDays(scan).current;
				const due = (day.history[row] < MIN_BACKGROUND_DAYS && days >= MIN_BACKGROUND_DAYS) || days >= BACKGROUND_DAYS;
				if (due && this.recomputed < this.maxRecomputed) {
					if (!(await this.workOut(date, row))) continue;
					this.recomputed++;
				}
				if (day.history[row] < BACKGROUND_DAYS) short = true;
			}
			if (!short) state.incomplete = state.incomplete.filter((incomplete) => incomplete !== date);
		}
	}

	async flush(): Promise<void> {
		await Promise.all([
			...[...this.dirtySlots].map((time) => this.writeSlot(time, this.slots.get(time)!)),
			...[...this.dirtyDays].map((date) => {
				const day = this.days.get(date)!;
				day.revision++;
				return writeJson(this.bucket, irradianceKey(date), day);
			}),
		]);
		this.dirtySlots.clear();
		this.dirtyDays.clear();
	}

	// Writes a time of day's history, without the days before keepFrom().
	private async writeSlot(time: string, history: SlotHistory): Promise<void> {
		const keepFrom = this.keepFrom();
		for (const date of history.keys()) if (date < keepFrom) history.delete(date);
		await this.bucket.put(backgroundKey(time), encodeSlot(history));
	}

	// The first UTC date whose reflectances are kept: no background needs
	// those more than a fortnight and a bit before anything still to read.
	// Older ones have been dropped, so their rows can't be worked out again.
	private keepFrom(): string {
		const { state } = this;
		const oldest = Math.min(state.live, ...state.pending.map(([from]) => from));
		return utcDate(oldest - KEEP_DAYS * DAY_MS);
	}

	// Reads a scan, unless it's dark. "stop" leaves it for the next run.
	private async deal(scan: number): Promise<Outcome> {
		if (!isDaylight(scan)) return "dealt with";
		const outcome = await this.readScan(scan);
		if (outcome === "wait") return "stop";
		const key = String(scan);
		if (outcome === "failed") {
			const failures = (this.state.failures[key] ?? 0) + 1;
			if (failures < MAX_ATTEMPTS) {
				this.state.failures[key] = failures;
				return "stop";
			}
			console.warn(`Gave up on Himawari's ${new Date(scan).toISOString()} scan`);
		}
		delete this.state.failures[key];
		return "dealt with";
	}

	private async readScan(scan: number): Promise<"read" | "missing" | "wait" | "failed"> {
		const when = new Date(scan).toISOString();
		const infrared = infraredBytes(scan);
		let res: Response;
		try {
			res = await fetch(scanUrl(scan));
		} catch (error) {
			console.warn(`Couldn't fetch Himawari's ${when} scan: ${(error as Error).message}`);
			return "failed";
		}
		if (res.status === 404 || res.status === 403) {
			// S3 says 403 for a missing key when listing isn't allowed.
			await res.body?.cancel();
			if (this.now.getTime() - scan >= MISSING_AFTER_MS || (await landed(scan + SCAN_MS))) return "missing";
			return "wait";
		}
		if (!res.ok) {
			await res.body?.cancel();
			console.warn(`Himawari's ${when} scan: ${res.status}`);
			return "failed";
		}
		try {
			const segment = parseSegment(bunzip2(new Uint8Array(await res.arrayBuffer()), SEGMENT_BYTES));
			await this.addScan(scan, segment, infraredSegment(when, await infrared));
			this.read++;
			return "read";
		} catch (error) {
			console.warn(`Couldn't read Himawari's ${when} scan: ${(error as Error).message}`);
			return "failed";
		}
	}

	// Keeps a scan's reflectance at every pixel, and works out its sunlight.
	// Each pixel's box is read where the cloud shading it would be seen, as
	// high as band 13 (`ir`, if there is one) has the cloud's top, and kept as
	// read, so its background is of the ground there too.
	private async addScan(scan: number, segment: Segment, ir: Segment | null): Promise<void> {
		const { pixels: boxes, views } = this.boxesFor(segment);
		const observed = observedAt(segment, lineColumn(segment, NZ_MIDDLE.lat, NZ_MIDDLE.long).line);
		const tops = ir && this.cloudTops(ir, observed, views);
		const row = new Int16Array(this.registryLength).fill(NO_READING);
		this.points.forEach((point, i) => {
			const height = tops?.[i] ?? CLOUD_HEIGHT_KM;
			const [lines, columns] = cloudShift(segment, point.lat, point.long, observed, height, views[i]);
			let total = 0;
			let count = 0;
			for (const position of boxes[i]) {
				const line = Math.floor(position / segment.columns) + lines;
				const column = (position % segment.columns) + columns;
				if (line < 0 || line >= segment.lines || column < 0 || column >= segment.columns) continue;
				const value = albedo(segment, line, column);
				if (value === null) continue;
				total += value;
				count++;
			}
			const reflectance =
				count === 0 ? null : normalisedReflectance(total / count, sunGeometry(observed, point.lat, point.long));
			if (reflectance !== null) row[point.index] = Math.min(Math.round(reflectance * REFLECTANCE_SCALE), 32767);
		});
		(await this.slot(utcTime(scan))).set(utcDate(scan), row);
		this.dirtySlots.add(utcTime(scan));

		const label = scan + LABEL_DELAY_MS;
		const date = nzDate(new Date(label));
		const day = await this.day(date);
		let at = day.times.indexOf(label);
		if (at === -1) {
			at = day.times.findIndex((time) => time > label);
			if (at === -1) at = day.times.length;
			day.times.splice(at, 0, label);
			day.observed.splice(at, 0, observed);
			day.history.splice(at, 0, 0);
			for (const readings of Object.values(day.gxps)) {
				for (const values of [readings.ghi, readings.dni, readings.dhi]) values.splice(at, 0, null);
			}
		}
		day.observed[at] = observed;
		await this.workOut(date, at);
	}

	// A row's sunlight at every pixel, averaged over each GXP's, unless
	// what was kept of its scan has gone: then it's left as it was (false).
	private async workOut(date: string, row: number): Promise<boolean> {
		const day = await this.day(date);
		const scan = day.times[row] - LABEL_DELAY_MS;
		const own = (await this.slot(utcTime(scan))).get(utcDate(scan));
		if (!own) return false;
		const { days, current } = this.backgroundDays(scan);
		const history: Int16Array[] = [];
		for (const back of days) {
			for (let offset = -POOLED_SCANS; offset <= POOLED_SCANS; offset++) {
				const time = scan + offset * SCAN_MS - back * DAY_MS;
				const values = (await this.slot(utcTime(time))).get(utcDate(time));
				if (values) history.push(values);
			}
		}
		const readings = new Map<number, Irradiance | null>();
		this.views ??= this.points.map((point) => viewGeometry(point.lat, point.long, SUB_LONGITUDE_DEG));
		for (const [i, point] of this.points.entries()) {
			const reflectance = own[point.index];
			let reading: Irradiance | null = null;
			if (reflectance !== undefined && reflectance !== NO_READING) {
				let count = 0;
				for (const values of history) {
					const value = values[point.index];
					if (value !== undefined && value !== NO_READING) this.scratch[count++] = value;
				}
				const base = background(this.scratch, count);
				if (base !== null) {
					const sun = sunGeometry(day.observed[row], point.lat, point.long);
					const scattering = scatteringAngle(this.views[i], day.observed[row], point.lat, point.long);
					reading = irradiance(reflectance / REFLECTANCE_SCALE, base / REFLECTANCE_SCALE, sun, scattering);
				}
			}
			readings.set(point.index, reading);
		}

		for (const gxp of this.gxps) {
			let stored = day.gxps[gxp.id];
			if (!stored || stored.pixels !== gxp.takenAt) {
				// New, or its pixels have moved: none of its readings so far count.
				const empty = () => day.times.map(() => null);
				stored = day.gxps[gxp.id] = { pixels: gxp.takenAt, ghi: empty(), dni: empty(), dhi: empty() };
			}
			let weight = 0;
			const sums = { ghiWm2: 0, dniWm2: 0, dhiWm2: 0 };
			gxp.indices.forEach((index, i) => {
				const reading = readings.get(index);
				if (!reading) return;
				const pixelWeight = gxp.pixels[i].weight;
				weight += pixelWeight;
				sums.ghiWm2 += reading.ghiWm2 * pixelWeight;
				sums.dniWm2 += reading.dniWm2 * pixelWeight;
				sums.dhiWm2 += reading.dhiWm2 * pixelWeight;
			});
			stored.ghi[row] = weight === 0 ? null : Math.round(sums.ghiWm2 / weight);
			stored.dni[row] = weight === 0 ? null : Math.round(sums.dniWm2 / weight);
			stored.dhi[row] = weight === 0 ? null : Math.round(sums.dhiWm2 / weight);
		}
		day.history[row] = current;
		if (current < BACKGROUND_DAYS && !this.state.incomplete.includes(date)) this.state.incomplete.push(date);
		this.dirtyDays.add(date);
		return true;
	}

	// The days (back from the scan, so negative is after it) whose scans
	// count towards its background: the BACKGROUND_DAYS nearest it that have
	// been dealt with, or are stale, earlier ones first where they're as near;
	// and how many of them aren't stale, counting the scan's own day.
	private backgroundDays(scan: number): { days: number[]; current: number } {
		const days = [0];
		let current = 1;
		for (let back = 1; back < BACKGROUND_DAYS && days.length < BACKGROUND_DAYS; back++) {
			for (const day of [back, -back]) {
				if (days.length === BACKGROUND_DAYS) break;
				const then = scan - day * DAY_MS;
				if (dealtWith(this.state, then)) {
					days.push(day);
					current++;
				} else if (isStale(this.state, then)) {
					days.push(day);
				}
			}
		}
		return { days, current };
	}

	private boxesFor(segment: Segment): { pixels: number[][]; views: View[] } {
		const projection = projectionKey(segment);
		if (this.boxes?.projection !== projection) {
			this.boxes = {
				projection,
				pixels: this.points.map((point) => pixelsInBox(segment, point.lat, point.long, BOX_HALF_DEGREES)),
				views: this.points.map((point) => viewGeometry(point.lat, point.long, segment.subLongitude)),
			};
		}
		return this.boxes;
	}

	// How high, in km, the top of the cloud over each point is, from band 13
	// where its box sees cloud CLOUD_HEIGHT_KM up: how much colder than the
	// air there it is (see cloudTopKm). Null where band 13 has nothing.
	private cloudTops(ir: Segment, observed: number, views: View[]): (number | null)[] {
		const projection = projectionKey(ir);
		if (this.irBoxes?.projection !== projection) {
			// Each point's 2 km pixels, or the nearest if none's in its box.
			const pixels = this.points.map((point) => {
				const box = pixelsInBox(ir, point.lat, point.long, BOX_HALF_DEGREES);
				if (box.length > 0) return box;
				const { line, column } = lineColumn(ir, point.lat, point.long);
				return [(Math.round(line) - ir.firstLine) * ir.columns + Math.round(column) - 1];
			});
			this.irBoxes = { projection, pixels };
		}
		const boxes = this.irBoxes.pixels;
		return this.points.map((point, i) => {
			const [lines, columns] = cloudShift(ir, point.lat, point.long, observed, CLOUD_HEIGHT_KM, views[i]);
			let total = 0;
			let count = 0;
			for (const position of boxes[i]) {
				const line = Math.floor(position / ir.columns) + lines;
				const column = (position % ir.columns) + columns;
				if (line < 0 || line >= ir.lines || column < 0 || column >= ir.columns) continue;
				const kelvin = brightnessTemperature(ir, line, column);
				if (kelvin === null) continue;
				total += kelvin;
				count++;
			}
			return count === 0 ? null : cloudTopKm(total / count, observed);
		});
	}

	private async slot(time: string): Promise<SlotHistory> {
		let history = this.slots.get(time);
		if (history) {
			// Most recently used last.
			this.slots.delete(time);
			this.slots.set(time, history);
			return history;
		}
		const object = await this.bucket.get(backgroundKey(time));
		history = object ? decodeSlot(await object.arrayBuffer()) : new Map();
		this.slots.set(time, history);
		while (this.slots.size > MAX_CACHED_SLOTS) {
			const [oldest, evicted] = this.slots.entries().next().value!;
			this.slots.delete(oldest);
			if (this.dirtySlots.delete(oldest)) await this.writeSlot(oldest, evicted);
		}
		return history;
	}

	private async day(date: string): Promise<IrradianceDay> {
		let day = this.days.get(date);
		if (!day) {
			day = (await readJson<IrradianceDay>(this.bucket, irradianceKey(date))) ?? {
				revision: 0,
				times: [],
				observed: [],
				history: [],
				gxps: {},
			};
			this.days.set(date, day);
		}
		return day;
	}
}

function projectionKey(segment: Segment): string {
	const { subLongitude, columnFactor, lineFactor, columnOffset, lineOffset, firstLine, columns } = segment;
	return [subLongitude, columnFactor, lineFactor, columnOffset, lineOffset, firstLine, columns].join();
}

function utcDate(time: number): string {
	return new Date(time).toISOString().slice(0, 10);
}

function utcTime(time: number): string {
	return new Date(time).toISOString().slice(11, 16).replace(":", "");
}
