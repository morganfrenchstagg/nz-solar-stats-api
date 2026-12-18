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
// every pixel's with clouds 1.5 km up when it hasn't band 13
// (src/himawari/parallax.ts); 0 reads the box over the farm. With band 13,
// the job reads them as --ir and --bt-height 6 do.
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
// --roofs tests against PVOutput rooftops instead: the 5-minute output
// scripts/pvoutput-status.ts keeps (in --pvoutput, default .cache/pvoutput),
// at the roofs the scans were kept for (himawari-scans --sites):
//
//   npm run backtest:himawari -- --roofs --from 2025-12-11 --to 2026-12-04
//
// --stations <dir> tests the sunlight itself against MetService's weather
// station pyranometers, kept in <dir> as the stations API returns them
// (catalog.json and days/<id>-<date>.json): each scan against the station's
// 1-minute GHI around it, at stations whose box has every pixel kept.
//
// Each roof is modelled facing the way it says it does, with its own panel
// and inverter sizes, and its output is read on whichever clock fits best:
// NZ time, or NZST or NZDT all year. Days it reported nothing, or output
// next to nothing while the model had it in sun, are left out, and roofs
// whose 10-minute output correlates under 0.8 with the model are listed but
// left out of the summary.
//
// Misses are scored over each scan's 10 minutes, each half-hour and hour,
// and each NZ day: the misses of each window's total, as a share of the
// output. After the summary, sites within 20 km of each other are pooled, as
// a GXP pools its rooftops (each site's output and model as shares of its
// capacity, summed), and scored the same way next to the same sites one at a
// time. What one roof misses its neighbours mostly don't, so the pooled
// misses are nearer what a GXP's estimate misses.
//
// Then a table of output over the model (each site's model scaled by its
// own ratio) by the satellite's clear-sky index and the sun's height, over
// the whole range and by season, from the first height. It's
// binned by the satellite's own reading, as a correction to that reading
// would be, so it shows where to make one: where the readings come out too
// dark or too bright, or the array model misses at that sun height.
//
// --ir <dir> reads band 13 (10.4 µm infrared) from scans kept by
// `himawari-scans -- --band 13 --like <this cache>`, as each site's
// brightness temperature where its first height's box is read. With
// --bt-height <km> it adds a variant that reads each scan at whichever
// --height is nearest the cloud's top: how much colder it is than the air
// near the ground, at 6.5 K a km, up to <km>. That's as the job reads them
// (--height 1.5,0,0.5,1,2,2.5,3,4,5,6 --bt-height 6), with the air as New
// Zealand's for the month (cloudTopKm). Against PVOutput roofs and farms,
// December–February and June–August 2026, then April and November held
// out, it cut the 10-minute to hourly misses by 0.15–0.35 points. Before that
// was settled: --bt-air <°C> takes the air as that, or "forecast" as the
// forecast's at the site; --bt-background "own" or "first" moves only cloudy
// scans (a cloud index of at least --bt-cloudy, default 0.2, at the first
// height), set against the background of the box read or the first
// height's, rather than one history of what was read ("read"). Both did
// about as well, the forecast's air no better.
//
// Options: --from and --to (NZ dates; default the 14 days to yesterday),
// --height (default 1.5), --max-tan-zenith (how far the shadow's taken to
// reach with the sun low; default the API's), --rows <prefix> (write each
// scored 10 minutes, with the model with light reflected off the glass, and
// with none and all of the direct sun reaching the panels, the air's
// temperature, band 13's, and the model at each other height and with
// --bt-height, to <prefix>-rows.csv and the sites to <prefix>-sites.csv), --tables
// <file> (retrieval tables to try, see trial below), --jaxa,
// --roofs, --pvoutput <dir>, --skip
// <site,site> (farms' names or roofs' system ids; for farms the default is
// Kōwhai Park, Puna Komaru, Dannevirke: the first two commissioning through
// November 2026, and Dannevirke held to 1–2 MW for hours of clear sky some
// mornings), --cache <dir> (default .cache/himawari), --ir <dir>,
// --bt-height <km>, --bt-air <°C|forecast>, --bt-background <read|own|first>,
// --bt-cloudy <index>.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { lineColumn, observedAt, pixelsInBox, type Segment } from "../src/himawari/hsd.ts";
import {
	CLOUD_HEIGHT_KM,
	cloudShift,
	cloudTopKm,
	LAPSE_K_PER_KM,
	scatteringAngle,
	viewGeometry,
} from "../src/himawari/parallax.ts";
import {
	background,
	BACKGROUND_DAYS,
	BOX_HALF_DEGREES,
	clearSkyGhi,
	cloudIndex,
	irradiance,
	normalisedReflectance,
	type RetrievalTables,
	sunGeometry,
	TABLES,
} from "../src/himawari/retrieval.ts";
import { LABEL_DELAY_MS, REFLECTANCE_SCALE, SCAN_MS } from "../src/himawari/store.ts";
import { blendIrradiance, resample, skyFactors, smoothReadings, STEP_MS } from "../src/production/blend.ts";
import { arrayOutputMw, beamShare, FARM, ROOFTOP } from "../src/production/estimate.ts";
import { type Facing, planeOfArrayWm2, type Sky, sunAt } from "../src/production/solar.ts";
import { averageMw, DISPATCH_URL, type DispatchDay, parseDispatch } from "./dispatch.ts";
import {
	brightnessTemperature,
	cachedAlbedo,
	decodeIrScan,
	decodeScan,
	type PixelIndex,
	scanFile,
	trackerFacing,
} from "./himawari.ts";
import type { CachedSystem } from "./pvoutput-status.ts";
import { averageWatts, CLOCKS, parseStatus, type Status, statusIntervals } from "./pvoutput.ts";
import {
	correlation,
	getSeries,
	mean,
	median,
	nearbyGroups,
	nzDate,
	nzMidnight,
	shiftDate,
	windowMiss,
} from "./shared.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const STEPS_PER_DAY = DAY_MS / SCAN_MS;
// Scans this far either side of the time of day count towards the
// background, as in src/himawari/ingest.ts.
const POOLED_SCANS = 3;
// Where a scan's time is taken, as in src/himawari/ingest.ts.
const NZ_MIDDLE = { lat: -41, long: 174 };
const OUTAGE_PEAK_SHARE = 0.6;
// Roofs whose output follows the model less closely than this are left out
// of the summary: shaded, mislocated or misdescribed.
const MIN_ROOF_R = 0.8;
// Sites within this of each other are pooled (see the groups after the
// summary). One roof's hourly misses correlate 0.42 with another's within
// 5 km, 0.19 at 5–15 km and under 0.1 further away (the year to December
// 2026), so most of what one roof misses cancels out across a group, as it
// does across a GXP's rooftops.
const POOL_KM = 20;
// Bearings for the ways PVOutput says roofs face; east–west is split evenly.
const ROOF_AZIMUTHS: Record<string, number[]> = {
	N: [0],
	NE: [45],
	E: [90],
	SE: [135],
	S: [180],
	SW: [225],
	W: [270],
	NW: [315],
	EW: [90, 270],
};
// The table's bins: the satellite's clear-sky index and the sun's height.
const CLEAR_SKY_BINS = [0, 0.3, 0.5, 0.7, 0.85, Infinity];
const ELEVATION_BINS = [5, 15, 30, 45, 60, 90];
const SEASONS = ["summer", "autumn", "winter", "spring"];
const seasonOf = (date: string) => SEASONS[Math.floor((Number(date.slice(5, 7)) % 12) / 3)];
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
const maxOf = (values: number[]) => values.reduce((a, b) => Math.max(a, b), -Infinity);
const to = option("to", shiftDate(nzDate(Date.now()), -1));
const from = option("from", shiftDate(to, -13));
const heights = option("height", String(CLOUD_HEIGHT_KM)).split(",").map(Number);
const cache = option("cache", ".cache/himawari");
const withJaxa = flag("jaxa");
const withRoofs = flag("roofs");
const pvoutput = option("pvoutput", ".cache/pvoutput");
// MetService's weather stations, kept as catalog.json and days/<id>-<date>.json
// (the stations API's own responses): each station's pyranometer, 1-minute
// mean W/m² on a level sensor, against the readings' GHI at its box.
const stationsFrom = option("stations", "");
const withStations = stationsFrom !== "";
const maxTanZenith = option("max-tan-zenith", "");
const rowsTo = option("rows", "");
// Band 13's scans (10.4 µm infrared), kept by himawari-scans --band 13 at the
// 2 km pixels covering this cache's: each site's brightness temperature is
// read where its band 2 box is read at the first height.
const irCache = option("ir", "");
const btCap = option("bt-height", "");
const btCloudy = Number(option("bt-cloudy", "0.2"));
// The air's temperature near the ground, for how high a cloud's top is: NZ's
// for the month, as the job takes it, the forecast's, or a fixed °C.
const btAir = option("bt-air", "monthly");
// Which background a scan read at the cloud top's height is set against:
// "read" one history of every scan as read at its top's height, as the job
// keeps; or, moving only cloudy scans, "own" the background of the box read,
// or "first" the first height's box's.
const btBackground = option("bt-background", "read");
// Tables to try in place of the API's: any of its parts, and optionally
// "months", a set for each NZ month ("2026-01") used for that month's scans
// (fitted without it, to score it held out).
const tablesFrom = option("tables", "");
type TrialTables = Partial<RetrievalTables> & { months?: Record<string, Partial<RetrievalTables>> };
const trial: TrialTables = tablesFrom ? JSON.parse(readFileSync(tablesFrom, "utf8")) : {};
const { months: trialMonths, ...trialAll } = trial;
const allTables: RetrievalTables = { ...TABLES, ...trialAll };
const monthTables = new Map(
	Object.entries(trialMonths ?? {}).map(([month, tables]) => [month, { ...allTables, ...tables }]),
);
// Martin and Ruiz's a_r for glass, for the model with light reflected off it
// written with --rows.
const ANGULAR_LOSS = 0.16;
const skip = new Set(
	option("skip", withRoofs ? "" : "Kōwhai Park,Puna Komaru,Dannevirke")
		.split(",")
		.filter(Boolean),
);
const badBt =
	(btCap !== "" && !irCache) ||
	!["read", "own", "first"].includes(btBackground) ||
	!(btAir === "monthly" || btAir === "forecast" || Number.isFinite(Number(btAir)));
