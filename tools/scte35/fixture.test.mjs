import assert from "node:assert/strict";
import test from "node:test";
import { embed } from "./fixture.mjs";

// Independent of FFmpeg, credentials, network and wall clock. The media check
// in the operator guide also decodes the file and the actual received feed.
const packet = 188;
const bytesPerSecond = 187500;
function baseline() {
	const nullPacket = Buffer.alloc(packet, 0xff);
	nullPacket.writeUInt32BE(0x471fff10);
	const ts = Buffer.alloc(
		packet * Math.ceil((61 * bytesPerSecond) / packet),
		nullPacket,
	);
	const pmt = Buffer.from(
		"475000100002b0170001c10000e100f0001be100f0000fe101f0002f44b99b",
		"hex",
	);
	pmt.copy(ts);
	pmt.copy(ts, packet * 9);
	ts[packet * 9 + 3] = 0x11;
	return ts;
}

function section(data) {
	const length = 3 + (data.readUInt16BE(1) & 0xfff);
	const table = data.subarray(0, length);
	assert.equal(table.length, length);
	assert(data.subarray(length).every((x) => x === 255));
	// MPEG-2 PSI polynomial, initialized to all ones, including transmitted CRC.
	let crc = -1;
	for (const b of table) {
		crc ^= b << 24;
		for (let i = 0; i < 8; i++) crc = (crc << 1) ^ (crc < 0 ? 0x04c11db7 : 0);
	}
	assert.equal(crc, 0);
	return table;
}

function readEvents(timed) {
	const source = baseline();
	const output = embed(Buffer.from(source), timed);
	assert.equal(output.length, source.length);
	const events = [];
	let modified = 0;
	for (let i = 0; i < output.length; i += packet) {
		const bytes = output.subarray(i, i + packet);
		if (bytes.equals(source.subarray(i, i + packet))) continue;
		modified++;
		assert.equal(bytes[0], 0x47);
		assert.equal(bytes[4], 0);
		const table = section(bytes.subarray(5));
		if (i === 0 || i === 9 * packet) {
			assert(bytes.subarray(0, 4).equals(source.subarray(i, i + 4)));
			assert.equal(table[0], 2);
			assert.equal(table.subarray(12, 18).toString("hex"), "050443554549");
			assert.equal(table[28], 0x86);
			assert.equal(table.readUInt16BE(29) & 8191, 500);
			continue;
		}
		assert.equal(source.readUInt16BE(i + 1), 8191);
		assert.equal(bytes.readUInt16BE(1), 0x41f4);
		assert.equal(bytes[3], 0x10 + events.length);
		assert.equal(table[0], 0xfc);
		const splice = table[13] === 5;
		const pos = splice ? 20 : 14;
		assert.equal(table[pos], 0xfe);
		const time = table.readUInt32BE(pos + 1) / 90000 - 2;
		assert(Math.abs(time - i / bytesPerSecond - 4) < 0.002);
		if (splice) {
			const duration = table[19] & 0x20;
			if (duration) assert.equal(table[25] & 0x80, 128);
			events.push([
				time,
				table.readUInt32BE(14),
				table[19] & 0x80 ? "out" : "in",
				duration ? table.readUInt32BE(26) / 90000 : 0,
			]);
		} else {
			assert.equal(table[13], 6);
			assert.equal(table.subarray(23, 27).toString(), "CUEI");
			events.push([time, table.readUInt32BE(27), table[35]]);
		}
	}
	assert.equal(modified, 7);
	return events;
}

test("both PMTs advertise CUEI and PID 500, with five scheduled sections and no other packet changes", () => {
	assert.deepEqual(readEvents(false), [
		[20, 101, "out", 0],
		[32, 101, "in", 0],
		[44, 202, 0x34],
		[56, 202, 0x35],
		[64, 303, "out", 8],
	]);
});

test("timed splice variant carries durations at all three starts, with matching returns", () => {
	assert.deepEqual(readEvents(true), [
		[20, 101, "out", 12],
		[32, 101, "in", 0],
		[44, 202, "out", 12],
		[56, 202, "in", 0],
		[64, 303, "out", 8],
	]);
});

test("reject truncation, unexpected PMTs, PID conflict, late or missing signals", () => {
	assert.throws(() => embed(Buffer.alloc(187)), /Truncated/);
	const ts = baseline();
	ts[8] = 42;
	assert.throws(() => embed(ts), /program map/);
	const reused = baseline();
	reused.writeUInt16BE(0x41f4, packet + 1);
	assert.throws(() => embed(reused), /already in use/);
	const full = baseline();
	for (
		let i = packet * Math.floor((15 * bytesPerSecond) / packet);
		i < 18 * bytesPerSecond;
		i += packet
	)
		full.writeUInt16BE(256, i + 1);
	assert.throws(() => embed(full), /timely/);
	assert.throws(() => embed(baseline().subarray(0, packet * 10)), /Incomplete/);
});
