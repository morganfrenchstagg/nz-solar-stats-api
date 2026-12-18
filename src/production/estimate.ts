import { type Facing, planeOfArrayWm2, type Sky, type Sun, sunAt } from "./solar.ts";
import type { DayWeather } from "./weather";

// Each GXP's distributed solar is modelled in two parts. Rooftops are a mix
// of arrays facing the ways roofs do; farm-sized steps in its capacity (solar
// farms too small to be dispatched, like Rānui at Blenheim) are one array laid
// out for the sun. The rooftop constants are fitted to 53 NZ rooftop systems
// on PVOutput, August to October 2026. Solar is imported by its full name so
// the backtest scripts can run this under Node too.

export interface PanelArray {
	// Panels are typically sized above the registry capacity, which is the
	// lesser of a system's panels and inverter.
	dcToAc: number;
	// Soiling, wiring, mismatch, shading, ageing and the inverter, in full sun.
	efficiency: number;
	// How fast efficiency falls in dim light (see arrayOutputMw).
	lowLightLoss: number;
	// The share of the direct sun reaching the panels by the sun's height,
	// held at the ends; all of it if not given.
	lowSunBeam?: { elevationDeg: number[]; share: number[] };
}

// Efficiency is fitted with this tilt maths, which puts about 2.5% more light
// on a panel than Open-Meteo's own tilted irradiance.
export const ROOFTOP: PanelArray = { dcToAc: 1.15, efficiency: 0.85, lowLightLoss: 0.08 };

// How PVOutput's NZ rooftop capacity faces: 61% north, 19% north-east or
// north-west and 20% east or west, at a median tilt of 22°.
export const ROOF_FACINGS: (Facing & { share: number })[] = [
	{ azimuthDeg: 0, tiltDeg: 20, share: 0.61 },
	{ azimuthDeg: 45, tiltDeg: 20, share: 0.095 },
	{ azimuthDeg: 315, tiltDeg: 20, share: 0.095 },
	{ azimuthDeg: 90, tiltDeg: 20, share: 0.1 },
	{ azimuthDeg: 270, tiltDeg: 20, share: 0.1 },
];

// A fixed farm facing north, with more panel per inverter than a house and
// central inverters that don't lose out in dim light. Rānui's 15-minute output
// fits this far better than the rooftop mix (r 0.987 against 0.971, 22–25
// October 2026), and fits no better at tilts from 20° to 30°.
//
// With the sun low, a farm's rows shade each other and more of the light
// glances off the glass, so less of the direct sun gets into its panels:
// none below about 5° up, 70% at 7.5°, about 90% from 15° to 30° and all of
// it from 35°. Fitted to five fixed dispatched farms' clear skies over the
// year to 4 December 2026, on the satellite's readings as now worked out
// (scripts/backtest-himawari.ts): their clear-sky output over the model at
// 5–15° of sun went from 0.86–0.93 to 0.96–1.02, and with each farm left
// out of the fit in turn, the miss every 10 minutes went from 19.7% to 19.4%
// and each day's from 9.3% to 8.9%. Rooftops don't need it: on clear
// mornings and evenings they make what the model has.
export const FARM: PanelArray & Facing = {
	dcToAc: 1.3,
	efficiency: 0.88,
	lowLightLoss: 0,
	lowSunBeam: { elevationDeg: [2.5, 7.5, 12.5, 17.5, 22.5, 27.5, 35], share: [0, 0.7, 0.83, 0.89, 0.9, 0.91, 1] },
	azimuthDeg: 0,
	tiltDeg: 25,
};

// Panels lose about 0.4% of their output per °C above 25 °C, and in sun run
// hotter than the air by about 0.03 °C per W/m² (NOCT 45 °C).
const TEMPERATURE_COEFFICIENT = -0.004;
const CELL_HEATING_C_PER_WM2 = 0.03;

// A GXP's distributed capacity, and how much of it is farm-sized steps.
export interface SolarCapacity {
	rooftopMw: number;
	farmMw: number;
}

export interface GxpCapacity {
	gxp: string;
	name: string;
	distributedMw: number;
	farmMw: number; // part of distributedMw
	island?: string; // "north" or "south"; only for ROOFTOP_GENERATING_SHARE, not served
}