if (from > to || heights.some((h) => !(h >= 0)) || !existsSync(join(cache, "pixels.json")) || badBt) {
	console.error(
		"Usage: npm run backtest:himawari -- [--from date] [--to date] [--height km,km...] [--max-tan-zenith n] [--rows prefix] [--tables file] [--jaxa] [--roofs] [--stations dir] [--pvoutput dir] [--skip site,site] [--cache dir] [--ir dir [--bt-height km] [--bt-air °C|forecast] [--bt-background read|own|first] [--bt-cloudy index]]",
	);
	if (!existsSync(join(cache, "pixels.json")))
		console.error(`No scans kept in ${cache}: run npm run himawari-scans first.`);
	process.exit(1);
}

const index: PixelIndex = JSON.parse(readFileSync(join(cache, "pixels.json"), "utf8"));
const projection = index.projection as Segment;
const kept = new Map(index.positions.map((position, i) => [position, i]));
const irIndex: PixelIndex | null = irCache ? JSON.parse(readFileSync(join(irCache, "pixels.json"), "utf8")) : null;
const irProjection = irIndex?.projection as Segment | undefined;
const irKept = new Map(irIndex?.positions.map((position, i) => [position, i]) ?? []);

// Every 10-minute scan from the start of the first background to the end of --to.
const first = nzMidnight(from) - (BACKGROUND_DAYS + 1) * DAY_MS;
const end = nzMidnight(shiftDate(to, 1));
const scans: number[] = [];
for (let scan = Math.floor(first / SCAN_MS) * SCAN_MS; scan < end; scan += SCAN_MS) scans.push(scan);
const T = scans.length;
const labels = scans.map((scan) => scan + LABEL_DELAY_MS);
const dates = labels.map(nzDate);

const inRange = (k: number) => dates[k] >= from && dates[k] <= to;

// The windows misses are scored over, by which each scan falls in: its own
// 10 minutes, the half-hour and hour of its label, and its NZ date.
const WINDOWS: { name: string; key: (k: number) => number | string }[] = [
	{ name: "10-min", key: (k) => k },
	{ name: "30-min", key: (k) => Math.floor(labels[k] / (30 * 60 * 1000)) },
	{ name: "hourly", key: (k) => Math.floor(labels[k] / (60 * 60 * 1000)) },
	{ name: "daily", key: (k) => dates[k] },
];

