// A small client for PVOutput's API: https://pvoutput.org/help/api_specification.html
//
// Every request needs an API key and the caller's own system id. Reading
// another system's data (sid1) needs Donation mode on the caller's account.
// Free keys get 60 requests an hour, Donation mode 300.
import { nzInstant } from "./shared.ts";

const SERVICE_URL = "https://pvoutput.org/service/r2";
// Get Output returns at most 50 days per request (150 in Donation mode).
const OUTPUT_DAYS_PER_REQUEST = 50;

// Node runs these scripts by stripping types, so no parameter properties.
export class PvOutputError extends Error {
	readonly status: number;

	constructor(message: string, status: number) {
		super(message);
		this.status = status;
	}

	get needsDonationMode(): boolean {
		return this.status === 403 && /donation/i.test(this.message);
	}

	get rateLimited(): boolean {
		return this.status === 403 && /exceeded/i.test(this.message);
	}
}

export interface SearchResult {
	systemId: string;
	name: string;
	sizeW: number;
	orientation: string;
	outputs: number;
	lastOutput: string;
	distanceKm: number | null;
	lat: number;
	long: number;
}

export interface SystemInfo {
	name: string;
	sizeW: number; // panels
	inverterW: number | null;
	inverter: string;
	orientation: string;
	tiltDegrees: number | null;
	shade: string;
	lat: number;
	long: number;
	// How often it uploads, in minutes.
	statusIntervalMin: number | null;
}

// One of a day's statuses. Times are the system's own clock, local time.
export interface Status {
	date: string; // YYYY-MM-DD
	time: string; // HH:MM
	energyWh: number | null; // generated so far that day
	powerW: number | null; // at that instant
	averageW: number | null; // over the interval ending then
}

export interface DailyOutput {
	date: string; // YYYY-MM-DD
	generatedWh: number | null;
}

export class PvOutput {
	remaining: number | null = null;
	resetsAt: Date | null = null;
	readonly ownSystemId: string;
	private readonly apiKey: string;

	constructor(apiKey: string, ownSystemId: string) {
		this.apiKey = apiKey;
		this.ownSystemId = ownSystemId;
	}

	async search(lat: number, long: number, radiusKm: number, seenDays: number): Promise<SearchResult[]> {
		return parseSearch(
			await this.get("search", { q: `${radiusKm}km`, ll: `${lat},${long}`, seen: String(seenDays) }),
		);
	}

	async system(systemId: string): Promise<SystemInfo> {
		return parseSystem(await this.get("getsystem", this.of(systemId)));
	}

	// A day's statuses as PVOutput sends them, oldest first (see parseStatus),
	// or null if the system reported nothing that day.
	async status(systemId: string, date: string): Promise<string | null> {
		try {
			return await this.get("getstatus", {
				...this.of(systemId),
				d: date.replaceAll("-", ""),
				h: "1",
				limit: "288",
				asc: "1",
			});
		} catch (error) {
			if (error instanceof PvOutputError && error.status === 400 && /no status/i.test(error.message)) return null;
			throw error;
		}
	}

	// Daily generation between two YYYY-MM-DD dates, inclusive.
	async outputs(systemId: string, from: string, to: string): Promise<DailyOutput[]> {
		const outputs: DailyOutput[] = [];
		for (let start = from; start <= to; start = addDays(start, OUTPUT_DAYS_PER_REQUEST)) {
			const end = [addDays(start, OUTPUT_DAYS_PER_REQUEST - 1), to].sort()[0];
			const body = await this.get("getoutput", {
				...this.of(systemId),
				df: start.replaceAll("-", ""),
				dt: end.replaceAll("-", ""),
				limit: String(OUTPUT_DAYS_PER_REQUEST),
			});
			outputs.push(...parseOutputs(body));
		}
		return outputs;
	}

	// The caller's own system needs no sid1, and so no Donation mode.
	private of(systemId: string): Record<string, string> {
		return systemId === this.ownSystemId ? {} : { sid1: systemId };
	}

	private async get(service: string, params: Record<string, string>): Promise<string> {
		const res = await fetch(`${SERVICE_URL}/${service}.jsp?${new URLSearchParams(params)}`, {
			headers: {
				"X-Pvoutput-Apikey": this.apiKey,
				"X-Pvoutput-SystemId": this.ownSystemId,
				"X-Rate-Limit": "1",
			},
		});
		const remaining = res.headers.get("X-Rate-Limit-Remaining");
		const reset = res.headers.get("X-Rate-Limit-Reset");
		if (remaining !== null) this.remaining = Number(remaining);
		if (reset !== null) this.resetsAt = new Date(Number(reset) * 1000);

		const body = await res.text();
		if (!res.ok) throw new PvOutputError(body.trim() || res.statusText, res.status);
		return body;
	}
}

// Lines of: name,size,postcode,orientation,outputs,last output,system id,
// panel,inverter,distance,latitude,longitude. Names and equipment can contain
// commas, so the fixed fields are found around them.
export function parseSearch(body: string): SearchResult[] {
	return body
		.split(/\r?\n/)
		.filter((line) => line.trim() !== "")
		.map((line) => {
			const fields = line.split(",");
			const [distance, lat, long] = fields.slice(-3);
			const left = fields.slice(0, -3);
			const isWhole = (value: string | undefined) => value !== undefined && /^\d+$/.test(value);
			const at = left.findIndex(
				(field, i) => i > 0 && isWhole(field) && isWhole(left[i + 3]) && isWhole(left[i + 5]),
			);
			if (at === -1) throw new Error(`Unrecognised PVOutput search result: ${line}`);
			return {
				systemId: left[at + 5],
				name: left.slice(0, at).join(","),
				sizeW: Number(left[at]),
				orientation: left[at + 2],
				outputs: Number(left[at + 3]),
				lastOutput: left[at + 4],
				distanceKm: distance === "NaN" || distance === "" ? null : Number(distance),
				lat: Number(lat),
				long: Number(long),
			};
		});
}

