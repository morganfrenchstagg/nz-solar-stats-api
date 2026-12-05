// Sunlight on the ground from how bright Himawari sees each pixel, the way
// Heliosat does it: against how bright the pixel looks under a clear sky
// (its background) and under thick cloud, the share of the clear-sky
// sunlight that gets through. The share, and how much of the sunlight is
// diffuse, are looked up in tables fitted to JAXA's irradiance (as
// Open-Meteo served it) at the API's pixels over 6–19 November 2026.
// Against JAXA's held-out readings at 513 pixels (13–19 November, half-hourly
// scans of band 2), it missed by 6% at each scan and 3% over each day, and
// as 15 solar farms' weather, it matched JAXA's: a 5% daily miss, against 6%
// with JAXA and 10% with the forecast. Through Open-Meteo's Himawari outage
// from 20 November it missed farms' output by 6% a day, against 9% with the
// forecast.
import tables from "./retrievalTables.json" with { type: "json" };

// Each pixel is the 0.05° box around its point, averaged.
export const BOX_HALF_DEGREES = 0.025;
// Below this the sun's too low for a reading.
export const MIN_COS_ZENITH = 0.05;
// The background is a low percentile of a pixel's readings over a fortnight,
// from scans within half an hour of the time of day.
export const BACKGROUND_DAYS = 14;
export const BACKGROUND_PERCENTILE = 2;
export const MIN_BACKGROUND_READINGS = 20;

const SOLAR_CONSTANT_WM2 = 1361;
// Linke turbidity for the clear-sky model: the tables absorb any bias.
const LINKE_TURBIDITY = 3;
const RADIANS = Math.PI / 180;

export interface Sun {
	cosZenith: number;
	// Sunlight above the atmosphere relative to its yearly mean, as the Earth's
	// distance from the sun varies.
	earthSun: number;
}

// The sun's position (NOAA's general solar position formulae), at an epoch-ms
// instant.
export function sunGeometry(time: number, lat: number, long: number): Sun {
	const date = new Date(time);
	const dayOfYear = Math.floor((time - Date.UTC(date.getUTCFullYear(), 0, 1)) / 86400000) + 1;
	const hour = (time / 3600000) % 24;
	const g = ((2 * Math.PI) / 365) * (dayOfYear - 1 + (hour - 12) / 24);
	const equationOfTime =
		229.18 *
		(0.000075 + 0.001868 * Math.cos(g) - 0.032077 * Math.sin(g) - 0.014615 * Math.cos(2 * g) - 0.040849 * Math.sin(2 * g));
	const declination =
		0.006918 -
		0.399912 * Math.cos(g) +
		0.070257 * Math.sin(g) -
		0.006758 * Math.cos(2 * g) +
		0.000907 * Math.sin(2 * g) -
		0.002697 * Math.cos(3 * g) +
		0.00148 * Math.sin(3 * g);
	const solarMinutes = hour * 60 + equationOfTime + 4 * long;
	const hourAngle = (solarMinutes / 4 - 180) * RADIANS;
	const phi = lat * RADIANS;
	return {
		cosZenith: Math.sin(phi) * Math.sin(declination) + Math.cos(phi) * Math.cos(declination) * Math.cos(hourAngle),
		earthSun:
			1.00011 + 0.034221 * Math.cos(g) + 0.00128 * Math.sin(g) + 0.000719 * Math.cos(2 * g) + 0.000077 * Math.sin(2 * g),
	};
}

// Global horizontal sunlight under a clear sky at sea level (Ineichen–Perez).
export function clearSkyGhi({ cosZenith, earthSun }: Sun): number {
	if (cosZenith <= 0) return 0;
	const cos = Math.min(cosZenith, 1);
	const zenith = Math.acos(cos) / RADIANS;
	const airMass = 1 / (cos + 0.50572 * Math.max(96.07995 - zenith, 1e-3) ** -1.6364);
	return (
		0.868 *
		SOLAR_CONSTANT_WM2 *
		earthSun *
		cos *
		Math.exp(-0.0387 * airMass * LINKE_TURBIDITY) *
		Math.exp(0.01 * airMass ** 1.8)
	);
}

