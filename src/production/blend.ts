// Combines satellite irradiance, for times that have already happened, with
// the forecast for the rest. Solar is imported by its full name so the
// backtest scripts can run this under Node too.
import { sunAt } from "./solar.ts";

// Open-Meteo's copy of JAXA's irradiance, when it stands in for Himawari's
// scans, is asked for at a GXP's five most-populated pixels if it's at least
// this big, and at its most-populated one otherwise, to save calls.
// Open-Meteo's bounding_box would average a whole area, but it isn't
// supported for Himawari.
export const MULTI_PIXEL_MIN_MW = 5;
export const OPEN_METEO_PIXELS = 5;

export interface Pixel {
	lat: number;
	long: number;
	weight: number;
}

// Where a GXP's customers are, from scripts/gxp-locations.ts: its population
// centre and the most-populated pixels that hold 90% of its people, as [lat,
// long, share of its people], most-populated first.
export interface GxpLocation {
	population: number;
	centre: number[];
	pixels: number[][];
}

export interface WeatherPoints {
	forecast: { lat: number; long: number };
	// Where Himawari's scans are read, each pixel weighted by its people.
	pixels: Pixel[];
	// The few of them Open-Meteo is asked for (see MULTI_PIXEL_MIN_MW).
	openMeteoPixels: Pixel[];
}

// Where to take a GXP's weather: the forecast at its population centre, and
// the satellite at the pixels its people are in, weighted by population.
// Without a population location, at and around its substation.
export function weatherPoints(
	substation: { lat: number; long: number },
	location: GxpLocation | undefined,
	capacityMw: number,
): WeatherPoints {
	const openMeteoCount = capacityMw >= MULTI_PIXEL_MIN_MW ? OPEN_METEO_PIXELS : 1;
	if (!location) {
		const pixels = pixelsAround(substation.lat, substation.long).map((pixel) => ({ ...pixel, weight: 1 }));
		return { forecast: substation, pixels, openMeteoPixels: pixels.slice(0, openMeteoCount) };
	}
	const pixels = location.pixels.map(([lat, long, weight]) => ({ lat, long, weight }));
	return {
		forecast: { lat: location.centre[0], long: location.centre[1] },
		pixels,
		openMeteoPixels: pixels.slice(0, openMeteoCount),
	};
}

// Around a substation: its own pixel and the next one over in each direction
// (about 5–6 km away). The satellite grid is 0.05°, so smaller offsets can
// land two points in the same pixel.
const PIXEL_OFFSETS: [number, number][] = [
	[0, 0],
	[0.05, 0],
	[-0.05, 0],
	[0, 0.06],
	[0, -0.06],
];
// The estimate's steps: the satellite's own interval, so its readings are used
// as they are. The forecast is hourly underneath (Open-Meteo interpolates its
// 15-minute data outside Europe and North America) and is interpolated onto
// these steps too.
export const STEP_MS = 10 * 60 * 1000;

// Steps from the first of a forecast's evenly spaced times to the end of its
// last interval, e.g. an NZ day's 144.
export function stepsThrough(times: number[]): number[] {
	const end = times[times.length - 1] + (times[1] - times[0]);
	const steps: number[] = [];
	for (let time = times[0]; time < end; time += STEP_MS) steps.push(time);
	return steps;
}

// A time-sorted series' values at other time-sorted instants, by linear
// interpolation, holding the end values.
export function resample(times: number[], values: number[], at: number[]): number[] {
	let i = 1;
	return at.map((time) => {
		if (time <= times[0]) return values[0];
		while (i < times.length - 1 && times[i] < time) i++;
		if (time >= times[i]) return values[i];
		const share = (time - times[i - 1]) / (times[i] - times[i - 1]);
		return values[i - 1] + share * (values[i] - values[i - 1]);
	});
}

