// Where to read a pixel so it sees the cloud shading it. Himawari sees New
// Zealand 53–58° from overhead, from the north-west, so a cloud shows up
// further from the satellite than the ground beneath it (2 km up, about 3 km
// to the south-east), and the cloud shading a place is towards the sun from
// it, further the lower the sun. Each pixel's box is read where a cloud
// CLOUD_HEIGHT_KM up shading the pixel would be seen.
//
// Against 13 dispatched solar farms' output from 6 November to 4 December
// 2026 (scripts/backtest-himawari.ts), this took the miss every 10 minutes
// from 17.5% to 16.6%, and each day's from 5.8% to 5.2%, better at all 13;
// from 18 June to 15 July 2026, the 10-minute miss went from 24.0% to 23.2%.
// Estimates made this way fitted the load of 19 rooftop-heavy GXPs better at
// 17 in summer and 14 in winter. Taking clouds as 1 or 2 km up did about as
// well, and 4 km worse.
//
// Better still is each scan's own cloud height, from how cold band 13 (10.4
// µm infrared) sees the cloud's top (cloudTopKm). Against PVOutput roofs and
// 11 farms over December–February and June–August 2026, with each pixel's
// background from its boxes as read, it took the misses every 10 minutes, half
// hour, hour and day from 23.65/20.92/19.18/9.92% to 23.29/20.59/18.87/9.75%
// at 38 roofs, from 18.41/16.41/15.01/7.16% to 18.11/16.12/14.74/7.09% over
// 9 areas of roofs pooled, and from 19.92/17.49/15.90/10.28% to
// 19.67/17.28/15.73/10.30% at the farms. April and November, held out, went
// the same way: roofs 22.11/19.31/17.58/7.53% to 21.83/19.00/17.31/7.35%,
// pooled 16.59/14.80/13.73/5.90% to 16.42/14.62/13.54/5.80%, farms
// 18.26/15.57/13.56/6.77% to 17.95/15.27/13.32/6.74%. The gain is all in
// cloud topped 4 km up or more, which 1.5 km puts in the wrong place. Band
// 13's temperature as a correction to the sunlight under the cloud instead
// gained nothing. Imported by full names so the backtest scripts can run
// this under Node.
import { lineColumn, type Projection } from "./hsd.ts";
import { sunAt } from "../production/solar.ts";

export const CLOUD_HEIGHT_KM = 1.5;

const RADIANS = Math.PI / 180;
const EARTH_KM = 6371;
const SATELLITE_KM = 42164;
const KM_PER_DEGREE = 111.2;
// With the sun lower than this (about 18° up), the shadow's taken as this
// far away, rather than ever further.
const MAX_TAN_ZENITH = 3;

export interface View {
	// How far from overhead the satellite sees the point.
	zenithDeg: number;
	// The way along the ground towards it, as an (east, north) unit vector.
	towards: [number, number];
}

// How a point is seen from the satellite, over `subLongitude`.
export function viewGeometry(lat: number, long: number, subLongitude: number): View {
	const [phi, lambda, under] = [lat * RADIANS, long * RADIANS, subLongitude * RADIANS];
	const ground = [
		EARTH_KM * Math.cos(phi) * Math.cos(lambda),
		EARTH_KM * Math.cos(phi) * Math.sin(lambda),
		EARTH_KM * Math.sin(phi),
	];
	const sight = [SATELLITE_KM * Math.cos(under) - ground[0], SATELLITE_KM * Math.sin(under) - ground[1], -ground[2]];
	const along = (axis: number[]) => sight[0] * axis[0] + sight[1] * axis[1] + sight[2] * axis[2];
	const east = along([-Math.sin(lambda), Math.cos(lambda), 0]);
	const north = along([-Math.sin(phi) * Math.cos(lambda), -Math.sin(phi) * Math.sin(lambda), Math.cos(phi)]);
	const up = along([Math.cos(phi) * Math.cos(lambda), Math.cos(phi) * Math.sin(lambda), Math.sin(phi)]);
	const flat = Math.hypot(east, north);
	return { zenithDeg: Math.acos(up / Math.hypot(east, north, up)) / RADIANS, towards: [east / flat, north / flat] };
}

