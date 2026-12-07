// Reads a segment of a Himawari Standard Data (HSD) file, the format JMA
// distributes Himawari-9's scans in (as NOAA mirrors them): numbered header
// blocks, then each pixel's count as a little-endian uint16, line by line.
// See JMA's "Himawari Standard Data User's Guide".

export interface Segment {
	view: DataView;
	headerLength: number;
	columns: number;
	lines: number;
	// The segment's first line in the full disk, from 1.
	firstLine: number;
	// The geostationary projection (CGMS): longitude under the satellite, and
	// the scaling and offsets between scan angles and lines and columns.
	subLongitude: number;
	columnFactor: number;
	lineFactor: number;
	columnOffset: number;
	lineOffset: number;
	band: number;
	validBits: number;
	// Count → radiance (gain × count + constant) → albedo (× albedoFactor),
	// in the visible and near-infrared bands (1–6).
	gain: number;
	constant: number;
	albedoFactor: number;
	// Radiance → brightness temperature, in the infrared bands (7–16).
	infrared?: Infrared;
	// When lines were scanned: [line, epoch ms], in line order.
	observed: [number, number][];
}

// The Planck function's inverse at the band's central wavelength (µm), with
// the constants JMA give, and their correction from that to the band's
// brightness temperature (c0 + c1 T + c2 T²).
export interface Infrared {
	wavelength: number;
	c0: number;
	c1: number;
	c2: number;
	lightSpeed: number;
	planck: number;
	boltzmann: number;
}

// What finding a latitude and longitude in the full disk takes.
export type Projection = Pick<Segment, "subLongitude" | "columnFactor" | "lineFactor" | "columnOffset" | "lineOffset">;

const MJD_UNIX_EPOCH = 40587;
const DAY_MS = 86400 * 1000;

export function parseSegment(bytes: Uint8Array): Segment {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (view.getUint8(0) !== 1 || view.getUint8(5) !== 0) throw new Error("Not a little-endian HSD file");
	const blockCount = view.getUint16(3, true);
	const blocks = new Map<number, number>();
	let position = 0;
	for (let i = 0; i < blockCount; i++) {
		blocks.set(view.getUint8(position), position);
		position += view.getUint16(position + 1, true);
	}
	const at = (block: number) => {
		const offset = blocks.get(block);
		if (offset === undefined) throw new Error(`HSD file has no header block ${block}`);
		return offset;
	};
	const b2 = at(2);
	const b3 = at(3);
	const b5 = at(5);
	const b9 = at(9);
	const observed: [number, number][] = [];
	for (let i = 0, n = view.getUint16(b9 + 3, true); i < n; i++) {
		const entry = b9 + 5 + i * 10;
		observed.push([
			view.getUint16(entry, true),
			Math.round((view.getFloat64(entry + 2, true) - MJD_UNIX_EPOCH) * DAY_MS),
		]);
	}
	const segment: Segment = {
		view,
		headerLength: position,
		columns: view.getUint16(b2 + 5, true),
		lines: view.getUint16(b2 + 7, true),
		firstLine: view.getUint16(at(7) + 5, true),
		subLongitude: view.getFloat64(b3 + 3, true),
		columnFactor: view.getUint32(b3 + 11, true),
		lineFactor: view.getUint32(b3 + 15, true),
		columnOffset: view.getFloat32(b3 + 19, true),
		lineOffset: view.getFloat32(b3 + 23, true),
		band: view.getUint16(b5 + 3, true),
		validBits: view.getUint16(b5 + 13, true),
		gain: view.getFloat64(b5 + 19, true),
		constant: view.getFloat64(b5 + 27, true),
		albedoFactor: view.getFloat64(b5 + 35, true),
		observed,
	};
	if (segment.band >= 7) {
		const float = (offset: number) => view.getFloat64(b5 + offset, true);
		segment.infrared = {
			wavelength: float(5),
			c0: float(35),
			c1: float(43),
			c2: float(51),
			lightSpeed: float(83),
			planck: float(91),
			boltzmann: float(99),
		};
	}
	if (bytes.length < segment.headerLength + segment.columns * segment.lines * 2)
		throw new Error("HSD file is cut short");
	return segment;
}

// A pixel's albedo (reflectance, with the sun overhead), or null if it's
// flagged as an error or outside the scan. Row and column count from 0.
export function albedo(segment: Segment, row: number, column: number): number | null {
	const count = segment.view.getUint16(segment.headerLength + 2 * (row * segment.columns + column), true);
	if (count >= (1 << segment.validBits) - 2) return null;
	return (segment.gain * count + segment.constant) * segment.albedoFactor;
}

// A pixel's brightness temperature, K, in an infrared band, or null if it's
// flagged as an error or outside the scan.
export function brightnessTemperature(segment: Segment, row: number, column: number): number | null {
	const { infrared } = segment;
	if (!infrared) throw new Error(`Band ${segment.band} isn't infrared`);
	const count = segment.view.getUint16(segment.headerLength + 2 * (row * segment.columns + column), true);
	if (count >= (1 << segment.validBits) - 2) return null;
	const radiance = segment.gain * count + segment.constant;
	return radiance > 0 ? temperatureOf(infrared, radiance) : null;
}