// A place the retrieval is tested at: a farm or a roof.
interface Site {
	name: string;
	// Its output's limit, MW: a farm's capacity, a roof's inverter.
	capacity: number;
	lat: number;
	long: number;
	box: number[];
	view: ReturnType<typeof viewGeometry>;
	// Normalised reflectance at each scan, for each height.
	reflectance: Float64Array[];
	// With --ir, the 2 km pixels of its box, and the brightness temperature
	// at each scan (K), read where the first height reads band 2.
	irBox: number[];
	bt: Float64Array;
	// Ways of reading and modelling its output; the best fit on the first
	// height is kept.
	fits: Fit[];
	// Whether a day's output (MW, at its daylight scans) was an outage, not
	// the weather, against the model's.
	outage: (outputs: number[], modelled: number[]) => boolean;
}

interface Fit {
	name: string;
	// Output over each scan's 10 minutes in range, MW.
	outputMw: (number | null)[];
	// With `options`, the model with light reflected off the glass, or with
	// another share of the direct sun reaching the panels.
	model: (sky: Sky, time: number, temperatureC: number, options?: ModelOptions) => number;
	// The light on its panels (W/m², averaged over the ways they face) with
	// this share of the direct sun reaching them, and its panels per inverter:
	// written with --rows, so panel terms can be refitted from them.
	poa?: (sky: Sky, time: number, beamShare: number) => number;
	dcToAc?: number;
}

function placed(lat: number, long: number) {
	return {
		lat,
		long,
		box: pixelsInBox(projection, lat, long, BOX_HALF_DEGREES),
		view: viewGeometry(lat, long, projection.subLongitude),
		reflectance: heights.map(() => new Float64Array(T).fill(Number.NaN)),
		irBox: irProjection ? irBoxOf(irProjection, lat, long) : [],
		bt: new Float64Array(T).fill(Number.NaN),
	};
}

// The infrared pixels in a site's box, or the nearest if none.
function irBoxOf(segment: Segment, lat: number, long: number): number[] {
	const box = pixelsInBox(segment, lat, long, BOX_HALF_DEGREES);
	if (box.length > 0) return box;
	const { line, column } = lineColumn(segment, lat, long);
	return [(Math.round(line) - segment.firstLine) * segment.columns + Math.round(column) - 1];
}

interface ModelOptions {
	angularLoss?: number;
	beamShare?: number;
}

type Layout = "fixed 25° N" | "fixed 10° N" | "10° east-west" | "tracker";
const LAYOUTS: Layout[] = ["fixed 25° N", "fixed 10° N", "10° east-west", "tracker"];
function farmMw(
	layout: Layout,
	capacity: number,
	sky: Sky,
	time: number,
	farm: { lat: number; long: number },
	temperatureC: number,
	{ angularLoss, beamShare: share }: ModelOptions = {},
): number {
	const sun = sunAt(time, farm.lat, farm.long);
	// Trackers turn back from each other's shade, which their facing has.
	const options = { angularLoss, beamShare: share ?? (layout === "tracker" ? 1 : beamShare(FARM, sun)) };
	const output = (mw: number, facing: Facing) =>
		arrayOutputMw(mw, planeOfArrayWm2(sky, sun, facing, options), temperatureC, FARM);
	switch (layout) {
		case "fixed 25° N":
			return output(capacity, FARM);
		case "fixed 10° N":
			return output(capacity, { tiltDeg: 10, azimuthDeg: 0 });
		case "10° east-west":
			return (
				output(capacity / 2, { tiltDeg: 10, azimuthDeg: 90 }) + output(capacity / 2, { tiltDeg: 10, azimuthDeg: 270 })
			);
		case "tracker":
			return output(capacity, trackerFacing(sun));
	}
}

// The light on a farm's panels in a layout, averaged over its facings.
function farmPoaWm2(
	layout: Layout,
	sky: Sky,
	time: number,
	farm: { lat: number; long: number },
	share: number,
): number {
	const sun = sunAt(time, farm.lat, farm.long);
	const on = (facing: Facing) => planeOfArrayWm2(sky, sun, facing, { beamShare: share });
	switch (layout) {
		case "fixed 25° N":
			return on(FARM);
		case "fixed 10° N":
			return on({ tiltDeg: 10, azimuthDeg: 0 });
		case "10° east-west":
			return (on({ tiltDeg: 10, azimuthDeg: 90 }) + on({ tiltDeg: 10, azimuthDeg: 270 })) / 2;
		case "tracker":
			return on(trackerFacing(sun));
	}
}

// The dispatched farms, each modelled in every layout.
async function farmSites(): Promise<Site[]> {
	const dispatchDates: string[] = [];
	for (let date = shiftDate(from, -1); date <= to; date = shiftDate(date, 1)) dispatchDates.push(date);
	console.log(`${from} to ${to}: reading ${dispatchDates.length} days of dispatch and ${T} scan times`);
	const dispatch = parseDispatch(await fetchAll<DispatchDay>(dispatchDates.map((date) => `${DISPATCH_URL}/${date}`)));
	return index.sites
		.filter((farm) => dispatch.has(farm.node))
		.map((farm) => {
			const output = dispatch.get(farm.node)!;
			const outputMw = labels.map((time, k) =>
				inRange(k) ? averageMw(output, time - STEP_MS / 2, time + STEP_MS / 2) : null,
			);
			return {
				name: farm.name,
				capacity: farm.capacity,
				...placed(farm.lat, farm.long),
				fits: LAYOUTS.map((layout) => ({
					name: layout,
					outputMw,
					model: (sky: Sky, time: number, temperatureC: number, options?: ModelOptions) =>
						farmMw(layout, farm.capacity, sky, time, farm, temperatureC, options),
					poa: (sky: Sky, time: number, share: number) => farmPoaWm2(layout, sky, time, farm, share),
					dcToAc: FARM.dcToAc,
				})),
				outage: (outputs, modelled) =>
					maxOf(outputs) < OUTAGE_PEAK_SHARE * farm.capacity && maxOf(modelled) > 0.8 * farm.capacity,
			};
		});
}