// How many lines and columns to move a point's box at an instant (epoch ms)
// so it sees the cloud shading the point, if the cloud is `heightKm` up.
export function cloudShift(
	projection: Projection,
	lat: number,
	long: number,
	time: number,
	heightKm = CLOUD_HEIGHT_KM,
	view = viewGeometry(lat, long, projection.subLongitude),
	maxTanZenith = MAX_TAN_ZENITH,
): [number, number] {
	if (heightKm === 0) return [0, 0];
	const away = heightKm * Math.tan(view.zenithDeg * RADIANS);
	let east = -away * view.towards[0];
	let north = -away * view.towards[1];
	const sun = sunAt(time, lat, long);
	if (sun.elevationDeg > 0) {
		const toSun = heightKm * Math.min(Math.tan((90 - sun.elevationDeg) * RADIANS), maxTanZenith);
		east += toSun * Math.sin(sun.azimuthDeg * RADIANS);
		north += toSun * Math.cos(sun.azimuthDeg * RADIANS);
	}
	const here = lineColumn(projection, lat, long);
	const there = lineColumn(
		projection,
		lat + north / KM_PER_DEGREE,
		long + east / (KM_PER_DEGREE * Math.cos(lat * RADIANS)),
	);
	return [Math.round(there.line - here.line), Math.round(there.column - here.column)];
}

// How fast the air cools with height.
export const LAPSE_K_PER_KM = 6.5;
export const MAX_CLOUD_TOP_KM = 6;
// New Zealand's daytime air temperature near the ground, by month from
// January, °C: the forecast's at 64 roofs and farms through 2026, with the
// sun at least 5° up.
const AIR_C = [19.0, 19.3, 18.1, 16.2, 14.2, 12.9, 10.9, 11.9, 13.0, 15.1, 18.2, 18.5];

// How far up, in km, the top of a cloud is, from its temperature in band 13
// (10.4 µm infrared, K) at an instant (epoch ms): how much colder it is than
// the air near the ground, from 0 up to MAX_CLOUD_TOP_KM.
export function cloudTopKm(brightnessK: number, time: number): number {
	const air = AIR_C[new Date(time).getUTCMonth()] + 273.15;
	return Math.min(Math.max((air - brightnessK) / LAPSE_K_PER_KM, 0), MAX_CLOUD_TOP_KM);
}

// Himawari-9 sits over the equator at 140.7° E.
export const SUB_LONGITUDE_DEG = 140.7;

// The angle, in degrees, between the way sunlight travels to a point and the
// way from it to the satellite: near 0 when the satellite sees a cloud there
// lit from behind (the sun low in the east, Himawari in the west-north-west:
// New Zealand's mornings), 180 when the sun's behind the satellite. Clouds
// scatter light mostly onwards, so they look brightest at small angles.
export function scatteringAngle(view: View, time: number, lat: number, long: number): number {
	const sun = sunAt(time, lat, long);
	const [elevation, azimuth, viewZenith] = [
		sun.elevationDeg * RADIANS,
		sun.azimuthDeg * RADIANS,
		view.zenithDeg * RADIANS,
	];
	const toSun = [Math.cos(elevation) * Math.sin(azimuth), Math.cos(elevation) * Math.cos(azimuth), Math.sin(elevation)];
	const toSatellite = [
		Math.sin(viewZenith) * view.towards[0],
		Math.sin(viewZenith) * view.towards[1],
		Math.cos(viewZenith),
	];
	const cosine = -(toSun[0] * toSatellite[0] + toSun[1] * toSatellite[1] + toSun[2] * toSatellite[2]);
	return Math.acos(Math.min(Math.max(cosine, -1), 1)) / RADIANS;
}
