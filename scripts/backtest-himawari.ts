// Backtests the sunlight the Himawari job works out from Himawari's scans
// (src/himawari) against the dispatched solar farms' 5-minute output, from
// scans kept by scripts/himawari-scans.ts. Unlike `backtest:dispatch farms`,
// which reads JAXA's irradiance from Open-Meteo, it tests the API's own
// retrieval, and can try changes to it on the same scans:
//
//   npm run himawari-scans -- --from 2026-10-22 --to 2026-12-04
//   npm run backtest:himawari -- --from 2026-11-06 --to 2026-12-04
//   npm run backtest:himawari -- --from 2026-11-06 --to 2026-11-19 --height 1.5,0 --jaxa
//
// Each farm's 0.05° box is read from every scan, its background taken from
// the fortnight before as the job does once it's caught up, and its sunlight
// worked out with retrieval.ts's tables; the day's readings are then scaled
// for the sky, smoothed and blended as a GXP's are (src/production/blend.ts).
// The scans needed start 15 days before --from (UTC), for the backgrounds.
//
// --height lists cloud heights (km) to compare: each farm's box is read where
// the cloud shading it would be seen, if it were that high, as the job reads
// every pixel's with clouds 1.5 km up (src/himawari/parallax.ts); 0 reads the
// box over the farm.
// --jaxa adds JAXA's readings from Open-Meteo, and keeps every row to the
// days it has whole (Open-Meteo has had none since 20 November 2026).
//
// Farms are modelled as the API's farm array with each farm's layout, picked
// as whichever of fixed 25° north (the API's), 10° north, 10° east–west or a
// single-axis tracker fits its 10-minute output best on the first height:
// eight of them track. Each farm's output is compared with the model scaled
// by its own ratio, so layout and losses drop out and the weather's misses
// are left. Days a farm peaked under 60% of its capacity while the model had
// it over 80% (outages and curtailment), or had no output, are left out, and
// farms still commissioning, or held back in clear sky, are listed but left
// out of the summary (--skip).
//
// Options: --from and --to (NZ dates; default the 14 days to yesterday),
// --height (default 1.5), --jaxa, --skip <farm,farm> (default Kōwhai Park,
// Puna Komaru, Dannevirke: the first two commissioning through November 2026,
// and Dannevirke held to 1–2 MW for hours of clear sky some mornings),
// --cache <dir> (default .cache/himawari).
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { lineColumn, observedAt, pixelsInBox, type Segment } from "../src/himawari/hsd.ts";
import { CLOUD_HEIGHT_KM, cloudShift, viewGeometry } from "../src/himawari/parallax.ts";
import { background, BACKGROUND_DAYS, BOX_HALF_DEGREES, irradiance, normalisedReflectance, sunGeometry } from "../src/himawari/retrieval.ts";
import { LABEL_DELAY_MS, REFLECTANCE_SCALE, SCAN_MS } from "../src/himawari/store.ts";
import { blendIrradiance, skyFactors, smoothReadings, STEP_MS } from "../src/production/blend.ts";
import { arrayOutputMw, FARM } from "../src/production/estimate.ts";
import { type Facing, planeOfArrayWm2, type Sky, sunAt } from "../src/production/solar.ts";
import { averageMw, DISPATCH_URL, type DispatchDay, parseDispatch } from "./dispatch.ts";
import { cachedAlbedo, decodeScan, type PixelIndex, scanFile, trackerFacing } from "./himawari.ts";
import { correlation, getSeries, mean, median, nzDate, nzMidnight, shiftDate } from "./shared.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const STEPS_PER_DAY = DAY_MS / SCAN_MS;
// Scans this far either side of the time of day count towards the
// background, as in src/himawari/ingest.ts.
const POOLED_SCANS = 3;
// Where a scan's time is taken, as in src/himawari/ingest.ts.
const NZ_MIDDLE = { lat: -41, long: 174 };
const OUTAGE_PEAK_SHARE = 0.6;
const SKIES = [
	{ name: "cloudy", below: 0.4 },
	{ name: "partly cloudy", below: 0.6 },
	{ name: "sunny", below: Infinity },
];

