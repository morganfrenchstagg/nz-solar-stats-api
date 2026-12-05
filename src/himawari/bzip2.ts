// A bzip2 decompressor. NOAA's Himawari files are bzip2'd, and Workers only
// decompress gzip and deflate natively. It follows the format as bzip2 1.0
// writes it: blocks of Huffman-coded move-to-front indices over the
// Burrows–Wheeler transform of run-length-encoded bytes, each with a CRC
// checked here.

const BLOCK_MAGIC = [0x314159, 0x265359];
const END_MAGIC = [0x177245, 0x385090];
// Symbols per Huffman group selector.
const GROUP_SIZE = 50;
const MAX_CODE_LENGTH = 20;
const RUN_A = 0;
const RUN_B = 1;

export class Bzip2Error extends Error {}

class BitReader {
	private readonly data: Uint8Array;
	private position: number;
	private buffer = 0;
	private count = 0;

	constructor(data: Uint8Array, start = 0) {
		this.data = data;
		this.position = start;
	}

	// The next `n` bits (at most 24), most significant first.
	read(n: number): number {
		while (this.count < n) {
			if (this.position >= this.data.length) throw new Bzip2Error("bzip2 data ended early");
			this.buffer = ((this.buffer << 8) | this.data[this.position++]) >>> 0;
			this.count += 8;
		}
		this.count -= n;
		return (this.buffer >>> this.count) & ((1 << n) - 1);
	}

	// Skips to the next whole byte, as a new stream starts on one.
	align(): void {
		this.count -= this.count % 8;
	}

	// Where the next unread byte is, once aligned.
	get bytePosition(): number {
		return this.position - this.count / 8;
	}
}

// Bytes appended to a buffer that grows as needed.
class Output {
	bytes: Uint8Array;
	length = 0;

	constructor(capacity: number) {
		this.bytes = new Uint8Array(capacity);
	}

	reserve(extra: number): void {
		if (this.length + extra <= this.bytes.length) return;
		const grown = new Uint8Array(Math.max(this.bytes.length * 1.5, this.length + extra) | 0);
		grown.set(this.bytes.subarray(0, this.length));
		this.bytes = grown;
	}
}

const CRC_TABLE = (() => {
	const table = new Uint32Array(256);
	for (let i = 0; i < 256; i++) {
		let crc = i << 24;
		for (let bit = 0; bit < 8; bit++) crc = crc & 0x80000000 ? (crc << 1) ^ 0x04c11db7 : crc << 1;
		table[i] = crc >>> 0;
	}
	return table;
})();

// Decompresses a whole .bz2 file (one or more concatenated streams).
// `sizeHint` presizes the output, when it's known roughly.
export function bunzip2(data: Uint8Array, sizeHint = data.length * 4): Uint8Array {
	const output = new Output(sizeHint);
	let start = 0;
	do {
		if (!startsStream(data, start)) throw new Bzip2Error("Not bzip2 data");
		const bits = new BitReader(data, start + 3);
		readStream(bits, output);
		bits.align();
		start = bits.bytePosition;
	} while (startsStream(data, start));
	return output.bytes.subarray(0, output.length);
}

// "BZh", which every stream starts with.
function startsStream(data: Uint8Array, at: number): boolean {
	return at + 4 <= data.length && data[at] === 0x42 && data[at + 1] === 0x5a && data[at + 2] === 0x68;
}

function readStream(bits: BitReader, output: Output): void {
	const level = bits.read(8) - 0x30;
	if (level < 1 || level > 9) throw new Bzip2Error("Bad bzip2 block size");
	const maxBlock = level * 100000;
	const tt = new Uint32Array(maxBlock);
	let combinedCrc = 0;
	for (;;) {
		const magic = [bits.read(24), bits.read(24)];
		if (magic[0] === END_MAGIC[0] && magic[1] === END_MAGIC[1]) {
			const stored = ((bits.read(16) << 16) | bits.read(16)) >>> 0;
			if (stored !== combinedCrc) throw new Bzip2Error("bzip2 stream CRC mismatch");
			return;
		}
		if (magic[0] !== BLOCK_MAGIC[0] || magic[1] !== BLOCK_MAGIC[1]) throw new Bzip2Error("Bad bzip2 block header");
		const blockCrc = readBlock(bits, output, tt, maxBlock);
		combinedCrc = (((combinedCrc << 1) | (combinedCrc >>> 31)) ^ blockCrc) >>> 0;
	}
}

