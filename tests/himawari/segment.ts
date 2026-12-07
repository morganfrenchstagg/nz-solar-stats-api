// A small Himawari Standard Data segment for tests: Himawari-9's real 1 km
// projection, cut down to lines 9500–9649 and columns 7700–7899 of the full
// disk, around Christchurch, with every pixel the same count, or the count
// `count` gives for its row and column. Block 9 has the lines scanned from
// `scannedAt` (epoch ms) over a minute.

export const SEGMENT_FIRST_LINE = 9500;
export const SEGMENT_LINES = 150;
export const SEGMENT_FIRST_COLUMN = 7700;
export const SEGMENT_COLUMNS = 200;
// Band 2's calibration on 5 December 2026.
export const GAIN = 0.37735152941176475;
export const CONSTANT = -7.547030588235295;
export const ALBEDO_FACTOR = 0.00155885228565158;

// The count that reads as an albedo.
export function countFor(albedo: number): number {
	return Math.round((albedo / ALBEDO_FACTOR - CONSTANT) / GAIN);
}

export function buildSegment(count: number | ((row: number, column: number) => number), scannedAt: number): Uint8Array {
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
		view.setUint16(5, SEGMENT_COLUMNS, true);
		view.setUint16(7, SEGMENT_LINES, true);
	});
	block(3, 127, (view) => {
		view.setFloat64(3, 140.7, true);
		view.setUint32(11, 40932549, true);
		view.setUint32(15, 40932549, true);
		view.setFloat32(19, 5500.5 - (SEGMENT_FIRST_COLUMN - 1), true);
		view.setFloat32(23, 5500.5, true);
	});
	block(4, 139, () => {});
	block(5, 147, (view) => {
		view.setUint16(3, 2, true);
		view.setFloat64(5, 0.51, true);
		view.setUint16(13, 11, true);
		view.setFloat64(19, GAIN, true);
		view.setFloat64(27, CONSTANT, true);
		view.setFloat64(35, ALBEDO_FACTOR, true);
	});
	block(6, 259, () => {});
	block(7, 47, (view) => {
		view.setUint8(3, 10);
		view.setUint8(4, 9);
		view.setUint16(5, SEGMENT_FIRST_LINE, true);
	});
	block(8, 54, () => {});
	const mjd = (time: number) => time / 86400000 + 40587;
	block(9, 25, (view) => {
		view.setUint16(3, 2, true);
		view.setUint16(5, SEGMENT_FIRST_LINE, true);
		view.setFloat64(7, mjd(scannedAt), true);
		view.setUint16(15, SEGMENT_FIRST_LINE + SEGMENT_LINES, true);
		view.setFloat64(17, mjd(scannedAt + 60000), true);
	});
	block(10, 40, () => {});
	block(11, 256, () => {});
	const header = blocks.reduce((total, b) => total + b.length, 0);
	const bytes = new Uint8Array(header + SEGMENT_COLUMNS * SEGMENT_LINES * 2);
	let offset = 0;
	for (const b of blocks) {
		bytes.set(b, offset);
		offset += b.length;
	}
	const view = new DataView(bytes.buffer);
	for (let i = 0; i < SEGMENT_COLUMNS * SEGMENT_LINES; i++) {
		view.setUint16(
			header + 2 * i,
			typeof count === "number" ? count : count(Math.floor(i / SEGMENT_COLUMNS), i % SEGMENT_COLUMNS),
			true,
		);
	}
	return bytes;
}

// Where the cloud starts in SOUTH_CLOUD_SEGMENT_BZ2: the row after the last
// that Islington's pixels' boxes take in, read straight down.
export const SOUTH_CLOUD_FROM_ROW = 75;