const args = process.argv.slice(2);
const option = (name: string, fallback: string) => {
	const index = args.indexOf(`--${name}`);
	return index === -1 ? fallback : args.splice(index, 2)[1];
};
const flag = (name: string) => {
	const index = args.indexOf(`--${name}`);
	if (index !== -1) args.splice(index, 1);
	return index !== -1;
};
const to = option("to", shiftDate(nzDate(Date.now()), -1));
const from = option("from", shiftDate(to, -13));
const heights = option("height", String(CLOUD_HEIGHT_KM)).split(",").map(Number);
const cache = option("cache", ".cache/himawari");
const skip = new Set(option("skip", "Kōwhai Park,Puna Komaru,Dannevirke").split(",").filter(Boolean));
const withJaxa = flag("jaxa");
if (from > to || heights.some((h) => !(h >= 0)) || !existsSync(join(cache, "pixels.json"))) {
	console.error("Usage: npm run backtest:himawari -- [--from date] [--to date] [--height km,km...] [--jaxa] [--skip farm,farm] [--cache dir]");
	if (!existsSync(join(cache, "pixels.json"))) console.error(`No scans kept in ${cache}: run npm run himawari-scans first.`);
	process.exit(1);
}

const index: PixelIndex = JSON.parse(readFileSync(join(cache, "pixels.json"), "utf8"));
const projection = index.projection as Segment;
const kept = new Map(index.positions.map((position, i) => [position, i]));

// Every 10-minute scan from the start of the first background to the end of --to.
const first = nzMidnight(from) - (BACKGROUND_DAYS + 1) * DAY_MS;
const end = nzMidnight(shiftDate(to, 1));
const scans: number[] = [];
for (let scan = Math.floor(first / SCAN_MS) * SCAN_MS; scan < end; scan += SCAN_MS) scans.push(scan);
const T = scans.length;
const labels = scans.map((scan) => scan + LABEL_DELAY_MS);
const dates = labels.map(nzDate);

interface Farm {
	name: string;
	node: string;
	capacity: number;
	lat: number;
	long: number;
	box: number[];
	view: ReturnType<typeof viewGeometry>;
	// Normalised reflectance at each scan, for each height.
	reflectance: Float64Array[];
}

const dispatchDates: string[] = [];
for (let date = shiftDate(from, -1); date <= to; date = shiftDate(date, 1)) dispatchDates.push(date);
console.log(`${from} to ${to}: reading ${dispatchDates.length} days of dispatch and ${T} scan times`);
const dispatch = parseDispatch(await fetchAll<DispatchDay>(dispatchDates.map((date) => `${DISPATCH_URL}/${date}`)));
const farms: Farm[] = index.sites
	.filter((site) => dispatch.has(site.node))
	.map((site) => ({
		...site,
		box: pixelsInBox(projection, site.lat, site.long, BOX_HALF_DEGREES),
		view: viewGeometry(site.lat, site.long, projection.subLongitude),
		reflectance: heights.map(() => new Float64Array(T).fill(Number.NaN)),
	}));