interface HuffmanGroup {
	minLength: number;
	maxLength: number;
	limit: Int32Array;
	base: Int32Array;
	permute: Uint16Array;
}

// Decodes one block onto the output, returning its CRC once checked.
function readBlock(bits: BitReader, output: Output, tt: Uint32Array, maxBlock: number): number {
	const storedCrc = ((bits.read(16) << 16) | bits.read(16)) >>> 0;
	if (bits.read(1)) throw new Bzip2Error("Randomised bzip2 blocks aren't supported");
	const origin = bits.read(24);

	// Which byte values the block uses, in order.
	const symbolToByte = new Uint8Array(256);
	let symbols = 0;
	const usedRanges = bits.read(16);
	for (let i = 0; i < 16; i++) {
		if (!(usedRanges & (0x8000 >> i))) continue;
		const used = bits.read(16);
		for (let j = 0; j < 16; j++) if (used & (0x8000 >> j)) symbolToByte[symbols++] = i * 16 + j;
	}
	if (symbols === 0) throw new Bzip2Error("bzip2 block uses no bytes");

	const groupCount = bits.read(3);
	const selectorCount = bits.read(15);
	if (groupCount < 2 || groupCount > 6 || selectorCount === 0) throw new Bzip2Error("Bad bzip2 Huffman groups");
	const groupOrder = [0, 1, 2, 3, 4, 5];
	const selectors = new Uint8Array(selectorCount);
	for (let i = 0; i < selectorCount; i++) {
		let j = 0;
		while (bits.read(1)) if (++j >= groupCount) throw new Bzip2Error("Bad bzip2 selector");
		const group = groupOrder[j];
		for (; j > 0; j--) groupOrder[j] = groupOrder[j - 1];
		selectors[i] = groupOrder[0] = group;
	}

	const alphabet = symbols + 2;
	const groups: HuffmanGroup[] = [];
	for (let g = 0; g < groupCount; g++) {
		const lengths = new Uint8Array(alphabet);
		let length = bits.read(5);
		for (let s = 0; s < alphabet; s++) {
			for (;;) {
				if (length < 1 || length > MAX_CODE_LENGTH) throw new Bzip2Error("Bad bzip2 code length");
				if (!bits.read(1)) break;
				length += bits.read(1) ? -1 : 1;
			}
			lengths[s] = length;
		}
		groups.push(huffmanGroup(lengths));
	}

	// Huffman → run lengths and move-to-front indices → the transformed block.
	const byteCount = new Int32Array(256);
	const mtf = new Uint8Array(256);
	for (let i = 0; i < 256; i++) mtf[i] = i;
	const endOfBlock = symbols + 1;
	let count = 0;
	let run = 0;
	let runWeight = 0;
	let selector = 0;
	let groupLeft = 0;
	let group = groups[0];
	for (;;) {
		if (groupLeft-- === 0) {
			if (selector >= selectorCount) throw new Bzip2Error("bzip2 selectors ran out");
			group = groups[selectors[selector++]];
			groupLeft = GROUP_SIZE - 1;
		}
		let length = group.minLength;
		let code = bits.read(length);
		while (code > group.limit[length]) {
			if (++length > group.maxLength) throw new Bzip2Error("Bad bzip2 Huffman code");
			code = (code << 1) | bits.read(1);
		}
		const index = code - group.base[length];
		if (index < 0 || index >= alphabet) throw new Bzip2Error("Bad bzip2 Huffman code");
		const symbol = group.permute[index];

		if (symbol === RUN_A || symbol === RUN_B) {
			if (runWeight === 0) {
				runWeight = 1;
				run = 0;
			}
			run += symbol === RUN_A ? runWeight : 2 * runWeight;
			runWeight <<= 1;
			if (run > maxBlock) throw new Bzip2Error("bzip2 run too long");
			continue;
		}
		if (runWeight !== 0) {
			runWeight = 0;
			if (count + run > maxBlock) throw new Bzip2Error("bzip2 block too long");
			const byte = symbolToByte[mtf[0]];
			byteCount[byte] += run;
			tt.fill(byte, count, count + run);
			count += run;
		}
		if (symbol === endOfBlock) break;
		if (count >= maxBlock) throw new Bzip2Error("bzip2 block too long");
		let position = symbol - 1;
		const front = mtf[position];
		for (; position > 0; position--) mtf[position] = mtf[position - 1];
		mtf[0] = front;
		const byte = symbolToByte[front];
		byteCount[byte]++;
		tt[count++] = byte;
	}
	if (origin >= count) throw new Bzip2Error("Bad bzip2 origin pointer");

	// Undo the Burrows–Wheeler transform: link each byte to the next.
	let total = 0;
	for (let i = 0; i < 256; i++) {
		const n = byteCount[i];
		byteCount[i] = total;
		total += n;
	}
	for (let i = 0; i < count; i++) {
		const byte = tt[i] & 0xff;
		tt[byteCount[byte]++] |= i << 8;
	}

	// Follow the links, undoing the first run-length encoding: four equal
	// bytes are followed by how many more there are.
	output.reserve(count);
	let out = output.bytes;
	let written = output.length;
	let crc = 0xffffffff;
	let position = tt[origin] >>> 8;
	let last = -1;
	let repeats = 0;
	for (let i = 0; i < count; i++) {
		const entry = tt[position];
		const byte = entry & 0xff;
		position = entry >>> 8;
		if (repeats === 4) {
			repeats = 0;
			if (byte === 0) continue;
			if (written + byte > out.length) {
				output.length = written;
				output.reserve(byte + (count - i));
				out = output.bytes;
			}
			for (let k = 0; k < byte; k++) {
				out[written++] = last;
				crc = (crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ last) & 0xff];
			}
			continue;
		}
		if (byte === last) repeats++;
		else {
			last = byte;
			repeats = 1;
		}
		if (written >= out.length) {
			output.length = written;
			output.reserve(count - i);
			out = output.bytes;
		}
		out[written++] = byte;
		crc = (crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ byte) & 0xff];
	}
	output.length = written;
	crc = ~crc >>> 0;
	if (crc !== storedCrc) throw new Bzip2Error("bzip2 block CRC mismatch");
	return crc;
}