// A pixel's albedo as it would look with the sun overhead at the mean
// distance, which is what's compared with its background; null if the sun's
// too low.
export function normalisedReflectance(albedo: number, sun: Sun): number | null {
	if (sun.cosZenith < MIN_COS_ZENITH) return null;
	return albedo / (Math.max(sun.cosZenith, 0.03) * sun.earthSun);
}

// The background: a low percentile of the first `count` of a pixel's recent
// readings, or null with too few of them.
export function background(readings: ArrayLike<number>, count = readings.length): number | null {
	if (count < MIN_BACKGROUND_READINGS) return null;
	// As percentile(), keeping only the few smallest readings rather than
	// sorting them all.
	const rank = (BACKGROUND_PERCENTILE / 100) * (count - 1);
	const low = Math.floor(rank);
	const keep = Math.min(low + 2, count);
	const smallest = new Float64Array(keep).fill(Infinity);
	for (let i = 0; i < count; i++) {
		const value = readings[i];
		if (value >= smallest[keep - 1]) continue;
		let j = keep - 1;
		for (; j > 0 && smallest[j - 1] > value; j--) smallest[j] = smallest[j - 1];
		smallest[j] = value;
	}
	const high = Math.min(low + 1, count - 1);
	return smallest[low] + (rank - low) * (smallest[high] - smallest[low]);
}

// Interpolating between the nearest ranks, as numpy does.
export function percentile(values: number[], p: number): number {
	const sorted = [...values].sort((a, b) => a - b);
	const rank = (p / 100) * (sorted.length - 1);
	const low = Math.floor(rank);
	const high = Math.min(low + 1, sorted.length - 1);
	return sorted[low] + (rank - low) * (sorted[high] - sorted[low]);
}

export interface Irradiance {
	ghiWm2: number;
	dniWm2: number;
	dhiWm2: number;
}

// Global, direct normal and diffuse sunlight from a pixel's normalised
// reflectance and its background.
export function irradiance(reflectance: number, backgroundReflectance: number, sun: Sun): Irradiance {
	const cloud = tables.cloudReflectance;
	const cloudIndex = (reflectance - backgroundReflectance) / Math.max(cloud - backgroundReflectance, 0.05);
	const cosZenith = Math.min(Math.max(sun.cosZenith, MIN_COS_ZENITH), 1);
	const ghiWm2 = lookUp(tables.clearSkyIndex, cloudIndex, cosZenith) * clearSkyGhi(sun);
	const clearness = ghiWm2 / Math.max(SOLAR_CONSTANT_WM2 * sun.earthSun * sun.cosZenith, 1);
	const diffuseShare = Math.min(Math.max(lookUp(tables.diffuseShare, clearness, cosZenith), 0), 1);
	const dhiWm2 = diffuseShare * ghiWm2;
	return { ghiWm2, dniWm2: (ghiWm2 - dhiWm2) / cosZenith, dhiWm2 };
}

interface Table {
	x: number[];
	cosZenith: number[];
	values: number[][];
}

// A table's value: interpolated along each row, then between the rows for
// the sun's height, holding the end values.
function lookUp(table: Table, x: number, cosZenith: number): number {
	const rows = table.values.map((row) => interpolate(table.x, row, x));
	const position = interpolate(
		table.cosZenith,
		table.cosZenith.map((_, i) => i),
		cosZenith,
	);
	const low = Math.floor(position);
	const high = Math.min(low + 1, rows.length - 1);
	return rows[low] + (position - low) * (rows[high] - rows[low]);
}

function interpolate(xs: number[], ys: number[], x: number): number {
	if (x <= xs[0]) return ys[0];
	for (let i = 1; i < xs.length; i++) {
		if (x <= xs[i]) return ys[i - 1] + ((ys[i] - ys[i - 1]) * (x - xs[i - 1])) / (xs[i] - xs[i - 1]);
	}
	return ys[ys.length - 1];
}
