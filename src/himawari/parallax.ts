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
// well, and 4 km worse. Imported by full names so the backtest scripts can
// run this under Node.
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
	const ground = [EARTH_KM * Math.cos(phi) * Math.cos(lambda), EARTH_KM * Math.cos(phi) * Math.sin(lambda), EARTH_KM * Math.sin(phi)];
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
): [number, number] {
	if (heightKm === 0) return [0, 0];
	const away = heightKm * Math.tan(view.zenithDeg * RADIANS);
	let east = -away * view.towards[0];
	let north = -away * view.towards[1];
	const sun = sunAt(time, lat, long);
	if (sun.elevationDeg > 0) {
		const toSun = heightKm * Math.min(Math.tan((90 - sun.elevationDeg) * RADIANS), MAX_TAN_ZENITH);
		east += toSun * Math.sin(sun.azimuthDeg * RADIANS);
		north += toSun * Math.cos(sun.azimuthDeg * RADIANS);
	}
	const here = lineColumn(projection, lat, long);
	const there = lineColumn(projection, lat + north / KM_PER_DEGREE, long + east / (KM_PER_DEGREE * Math.cos(lat * RADIANS)));
	return [Math.round(there.line - here.line), Math.round(there.column - here.column)];
}