// Each farm's box, moved for each height, at every kept scan.
const observed = new Float64Array(T).fill(Number.NaN);
let missing = 0;
let daylight = 0;
for (let k = 0; k < T; k++) {
	const path = join(cache, scanFile(scans[k]));
	const sunUp = sunGeometry(scans[k] + 9 * 60 * 1000, NZ_MIDDLE.lat, NZ_MIDDLE.long).cosZenith > 0.05;
	if (sunUp) daylight++;
	if (!existsSync(path)) {
		if (sunUp) missing++;
		continue;
	}
	const scan = decodeScan(readFileSync(path));
	observed[k] = observedAt({ ...projection, observed: scan.observed } as Segment, lineColumn(projection, NZ_MIDDLE.lat, NZ_MIDDLE.long).line);
	for (const farm of farms) {
		const sun = sunGeometry(observed[k], farm.lat, farm.long);
		heights.forEach((height, h) => {
			const [rows, columns] = cloudShift(projection, farm.lat, farm.long, observed[k], height, farm.view);
			let total = 0;
			let count = 0;
			for (const position of farm.box) {
				const i = kept.get(position + rows * projection.columns + columns);
				const value = i === undefined ? null : cachedAlbedo(scan, i);
				if (value === null) continue;
				total += value;
				count++;
			}
			const reflectance = count === 0 ? null : normalisedReflectance(total / count, sun);
			// Kept as the job keeps it, to four places.
			if (reflectance !== null) farm.reflectance[h][k] = Math.min(Math.round(reflectance * REFLECTANCE_SCALE), 32767) / REFLECTANCE_SCALE;
		});
	}
}
if (missing > 0.05 * daylight) {
	console.warn(
		`${missing} of ${daylight} daylight scans aren't kept: npm run himawari-scans -- --from ${new Date(first).toISOString().slice(0, 10)} --to ${new Date(end).toISOString().slice(0, 10)}`,
	);
}

// Sunlight at each scan, as the job works it out once it's caught up.
function retrieve(farm: Farm, reflectance: Float64Array): Sky[] {
	const out: Sky[] = [];
	const history = new Float64Array(BACKGROUND_DAYS * (2 * POOLED_SCANS + 1));
	for (let k = 0; k < T; k++) {
		out.push({ ghiWm2: Number.NaN, dniWm2: Number.NaN, dhiWm2: Number.NaN });
		if (Number.isNaN(reflectance[k])) continue;
		let count = 0;
		for (let back = 0; back < BACKGROUND_DAYS; back++) {
			// Today's later scans haven't happened yet.
			for (let offset = -POOLED_SCANS; offset <= (back === 0 ? 0 : POOLED_SCANS); offset++) {
				const value = reflectance[k - back * STEPS_PER_DAY + offset];
				if (value !== undefined && !Number.isNaN(value)) history[count++] = value;
			}
		}
		const base = background(history, count);
		if (base === null) continue;
		const sky = irradiance(reflectance[k], base, sunGeometry(observed[k], farm.lat, farm.long));
		out[k] = { ghiWm2: Math.round(sky.ghiWm2), dniWm2: Math.round(sky.dniWm2), dhiWm2: Math.round(sky.dhiWm2) };
	}
	return out;
}

// Each NZ day's readings scaled for the sky, smoothed and blended onto its
// 10-minute steps, as production does with a GXP's (see src/production/weather.ts).
function asProduction(farm: Farm, readings: Sky[]): Sky[] {
	const out: Sky[] = readings.map(() => ({ ghiWm2: 0, dniWm2: 0, dhiWm2: 0 }));
	for (let date = shiftDate(from, -1); date <= to; date = shiftDate(date, 1)) {
		const day = dates.flatMap((d, k) => (d === date ? [k] : []));
		if (day.length === 0) continue;
		const times = day.map((k) => labels[k]);
		const component = (key: keyof Sky) => day.map((k) => (Number.isNaN(readings[k][key]) ? null : readings[k][key]));
		const factors = skyFactors(times, component("ghiWm2"), farm.lat, farm.long);
		for (const key of ["ghiWm2", "dniWm2", "dhiWm2"] as const) {
			const corrected = component(key).map((value, i) => (value === null ? null : value * factors[i]));
			const { irradianceWm2 } = blendIrradiance(times, smoothReadings(times, corrected), times, times.map(() => 0), corrected);
			day.forEach((k, i) => {
				out[k][key] = sunAt(labels[k], farm.lat, farm.long).elevationDeg > 0 ? irradianceWm2[i] : 0;
			});
		}
	}
	return out;
}