// Canonical Huffman decoding tables from each symbol's code length.
function huffmanGroup(lengths: Uint8Array): HuffmanGroup {
	let minLength = MAX_CODE_LENGTH;
	let maxLength = 0;
	for (const length of lengths) {
		if (length < minLength) minLength = length;
		if (length > maxLength) maxLength = length;
	}
	const permute = new Uint16Array(lengths.length);
	let p = 0;
	for (let length = minLength; length <= maxLength; length++) {
		for (let s = 0; s < lengths.length; s++) if (lengths[s] === length) permute[p++] = s;
	}
	const perLength = new Int32Array(MAX_CODE_LENGTH + 2);
	for (const length of lengths) perLength[length]++;
	const limit = new Int32Array(MAX_CODE_LENGTH + 2);
	const base = new Int32Array(MAX_CODE_LENGTH + 2);
	let code = 0;
	let seen = 0;
	for (let length = minLength; length < maxLength; length++) {
		code += perLength[length];
		limit[length] = code - 1;
		code <<= 1;
		seen += perLength[length];
		base[length + 1] = code - seen;
	}
	limit[maxLength] = code + perLength[maxLength] - 1;
	limit[maxLength + 1] = 0x7fffffff;
	base[minLength] = 0;
	return { minLength, maxLength, limit, base, permute };
}