// How much of a GXP's registered rooftop capacity makes power, by island.
// North Island GXPs' load falls 1.2–1.4× less per modelled MW than South
// Island GXPs' in every season, and their solar exports into the grid (EMI's
// reconciled injection, all retailers, less each day's overnight base) are
// 1.35–1.55× lower per modelled MWh in every month from January to October
// 2026, summer included, with commercial and battery shares allowed for. The
// model per real kW fits PVOutput's roofs on both islands (1.01 North, 1.05
// South), so it's the registered capacity: a North Island MW makes about 85%
// of what a South Island one does. Farm-sized steps are modelled as farms
// and aren't scaled.
export const ROOFTOP_GENERATING_SHARE: Record<string, number> = { north: 0.85 };

// A farm-sized step whose own output is metered, like Rānui at Blenheim. Its
// readings are used in place of the farm array wherever there are any; the
// array, held to what the farm can export, fills the gaps and the forecast.
export interface MeteredFarm {
	gxp: string;
	capacityMw: number; // its step in the registry, part of the GXP's farmMw
	exportLimitMw: number;
	readings: Reading[]; // in time order
}

export interface Reading {
	time: number; // Unix ms
	mw: number;
}

// Each 10-minute step's metered output is the average of the readings within
// five minutes of it, the 10 minutes the step stands for.
const METERED_WINDOW_MS = 5 * 60 * 1000;

export interface GxpProduction extends GxpCapacity {
	// Output and weather at the moment asked about, or null for a whole past day.
	productionMw: number | null;
	irradianceWm2: number | null; // on the average rooftop panel
	temperatureC: number | null;
	profileMw: number[];
}

// One array's output for the irradiance on its panels. Dim light is
// converted less efficiently, and the satellite reads overcast a little
// bright: with the rooftop's loss of 0.08, efficiency falls by 6% at
// 500 W/m², 13% at 200 and 18% at 100. Without it, cloudy days came out 8%
// high against sunny ones.
export function arrayOutputMw(
	capacityMw: number,
	irradianceWm2: number,
	airTemperatureC: number,
	array: PanelArray,
): number {
	if (!(irradianceWm2 > 0)) return 0;
	const cellTemperatureC = airTemperatureC + irradianceWm2 * CELL_HEATING_C_PER_WM2;
	const dcMw =
		capacityMw *
		array.dcToAc *
		(irradianceWm2 / 1000) *
		array.efficiency *
		(1 + array.lowLightLoss * Math.log(irradianceWm2 / 1000)) *
		(1 + TEMPERATURE_COEFFICIENT * (cellTemperatureC - 25));
	// Inverters can't put out more than their rating.
	return Math.min(Math.max(dcMw, 0), capacityMw);
}

export function estimateOutputMw(capacity: SolarCapacity, sky: Sky, sun: Sun, airTemperatureC: number): number {
	let mw = 0;
	if (capacity.rooftopMw > 0) {
		// Each way roofs face has its own share of the inverters.
		for (const facing of ROOF_FACINGS) {
			const irradiance = planeOfArrayWm2(sky, sun, facing);
			mw += arrayOutputMw(capacity.rooftopMw * facing.share, irradiance, airTemperatureC, ROOFTOP);
		}
	}
	if (capacity.farmMw > 0) {
		mw += arrayOutputMw(capacity.farmMw, farmIrradianceWm2(sky, sun), airTemperatureC, FARM);
	}
	return mw;
}

// The share of the direct sun reaching an array's panels with the sun where
// it is.
export function beamShare(array: PanelArray, sun: Sun): number {
	const table = array.lowSunBeam;
	if (!table) return 1;
	const { elevationDeg: at, share } = table;
	const elevation = sun.elevationDeg;
	if (elevation <= at[0]) return share[0];
	for (let i = 1; i < at.length; i++) {
		if (elevation <= at[i])
			return share[i - 1] + ((share[i] - share[i - 1]) * (elevation - at[i - 1])) / (at[i] - at[i - 1]);
	}
	return share[share.length - 1];
}