type Layout = "fixed 25° N" | "fixed 10° N" | "10° east-west" | "tracker";
const LAYOUTS: Layout[] = ["fixed 25° N", "fixed 10° N", "10° east-west", "tracker"];
function farmMw(layout: Layout, capacity: number, sky: Sky, time: number, farm: Farm, temperatureC: number): number {
	const sun = sunAt(time, farm.lat, farm.long);
	const output = (mw: number, facing: Facing) => arrayOutputMw(mw, planeOfArrayWm2(sky, sun, facing), temperatureC, FARM);
	switch (layout) {
		case "fixed 25° N":
			return output(capacity, FARM);
		case "fixed 10° N":
			return output(capacity, { tiltDeg: 10, azimuthDeg: 0 });
		case "10° east-west":
			return output(capacity / 2, { tiltDeg: 10, azimuthDeg: 90 }) + output(capacity / 2, { tiltDeg: 10, azimuthDeg: 270 });
		case "tracker":
			return output(capacity, trackerFacing(sun));
	}
}

// Temperatures at each farm.
const temperatureSeries = await getSeries(
	"https://historical-forecast-api.open-meteo.com/v1/forecast",
	"hourly",
	farms,
	{ hourly: "temperature_2m", start_date: shiftDate(from, -1), end_date: shiftDate(to, 1), timezone: "GMT", timeformat: "unixtime" },
	0,
);
const temperatures = temperatureSeries.map((series) => {
	const times = series.time.map((seconds) => seconds * 1000);
	const values = series.temperature_2m as number[];
	return labels.map((time) => {
		const k = Math.min(Math.max(Math.floor((time - times[0]) / 3_600_000) + 1, 1), times.length - 1);
		return values[k - 1] + ((time - times[k - 1]) / (times[k] - times[k - 1])) * (values[k] - values[k - 1]);
	});
});

// JAXA's readings at each farm, from Open-Meteo, on the scans' labels.
let jaxa: Sky[][] | null = null;
if (withJaxa) {
	const series = await getSeries(
		"https://satellite-api.open-meteo.com/v1/archive",
		"hourly",
		farms,
		{
			hourly: "shortwave_radiation_instant,direct_normal_irradiance_instant,diffuse_radiation_instant",
			temporal_resolution: "native",
			models: "jma_jaxa_himawari",
			start_date: shiftDate(from, -1),
			end_date: [shiftDate(to, 1), new Date().toISOString().slice(0, 10)].sort()[0],
			timeformat: "unixtime",
		},
		1,
	);
	jaxa = series.map((point) => {
		const at = new Map(point.time.map((seconds, i) => [seconds * 1000, i]));
		const value = (key: string, time: number) => {
			const i = at.get(time);
			const v = i === undefined ? null : point[key][i];
			return v === null || v === undefined ? Number.NaN : v;
		};
		return labels.map((time) => ({
			ghiWm2: value("shortwave_radiation_instant", time),
			dniWm2: value("direct_normal_irradiance_instant", time),
			dhiWm2: value("diffuse_radiation_instant", time),
		}));
	});
}

const variants = [
	...heights.map((height) => (height === CLOUD_HEIGHT_KM ? "the API's retrieval" : height === 0 ? "no parallax" : `cloud ${height} km up`)),
	...(jaxa ? ["JAXA (Open-Meteo)"] : []),
];
const inRange = (k: number) => dates[k] >= from && dates[k] <= to;

interface Score {
	ratio: number;
	tenMinuteMiss: number;
	dailyMiss: number;
	tenMinuteR: number;
	dailyR: number;
	days: Map<string, [number, number]>;
}

interface FarmResult {
	farm: Farm;
	layout: Layout;
	leftOut: string[];
	clearness: Map<string, number>;
	scores: (Score | null)[];
}

