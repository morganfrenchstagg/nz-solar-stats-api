// A small Himawari Standard Data segment for tests: Himawari-9's real 1 km
// projection, cut down to lines 9500–9649 and columns 7700–7899 of the full
// disk, around Christchurch, with every pixel the same count, or the count
// `count` gives for its row and column. Block 9 has the lines scanned from
// `scannedAt` (epoch ms) over a minute. With `infrared`, band 13's (10.4 µm)
// over the same ground on its 2 km grid: lines 4750–4824, columns 3850–3949.

export const SEGMENT_FIRST_LINE = 9500;
export const SEGMENT_LINES = 150;
export const SEGMENT_FIRST_COLUMN = 7700;
export const SEGMENT_COLUMNS = 200;
// Band 2's calibration on 5 December 2026.
export const GAIN = 0.37735152941176475;
export const CONSTANT = -7.547030588235295;
export const ALBEDO_FACTOR = 0.00155885228565158;

// Band 13's on 15 January 2026, and the physical constants JMA give with it.
export const B13 = {
	wavelength: 10.4074,
	gain: -0.0037525074318633814,
	constant: 15.197657722429469,
	c0: -0.118260812197365,
	c1: 1.00101143081895,
	c2: -1.80800453227613e-6,
	lightSpeed: 299792458,
	planck: 6.62606957e-34,
	boltzmann: 1.3806488e-23,
};

// The count that reads as an albedo.
export function countFor(albedo: number): number {
	return Math.round((albedo / ALBEDO_FACTOR - CONSTANT) / GAIN);
}

// The count band 13 reads at a brightness temperature (K): the band's
// correction undone, then Planck's law at its central wavelength.
export function countForKelvin(kelvin: number): number {
	const { c0, c1, c2, lightSpeed: c, planck: h, boltzmann: k } = B13;
	const effective = (-c1 + Math.sqrt(c1 ** 2 - 4 * c2 * (c0 - kelvin))) / (2 * c2);
	const metres = B13.wavelength * 1e-6;
	const radiance = (2 * h * c * c) / (metres ** 5 * (Math.exp((h * c) / (metres * k * effective)) - 1)) / 1e6;
	return Math.round((radiance - B13.constant) / B13.gain);
}

export function buildSegment(
	count: number | ((row: number, column: number) => number),
	scannedAt: number,
	{ infrared = false } = {},
): Uint8Array {
	// Band 13's pixels are twice the size: half as many lines and columns.
	const scale = infrared ? 2 : 1;
	const [columns, lines] = [SEGMENT_COLUMNS / scale, SEGMENT_LINES / scale];
	const firstLine = infrared ? 4750 : SEGMENT_FIRST_LINE;
	const firstColumn = infrared ? 3850 : SEGMENT_FIRST_COLUMN;
	const blocks: Uint8Array[] = [];
	const block = (number: number, length: number, fill: (view: DataView) => void) => {
		const bytes = new Uint8Array(length);
		const view = new DataView(bytes.buffer);
		view.setUint8(0, number);
		view.setUint16(1, length, true);
		fill(view);
		blocks.push(bytes);
	};
	block(1, 282, (view) => {
		view.setUint16(3, 11, true);
		view.setUint8(5, 0);
	});
	block(2, 50, (view) => {
		view.setUint16(3, 16, true);
		view.setUint16(5, columns, true);
		view.setUint16(7, lines, true);
	});
	block(3, 127, (view) => {
		view.setFloat64(3, 140.7, true);
		view.setUint32(11, infrared ? 20466275 : 40932549, true);
		view.setUint32(15, infrared ? 20466275 : 40932549, true);
		const offset = infrared ? 2750.5 : 5500.5;
		view.setFloat32(19, offset - (firstColumn - 1), true);
		view.setFloat32(23, offset, true);
	});
	block(4, 139, () => {});
	block(5, 147, (view) => {
		const set = (offset: number, value: number) => view.setFloat64(offset, value, true);
		if (infrared) {
			view.setUint16(3, 13, true);
			view.setUint16(13, 12, true);
			const { wavelength, gain, constant, c0, c1, c2, lightSpeed, planck, boltzmann } = B13;
			for (const [offset, value] of [
				[5, wavelength],
				[19, gain],
				[27, constant],
				[35, c0],
				[43, c1],
				[51, c2],
				[83, lightSpeed],
				[91, planck],
				[99, boltzmann],
			]) {
				set(offset, value);
			}
		} else {
			view.setUint16(3, 2, true);
			set(5, 0.51);
			view.setUint16(13, 11, true);
			set(19, GAIN);
			set(27, CONSTANT);
			set(35, ALBEDO_FACTOR);
		}
	});
	block(6, 259, () => {});
	block(7, 47, (view) => {
		view.setUint8(3, 10);
		view.setUint8(4, 9);
		view.setUint16(5, firstLine, true);
	});
	block(8, 54, () => {});
	const mjd = (time: number) => time / 86400000 + 40587;
	block(9, 25, (view) => {
		view.setUint16(3, 2, true);
		view.setUint16(5, firstLine, true);
		view.setFloat64(7, mjd(scannedAt), true);
		view.setUint16(15, firstLine + lines, true);
		view.setFloat64(17, mjd(scannedAt + 60000), true);
	});
	block(10, 40, () => {});
	block(11, 256, () => {});
	const header = blocks.reduce((total, b) => total + b.length, 0);
	const bytes = new Uint8Array(header + columns * lines * 2);
	let offset = 0;
	for (const b of blocks) {
		bytes.set(b, offset);
		offset += b.length;
	}
	const view = new DataView(bytes.buffer);
	for (let i = 0; i < columns * lines; i++) {
		view.setUint16(
			header + 2 * i,
			typeof count === "number" ? count : count(Math.floor(i / columns), i % columns),
			true,
		);
	}
	return bytes;
}

// Where the cloud starts in SOUTH_CLOUD_SEGMENT_BZ2: the row after the last
// that Islington's pixels' boxes take in, read straight down.
export const SOUTH_CLOUD_FROM_ROW = 75;
