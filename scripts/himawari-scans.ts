// Downloads Himawari-9's band 2 scans of New Zealand from NOAA's bucket, as
// the Himawari job reads them (src/himawari), and keeps each scan's counts at
// just the pixels the backtests need, so retrieval settings can be tried
// offline against a month or more of scans:
//
//   npm run himawari-scans -- --from 2026-10-23 --to 2026-12-04
//
// The pixels kept are every 1 km pixel within --window (default 15) lines and
// columns of each dispatched solar farm, and within --margin (default 6) of
// each 0.05° box the API reads for a GXP, so boxes of other sizes, or moved
// for parallax, can be read back too: about 117,000 pixels. --sites adds
// more places kept like the farms, from a JSON list of objects with lat and
// long (and a systemId or name), such as PVOutput's systems.json (see
// scripts/pvoutput-status.ts). The pixels are set by the first scan kept,
// so a cache made without --sites needs a fresh --cache to add them.
//
// Scans are kept in --cache (default .cache/himawari, gitignored):
// pixels.json lists the pixels, the farms and other sites, and
// scans/YYYYMMDD/HHMM.bin each scan's calibration and counts (see
// scripts/himawari.ts). Scans already kept are skipped, so an interrupted
// download carries on. A scan is 8–9 MB from the bucket and about 0.4 s to
// unpack with the system's bunzip2, and kept is about 235 KB: a month of
// daylight scans is about 25 GB to download (about 9 minutes at the default
// concurrency on a fast line) and 0.7 GB kept. The bucket only keeps about
// a year: on 5 December 2026 its oldest scans were from 26 November 2025.
//
// --band <n> keeps another band instead, at its own pixels covering those a
// band 2 cache (--like <dir>) keeps, in its own --cache. So far only the 2 km
// infrared bands are kept, with their calibration to brightness temperature
// (see brightnessTemperature in scripts/himawari.ts):
//
//   npm run himawari-scans -- --band 13 --like .cache/himawari --cache .cache/himawari-b13 --from 2026-06-16 --to 2026-08-31
//
// Band 13's scan is about 2.2 MB from the bucket (a quarter of band 2's) and
// 63 KB kept: about 6 GB and 0.2 GB a month.
//
// Options: --from and --to (UTC dates), --every <minutes> (default 10),
// --concurrency <downloads> (default 32), --sites <file>, --band <n>,
// --like <dir>.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { latLong, lineColumn, parseSegment, pixelsInBox, type Segment } from "../src/himawari/hsd.ts";
import { BOX_HALF_DEGREES, sunGeometry } from "../src/himawari/retrieval.ts";
import gxpLocations from "../src/production/gxpLocations.json" with { type: "json" };
import { encodeIrScan, encodeScan, type PixelIndex, scanFile } from "./himawari.ts";

const BUCKET_URL = "https://noaa-himawari9.s3.amazonaws.com/AHI-L1b-FLDK";
const DAY_MS = 24 * 60 * 60 * 1000;
// As the Himawari job decides a scan is worth reading (see ingest.ts).
const NZ_EXTREMES = [
	[-34.8, 173.1],
	[-37.7, 178.5],
	[-41.3, 174.8],
	[-46.4, 168.3],
];
const NZ_SCANNED_AFTER_MS = 9 * 60 * 1000;

const args = process.argv.slice(2);
const option = (name: string, fallback: string) => {
	const index = args.indexOf(`--${name}`);
	return index === -1 ? fallback : args.splice(index, 2)[1];
};
const from = option("from", "");
const to = option("to", from);
const cache = option("cache", ".cache/himawari");
const every = Number(option("every", "10"));
const concurrency = Number(option("concurrency", "32"));
const window = Number(option("window", "15"));
const margin = Number(option("margin", "6"));
const sitesFile = option("sites", "");
const band = Number(option("band", "2"));
const like = option("like", "");
if (
	!/^\d{4}-\d{2}-\d{2}$/.test(from) ||
	!/^\d{4}-\d{2}-\d{2}$/.test(to) ||
	to < from ||
	every % 10 !== 0 ||
	(band !== 2 && !(band >= 7 && band <= 16 && existsSync(join(like, "pixels.json"))))
) {
	console.error(
		"Usage: npm run himawari-scans -- --from YYYY-MM-DD [--to YYYY-MM-DD] [--every minutes] [--cache dir] [--concurrency n] [--sites file] [--band 7–16 --like band-2-cache]",
	);
	process.exit(1);
}