// The PVOutput roofs the scans were kept for, each read on every clock.
function roofSites(): Site[] {
	const systems = new Map(
		(JSON.parse(readFileSync(join(pvoutput, "systems.json"), "utf8")) as CachedSystem[]).map((system) => [
			system.systemId,
			system,
		]),
	);
	console.log(`${from} to ${to}: reading PVOutput roofs and ${T} scan times`);
	const sites: Site[] = [];
	for (const roof of index.roofs ?? []) {
		const system = systems.get(roof.name);
		if (!system) continue;
		const statuses: Status[] = [];
		for (let date = shiftDate(from, -1); date <= shiftDate(to, 1); date = shiftDate(date, 1)) {
			const path = join(pvoutput, "status", system.systemId, `${date}.txt`);
			if (existsSync(path)) statuses.push(...parseStatus(readFileSync(path, "utf8")));
		}
		if (statuses.length === 0) continue;
		// Its own panels and inverter, unless the inverter's rating can't be
		// the whole system's (microinverters, or a battery's).
		const panelsMw = system.sizeW / 1e6;
		const inverterW = system.inverterW ?? 0;
		const inverterMw =
			inverterW >= 0.4 * system.sizeW && inverterW <= 1.6 * system.sizeW ? inverterW / 1e6 : panelsMw / ROOFTOP.dcToAc;
		const array = { ...ROOFTOP, dcToAc: panelsMw / inverterMw };
		const azimuths = ROOF_AZIMUTHS[system.orientation] ?? [0];
		const tiltDeg = system.tiltDegrees ?? 20;
		const model = (sky: Sky, time: number, temperatureC: number, options: ModelOptions = {}) => {
			const sun = sunAt(time, system.lat, system.long);
			let mw = 0;
			for (const azimuthDeg of azimuths) {
				const irradiance = planeOfArrayWm2(sky, sun, { tiltDeg, azimuthDeg }, options);
				mw += arrayOutputMw(inverterMw / azimuths.length, irradiance, temperatureC, array);
			}
			return mw;
		};
		sites.push({
			name: `${system.systemId} ${system.name}`,
			capacity: inverterMw,
			...placed(system.lat, system.long),
			fits: CLOCKS.map((clock) => {
				const intervals = statusIntervals(statuses, clock, system.statusIntervalMin ?? 5);
				return {
					name: `${system.orientation} ${tiltDeg}°, ${clock}`,
					outputMw: labels.map((time, k) => {
						const watts = inRange(k) ? averageWatts(intervals, time - STEP_MS / 2, time + STEP_MS / 2) : null;
						return watts === null ? null : watts / 1e6;
					}),
					model,
					poa: (sky: Sky, time: number, share: number) => {
						const sun = sunAt(time, system.lat, system.long);
						let total = 0;
						for (const azimuthDeg of azimuths)
							total += planeOfArrayWm2(sky, sun, { tiltDeg, azimuthDeg }, { beamShare: share });
						return total / azimuths.length;
					},
					dcToAc: array.dcToAc,
				};
			}),
			outage: (outputs, modelled) => maxOf(outputs) < 0.02 * inverterMw && maxOf(modelled) > 0.2 * inverterMw,
		});
	}
	return sites;
}

// MetService's stations with a pyranometer whose box the scans were kept for.
function stationSites(): Site[] {
	const catalog: { station_id: string; name: string; latitude: number; longitude: number }[] = JSON.parse(
		readFileSync(join(stationsFrom, "catalog.json"), "utf8"),
	).stations;
	console.log(`${from} to ${to}: reading MetService stations and ${T} scan times`);
	const sites: Site[] = [];
	for (const station of catalog) {
		const minutes = new Map<number, number>();
		for (let date = shiftDate(from, -1); date <= shiftDate(to, 1); date = shiftDate(date, 1)) {
			const path = join(stationsFrom, "days", `${station.station_id}-${date}.json`);
			if (!existsSync(path)) continue;
			const day: { observations: { observation_time: string; solar_irradiance_1min_mean?: number | null }[] } =
				JSON.parse(readFileSync(path, "utf8"));
			for (const o of day.observations) {
				const wm2 = o.solar_irradiance_1min_mean;
				if (wm2 !== null && wm2 !== undefined) minutes.set(Date.parse(o.observation_time), wm2);
			}
		}
		if (minutes.size === 0) continue;
		const where = placed(station.latitude, station.longitude);
		if (where.box.length === 0 || !where.box.every((position) => kept.has(position))) {
			console.log(`  ${station.station_id} ${station.name}: its box isn't in ${cache}`);
			continue;
		}
		// Each minute is labelled at its end: the scan's 10 minutes are the ten
		// ending after time − 5 min, with most of them there.
		const outputMw = labels.map((time, k) => {
			if (!inRange(k)) return null;
			let total = 0;
			let count = 0;
			for (let end = time - STEP_MS / 2 + 60_000; end <= time + STEP_MS / 2; end += 60_000) {
				const wm2 = minutes.get(end);
				if (wm2 === undefined) continue;
				total += wm2;
				count++;
			}
			return count >= 8 ? total / count : null;
		});
		sites.push({
			name: `${station.station_id} ${station.name}`,
			capacity: 1000,
			...where,
			fits: [{ name: "level", outputMw, model: (sky: Sky) => sky.ghiWm2 }],
			outage: (outputs, modelled) => maxOf(outputs) < 50 && maxOf(modelled) > 400,
		});
	}
	return sites;
}

const sites = withStations ? stationSites() : withRoofs ? roofSites() : await farmSites();

// Each site's box, moved for each height, at every kept scan.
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
	observed[k] = observedAt(
		{ ...projection, observed: scan.observed } as Segment,
		lineColumn(projection, NZ_MIDDLE.lat, NZ_MIDDLE.long).line,
	);
	const irPath = irCache ? join(irCache, scanFile(scans[k])) : "";
	if (irProjection && existsSync(irPath)) {
		const ir = decodeIrScan(readFileSync(irPath));
		for (const site of sites) {
			const [rows, columns] = cloudShift(irProjection, site.lat, site.long, observed[k], heights[0], site.view);
			let total = 0;
			let count = 0;
			for (const position of site.irBox) {
				const i = irKept.get(position + rows * irProjection.columns + columns);
				if (i === undefined) continue;
				const bt = brightnessTemperature(ir, i);
				if (Number.isNaN(bt)) continue;
				total += bt;
				count++;
			}
			if (count > 0) site.bt[k] = total / count;
		}
	}
	for (const site of sites) {
		const sun = sunGeometry(observed[k], site.lat, site.long);
		heights.forEach((height, h) => {
			const [rows, columns] = maxTanZenith
				? cloudShift(projection, site.lat, site.long, observed[k], height, site.view, Number(maxTanZenith))
				: cloudShift(projection, site.lat, site.long, observed[k], height, site.view);
			let total = 0;
			let count = 0;
			for (const position of site.box) {
				const i = kept.get(position + rows * projection.columns + columns);
				// A box moved past the pixels kept around the site isn't read.
				if (i === undefined) {
					count = 0;
					break;
				}
				const value = cachedAlbedo(scan, i);
				if (value === null) continue;
				total += value;
				count++;
			}
			const reflectance = count === 0 ? null : normalisedReflectance(total / count, sun);
			// Kept as the job keeps it, to four places.
			if (reflectance !== null)
				site.reflectance[h][k] = Math.min(Math.round(reflectance * REFLECTANCE_SCALE), 32767) / REFLECTANCE_SCALE;
		});
	}
}
if (missing > 0.05 * daylight) {
	console.warn(
		`${missing} of ${daylight} daylight scans aren't kept: npm run himawari-scans -- --from ${new Date(first).toISOString().slice(0, 10)} --to ${new Date(end).toISOString().slice(0, 10)}`,
	);
}