// After the latest satellite reading, how it compares with the forecast
// carries on and fades, so the two don't jump apart: a third as far from the
// forecast after this long, a seventh after twice it. It's compared as read,
// not averaged with the readings before it, which would lag it ten minutes
// behind a rising or falling sun. Replaying the year to November 2026 at the
// 40 biggest GXPs, from every half hour's latest reading, against the
// satellite's later readings: half an hour to an hour and a half after the
// reading, where the estimate for now usually falls, the miss went from
// 15.9% (the averaged reading, fading straight back to the forecast over two
// hours, capped at 1.5) to 15.4%, and NZ's total's from 6.5% to 5.5%. Fading
// over one or three hours, or allowing more than 2.5, did no better.
export const BRIDGE_MS = 2 * 60 * 60 * 1000;
// Below this the forecast is too dim to compare the satellite against.
const MIN_BRIDGE_FORECAST_WM2 = 50;
const MAX_BRIDGE_RATIO = 2.5;

// The forecast models averaged, each divided by how much sunlight it gave
// over the year to November 2026 against the satellite (ICON runs 4% dim).
// Averaging them halves the forecast's misses where they disagree on when
// and where cloud falls: replayed as above, the miss for now went from 15.4%
// to 13.3% and for the rest of the day from 17.7% to 15.9%, and NZ's total's
// from 5.5% to 5.1% and 7.2% to 6.9%; with the satellite down, the forecast
// alone missed by 16.9% rather than 18.9%. Without the levels ICON and AIFS
// pull NZ's total low. best_match is ECMWF's 9 km IFS here, and the
// temperature is taken from it alone.
export const FORECAST_MODELS = { best_match: 1.007, ecmwf_aifs025_single: 0.979, icon_global: 0.96 };
export const TEMPERATURE_MODEL = "best_match";

// A variable's mean over the forecast models in a multi-model Open-Meteo
// series (which suffixes each variable with its model), each model divided by
// its level. A model with any gap in the series is left out; null if
// best_match has gaps, since Open-Meteo sometimes sends a past day as nulls.
export function meanOfModels(series: Record<string, (number | null)[]>, variable: string): number[] | null {
	const complete = (values: (number | null)[] | undefined): values is number[] =>
		values !== undefined && !values.includes(null);
	if (!complete(series[`${variable}_${TEMPERATURE_MODEL}`])) return null;
	const models = Object.entries(FORECAST_MODELS)
		.map(([model, level]) => [series[`${variable}_${model}`], level] as const)
		.filter((entry): entry is readonly [number[], number] => complete(entry[0]));
	return models[0][0].map(
		(_, i) => models.reduce((total, [values, level]) => total + values[i] / level, 0) / models.length,
	);
}

export function pixelsAround(lat: number, long: number): { lat: number; long: number }[] {
	return PIXEL_OFFSETS.map(([dLat, dLong]) => ({ lat: lat + dLat, long: long + dLong }));
}

// The weighted mean of the pixels with a reading at each instant, or null if
// none has one. Two points in the same pixel just give it both their weights.
export function averagePixels(pixels: (number | null)[][], weights: number[] = pixels.map(() => 1)): (number | null)[] {
	return pixels[0].map((_, i) => {
		let total = 0;
		let weight = 0;
		pixels.forEach((pixel, j) => {
			if (pixel[i] === null) return;
			total += pixel[i]! * weights[j];
			weight += weights[j];
		});
		return weight === 0 ? null : total / weight;
	});
}

