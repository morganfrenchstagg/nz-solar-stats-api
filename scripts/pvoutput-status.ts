// Keeps NZ rooftop systems' 5-minute output from PVOutput in a local cache,
// as ground truth for tuning the Himawari retrieval and the rooftop model:
//
//   npm run pvoutput-status -- systems [--ids 123,456]
//   npm run pvoutput-status -- fetch --from 2025-12-01 --to 2026-11-30 [--every 2] [--systems 123,456]
//
// `systems` searches around NZ for systems that uploaded in the last 30 days,
// adds any --ids (search only finds some systems that have a location), and
// writes each one's details to systems.json. `fetch` keeps each system-day's
// statuses as PVOutput sends them (see parseStatus) in status/{id}/{date}.txt,
// empty for a day with none, skipping days already kept. Days are fetched in
// an order spread across the range (spreadOrder), so a fetch stopped
// part-way still covers every season.
//
// Needs PVOUTPUT_API_KEY and PVOUTPUT_SYSTEM_ID in .env, and Donation mode
// for other people's systems: 300 requests an hour, one system-day each, so
// a year of every other day for 40 systems takes about a day. The cache
// (--cache, default .cache/pvoutput) is gitignored and must stay that way:
// PVOutput's terms don't allow redistributing its data.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { PvOutput, PvOutputError, type SystemInfo, spreadOrder } from "./pvoutput.ts";

// Points to search around, about 80 km apart where people are.
const SEARCH_ORIGINS: [number, number][] = [
	[-35.72, 174.32],
	[-36.75, 174.72],
	[-36.87, 174.76],
	[-37.0, 174.9],
	[-37.79, 175.28],
	[-37.69, 176.17],
	[-38.14, 176.25],
	[-38.66, 178.02],
	[-39.06, 174.08],
	[-39.55, 176.85],
	[-40.35, 175.61],
	[-40.9, 175.0],
	[-41.25, 174.8],
	[-41.27, 173.28],
	[-41.52, 173.95],
	[-43.4, 172.6],
	[-43.53, 172.63],
	[-43.9, 171.75],
	[-44.4, 171.25],
	[-45.03, 168.9],
	[-45.87, 170.5],
	[-46.41, 168.35],
];
const SEARCH_RADIUS_KM = 80;
const SEEN_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface CachedSystem extends SystemInfo {
	systemId: string;
}

const [command, ...args] = process.argv.slice(2);
const option = (name: string, fallback: string) => {
	const index = args.indexOf(`--${name}`);
	return index === -1 ? fallback : args[index + 1];
};
const cache = option("cache", ".cache/pvoutput");
const systemsPath = join(cache, "systems.json");

const apiKey = process.env.PVOUTPUT_API_KEY;
const ownSystemId = process.env.PVOUTPUT_SYSTEM_ID;
if (!apiKey || !ownSystemId) {
	console.error("Set PVOUTPUT_API_KEY and PVOUTPUT_SYSTEM_ID, e.g. in .env (gitignored).");
	process.exit(1);
}
const client = new PvOutput(apiKey, ownSystemId);

// Runs a request, waiting out the hourly limit whenever it's spent, and
// trying again a few times when the connection drops (PVOutput sometimes
// resets it, and a long fetch outlives a laptop's sleep).
async function withinLimit<T>(request: () => Promise<T>): Promise<T> {
	for (let dropped = 0; ;) {
		try {
			const result = await request();
			if (client.remaining !== null && client.remaining <= 1) await waitForReset();
			return result;
		} catch (error) {
			if (error instanceof PvOutputError && error.rateLimited) {
				await waitForReset();
				continue;
			}
			if (error instanceof TypeError && error.message === "fetch failed" && ++dropped < 5) {
				console.log(
					`${new Date().toISOString()} connection failed (${(error.cause as Error | undefined)?.message}); trying again`,
				);
				await new Promise((resolve) => setTimeout(resolve, 30_000 * dropped));
				continue;
			}
			throw error;
		}
	}
}