// name,size,postcode,panels,panel power,panel brand,inverters,inverter power,
// inverter brand,orientation,tilt,shade,install date,latitude,longitude,status
// interval, then ;-separated optional sections.
export function parseSystem(body: string): SystemInfo {
	const fields = body.split(";")[0].trim().split(",");
	if (fields.length < 16) throw new Error(`Unrecognised PVOutput system: ${body}`);
	const fromEnd = (i: number) => fields[fields.length - i];
	const number = (value: string) => (value === "NaN" || value === "" ? null : Number(value));
	const sizeW = number(fromEnd(15));
	const lat = number(fromEnd(3));
	const long = number(fromEnd(2));
	if (sizeW === null || lat === null || long === null) {
		throw new Error(`Unrecognised PVOutput system: ${body}`);
	}
	return {
		name: fields.slice(0, fields.length - 15).join(","),
		sizeW,
		inverterW: number(fromEnd(9)),
		inverter: fromEnd(8),
		orientation: fromEnd(7),
		tiltDegrees: number(fromEnd(6)),
		shade: fromEnd(5),
		lat,
		long,
		statusIntervalMin: number(fromEnd(1)),
	};
}

// ;-separated statuses of: date,time,energy Wh,efficiency,power W,average
// power W,normalised,consumption Wh,consumption W,temperature,voltage.
export function parseStatus(body: string): Status[] {
	const number = (value: string | undefined) => (value === undefined || value === "NaN" || value === "" ? null : Number(value));
	return body
		.split(";")
		.map((status) => status.trim())
		.filter((status) => status !== "")
		.map((status) => {
			const [date, time, energy, , power, average] = status.split(",");
			return {
				date: `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}`,
				time,
				energyWh: number(energy),
				powerW: number(power),
				averageW: number(average),
			};
		});
}

// How a system's clock reads: NZ time, with daylight saving, or NZST or
// NZDT all year. Statuses are stamped with the system's own clock, and some
// NZ systems never change theirs.
export type Clock = "NZ" | "NZST" | "NZDT";
export const CLOCKS: Clock[] = ["NZ", "NZST", "NZDT"];

export interface Interval {
	start: number; // epoch ms
	end: number;
	watts: number;
}

// The intervals statuses average over, oldest first, in UTC: each ends at
// its status's time on `clock`, and starts at the status before or
// `intervalMin` earlier, whichever's later. Statuses without an average use
// their instant's power.
export function statusIntervals(statuses: Status[], clock: Clock, intervalMin = 5): Interval[] {
	const offsets = new Map<string, number>();
	const offsetMs = (date: string) => {
		if (clock !== "NZ") return (clock === "NZST" ? 12 : 13) * 3_600_000;
		// Solar output is all after the 2–3 am change, so midday's offset holds.
		let offset = offsets.get(date);
		if (offset === undefined) {
			offset = Date.parse(`${date}T12:00:00Z`) - nzInstant(`${date}T12:00:00`);
			offsets.set(date, offset);
		}
		return offset;
	};
	const intervals: Interval[] = [];
	for (const status of statuses) {
		const watts = status.averageW ?? status.powerW;
		if (watts === null || !/^\d{2}:\d{2}$/.test(status.time)) continue;
		const end = Date.parse(`${status.date}T${status.time}:00Z`) - offsetMs(status.date);
		const before = intervals.at(-1)?.end ?? -Infinity;
		if (end <= before) continue;
		intervals.push({ start: Math.max(before, end - intervalMin * 60_000), end, watts });
	}
	return intervals;
}

// Average output from `from` to `to` (epoch ms), or null if the intervals
// cover less than `minShare` of it.
export function averageWatts(intervals: Interval[], from: number, to: number, minShare = 0.8): number | null {
	let low = 0;
	let high = intervals.length;
	while (low < high) {
		const middle = (low + high) >> 1;
		if (intervals[middle].end <= from) low = middle + 1;
		else high = middle;
	}
	let energy = 0;
	let covered = 0;
	for (let i = low; i < intervals.length && intervals[i].start < to; i++) {
		const overlap = Math.min(intervals[i].end, to) - Math.max(intervals[i].start, from);
		if (overlap <= 0) continue;
		energy += intervals[i].watts * overlap;
		covered += overlap;
	}
	return covered >= minShare * (to - from) ? energy / covered : null;
}

// 0 to n − 1 in an order whose every prefix is spread evenly across them
// (bit-reversed), so a long fetch stopped part-way still covers every season.
export function spreadOrder(n: number): number[] {
	const bits = Math.max(1, Math.ceil(Math.log2(Math.max(n, 1))));
	const reversed = (i: number) => {
		let r = 0;
		for (let bit = 0; bit < bits; bit++) r |= ((i >> bit) & 1) << (bits - 1 - bit);
		return r;
	};
	return Array.from({ length: 2 ** bits }, (_, i) => reversed(i)).filter((i) => i < n);
}

// ;-separated days of: date,generated Wh,efficiency,exported,used,peak power,...
export function parseOutputs(body: string): DailyOutput[] {
	return body
		.split(";")
		.map((day) => day.trim())
		.filter((day) => day !== "")
		.map((day) => {
			const [date, generated] = day.split(",");
			return {
				date: `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}`,
				generatedWh: generated === "NaN" ? null : Number(generated),
			};
		});
}

function addDays(date: string, days: number): string {
	const day = new Date(`${date}T00:00:00Z`);
	day.setUTCDate(day.getUTCDate() + days);
	return day.toISOString().slice(0, 10);
}