const results: FarmResult[] = [];
for (const [f, farm] of farms.entries()) {
	const output = dispatch.get(farm.node)!;
	const observedMw = labels.map((time, k) => (inRange(k) ? averageMw(output, time - STEP_MS / 2, time + STEP_MS / 2) : null));
	if (Math.max(...observedMw.map((mw) => mw ?? 0)) < 0.1 * farm.capacity) continue;
	const readings = farm.reflectance.map((reflectance) => retrieve(farm, reflectance));
	if (jaxa) readings.push(jaxa[f]);
	const skies = readings.map((r) => asProduction(farm, r));
	const model = (layout: Layout, sky: Sky[]) => labels.map((time, k) => farmMw(layout, farm.capacity, sky[k], time, farm, temperatures[f][k]));

	// Days JAXA has whole, if it's compared.
	const jaxaDays = new Set<string>();
	if (jaxa) {
		const counts = new Map<string, [number, number]>();
		labels.forEach((time, k) => {
			if (!inRange(k) || sunAt(time, farm.lat, farm.long).elevationDeg < 5) return;
			const c = counts.get(dates[k]) ?? [0, 0];
			c[1]++;
			if (!Number.isNaN(jaxa[f][k].ghiWm2)) c[0]++;
			counts.set(dates[k], c);
		});
		for (const [date, [have, all]] of counts) if (have >= 0.9 * all) jaxaDays.add(date);
	}

	const usable = (k: number, mw: number[], leftOut: Set<string>) =>
		inRange(k) && observedMw[k] !== null && !leftOut.has(dates[k]) && (!jaxa || jaxaDays.has(dates[k])) && (mw[k] > 0 || observedMw[k]! > 0.01 * farm.capacity);
	const score = (mw: number[], leftOut: Set<string>): Score | null => {
		const rows = labels.flatMap((_, k) => (usable(k, mw, leftOut) ? [k] : []));
		if (rows.length === 0) return null;
		const o = rows.map((k) => Math.max(observedMw[k]!, 0));
		const m = rows.map((k) => mw[k]);
		const ratio = o.reduce((a, b) => a + b, 0) / m.reduce((a, b) => a + b, 0);
		const days = new Map<string, [number, number]>();
		rows.forEach((k, i) => {
			const day = days.get(dates[k]) ?? [0, 0];
			day[0] += o[i];
			day[1] += m[i];
			days.set(dates[k], day);
		});
		const total = o.reduce((a, b) => a + b, 0);
		return {
			ratio,
			tenMinuteMiss: o.reduce((sum, value, i) => sum + Math.abs(value - ratio * m[i]), 0) / total,
			dailyMiss: [...days.values()].reduce((sum, [a, b]) => sum + Math.abs(a - ratio * b), 0) / total,
			tenMinuteR: correlation(o, m),
			dailyR: correlation([...days.values()].map(([a]) => a), [...days.values()].map(([, b]) => b)),
			days,
		};
	};

	// The layout that fits best, and the days to leave out, on the first height.
	const none = new Set<string>();
	const fits = LAYOUTS.map((layout) => ({ layout, mw: model(layout, skies[0]) }));
	const best = fits.reduce((a, b) => ((score(b.mw, none)?.tenMinuteMiss ?? Infinity) < (score(a.mw, none)?.tenMinuteMiss ?? Infinity) ? b : a));
	const leftOut = new Set<string>();
	for (let date = from; date <= to; date = shiftDate(date, 1)) {
		const day = labels.flatMap((_, k) => (dates[k] === date ? [k] : []));
		const outputs = day.map((k) => observedMw[k]).filter((mw): mw is number => mw !== null);
		const modelled = day.map((k) => best.mw[k]);
		if (outputs.length < 0.5 * day.length || (Math.max(...outputs) < OUTAGE_PEAK_SHARE * farm.capacity && Math.max(...modelled) > 0.8 * farm.capacity)) leftOut.add(date);
	}
	// Days by how clear the first height had them.
	const clearness = new Map<string, number>();
	for (let date = from; date <= to; date = shiftDate(date, 1)) {
		let ground = 0;
		let top = 0;
		labels.forEach((time, k) => {
			if (dates[k] !== date) return;
			const sun = sunAt(time, farm.lat, farm.long);
			if (sun.elevationDeg <= 0) return;
			ground += skies[0][k].ghiWm2;
			top += sun.extraterrestrialWm2 * Math.sin((sun.elevationDeg * Math.PI) / 180);
		});
		clearness.set(date, ground / top);
	}
	results.push({ farm, layout: best.layout, leftOut: [...leftOut], clearness, scores: skies.map((sky) => score(model(best.layout, sky), leftOut)) });
	process.stdout.write(".");
}