// The background for a box's scan: a low percentile of its readings at that
// time of day over the fortnight before.
const history = new Float64Array(BACKGROUND_DAYS * (2 * POOLED_SCANS + 1));
function backgroundAt(reflectance: Float64Array, k: number): number | null {
	let count = 0;
	for (let back = 0; back < BACKGROUND_DAYS; back++) {
		// Today's later scans haven't happened yet.
		for (let offset = -POOLED_SCANS; offset <= (back === 0 ? 0 : POOLED_SCANS); offset++) {
			const value = reflectance[k - back * STEPS_PER_DAY + offset];
			if (value !== undefined && !Number.isNaN(value)) history[count++] = value;
		}
	}
	return background(history, count);
}

// Sunlight at each scan, as the job works it out once it's caught up, from
// the box read at the h'th height, with each scan's cloud index kept in
// `index` if given. With `cap`, cloudy scans are read at the height nearest
// the cloud top's from B13, up to `cap` km, each against its own background.
function retrieve(site: Site, h: number, temperatureC: number[], index?: Float64Array, cap?: number): Sky[] {
	const out: Sky[] = [];
	// The height nearest the cloud top's at scan k, if B13 has it.
	const topAt = (k: number): number | null => {
		if (Number.isNaN(site.bt[k])) return null;
		const top =
			btAir === "monthly"
				? Math.min(cloudTopKm(site.bt[k], observed[k]), cap!)
				: Math.min(
						Math.max(
							((btAir === "forecast" ? temperatureC[k] : Number(btAir)) + 273.15 - site.bt[k]) / LAPSE_K_PER_KM,
							0,
						),
						cap!,
					);
		return heights.reduce((best, height, i) => (Math.abs(height - top) < Math.abs(heights[best] - top) ? i : best), h);
	};
	let reflectance = site.reflectance[h];
	const asRead = cap !== undefined && btBackground === "read";
	if (asRead) {
		reflectance = reflectance.map((value, k) => {
			const j = topAt(k);
			return j === null ? value : site.reflectance[j][k];
		});
	}
	for (let k = 0; k < T; k++) {
		out.push({ ghiWm2: Number.NaN, dniWm2: Number.NaN, dhiWm2: Number.NaN });
		if (Number.isNaN(reflectance[k])) continue;
		let read = reflectance[k];
		let base = backgroundAt(reflectance, k);
		if (base === null) continue;
		const tables = monthTables.get(dates[k].slice(0, 7)) ?? allTables;
		const j = cap === undefined || asRead ? null : topAt(k);
		if (j !== null && cloudIndex(read, base, tables) >= btCloudy) {
			const there = site.reflectance[j][k];
			const thereBase = Number.isNaN(there)
				? null
				: btBackground === "first"
					? base
					: backgroundAt(site.reflectance[j], k);
			if (thereBase !== null) [read, base] = [there, thereBase];
		}
		const scattering = scatteringAngle(site.view, observed[k], site.lat, site.long);
		const sky = irradiance(read, base, sunGeometry(observed[k], site.lat, site.long), scattering, tables);
		if (index) index[k] = cloudIndex(read, base, tables);
		out[k] = { ghiWm2: Math.round(sky.ghiWm2), dniWm2: Math.round(sky.dniWm2), dhiWm2: Math.round(sky.dhiWm2) };
	}
	return out;
}

// Each NZ day's readings scaled for the sky, smoothed and blended onto its
// 10-minute steps, as production does with a GXP's (see src/production/weather.ts).
function asProduction(site: Site, readings: Sky[]): Sky[] {
	const out: Sky[] = readings.map(() => ({ ghiWm2: 0, dniWm2: 0, dhiWm2: 0 }));
	for (let date = shiftDate(from, -1); date <= to; date = shiftDate(date, 1)) {
		const day = dates.flatMap((d, k) => (d === date ? [k] : []));
		if (day.length === 0) continue;
		const times = day.map((k) => labels[k]);
		// Night reads 0, as production's do once scanned.
		const dark = day.map((k) => sunAt(labels[k], site.lat, site.long).elevationDeg <= 0);
		const component = (key: keyof Sky) =>
			day.map((k, i) => (dark[i] ? 0 : Number.isNaN(readings[k][key]) ? null : readings[k][key]));
		const factors = skyFactors(times, component("ghiWm2"), site.lat, site.long);
		for (const key of ["ghiWm2", "dniWm2", "dhiWm2"] as const) {
			const corrected = component(key).map((value, i) => (value === null ? null : value * factors[i]));
			const smoothed = smoothReadings(times, corrected);
			// With no forecast, the readings joined by straight lines stand in for
			// it, so long gaps are joined as short ones are.
			const known = times.flatMap((time, i) => (smoothed[i] === null ? [] : [[time, smoothed[i]!] as const]));
			const joined =
				known.length < 2
					? times.map(() => known[0]?.[1] ?? 0)
					: resample(
							known.map(([time]) => time),
							known.map(([, value]) => value),
							times,
						);
			const { irradianceWm2 } = blendIrradiance(times, smoothed, times, joined, corrected);
			day.forEach((k, i) => {
				out[k][key] = dark[i] ? 0 : irradianceWm2[i];
			});
		}
	}
	return out;
}

// Temperatures at each site, kept in the cache folder so reruns over the
// same sites and days don't spend Open-Meteo's calls again.
const temperatureParams = {
	hourly: "temperature_2m",
	start_date: shiftDate(from, -1),
	end_date: shiftDate(to, 1),
	timezone: "GMT",
	timeformat: "unixtime",
};
const temperatureKey = createHash("sha256")
	.update(JSON.stringify([temperatureParams, sites.map((site) => [site.lat.toFixed(4), site.long.toFixed(4)])]))
	.digest("hex")
	.slice(0, 16);
const temperatureFile = join(cache, `temperatures-${temperatureKey}.json`);
const temperatureSeries: Awaited<ReturnType<typeof getSeries>> = existsSync(temperatureFile)
	? JSON.parse(readFileSync(temperatureFile, "utf8"))
	: await getSeries(
			"https://historical-forecast-api.open-meteo.com/v1/forecast",
			"hourly",
			sites,
			temperatureParams,
			0,
		);
