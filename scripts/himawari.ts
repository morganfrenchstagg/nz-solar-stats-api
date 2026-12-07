// Helpers for the scan cache (scripts/himawari-scans.ts) and the backtest of
// the sunlight worked out from it (scripts/backtest-himawari.ts). Kept free
// of Node's modules so the tests can load them.
import type { Segment } from "../src/himawari/hsd.ts";
import type { Facing, Sun } from "../src/production/solar.ts";

const RADIANS = Math.PI / 180;

// The cache's list of the pixels it keeps.
export interface PixelIndex {
	// What finding the segment's pixels takes, without the segment.
	projection: Pick<
		Segment,
		"columns" | "lines" | "firstLine" | "subLongitude" | "columnFactor" | "lineFactor" | "columnOffset" | "lineOffset"
	>;
	// Kept pixels as row × columns + column within the segment, ascending.
	positions: number[];
	sites: { name: string; node: string; capacity: number; lat: number; long: number }[];
	// Other places kept like the farms, such as PVOutput rooftops (--sites).
	roofs?: { name: string; lat: number; long: number }[];
}

// A kept scan's calibration, line times and counts at the kept pixels.
export interface CachedScan {
	gain: number;
	constant: number;
	albedoFactor: number;
	validBits: number;
	observed: [number, number][];
	counts: Uint16Array;
}

// Where a scan (by when it starts, epoch ms) is kept, under the cache.
export function scanFile(scan: number): string {
	const iso = new Date(scan).toISOString();
	return `scans/${iso.slice(0, 10).replaceAll("-", "")}/${iso.slice(11, 16).replace(":", "")}.bin`;
}

// A kept scan: the length of a JSON header (calibration and line times), the
// header padded to an even length, then each kept pixel's count as a
// little-endian uint16.
export function encodeScan(segment: Segment, positions: number[]): Uint8Array {
	const { gain, constant, albedoFactor, validBits, observed } = segment;
	let header = new TextEncoder().encode(JSON.stringify({ gain, constant, albedoFactor, validBits, observed }));
	if (header.length % 2 === 1) header = Uint8Array.of(...header, 0x20);
	const bytes = new Uint8Array(4 + header.length + positions.length * 2);
	const view = new DataView(bytes.buffer);
	view.setUint32(0, header.length, true);
	bytes.set(header, 4);
	positions.forEach((position, i) => {
		view.setUint16(4 + header.length + i * 2, segment.view.getUint16(segment.headerLength + 2 * position, true), true);
	});
	return bytes;
}

export function decodeScan(bytes: Uint8Array): CachedScan {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const headerLength = view.getUint32(0, true);
	const header = JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + headerLength)));
	const counts = new Uint16Array((bytes.byteLength - 4 - headerLength) / 2);
	for (let i = 0; i < counts.length; i++) counts[i] = view.getUint16(4 + headerLength + 2 * i, true);
	return { ...header, counts };
}

// A kept pixel's albedo, or null if it's flagged (as hsd.ts's albedo()).
export function cachedAlbedo(scan: CachedScan, index: number): number | null {
	const count = scan.counts[index];
	if (count >= (1 << scan.validBits) - 2) return null;
	return (scan.gain * count + scan.constant) * scan.albedoFactor;
}

// A kept infrared scan (a 2 km band, kept at the 2 km pixels covering a
// band 2 cache's): its calibration (block 5), line times and counts.
export interface CachedIrScan {
	wavelength: number;
	validBits: number;
	gain: number;
	constant: number;
	c0: number;
	c1: number;
	c2: number;
	lightSpeed: number;
	planck: number;
	boltzmann: number;
	observed: [number, number][];
	counts: Uint16Array;
}

// As encodeScan, with an infrared band's calibration from its block 5.
export function encodeIrScan(segment: Segment, positions: number[]): Uint8Array {
	const { view } = segment;
	let block = 0;
	for (let i = 0, n = view.getUint16(3, true); i < n && view.getUint8(block) !== 5; i++)
		block += view.getUint16(block + 1, true);
	const float = (offset: number) => view.getFloat64(block + offset, true);
	const calibration = {
		wavelength: float(5),
		validBits: segment.validBits,
		gain: segment.gain,
		constant: segment.constant,
		c0: float(35),
		c1: float(43),
		c2: float(51),
		lightSpeed: float(83),
		planck: float(91),
		boltzmann: float(99),
		observed: segment.observed,
	};
	let header = new TextEncoder().encode(JSON.stringify(calibration));
	if (header.length % 2 === 1) header = Uint8Array.of(...header, 0x20);
	const bytes = new Uint8Array(4 + header.length + positions.length * 2);
	const out = new DataView(bytes.buffer);
	out.setUint32(0, header.length, true);
	bytes.set(header, 4);
	positions.forEach((position, i) => {
		out.setUint16(4 + header.length + i * 2, view.getUint16(segment.headerLength + 2 * position, true), true);
	});
	return bytes;
}

export function decodeIrScan(bytes: Uint8Array): CachedIrScan {
	return decodeScan(bytes) as unknown as CachedIrScan;
}

// A kept infrared pixel's brightness temperature, K, or NaN if it's flagged:
// count to radiance, the Planck function at the band's central wavelength,
// then JMA's correction for the band's width (the HSD user's guide).
export function brightnessTemperature(scan: CachedIrScan, index: number): number {
	const count = scan.counts[index];
	if (count >= (1 << scan.validBits) - 2) return Number.NaN;
	const radiance = scan.gain * count + scan.constant;
	if (!(radiance > 0)) return Number.NaN;
	const metres = scan.wavelength * 1e-6;
	const { planck: h, lightSpeed: c, boltzmann: k } = scan;
	const effective = (h * c) / (k * metres) / Math.log((2 * h * c * c) / (metres ** 5 * radiance * 1e6) + 1);
	return scan.c0 + scan.c1 * effective + scan.c2 * effective * effective;
}

// Ground cover ratio and furthest turn of a typical single-axis tracker.
const TRACKER_GROUND_COVER = 0.35;
const TRACKER_MAX_DEG = 60;

// Which way a north–south single-axis tracker's panels face, turning away
// from the sun when its rows would shade each other (backtracking).
export function trackerFacing(sun: Sun): Facing {
	if (sun.elevationDeg <= 0) return { tiltDeg: 0, azimuthDeg: 90 };
	const zenith = (90 - sun.elevationDeg) * RADIANS;
	// Positive turns the panels to face east.
	let turn = Math.atan2(Math.sin(zenith) * Math.sin(sun.azimuthDeg * RADIANS), Math.cos(zenith)) / RADIANS;
	const spacing = Math.cos(turn * RADIANS) / TRACKER_GROUND_COVER;
	if (spacing < 1) turn -= (Math.sign(turn) * Math.acos(spacing)) / RADIANS;
	turn = Math.max(-TRACKER_MAX_DEG, Math.min(TRACKER_MAX_DEG, turn));
	return { tiltDeg: Math.abs(turn), azimuthDeg: turn >= 0 ? 90 : 270 };
}
