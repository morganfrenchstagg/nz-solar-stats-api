import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SCAN_MS } from "../../src/himawari/ingest";
import { himawariReadings } from "../../src/himawari/readings";
import {
	type HimawariState,
	type IrradianceDay,
	irradianceKey,
	REFLECTANCE_VERSION,
	STATE_KEY,
	updateRetrieval,
	writeJson,
} from "../../src/himawari/store";
import { pixelsKey } from "../../src/weatherPoints";
import {
	CLEAR,
	DAY,
	dayOf,
	expectedGhi,
	ISLINGTON,
	MINUTE,
	mockBucket,
	resetHimawari,
	run,
	SCAN,
	seedHistory,
	state,
} from "./helpers";

const readings = (date = "2026-12-02") => himawariReadings(env.DATASET)(date, [ISLINGTON]);

// The day's scans read from midnight in NZ to 20 minutes after SCAN, each on
// a fortnight's background.
async function readFromMidnight() {
	await seedHistory();
	const seeded = (await state())!;
	await writeJson(env.DATASET, STATE_KEY, { ...seeded, live: Date.parse("2026-12-01T11:00:00Z") - SCAN_MS });
	mockBucket();
	await run(SCAN + 20 * MINUTE, { maxScans: 1000 });
}

beforeEach(resetHimawari);
afterEach(() => {
	vi.restoreAllMocks();
});

describe("himawariReadings", () => {
	it("gives a day's readings at each GXP, reading 0 at night once it's been read", async () => {
		await readFromMidnight();
		const day = (await readings())!;
		expect(day.times).toHaveLength(144);
		const at = (iso: string) => day.gxps.ISL.ghiWm2[day.times.indexOf(Date.parse(iso))];
		// 1am in NZ.
		expect(at("2026-12-01T12:00:00Z")).toBe(0);
		expect(at("2026-12-02T00:10:00Z")).toBe(expectedGhi(CLEAR));
		// Not scanned yet.
		expect(at("2026-12-02T00:20:00Z")).toBeNull();
	});

	it("reads 0 at night while the backlog reads the day again", async () => {
		await readFromMidnight();
		// As when REFLECTANCE_VERSION changes: every scan so far is to be read again.
		const reread = { ...(await state())!, retrieval: REFLECTANCE_VERSION - 1 };
		updateRetrieval(reread);
		expect(reread.pending).toEqual([[reread.start, reread.live]]);
		await writeJson(env.DATASET, STATE_KEY, reread);

		const day = (await readings())!;
		const at = (iso: string) => day.gxps.ISL.ghiWm2[day.times.indexOf(Date.parse(iso))];
		expect(at("2026-12-01T12:00:00Z")).toBe(0);
		expect(at("2026-12-02T00:10:00Z")).toBe(expectedGhi(CLEAR));
		// Tonight hasn't been scanned yet.
		expect(at("2026-12-02T10:00:00Z")).toBeNull();
	});

	it("keeps its version while the readings haven't changed", async () => {
		await seedHistory();
		mockBucket();
		await run(SCAN + 20 * MINUTE);
		const first = (await readings())!;
		expect((await readings())!.version).toBe(first.version);

		await run(SCAN + 30 * MINUTE);
		expect((await readings())!.version).not.toBe(first.version);
	});

	it("isn't complete until every reading's background is", async () => {
		mockBucket();
		await run(SCAN + 20 * MINUTE, { start: SCAN - 4 * DAY, maxScans: 1000 });
		expect((await readings())!.complete).toBe(false);
	});

	it("is null for a day with no readings yet", async () => {
		mockBucket();
		await run(SCAN + 20 * MINUTE, { start: SCAN - 30 * MINUTE });
		expect(await readings()).toBeNull();
		expect(await readings("2026-12-03")).toBeNull();
	});

	it("has none at a GXP whose pixels have moved since its readings were worked out", async () => {
		await seedHistory();
		mockBucket();
		await run(SCAN + 20 * MINUTE);
		const day = await dayOf();
		const elsewhere = { ...day.gxps.ISL, pixels: "-43.5000,172.5000,1" };
		await writeJson(env.DATASET, irradianceKey("2026-12-02"), { ...day, gxps: { ISL: elsewhere } });
		expect(await readings()).toBeNull();
	});

	// Satellite days made from the readings are kept with their version, and
	// made again only when it changes, so a stored day has to read as it did.
	it("reads a day stored as the Himawari job stores them", async () => {
		const times = [Date.parse("2026-12-02T00:00:00Z"), Date.parse("2026-12-02T00:10:00Z")];
		const day: IrradianceDay = {
			revision: 7,
			times,
			observed: times,
			history: [14, 14],
			gxps: { ISL: { pixels: pixelsKey(ISLINGTON.pixels), ghi: [800, null], dni: [500, null], dhi: [200, null] } },
		};
		const scanned: HimawariState = {
			start: Date.parse("2026-12-01T00:00:00Z"),
			live: Date.parse("2026-12-02T00:00:00Z"),
			pending: [],
			failures: {},
			incomplete: [],
		};
		await writeJson(env.DATASET, irradianceKey("2026-12-02"), day);
		await writeJson(env.DATASET, STATE_KEY, scanned);

		const read = (await readings())!;
		// Revision 7, with the 80 steps from midnight to 1:10pm scanned.
		expect(read.version).toBe("7 80");
		expect(read.complete).toBe(true);
		const at = (iso: string) => {
			const i = read.times.indexOf(Date.parse(iso));
			return [read.gxps.ISL.ghiWm2[i], read.gxps.ISL.dniWm2[i], read.gxps.ISL.dhiWm2[i]];
		};
		expect(at("2026-12-02T00:00:00Z")).toEqual([800, 500, 200]);
		expect(at("2026-12-02T00:10:00Z")).toEqual([null, null, null]);
		// 1am, scanned and dark.
		expect(at("2026-12-01T12:00:00Z")).toEqual([0, 0, 0]);
		// Not scanned yet.
		expect(at("2026-12-02T00:20:00Z")).toEqual([null, null, null]);

		await writeJson(env.DATASET, irradianceKey("2026-12-02"), { ...day, history: [14, 13] });
		expect((await readings())!.complete).toBe(false);
	});
});