export function scanUrl(scan: number, band = 2): string {
	const iso = new Date(scan).toISOString();
	const [date, time] = [iso.slice(0, 10).replaceAll("-", ""), iso.slice(11, 16).replace(":", "")];
	// Bands 1, 2 and 4 are 1 km, 3 is 0.5 km, and the rest 2 km.
	const resolution = band === 3 ? "R05" : [1, 2, 4].includes(band) ? "R10" : "R20";
	return `${BUCKET_URL}/${date.slice(0, 4)}/${date.slice(4, 6)}/${date.slice(6)}/${time}/HS_H09_${date}_${time}_B${String(band).padStart(2, "0")}_FLDK_${resolution}_S0910.DAT.bz2`;
}

function scanPath(scan: number): string {
	return join(cache, scanFile(scan));
}

function isDaylight(scan: number): boolean {
	return NZ_EXTREMES.some(([lat, long]) => sunGeometry(scan + NZ_SCANNED_AFTER_MS, lat, long).cosZenith > 0.03);
}

async function download(url: string): Promise<Uint8Array | null> {
	for (let attempt = 1; ; attempt++) {
		try {
			const res = await fetch(url);
			if (res.status === 404 || res.status === 403) {
				await res.body?.cancel();
				return null;
			}
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			return new Uint8Array(await res.arrayBuffer());
		} catch (error) {
			if (attempt === 4) throw error;
			await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
		}
	}
}

function bunzip2(bytes: Uint8Array): Promise<Uint8Array> {
	return new Promise((resolve, reject) => {
		const child = spawn("bunzip2", ["-c"], { stdio: ["pipe", "pipe", "inherit"] });
		const chunks: Buffer[] = [];
		child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
		child.on("error", reject);
		child.on("close", (code) =>
			code === 0 ? resolve(new Uint8Array(Buffer.concat(chunks))) : reject(new Error(`bunzip2 exited ${code}`)),
		);
		child.stdin.end(bytes);
	});
}

// Another band's pixels covering those a band 2 cache keeps, from the first
// scan's projection.
function pixelIndexLike(segment: Segment): PixelIndex {
	const fine: PixelIndex = JSON.parse(readFileSync(join(like, "pixels.json"), "utf8"));
	const keep = new Set<number>();
	for (const position of fine.positions) {
		const row = Math.floor(position / fine.projection.columns);
		const point = latLong(
			fine.projection as Segment,
			fine.projection.firstLine + row,
			(position % fine.projection.columns) + 1,
		);
		if (!point) continue;
		const { line, column } = lineColumn(segment, point.lat, point.long);
		const [r, c] = [Math.round(line) - segment.firstLine, Math.round(column) - 1];
		if (r >= 0 && r < segment.lines && c >= 0 && c < segment.columns) keep.add(r * segment.columns + c);
	}
	const { columns, lines, firstLine, subLongitude, columnFactor, lineFactor, columnOffset, lineOffset } = segment;
	return {
		projection: { columns, lines, firstLine, subLongitude, columnFactor, lineFactor, columnOffset, lineOffset },
		positions: [...keep].sort((a, b) => a - b),
		sites: fine.sites,
		roofs: fine.roofs,
	};
}