const pct = (share: number) => `${(share * 100).toFixed(1)}%`;
console.log(`\n\nFarms, ${from} to ${to}${jaxa ? ", days JAXA has whole" : ""}. Misses are against each farm's own ratio of output to model.`);
console.log(`farm                     MW  layout          left out ${variants.map((v) => `| ${v.slice(0, 26).padEnd(26)}`).join(" ")}`);
console.log(`${" ".repeat(56)}${variants.map(() => "|  ratio 10-min  daily    r  ").join(" ")}`);
for (const r of results) {
	const cells = r.scores.map((s) => (s ? `| ${s.ratio.toFixed(2).padStart(6)} ${pct(s.tenMinuteMiss).padStart(6)} ${pct(s.dailyMiss).padStart(6)} ${s.tenMinuteR.toFixed(2)}` : `| ${"–".padStart(26)}`));
	console.log(`${(skip.has(r.farm.name) ? `${r.farm.name}*` : r.farm.name).slice(0, 22).padEnd(22)} ${r.farm.capacity.toFixed(0).padStart(4)}  ${r.layout.padEnd(14)} ${String(r.leftOut.length).padStart(8)}  ${cells.join("  ")}`);
}

const counted = results.filter((r) => !skip.has(r.farm.name));
console.log(`\n${counted.length} farms${skip.size > 0 ? ` (not those marked *: ${[...skip].join(", ")})` : ""}:`);
console.log(`${"".padEnd(28)}  10-min miss      daily miss       10-min r  daily r  ratio   by sky vs own ratio (${SKIES.map((s) => s.name).join(" / ")})`);
variants.forEach((variant, v) => {
	const scored = counted.flatMap((r) => (r.scores[v] ? [{ r, s: r.scores[v]! }] : []));
	if (scored.length === 0) return;
	const bySky = SKIES.map((sky, i) => {
		let o = 0;
		let m = 0;
		for (const { r, s } of scored) {
			for (const [date, [a, b]] of s.days) {
				const clearness = r.clearness.get(date)!;
				if (clearness < sky.below && (i === 0 || clearness >= SKIES[i - 1].below)) {
					o += a;
					m += b * s.ratio;
				}
			}
		}
		return m > 0 ? (o / m).toFixed(2) : "–";
	});
	const of = (pick: (s: Score) => number) => scored.map(({ s }) => pick(s));
	console.log(
		`  ${variant.padEnd(26)}  ${pct(mean(of((s) => s.tenMinuteMiss))).padStart(6)} (med ${pct(median(of((s) => s.tenMinuteMiss))).padStart(5)})  ${pct(mean(of((s) => s.dailyMiss))).padStart(5)} (med ${pct(median(of((s) => s.dailyMiss))).padStart(5)})  ${median(of((s) => s.tenMinuteR)).toFixed(3).padStart(8)}  ${median(of((s) => s.dailyR)).toFixed(3).padStart(7)}  ${median(of((s) => s.ratio)).toFixed(2).padStart(5)}   ${bySky.join(" / ")}`,
	);
});
console.log("  Layouts are picked on the first height. Left out: days a farm peaked under 60% of its capacity while the model had it over 80%, or had too little output.");

// JSON from each URL, a few at a time.
async function fetchAll<T>(urls: string[]): Promise<T[]> {
	const results: T[] = new Array(urls.length);
	let next = 0;
	const worker = async () => {
		while (next < urls.length) {
			const i = next++;
			const res = await fetch(urls[i]);
			if (!res.ok) throw new Error(`${urls[i]}: ${res.status}`);
			results[i] = (await res.json()) as T;
		}
	};
	await Promise.all(Array.from({ length: 6 }, worker));
	return results;
}