if (!existsSync(temperatureFile)) writeFileSync(temperatureFile, JSON.stringify(temperatureSeries));
const temperatures = temperatureSeries.map((series) => {
	const times = series.time.map((seconds) => seconds * 1000);
	const values = series.temperature_2m as number[];
	return labels.map((time) => {
		const k = Math.min(Math.max(Math.floor((time - times[0]) / 3_600_000) + 1, 1), times.length - 1);
		return values[k - 1] + ((time - times[k - 1]) / (times[k] - times[k - 1])) * (values[k] - values[k - 1]);
	});
});

// JAXA's readings at each site, from Open-Meteo, on the scans' labels.
let jaxa: Sky[][] | null = null;
if (withJaxa) {
	const series = await getSeries(
		"https://satellite-api.open-meteo.com/v1/archive",
		"hourly",
		sites,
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
	...heights.map((height) =>
		height === CLOUD_HEIGHT_KM ? "the API's without band 13" : height === 0 ? "no parallax" : `cloud ${height} km up`,
	),
	...(btCap ? [`cloud top from B13, ≤${btCap} km`] : []),
	...(jaxa ? ["JAXA (Open-Meteo)"] : []),
];
interface Score {
	ratio: number;
	// Over each of WINDOWS.
	misses: number[];
	tenMinuteR: number;
	dailyR: number;
	days: Map<string, [number, number]>;
	// The scans scored, with the output and the model (unscaled) at each.
	rows: number[];
	output: number[];
	model: number[];
}

// Output and the model scaled by the site's ratio, summed by season,
// clear-sky index and sun height (see the bins), with how many scans.
type Cells = Map<string, [number, number, number]>;

interface SiteResult {
	site: Site;
	fit: string;
	// Days scored, and days with output that were left out.
	days: number;
	leftOut: number;
	clearness: Map<string, number>;
	scores: (Score | null)[];
	cells: Cells;
}

const bin = (edges: number[], value: number) => edges.findIndex((edge, i) => value >= edge && value < edges[i + 1]);

const results: SiteResult[] = [];
// With --rows, each scored 10 minutes at each site, for slicing elsewhere.
const rows = [
	`site,date,time,elevation,azimuth,clearIndex,ghi,output,model,modelAngular,modelNoBeam,modelFullBeam,poaNoBeam,poaFullBeam,cloudIndex,cosZenith,scattering,temperature,bt${heights
		.slice(1)
		.map((h) => `,model${h}`)
		.join("")}${btCap ? ",modelBt" : ""}`,
];
for (const [f, site] of sites.entries()) {
	let peak = 0;
	for (const fit of site.fits) for (const mw of fit.outputMw) if (mw !== null && mw > peak) peak = mw;
	if (peak < 0.1 * site.capacity) continue;
	const index = new Float64Array(T).fill(Number.NaN);
	const readings = site.reflectance.map((_, h) => retrieve(site, h, temperatures[f], h === 0 ? index : undefined));
	if (btCap) readings.push(retrieve(site, 0, temperatures[f], undefined, Number(btCap)));
	if (jaxa) readings.push(jaxa[f]);
	const skies = readings.map((r) => asProduction(site, r));
	const modelOf = (fit: Fit, sky: Sky[]) => labels.map((time, k) => fit.model(sky[k], time, temperatures[f][k]));

	// Days JAXA has whole, if it's compared.
	const jaxaDays = new Set<string>();
	if (jaxa) {
		const counts = new Map<string, [number, number]>();
		labels.forEach((time, k) => {
			if (!inRange(k) || sunAt(time, site.lat, site.long).elevationDeg < 5) return;
			const c = counts.get(dates[k]) ?? [0, 0];
			c[1]++;
			if (!Number.isNaN(jaxa[f][k].ghiWm2)) c[0]++;
			counts.set(dates[k], c);
		});
		for (const [date, [have, all]] of counts) if (have >= 0.9 * all) jaxaDays.add(date);
	}

	const usable = (k: number, outputMw: (number | null)[], mw: number[], leftOut: Set<string>) =>
		inRange(k) &&
		outputMw[k] !== null &&
		!leftOut.has(dates[k]) &&
		(!jaxa || jaxaDays.has(dates[k])) &&
		(mw[k] > 0 || outputMw[k]! > 0.01 * site.capacity);
	const score = (outputMw: (number | null)[], mw: number[], leftOut: Set<string>): Score | null => {
		const rows = labels.flatMap((_, k) => (usable(k, outputMw, mw, leftOut) ? [k] : []));
		if (rows.length === 0) return null;
		const o = rows.map((k) => Math.max(outputMw[k]!, 0));
		const m = rows.map((k) => mw[k]);
		const ratio = o.reduce((a, b) => a + b, 0) / m.reduce((a, b) => a + b, 0);
		const days = new Map<string, [number, number]>();
		rows.forEach((k, i) => {
			const day = days.get(dates[k]) ?? [0, 0];
			day[0] += o[i];
			day[1] += m[i];
			days.set(dates[k], day);
		});
		return {
			ratio,
			misses: WINDOWS.map((window) => windowMiss(rows.map(window.key), o, m, ratio)),
			tenMinuteR: correlation(o, m),
			dailyR: correlation(
				[...days.values()].map(([a]) => a),
				[...days.values()].map(([, b]) => b),
			),
			days,
			rows,
			output: o,
			model: m,
		};
	};

	// The fit that fits best, and the days to leave out, on the first height.
	const none = new Set<string>();
	const models = new Map<Fit["model"], number[]>();
	const fitted = site.fits.map((fit) => {
		const mw = models.get(fit.model) ?? modelOf(fit, skies[0]);
		models.set(fit.model, mw);
		return { fit, mw, miss: score(fit.outputMw, mw, none)?.misses[0] ?? Infinity };
	});
	const best = fitted.reduce((a, b) => (b.miss < a.miss ? b : a));
	const { outputMw } = best.fit;
	const leftOut = new Set<string>();
	let withOutput = 0;
	for (let date = from; date <= to; date = shiftDate(date, 1)) {
		const day = labels.flatMap((time, k) =>
			dates[k] === date && sunAt(time, site.lat, site.long).elevationDeg > 0 ? [k] : [],
		);
		const outputs = day.map((k) => outputMw[k]).filter((mw): mw is number => mw !== null);
		if (outputs.length > 0) withOutput++;
		if (
			outputs.length < 0.5 * day.length ||
			site.outage(
				outputs,
				day.map((k) => best.mw[k]),
			)
		)
			leftOut.add(date);
	}
	// Days by how clear the first height had them.
	const clearness = new Map<string, number>();
	for (let date = from; date <= to; date = shiftDate(date, 1)) {
		let ground = 0;
		let top = 0;
		labels.forEach((time, k) => {
			if (dates[k] !== date) return;
			const sun = sunAt(time, site.lat, site.long);
			if (sun.elevationDeg <= 0) return;
			ground += skies[0][k].ghiWm2;
			top += sun.extraterrestrialWm2 * Math.sin((sun.elevationDeg * Math.PI) / 180);
		});
		clearness.set(date, ground / top);
	}
	const scores = skies.map((sky, v) => score(outputMw, v === 0 ? best.mw : modelOf(best.fit, sky), leftOut));
	// Output over the first height's model, by its clear-sky index and the sun's height.
	const cells: Cells = new Map();
	if (scores[0]) {
		labels.forEach((time, k) => {
			if (!usable(k, outputMw, best.mw, leftOut)) return;
			const clearIndex = bin(CLEAR_SKY_BINS, skies[0][k].ghiWm2 / clearSkyGhi(sunGeometry(time, site.lat, site.long)));
			const elevation = bin(ELEVATION_BINS, sunAt(time, site.lat, site.long).elevationDeg);
			if (clearIndex === -1 || elevation === -1) return;
			const key = `${seasonOf(dates[k])}|${clearIndex}|${elevation}`;
			const cell = cells.get(key) ?? [0, 0, 0];
			cell[0] += Math.max(outputMw[k]!, 0);
			cell[1] += scores[0]!.ratio * best.mw[k];
			cell[2]++;
			cells.set(key, cell);
		});
	}
	if (rowsTo && scores[0]) {
		const otherHeights = skies.slice(1, heights.length + (btCap ? 1 : 0)).map((sky) => modelOf(best.fit, sky));
		labels.forEach((time, k) => {
			if (!usable(k, outputMw, best.mw, leftOut)) return;
			const sun = sunAt(time, site.lat, site.long);
			const clear = skies[0][k].ghiWm2 / clearSkyGhi(sunGeometry(time, site.lat, site.long));
			const angular = best.fit.model(skies[0][k], time, temperatures[f][k], { angularLoss: ANGULAR_LOSS });
			const noBeam = best.fit.model(skies[0][k], time, temperatures[f][k], { beamShare: 0 });
			const fullBeam = best.fit.model(skies[0][k], time, temperatures[f][k], { beamShare: 1 });
			rows.push(
				[
					JSON.stringify(site.name),
					dates[k],
					time,
					sun.elevationDeg.toFixed(2),
					sun.azimuthDeg.toFixed(1),
					Number.isFinite(clear) ? clear.toFixed(3) : "",
					skies[0][k].ghiWm2.toFixed(1),
					Math.max(outputMw[k]!, 0).toPrecision(5),
					best.mw[k].toPrecision(5),
					angular.toPrecision(5),
					noBeam.toPrecision(5),
					fullBeam.toPrecision(5),
					best.fit.poa ? best.fit.poa(skies[0][k], time, 0).toFixed(1) : "",
					best.fit.poa ? best.fit.poa(skies[0][k], time, 1).toFixed(1) : "",
					Number.isNaN(index[k]) ? "" : index[k].toFixed(4),
					sunGeometry(observed[k], site.lat, site.long).cosZenith.toFixed(4),
					Number.isNaN(observed[k]) ? "" : scatteringAngle(site.view, observed[k], site.lat, site.long).toFixed(1),
					temperatures[f][k].toFixed(1),
					Number.isNaN(site.bt[k]) ? "" : site.bt[k].toFixed(1),
					...otherHeights.map((mw) => mw[k].toPrecision(5)),
				].join(","),
			);
		});
	}
	results.push({
		site,
		fit: best.fit.name,
		days: scores[0]?.days.size ?? 0,
		leftOut: withOutput - (scores[0]?.days.size ?? 0),
		clearness,
		scores,
		cells,
	});
	process.stdout.write(".");
}

const pct = (share: number) => `${(share * 100).toFixed(1)}%`;
const kind = withStations ? "station" : withRoofs ? "roof" : "farm";
const excluded = (r: SiteResult) =>
	skip.has(withRoofs || withStations ? r.site.name.split(" ")[0] : r.site.name) ||
	(withRoofs && (r.scores[0]?.tenMinuteR ?? 0) < MIN_ROOF_R);
console.log(
	`\n\n${withStations ? "Stations" : withRoofs ? "Roofs" : "Farms"}, ${from} to ${to}${jaxa ? ", days JAXA has whole" : ""}. Misses are against each ${kind}'s own ratio of output to model.`,
);
console.log(
	`${kind.padEnd(22)} ${(withStations ? "W/m²" : withRoofs ? "kW" : "MW").padStart(5)}  ${(withRoofs ? "facing, clock" : "layout").padEnd(14)} days left out  ${variants.map((v) => `| ${v.slice(0, 39).padEnd(39)}`).join("  ")}`,
);
const intervals = WINDOWS.map((window) => window.name.padStart(6)).join(" ");
console.log(`${" ".repeat(60)}${variants.map(() => `|  ratio ${intervals}    r`).join("  ")}`);
const misses = (shares: number[]) => shares.map((share) => pct(share).padStart(6)).join(" ");
for (const r of results) {
	const cells = r.scores.map((s) =>
		s ? `| ${s.ratio.toFixed(2).padStart(6)} ${misses(s.misses)} ${s.tenMinuteR.toFixed(2)}` : `| ${"–".padStart(39)}`,
	);
	const size = withRoofs ? (r.site.capacity * 1000).toFixed(1) : r.site.capacity.toFixed(0);
	console.log(
		`${`${r.site.name.slice(0, excluded(r) ? 21 : 22)}${excluded(r) ? "*" : ""}`.padEnd(22)} ${size.padStart(5)}  ${r.fit.padEnd(14)} ${String(r.days).padStart(4)} ${String(r.leftOut).padStart(8)}  ${cells.join("  ")}`,
	);
}

const counted = results.filter((r) => !excluded(r));
const why = withRoofs
	? `r under ${MIN_ROOF_R}${skip.size > 0 ? `, or skipped: ${[...skip].join(", ")}` : ""}`
	: [...skip].join(", ");
console.log(`\n${counted.length} ${kind}s${counted.length < results.length ? ` (not those marked *: ${why})` : ""}:`);
console.log(
	`${"".padEnd(28)}  ${"miss".padEnd(27)}  ${"median miss".padEnd(27)}  10-min r  daily r  ratio   by sky vs own ratio (${SKIES.map((s) => s.name).join(" / ")})`,
);
console.log(`${"".padEnd(28)}  ${intervals}  ${intervals}`);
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
	const byWindow = (average: (values: number[]) => number) => WINDOWS.map((_, w) => average(of((s) => s.misses[w])));
	console.log(
		`  ${variant.padEnd(26)}  ${misses(byWindow(mean))}  ${misses(byWindow(median))}  ${median(of((s) => s.tenMinuteR))
			.toFixed(3)
			.padStart(8)}  ${median(of((s) => s.dailyR))
			.toFixed(3)
			.padStart(7)}  ${median(of((s) => s.ratio))
			.toFixed(2)
			.padStart(5)}   ${bySky.join(" / ")}`,
	);
});
console.log(
	withStations
		? "  Left out: days a station reported under half its daylight, or next to nothing while the readings had sun."
		: withRoofs
			? "  Clocks are picked on the first height. Left out: days a roof reported under half its daylight, or next to nothing while the model had it in sun."
			: "  Layouts are picked on the first height. Left out: days a farm peaked under 60% of its capacity while the model had it over 80%, or had too little output.",
);