// The pixels to keep, from the first scan's projection.
async function pixelIndex(segment: Segment): Promise<PixelIndex> {
	const generators = (await (await fetch("https://api.electricitymap.frenchsta.gg/v1/generators")).json()) as {
		location: { lat: number; long: number };
		units: { name: string; node: string; capacity: number; fuelCode: string }[];
	}[];
	const sites = generators.flatMap((generator) =>
		generator.units
			.filter((unit) => unit.fuelCode === "SOL")
			.map((unit) => ({ name: unit.name, node: unit.node, capacity: unit.capacity, ...generator.location })),
	);
	const keep = new Set<number>();
	const add = (fromRow: number, toRow: number, fromColumn: number, toColumn: number) => {
		for (let row = Math.max(fromRow, 0); row <= Math.min(toRow, segment.lines - 1); row++) {
			for (let column = Math.max(fromColumn, 0); column <= Math.min(toColumn, segment.columns - 1); column++) {
				keep.add(row * segment.columns + column);
			}
		}
	};
	const roofs = sitesFile
		? (
				JSON.parse(readFileSync(sitesFile, "utf8")) as { systemId?: string; name?: string; lat: number; long: number }[]
			).map((site) => ({ name: String(site.systemId ?? site.name), lat: site.lat, long: site.long }))
		: [];
	for (const site of [...sites, ...roofs]) {
		const { line, column } = lineColumn(segment, site.lat, site.long);
		const [row, col] = [Math.round(line) - segment.firstLine, Math.round(column) - 1];
		add(row - window, row + window, col - window, col + window);
	}
	for (const location of Object.values(gxpLocations.gxps)) {
		for (const [lat, long] of location.pixels) {
			const box = pixelsInBox(segment, lat, long, BOX_HALF_DEGREES);
			if (box.length === 0) continue;
			const rows = box.map((position) => Math.floor(position / segment.columns));
			const columns = box.map((position) => position % segment.columns);
			add(
				Math.min(...rows) - margin,
				Math.max(...rows) + margin,
				Math.min(...columns) - margin,
				Math.max(...columns) + margin,
			);
		}
	}
	const { columns, lines, firstLine, subLongitude, columnFactor, lineFactor, columnOffset, lineOffset } = segment;
	return {
		projection: { columns, lines, firstLine, subLongitude, columnFactor, lineFactor, columnOffset, lineOffset },
		positions: [...keep].sort((a, b) => a - b),
		sites,
		roofs,
	};
}

const scans: number[] = [];
for (
	let scan = Date.parse(`${from}T00:00:00Z`);
	scan < Date.parse(`${to}T00:00:00Z`) + DAY_MS;
	scan += every * 60 * 1000
) {
	if (isDaylight(scan) && !existsSync(scanPath(scan))) scans.push(scan);
}
const indexPath = join(cache, "pixels.json");
let index: PixelIndex | null = existsSync(indexPath) ? JSON.parse(readFileSync(indexPath, "utf8")) : null;
if (index && sitesFile && !index.roofs?.length) {
	console.error(`${indexPath} was made without --sites; use a fresh --cache to keep pixels at them.`);
	process.exit(1);
}
console.log(`${scans.length} scans to fetch, ${from} to ${to} UTC`);

let done = 0;
let missing = 0;
let bytesFetched = 0;
const started = Date.now();
const queue = [...scans];
async function keep(scan: number): Promise<void> {
	const compressed = await download(scanUrl(scan, band));
	if (compressed === null) {
		missing++;
		return;
	}
	bytesFetched += compressed.length;
	const segment = parseSegment(await bunzip2(compressed));
	if (!index) {
		index = band === 2 ? await pixelIndex(segment) : pixelIndexLike(segment);
		mkdirSync(cache, { recursive: true });
		writeFileSync(indexPath, JSON.stringify(index));
		console.log(
			`Keeping ${index.positions.length} pixels around ${index.sites.length} farms, ${index.roofs?.length ?? 0} other sites and every GXP`,
		);
	}
	const { projection } = index;
	if (
		segment.columns !== projection.columns ||
		segment.columnOffset !== projection.columnOffset ||
		segment.lineOffset !== projection.lineOffset
	) {
		throw new Error(`The projection changed at ${new Date(scan).toISOString()}`);
	}
	const path = scanPath(scan);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(
		`${path}.part`,
		band === 2 ? encodeScan(segment, index.positions) : encodeIrScan(segment, index.positions),
	);
	renameSync(`${path}.part`, path);
	done++;
	if (done % 50 === 0) {
		const seconds = (Date.now() - started) / 1000;
		console.log(
			`${done}/${scans.length} (${missing} missing), ${(bytesFetched / 1e6 / seconds).toFixed(1)} MB/s, ${new Date(scan).toISOString()}`,
		);
	}
}

async function worker() {
	for (let scan = queue.shift(); scan !== undefined; scan = queue.shift()) await keep(scan);
}
// The first scan read sets the pixels, so until there's one it goes alone.
while (!index && queue.length > 0) await keep(queue.shift()!);
await Promise.all(Array.from({ length: concurrency }, worker));
console.log(
	`Kept ${done} scans; ${missing} weren't in the bucket. ${(bytesFetched / 1e9).toFixed(1)} GB in ${((Date.now() - started) / 60000).toFixed(1)} min`,
);
