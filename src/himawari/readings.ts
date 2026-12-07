// Himawari readings: the sunlight at each GXP every 10 minutes through an NZ
// day, worked out from Himawari-9's own scans (see ingest.ts). The production
// job and the weather archive job read them through a HimawariReadingsSource,
// so neither knows how they're kept; their tests give them readings of their own.
import { daySteps } from "../nzTime";
import { gxpWeatherPoints, pixelsKey } from "../weatherPoints";
import { BACKGROUND_DAYS, sunGeometry } from "./retrieval";
import { type HimawariState, type IrradianceDay, irradianceKey, LABEL_DELAY_MS, readJson, STATE_KEY } from "./store";

// A GXP whose readings are wanted. Its pixels are found from its substation,
// as the Himawari job finds them (see gxpWeatherPoints).
export interface HimawariGxp {
	id: string;
	substation: { lat: number; long: number };
}

// A GXP's sunlight at each step, W/m²: null where there's no reading yet.
export interface HimawariGxpReadings {
	ghiWm2: (number | null)[];
	dniWm2: (number | null)[];
	dhiWm2: (number | null)[];
}

export interface HimawariReadings {
	date: string; // NZ date, YYYY-MM-DD
	times: number[]; // the day's 10-minute steps, epoch ms (see daySteps)
	gxps: Record<string, HimawariGxpReadings>; // each GXP asked for, by its id
	// Changes whenever the readings do, so a caller that kept them can tell
	// whether there's anything new.
	version: string;
	// Whether every reading was worked out on a full fortnight's background.
	// Until then they're worked out again as the background fills in.
	complete: boolean;
}

// The day's readings at each GXP, or null if there's no reading of the day at
// any of them.
export type HimawariReadingsSource = (date: string, gxps: HimawariGxp[]) => Promise<HimawariReadings | null>;

// The readings the Himawari job keeps in `bucket`. Like Open-Meteo's, a GXP
// reads 0 at night once the job has got past then. A night's scans are never
// read, so that holds while the backlog reads the rest of the day again (after
// REFLECTANCE_VERSION changes); going by the backlog instead left nights
// without readings, and the blend held dawn's first reading back across them
// (about 9 MW all night for New Zealand). A GXP whose pixels have moved since
// its readings were worked out has none until they're worked out again.
export function himawariReadings(bucket: R2Bucket): HimawariReadingsSource {
	return async (date, gxps) => {
		const [day, state] = await Promise.all([
			readJson<IrradianceDay>(bucket, irradianceKey(date)),
			readJson<HimawariState>(bucket, STATE_KEY),
		]);
		if (!day || !state) return null;
		const times = daySteps(date);
		const scanned = times.map((time) => time - LABEL_DELAY_MS <= state.live);
		const rows = times.map((time) => day.times.indexOf(time));
		let anyReading = false;
		const readings = Object.fromEntries(
			gxps.map(({ id, substation }) => {
				const { forecast, pixels } = gxpWeatherPoints(id, substation);
				const stored = day.gxps[id]?.pixels === pixelsKey(pixels) ? day.gxps[id] : null;
				const night = times.map(
					(time, i) => scanned[i] && sunGeometry(time, forecast.lat, forecast.long).cosZenith <= 0,
				);
				const series = (values: (number | null)[] | undefined) =>
					times.map((_, i) => {
						const value = values && rows[i] !== -1 ? (values[rows[i]] ?? null) : null;
						if (value !== null && !night[i]) anyReading = true;
						return value ?? (stored && night[i] ? 0 : null);
					});
				return [id, { ghiWm2: series(stored?.ghi), dniWm2: series(stored?.dni), dhiWm2: series(stored?.dhi) }];
			}),
		);
		if (!anyReading) return null;
		return {
			date,
			times,
			gxps: readings,
			// Kept with each satellite day made from them, so it has to stay in
			// this form: the day's revision, and how many of its steps were scanned.
			version: `${day.revision} ${scanned.filter(Boolean).length}`,
			complete: day.history.every((days) => days >= BACKGROUND_DAYS),
		};
	};
}