async function waitForReset(): Promise<void> {
	const resetsAt = client.resetsAt?.getTime() ?? Date.now() + 60 * 60 * 1000;
	const wait = Math.max(resetsAt - Date.now(), 60_000) + 15_000;
	console.log(`${new Date().toISOString()} hourly limit spent; waiting ${Math.round(wait / 60000)} min`);
	await new Promise((resolve) => setTimeout(resolve, wait));
}

function writeAtomically(path: string, body: string): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(`${path}.part`, body);
	renameSync(`${path}.part`, path);
}

async function findSystems(): Promise<void> {
	const ids = new Set(option("ids", "").split(",").filter(Boolean));
	for (const [lat, long] of SEARCH_ORIGINS) {
		for (const result of await withinLimit(() => client.search(lat, long, SEARCH_RADIUS_KM, SEEN_DAYS)))
			ids.add(result.systemId);
	}
	const systems: CachedSystem[] = [];
	for (const systemId of ids) {
		try {
			const info = await withinLimit(() => client.system(systemId));
			if (info.lat < -48 || info.lat > -34 || info.long < 166 || info.long > 179) continue;
			systems.push({ systemId, ...info });
		} catch (error) {
			// Systems without a location can't be read against the satellite.
			console.log(`Skipping ${systemId}: ${(error as Error).message}`);
		}
	}
	writeAtomically(systemsPath, JSON.stringify(systems, null, 1));
	console.log(`${systems.length} NZ systems with a location in ${systemsPath}`);
}

async function fetchStatuses(): Promise<void> {
	const from = option("from", "");
	const to = option("to", from);
	const every = Number(option("every", "1"));
	if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || to < from || !(every >= 1)) {
		console.error(
			"Usage: npm run pvoutput-status -- fetch --from YYYY-MM-DD [--to YYYY-MM-DD] [--every days] [--systems id,id]",
		);
		process.exit(1);
	}
	const listed = option("systems", "").split(",").filter(Boolean);
	const known: CachedSystem[] = existsSync(systemsPath) ? JSON.parse(readFileSync(systemsPath, "utf8")) : [];
	const systemIds = listed.length > 0 ? listed : known.map((system) => system.systemId);
	if (systemIds.length === 0) {
		console.error(`No systems: run "systems" first, or pass --systems.`);
		process.exit(1);
	}

	const dates: string[] = [];
	for (let day = Date.parse(`${from}T00:00:00Z`); day <= Date.parse(`${to}T00:00:00Z`); day += every * DAY_MS) {
		dates.push(new Date(day).toISOString().slice(0, 10));
	}
	const pending = spreadOrder(dates.length)
		.map((i) => dates[i])
		.flatMap((date) =>
			systemIds.map((systemId) => ({ systemId, date, path: join(cache, "status", systemId, `${date}.txt`) })),
		)
		.filter(({ path }) => !existsSync(path));
	console.log(`${pending.length} system-days to fetch (${systemIds.length} systems, ${dates.length} days)`);

	const started = Date.now();
	for (const [i, { systemId, date, path }] of pending.entries()) {
		const body = await withinLimit(() => client.status(systemId, date));
		writeAtomically(path, body ?? "");
		if ((i + 1) % 100 === 0 || i + 1 === pending.length) {
			const hours = (Date.now() - started) / 3_600_000;
			console.log(`${new Date().toISOString()} ${i + 1}/${pending.length} (${((i + 1) / hours).toFixed(0)}/h)`);
		}
	}
}

if (command === "systems") await findSystems();
else if (command === "fetch") await fetchStatuses();
else {
	console.error(
		"Usage: npm run pvoutput-status -- systems [--ids id,id] | fetch --from YYYY-MM-DD [--to YYYY-MM-DD] [--every days] [--systems id,id]",
	);
	process.exit(1);
}