// Once the sun is well up, the satellite reads cloud too dark and clear sky a
// little bright. This is the output of the six dispatched solar farms with
// fixed panels over the model's, the year to November 2026, by how clear the
// satellite had it (its reading as a share of the sunlight above the
// atmosphere, down the side) and how high the sun was (across). Each reading
// is scaled by the entry for it, read off between the nearest four. Rooftops
// bear it out: scaled, the 5-minute load at 15 rooftop-heavy GXPs fitted
// better in spring at 13 and no differently in the other seasons, and 47
// rooftop systems on PVOutput went from 7% over the model on cloudy days and
// 3% under on sunny ones (late October to mid November 2026) to 4% and 2%.
const SKY_CLEARNESS = [0.14, 0.29, 0.43, 0.58, 0.73];
const SKY_ELEVATIONS_DEG = [40, 50, 64];
export const SKY_FACTORS = [
	[1.05, 1.02, 0.95],
	[1.11, 1.1, 1.05],
	[1.07, 1.07, 1.02],
	[1.03, 1.01, 0.97],
	[1.03, 0.99, 0.94],
];
// With the sun lower the farms fall short too, but that's their rows shading
// each other and the sun's angle on their panels, not the sky: scaling
// rooftops by it made all 15 GXPs' load fit worse in autumn and winter. So
// the factors fade in over the 10° below the table's first column.
const SKY_FADE_FROM_DEG = 30;
const RADIANS = Math.PI / 180;

// What to scale a location's satellite readings by at each instant, all three
// components alike, from its global horizontal readings (see SKY_FACTORS).
export function skyFactors(times: number[], ghiWm2: (number | null)[], lat: number, long: number): number[] {
	return times.map((time, i) => {
		const ghi = ghiWm2[i];
		if (ghi === null || ghi <= 0) return 1;
		const sun = sunAt(time, lat, long);
		if (sun.elevationDeg <= SKY_FADE_FROM_DEG) return 1;

		const clearness = ghi / (sun.extraterrestrialWm2 * Math.sin(sun.elevationDeg * RADIANS));
		const [row, down] = between(SKY_CLEARNESS, clearness);
		const [column, across] = between(SKY_ELEVATIONS_DEG, sun.elevationDeg);
		const factor =
			SKY_FACTORS[row][column] * (1 - down) * (1 - across) +
			SKY_FACTORS[row + 1][column] * down * (1 - across) +
			SKY_FACTORS[row][column + 1] * (1 - down) * across +
			SKY_FACTORS[row + 1][column + 1] * down * across;
		const fade = Math.min((sun.elevationDeg - SKY_FADE_FROM_DEG) / (SKY_ELEVATIONS_DEG[0] - SKY_FADE_FROM_DEG), 1);
		return 1 + fade * (factor - 1);
	});
}

// Where a value falls among ascending nodes: the node at or below it and how
// far it is to the next, holding the ends.
function between(nodes: number[], value: number): [number, number] {
	const held = Math.min(Math.max(value, nodes[0]), nodes[nodes.length - 1]);
	let index = 0;
	while (index < nodes.length - 2 && held > nodes[index + 1]) index++;
	return [index, (held - nodes[index]) / (nodes[index + 1] - nodes[index])];
}

// How far either side of a reading the readings it's averaged with reach,
// each counting less the further away it is (with 10-minute readings, the
// two nearest on each side count 2/3 and 1/3). A GXP's rooftops spread over
// a district, so its output changes more gently than the cloud over a few
// pixels. Against 5-minute grid load at the 25 GXPs where solar is biggest,
// January to September 2026, 18% of the raw estimate's 10-minute swings
// showed up; smoothed, 59% do, and the fit improved at all 25.
export const SMOOTHING_MS = 30 * 60 * 1000;

// Each reading averaged with its neighbours (see SMOOTHING_MS). A missing
// reading stays missing, so the latest is only averaged with those before it.
export function smoothReadings(times: number[], readings: (number | null)[]): (number | null)[] {
	return readings.map((reading, i) => {
		if (reading === null) return null;
		let total = 0;
		let weight = 0;
		for (const step of [-1, 1]) {
			for (let j = step === -1 ? i : i + 1; j >= 0 && j < readings.length; j += step) {
				// In whole milliseconds, so steady readings stay exact.
				const share = SMOOTHING_MS - Math.abs(times[j] - times[i]);
				if (share <= 0) break;
				if (readings[j] === null) continue;
				total += share * readings[j]!;
				weight += share;
			}
		}
		return total / weight;
	});
}

