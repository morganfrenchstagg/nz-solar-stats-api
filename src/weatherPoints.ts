// Where each GXP's weather is taken: the forecast where its customers live,
// not at its substation, which can be well out of town, and the satellite at
// the pixels they live in. Shared by the production job and the Himawari job,
// and imported with the JSON's type so the backtest scripts can run it under
// Node too.
import gxpLocations from "./gxpLocations.json" with { type: "json" };

export const POPULATION_SOURCE = gxpLocations.source;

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
	// Where Himawari's scans are read, each pixel weighted by its people,
	// most-populated first.
	pixels: Pixel[];
}

// Where to take a GXP's weather: where its customers are, from
// gxpLocations.json, or around its substation if it isn't in that yet.
export function gxpWeatherPoints(gxp: string, substation: { lat: number; long: number }): WeatherPoints {
	const locations: Record<string, GxpLocation> = gxpLocations.gxps;
	return weatherPoints(substation, locations[gxp]);
}

// The forecast at a GXP's population centre, and the satellite at the pixels
// its people are in, weighted by population. Without a population location,
// at and around its substation.
export function weatherPoints(
	substation: { lat: number; long: number },
	location: GxpLocation | undefined,
): WeatherPoints {
	if (!location) {
		const pixels = pixelsAround(substation.lat, substation.long).map((pixel) => ({ ...pixel, weight: 1 }));
		return { forecast: substation, pixels };
	}
	return {
		forecast: { lat: location.centre[0], long: location.centre[1] },
		pixels: location.pixels.map(([lat, long, weight]) => ({ lat, long, weight })),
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

export function pixelsAround(lat: number, long: number): { lat: number; long: number }[] {
	return PIXEL_OFFSETS.map(([dLat, dLong]) => ({ lat: lat + dLat, long: long + dLong }));
}

// A point as it's named wherever weather is kept against where it was taken:
// the Himawari job's pixels, and each cached day. Changing it would make
// every stored day look taken somewhere else.
export function pointKey({ lat, long }: { lat: number; long: number }): string {
	return `${lat.toFixed(4)},${long.toFixed(4)}`;
}

// Where a GXP's satellite readings were taken, as stored with them: each
// pixel and its weight. Like pointKey, it has to stay as it is.
export function pixelsKey(pixels: Pixel[]): string {
	return pixels.map((pixel) => `${pointKey(pixel)},${pixel.weight}`).join(";");
}