// Sites near each other pooled, as a GXP pools its rooftops, so what one
// misses that its neighbours don't cancels out. Sites scored on under a third
// as many days as the most (a roof with a fortnight's data, say) are left
// out, so as not to cut their groups short.
const mostDays = maxOf(counted.map((r) => r.days));
const poolable = counted.filter((r) => r.days >= mostDays / 3);
const groups = nearbyGroups(
	poolable.map((r) => r.site),
	POOL_KM,
).map((group) => group.map((i) => poolable[i]));
if (groups.length > 0) {
	const names = groups.map((group) => `${group[0].site.name.slice(0, 24)} +${group.length - 1}`).join(", ");
	console.log(
		`\n${groups.length} group${groups.length === 1 ? "" : "s"} of ${kind}s within ${POOL_KM} km of the first (${names}): each ${kind}'s output and its model scaled by its own ratio, as shares of its ${withRoofs ? "inverter" : "capacity"}, summed over the 10 minutes they're all scored at.`,
	);
	console.log(`${"".padEnd(28)}  ${"pooled".padEnd(27)}  ${"one at a time".padEnd(27)}`);
	console.log(`${"".padEnd(28)}  ${intervals}  ${intervals}`);
	variants.forEach((variant, v) => {
		const pooled: number[][] = [];
		const alone: number[][] = [];
		for (const group of groups) {
			const scores = group.map((r) => r.scores[v]);
			if (scores.some((s) => s === null)) continue;
			const shares = pooledMisses(group, scores as Score[]);
			if (shares === null) continue;
			pooled.push(shares);
			alone.push(...scores.map((s) => s!.misses));
		}
		if (pooled.length === 0) return;
		const average = (all: number[][]) => WINDOWS.map((_, w) => mean(all.map((shares) => shares[w])));
		console.log(`  ${variant.padEnd(26)}  ${misses(average(pooled))}  ${misses(average(alone))}`);
	});
}

