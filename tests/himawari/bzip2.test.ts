import { describe, expect, it } from "vitest";
import { Bzip2Error, bunzip2 } from "../../src/himawari/bzip2";
import { fromBase64, ROWS_BZ2, RUNS_BZ2 } from "./fixtures";

function rowsText(): Uint8Array {
	let text = "";
	for (let i = 0; i < 20000; i++) text += `row ${i % 50} of ${i % 7}\n`;
	return new TextEncoder().encode(text);
}

function runsBytes(): Uint8Array {
	const parts: number[][] = [];
	for (const [char, length] of [
		["a", 3],
		["b", 4],
		["c", 5],
		["d", 258],
		["e", 259],
		["f", 260],
		["g", 1],
	] as const) {
		parts.push(new Array(length).fill(char.charCodeAt(0)));
	}
	for (let i = 0; i < 3; i++) parts.push(Array.from({ length: 256 }, (_, byte) => byte));
	parts.push(new Array(1000).fill(0));
	return Uint8Array.from(parts.flat());
}

describe("bunzip2", () => {
	it("decompresses a stream of several blocks", () => {
		expect(bunzip2(fromBase64(ROWS_BZ2))).toEqual(rowsText());
	});

	it("undoes runs either side of the four-byte run encoding", () => {
		expect(bunzip2(fromBase64(RUNS_BZ2))).toEqual(runsBytes());
	});

	it("decompresses concatenated streams into one", () => {
		const rows = fromBase64(ROWS_BZ2);
		const runs = fromBase64(RUNS_BZ2);
		const both = new Uint8Array(rows.length + runs.length);
		both.set(rows);
		both.set(runs, rows.length);
		const expected = new Uint8Array(rowsText().length + runsBytes().length);
		expected.set(rowsText());
		expected.set(runsBytes(), rowsText().length);
		expect(bunzip2(both, 16)).toEqual(expected);
	});

	it("rejects corrupted data", () => {
		const corrupted = fromBase64(ROWS_BZ2);
		corrupted[corrupted.length >> 1] ^= 0x10;
		expect(() => bunzip2(corrupted)).toThrow(Bzip2Error);
	});

	it("rejects data cut short", () => {
		const data = fromBase64(ROWS_BZ2);
		expect(() => bunzip2(data.subarray(0, data.length - 20))).toThrow(Bzip2Error);
	});

	it("rejects what isn't bzip2", () => {
		expect(() => bunzip2(new TextEncoder().encode("not bzip2 at all"))).toThrow(Bzip2Error);
	});
});