// The brightness temperature, K, of a radiance (W m⁻² sr⁻¹ µm⁻¹).
export function temperatureOf(infrared: Infrared, radiance: number): number {
	const { lightSpeed: c, planck: h, boltzmann: k } = infrared;
	const metres = infrared.wavelength * 1e-6;
	const effective = (h * c) / (k * metres) / Math.log((2 * h * c * c) / (metres ** 5 * radiance * 1e6) + 1);
	return infrared.c0 + infrared.c1 * effective + infrared.c2 * effective * effective;
}

// When a full-disk line was scanned, epoch ms.
export function observedAt(segment: Segment, line: number): number {
	const { observed } = segment;
	if (line <= observed[0][0]) return observed[0][1];
	for (let i = 1; i < observed.length; i++) {
		const [line1, time1] = observed[i];
		if (line <= line1) {
			const [line0, time0] = observed[i - 1];
			return time0 + ((time1 - time0) * (line - line0)) / (line1 - line0);
		}
	}
	return observed[observed.length - 1][1];
}

// The Earth as the CGMS projection has it, km, and the satellite's distance
// from its centre.
const EQUATOR_KM = 6378.137;
const POLE_KM = 6356.7523;
const SATELLITE_KM = 42164;
const RADIANS = Math.PI / 180;

// Where a latitude and longitude fall in the full disk: fractional line and
// column, from 1.
export function lineColumn(segment: Projection, lat: number, long: number): { line: number; column: number } {
	const a2 = EQUATOR_KM * EQUATOR_KM;
	const b2 = POLE_KM * POLE_KM;
	const geocentric = Math.atan((b2 / a2) * Math.tan(lat * RADIANS));
	const radius = POLE_KM / Math.sqrt(1 - ((a2 - b2) / a2) * Math.cos(geocentric) ** 2);
	const dLong = (long - segment.subLongitude) * RADIANS;
	const r1 = SATELLITE_KM - radius * Math.cos(geocentric) * Math.cos(dLong);
	const r2 = -radius * Math.cos(geocentric) * Math.sin(dLong);
	const r3 = radius * Math.sin(geocentric);
	const rn = Math.sqrt(r1 * r1 + r2 * r2 + r3 * r3);
	const x = Math.atan(-r2 / r1) / RADIANS;
	const y = Math.asin(-r3 / rn) / RADIANS;
	return {
		line: segment.lineOffset + (y * segment.lineFactor) / 2 ** 16,
		column: segment.columnOffset + (x * segment.columnFactor) / 2 ** 16,
	};
}

// The latitude and longitude a full-disk line and column look at, or null
// off the Earth's edge.
export function latLong(segment: Segment, line: number, column: number): { lat: number; long: number } | null {
	const x = (((column - segment.columnOffset) * 2 ** 16) / segment.columnFactor) * RADIANS;
	const y = (((line - segment.lineOffset) * 2 ** 16) / segment.lineFactor) * RADIANS;
	const cosX = Math.cos(x);
	const cosY = Math.cos(y);
	const sinY = Math.sin(y);
	const k = cosY * cosY + 1.006739501 * sinY * sinY;
	const sd2 = (SATELLITE_KM * cosX * cosY) ** 2 - k * 1737122264;
	if (sd2 <= 0) return null;
	const sn = (SATELLITE_KM * cosX * cosY - Math.sqrt(sd2)) / k;
	const s1 = SATELLITE_KM - sn * cosX * cosY;
	const s2 = sn * Math.sin(x) * cosY;
	const s3 = -sn * sinY;
	return {
		lat: Math.atan((1.006739501 * s3) / Math.sqrt(s1 * s1 + s2 * s2)) / RADIANS,
		long: Math.atan(s2 / s1) / RADIANS + segment.subLongitude,
	};
}

// The segment's pixels (as row × columns + column) whose centres fall in a
// box `half` degrees either side of a point, or none if it's off the segment.
export function pixelsInBox(segment: Segment, lat: number, long: number, half: number): number[] {
	const corners = [
		[lat - half, long - half],
		[lat - half, long + half],
		[lat + half, long - half],
		[lat + half, long + half],
	].map(([cornerLat, cornerLong]) => lineColumn(segment, cornerLat, cornerLong));
	const fromRow = Math.max(0, Math.floor(Math.min(...corners.map((c) => c.line))) - segment.firstLine - 1);
	const toRow = Math.min(segment.lines - 1, Math.ceil(Math.max(...corners.map((c) => c.line))) - segment.firstLine + 1);
	const fromColumn = Math.max(0, Math.floor(Math.min(...corners.map((c) => c.column))) - 2);
	const toColumn = Math.min(segment.columns - 1, Math.ceil(Math.max(...corners.map((c) => c.column))));
	const pixels: number[] = [];
	for (let row = fromRow; row <= toRow; row++) {
		for (let column = fromColumn; column <= toColumn; column++) {
			const point = latLong(segment, segment.firstLine + row, column + 1);
			if (point && Math.abs(point.lat - lat) < half && Math.abs(point.long - long) < half) {
				pixels.push(row * segment.columns + column);
			}
		}
	}
	return pixels;
}