// Readings this far apart or less are joined by a straight line: a scan or
// two JMA skipped, or the dim minutes at dawn and dusk before a pixel has a
// reading. Further apart, the forecast fills in, from how the readings
// either side compared with it, each fading as after the latest reading
// (BRIDGE_MS) and counting less the further it is. A straight line from
// dawn's readings to nightfall made a sunny day read 190 MW at its peak
// rather than about 650 for New Zealand, on a day Himawari's scans were being
// read again.
export const MAX_JOINED_GAP_MS = 60 * 60 * 1000;

// Irradiance at each forecast instant: the satellite's from its first
// reading to its latest (bridging gaps; see MAX_JOINED_GAP_MS), and the
// forecast either side, carrying on from how the reading at that end as read
// (`asRead`, if the readings are smoothed) compared with it. Before the first
// reading it's the forecast rather than that reading held back, which, on a
// day whose night had no readings, put dawn's light on the whole night.
export function blendIrradiance(
	satelliteTimes: number[],
	satellite: (number | null)[],
	forecastTimes: number[],
	forecast: number[],
	asRead: (number | null)[] = satellite,
): { irradianceWm2: number[]; observedUntil: number | null } {
	const observed = satelliteTimes
		.map((time, i) => [time, satellite[i]] as const)
		.filter((point): point is readonly [number, number] => point[1] !== null);
	if (observed.length === 0) return { irradianceWm2: forecast, observedUntil: null };

	const forecastPoints = forecastTimes.map((time, i) => [time, forecast[i]] as const);
	// How a reading as read compared with the forecast then.
	const ratioAt = ([time, reading]: readonly [number, number]) => {
		const forecastThen = interpolate(forecastPoints, time);
		const value = asRead[satelliteTimes.indexOf(time)] ?? reading;
		return forecastThen >= MIN_BRIDGE_FORECAST_WM2 ? Math.min(value / forecastThen, MAX_BRIDGE_RATIO) : 1;
	};
	const first = observed[0][0];
	const last = observed[observed.length - 1][0];
	const firstRatio = ratioAt(observed[0]);
	const lastRatio = ratioAt(observed[observed.length - 1]);
	const fade = (ratio: number, awayMs: number) => (ratio - 1) * Math.exp(-awayMs / BRIDGE_MS);
	let next = 0; // the first reading at or after the instant
	return {
		irradianceWm2: forecastTimes.map((time, i) => {
			if (time < first) return forecast[i] * (1 + fade(firstRatio, first - time));
			if (time > last) return forecast[i] * (1 + fade(lastRatio, time - last));
			while (observed[next][0] < time) next++;
			const [after, afterWm2] = observed[next];
			if (after === time) return afterWm2;
			const [before, beforeWm2] = observed[next - 1];
			const share = (time - before) / (after - before);
			if (after - before <= MAX_JOINED_GAP_MS) return beforeWm2 + share * (afterWm2 - beforeWm2);
			const fromBefore = fade(ratioAt(observed[next - 1]), time - before) * (1 - share);
			const fromAfter = fade(ratioAt(observed[next]), after - time) * share;
			return forecast[i] * (1 + fromBefore + fromAfter);
		}),
		observedUntil: last,
	};
}

// Linear interpolation through time-sorted points, holding the end values.
function interpolate(points: readonly (readonly [number, number])[], time: number): number {
	if (time <= points[0][0]) return points[0][1];
	for (let i = 1; i < points.length; i++) {
		const [t1, v1] = points[i];
		if (time <= t1) {
			const [t0, v0] = points[i - 1];
			return v0 + ((v1 - v0) * (time - t0)) / (t1 - t0);
		}
	}
	return points[points.length - 1][1];
}