// A group's misses over each of WINDOWS, at the scans every site in it was
// scored at: each site's output and its model scaled by its own ratio, as
// shares of its capacity, summed, then scored by the sum's own ratio.
function pooledMisses(group: SiteResult[], scores: Score[]): number[] | null {
	const at = scores.map((s) => new Map(s.rows.map((k, i) => [k, i])));
	const rows = scores[0].rows.filter((k) => at.every((index) => index.has(k)));
	if (rows.length === 0) return null;
	const summed = (share: (s: Score, i: number) => number) =>
		rows.map((k) => scores.reduce((total, s, j) => total + share(s, at[j].get(k)!) / group[j].site.capacity, 0));
	const output = summed((s, i) => s.output[i]);
	const model = summed((s, i) => s.ratio * s.model[i]);
	const ratio = output.reduce((a, b) => a + b, 0) / model.reduce((a, b) => a + b, 0);
	return WINDOWS.map((window) => windowMiss(rows.map(window.key), output, model, ratio));
}

// Output over the model by the satellite's clear-sky index and the sun's height.
const totals: Cells = new Map();
for (const r of counted) {
	for (const [key, [o, m, n]] of r.cells) {
		const total = totals.get(key) ?? [0, 0, 0];
		total[0] += o;
		total[1] += m;
		total[2] += n;
		totals.set(key, total);
	}
}
console.log(
	`\nOutput over the model (each ${kind}'s scaled by its own ratio), ${variants[0]}: by its clear-sky index and the sun's height, with scans counted.`,
);
for (const season of ["all days", ...SEASONS]) {
	if (![...totals.keys()].some((key) => season === "all days" || key.startsWith(`${season}|`))) continue;
	const elevations = ELEVATION_BINS.slice(0, -1).map((edge, e) => `${edge}–${ELEVATION_BINS[e + 1]}°`);
	console.log(`  ${season.padEnd(9)}${elevations.map((e) => e.padStart(16)).join("")}`);
	for (let c = 0; c < CLEAR_SKY_BINS.length - 1; c++) {
		const label =
			CLEAR_SKY_BINS[c + 1] === Infinity ? `${CLEAR_SKY_BINS[c]}+` : `${CLEAR_SKY_BINS[c]}–${CLEAR_SKY_BINS[c + 1]}`;
		const row = elevations.map((_, e) => {
			let [o, m, n] = [0, 0, 0];
			for (const s of season === "all days" ? SEASONS : [season]) {
				const cell = totals.get(`${s}|${c}|${e}`);
				if (cell) [o, m, n] = [o + cell[0], m + cell[1], n + cell[2]];
			}
			return (n >= 30 ? `${(o / m).toFixed(2)} (${n})` : "").padStart(16);
		});
		console.log(`  ${label.padEnd(9)}${row.join("")}`);
	}
}

if (rowsTo) {
	writeFileSync(`${rowsTo}-rows.csv`, `${rows.join("\n")}\n`);
	const siteRows = results.map((r) =>
		[
			JSON.stringify(r.site.name),
			JSON.stringify(r.fit),
			excluded(r) ? 1 : 0,
			r.site.lat,
			r.site.long,
			r.site.capacity,
			r.site.fits.find((fit) => fit.name === r.fit)?.dcToAc ?? "",
		].join(","),
	);
	writeFileSync(`${rowsTo}-sites.csv`, `${["site,fit,excluded,lat,long,capacity,dcToAc", ...siteRows].join("\n")}\n`);
	console.log(
		`\nWrote ${rows.length - 1} rows to ${rowsTo}-rows.csv and ${results.length} sites to ${rowsTo}-sites.csv`,
	);
}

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
