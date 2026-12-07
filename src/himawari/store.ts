// What the Himawari job keeps in R2 between runs.

export const SCAN_MS = 10 * 60 * 1000;
// Readings are labelled as Open-Meteo labels JAXA's: the end of the 10
// minutes the full disk takes to scan (New Zealand is scanned in about the
// ninth), so a scan starting at 00:00 UTC is read as at 00:10.
export const LABEL_DELAY_MS = 10 * 60 * 1000;

// How far the job has got, by when scans start (epoch ms). It keeps up with
// the newest scans (`live`) and works back through the rest (`pending`).
export interface HimawariState {
	// The first scan to read.
	start: number;
	// The newest scan dealt with: read, or passed over as dark or missing.
	live: number;
	// Scans still to read, as [oldest, newest] ranges, newest first.
	pending: [number, number][];
	// How many times reading each scan that has failed has.
	failures: Record<string, number>;
	// NZ dates with readings worked out on less than a fortnight's background,
	// to be worked out again as the rest of it is read.
	incomplete: string[];
	// How scans have been read (RETRIEVAL_VERSION); 1 if missing.
	retrieval?: number;
	// Scans, as [oldest, newest], read before what's kept of them last changed
	// (REFLECTANCE_VERSION), while they're read again: until each is, what was
	// kept of it still counts towards backgrounds, so readings carry on.
	stale?: [number, number];
	// Scans, as [oldest, newest], whose sunlight is still to be worked out
	// again from what's kept of them, newest first, after only that changed.
	// What's kept goes back a fortnight and a bit once the backlog's read:
	// older scans' rows stay as they were.
	rework?: [number, number];
}

// How scans are read: 1 read each pixel's box straight down, 2 where the
// cloud shading it would be seen (see parallax.ts), 3 with cloud lit from
// behind read less dark (the scattering factor in retrieval.ts), 4 with the
// cloud as high as band 13 has its top.
export const RETRIEVAL_VERSION = 4;
// The last RETRIEVAL_VERSION to change what's kept of each scan: its pixels'
// reflectances. From before it, changing RETRIEVAL_VERSION reads every scan
// again; from since, the sunlight is worked out again from what's kept, and
// nothing is read again.
export const REFLECTANCE_VERSION = 4;
export const STATE_KEY = "himawari/state.json";

// Sets every scan dealt with so far to be read again, or only worked out
// again (as far back as what's kept of them goes), if the way scans were
// read (state.retrieval) isn't the way they're read now (`retrieval`, of
// which `reflectance` is the last to have changed what's kept of them).
export function updateRetrieval(
	state: HimawariState,
	retrieval = RETRIEVAL_VERSION,
	reflectance = REFLECTANCE_VERSION,
): void {
	const was = state.retrieval ?? 1;
	if (was === retrieval) return;
	// From the first scan to the newest dealt with, a new range each time.
	const { start: first, live } = state;
	const read = (): [number, number][] => (live >= first ? [[first, live]] : []);
	if (was < reflectance) {
		// Read the way it's read now, every scan's reflectances, and the
		// history backgrounds come from, would change.
		state.pending = read();
		[state.stale] = read();
		delete state.rework;
	} else {
		[state.rework] = read();
	}
	state.retrieval = retrieval;
}

// Whether a scan has been dealt with.
export function dealtWith(state: HimawariState, scan: number): boolean {
	return scan >= state.start && scan <= state.live && !state.pending.some(([from, to]) => scan >= from && scan <= to);
}

// Whether what's kept of a scan is from before REFLECTANCE_VERSION, if it's
// still to be read again.
export function isStale(state: HimawariState, scan: number): boolean {
	return state.stale !== undefined && scan >= state.stale[0] && scan <= state.stale[1] && !dealtWith(state, scan);
}

// Every pixel the job has read, in the order their reflectances are stored.
// Pixels are only ever added, so stored readings keep their places.
export const PIXELS_KEY = "himawari/pixels.json";

// One time of day's (a UTC HHMM) normalised reflectances at every pixel, by
// UTC date, for the backgrounds: × REFLECTANCE_SCALE, in the pixels' order,
// NO_READING where there's none.
export type SlotHistory = Map<string, Int16Array>;
export const REFLECTANCE_SCALE = 10000;
export const NO_READING = -32768;
export function backgroundKey(time: string): string {
	return `himawari/background/${time}.bin`;
}

// A slot's history as stored: the length of a JSON header listing each
// date's count of values, the header (padded to an even length), then the
// values as little-endian int16s.
export function encodeSlot(history: SlotHistory): Uint8Array {
	const dates = [...history.keys()].sort();
	let header = new TextEncoder().encode(JSON.stringify(dates.map((date) => [date, history.get(date)!.length])));
	if (header.length % 2 === 1) header = Uint8Array.of(...header, 0x20);
	const values = dates.reduce((total, date) => total + history.get(date)!.length, 0);
	const bytes = new Uint8Array(4 + header.length + values * 2);
	const view = new DataView(bytes.buffer);
	view.setUint32(0, header.length, true);
	bytes.set(header, 4);
	let offset = 4 + header.length;
	for (const date of dates) {
		for (const value of history.get(date)!) {
			view.setInt16(offset, value, true);
			offset += 2;
		}
	}
	return bytes;
}

export function decodeSlot(bytes: ArrayBuffer): SlotHistory {
	const view = new DataView(bytes);
	const headerLength = view.getUint32(0, true);
	const dates: [string, number][] = JSON.parse(new TextDecoder().decode(new Uint8Array(bytes, 4, headerLength)));
	const history: SlotHistory = new Map();
	let offset = 4 + headerLength;
	for (const [date, count] of dates) {
		const values = new Int16Array(count);
		for (let i = 0; i < count; i++) values[i] = view.getInt16(offset + i * 2, true);
		history.set(date, values);
		offset += count * 2;
	}
	return history;
}

// An NZ date's readings, a row per scan read (labelled as above), averaged
// over each GXP's pixels.
export interface IrradianceDay {
	// Goes up each time the day is written.
	revision: number;
	times: number[];
	// When New Zealand was scanned.
	observed: number[];
	// How many days' background each row was worked out on (see
	// BACKGROUND_DAYS), not counting stale ones.
	history: number[];
	gxps: Record<string, GxpReadings>;
}

// A GXP's readings, W/m², where they were taken (see himawariPixels).
export interface GxpReadings {
	pixels: string;
	ghi: (number | null)[];
	dni: (number | null)[];
	dhi: (number | null)[];
}

export function irradianceKey(date: string): string {
	return `himawari/irradiance/${date}.json`;
}

// A pixel as the weather code names its points.
export function pixelKey({ lat, long }: { lat: number; long: number }): string {
	return `${lat.toFixed(4)},${long.toFixed(4)}`;
}

export async function readJson<T>(bucket: R2Bucket, key: string): Promise<T | null> {
	const object = await bucket.get(key);
	return object ? object.json<T>() : null;
}

export async function writeJson(bucket: R2Bucket, key: string, value: unknown): Promise<void> {
	await bucket.put(key, JSON.stringify(value), { httpMetadata: { contentType: "application/json" } });
}