// Irradiance on the farm array's panels.
export function farmIrradianceWm2(sky: Sky, sun: Sun): number {
	return planeOfArrayWm2(sky, sun, FARM, { beamShare: beamShare(FARM, sun) });
}

// Irradiance on the average rooftop panel.
export function rooftopIrradianceWm2(sky: Sky, sun: Sun): number {
	return ROOF_FACINGS.reduce((total, facing) => total + facing.share * planeOfArrayWm2(sky, sun, facing), 0);
}

// Each GXP's output at every point in the day's weather, and at `at` if given.
export function estimateProduction(
	gxps: GxpCapacity[],
	weather: DayWeather,
	at: Date | null,
	meteredFarms: MeteredFarm[] = [],
): GxpProduction[] {
	return gxps.map(({ island, ...gxp }) => {
		const location = weather.locations[gxp.gxp];
		const farm = meteredFarms.find((metered) => metered.gxp === gxp.gxp);
		const meteredMw = farm ? Math.min(farm.capacityMw, gxp.farmMw) : 0;
		const generating = (island && ROOFTOP_GENERATING_SHARE[island]) || 1;
		const capacity = { rooftopMw: (gxp.distributedMw - gxp.farmMw) * generating, farmMw: gxp.farmMw - meteredMw };
		// The metered farm's readings from `from` to `to`, or its array's output.
		const outputMw = (sky: Sky, sun: Sun, temperatureC: number, from: number, to: number) => {
			let mw = estimateOutputMw(capacity, sky, sun, temperatureC);
			if (farm && meteredMw > 0) {
				const modelledMw = () =>
					Math.min(arrayOutputMw(meteredMw, farmIrradianceWm2(sky, sun), temperatureC, FARM), farm.exportLimitMw);
				mw += meteredAverageMw(farm.readings, from, to) ?? modelledMw();
			}
			return mw;
		};
		const profileMw = weather.times.map((time, i) => {
			const sky = { ghiWm2: location.ghiWm2[i], dniWm2: location.dniWm2[i], dhiWm2: location.dhiWm2[i] };
			const sun = sunAt(time, location.lat, location.long);
			return round(outputMw(sky, sun, location.temperatureC[i], time - METERED_WINDOW_MS, time + METERED_WINDOW_MS));
		});
		if (!at) {
			return { ...gxp, productionMw: null, irradianceWm2: null, temperatureC: null, profileMw };
		}

		const valueNow = (values: number[]) => valueAt(weather.times, values, at.getTime());
		const sky = {
			ghiWm2: valueNow(location.ghiWm2),
			dniWm2: valueNow(location.dniWm2),
			dhiWm2: valueNow(location.dhiWm2),
		};
		const sun = sunAt(at.getTime(), location.lat, location.long);
		const temperatureNow = valueNow(location.temperatureC);
		return {
			...gxp,
			// The readings in the five minutes to now.
			productionMw: round(outputMw(sky, sun, temperatureNow, at.getTime() - METERED_WINDOW_MS, at.getTime() + 1)),
			irradianceWm2: round(rooftopIrradianceWm2(sky, sun), 1),
			temperatureC: round(temperatureNow, 1),
			profileMw,
		};
	});
}

// The average of the readings from `from` up to `to`, or null if there are
// none. A farm draws a little at night, which isn't solar output.
export function meteredAverageMw(readings: Reading[], from: number, to: number): number | null {
	let total = 0;
	let count = 0;
	for (const reading of readings) {
		if (reading.time >= to) break;
		if (reading.time < from) continue;
		total += reading.mw;
		count++;
	}
	return count === 0 ? null : Math.max(total / count, 0);
}

// Linearly interpolates a forecast between the instants either side of `at`.
function valueAt(times: number[], values: number[], at: number): number {
	if (at <= times[0]) return values[0];
	for (let index = 1; index < times.length; index++) {
		if (at <= times[index]) {
			const share = (at - times[index - 1]) / (times[index] - times[index - 1]);
			return values[index - 1] + share * (values[index] - values[index - 1]);
		}
	}
	return values[values.length - 1];
}

export function round(value: number, digits = 3): number {
	const scale = 10 ** digits;
	return Math.round(value * scale) / scale;
}
