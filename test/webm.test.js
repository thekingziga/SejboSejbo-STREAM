const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { WebmParser, writeSeekableWebm } = require("../lib/webm");

const el = (id, ...parts) => {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from(id, "hex"), Buffer.from([0x40 | (body.length >> 8), body.length & 0xff]), body]);
};
const UNKNOWN = Buffer.from("01ffffffffffffff", "hex");
const block = (track, rel, key, fill) => {
  const head = Buffer.from([0x80 | track, 0, 0, key ? 0x80 : 0]);
  head.writeInt16BE(rel, 1);
  return el("a3", head, Buffer.alloc(50, fill));
};
const cluster = (time, ...blocks) => {
  const t = Buffer.alloc(4);
  t.writeUInt32BE(time);
  return Buffer.concat([Buffer.from("1f43b675", "hex"), UNKNOWN, el("e7", t), ...blocks]);
};
const header = Buffer.concat([
  el("1a45dfa3", el("4282", Buffer.from("webm"))), Buffer.from("18538067", "hex"), UNKNOWN,
  el("1549a966", el("2ad7b1", Buffer.from([0x0f, 0x42, 0x40]))),
  el("1654ae6b", el("ae", el("d7", Buffer.from([1])), el("83", Buffer.from([2]))), el("ae", el("d7", Buffer.from([2])), el("83", Buffer.from([1]))))
]);
// Starts at 5 s, like a clip from the middle of a stream
const stream = Buffer.concat([header,
  cluster(5000, block(2, 0, true, 1), block(1, 10, true, 2), block(2, 500, false, 3)),
  cluster(7000, block(1, 0, true, 4), block(2, 20, true, 5), block(2, 900, false, 6))]);

function parse(data, step) {
  const blocks = [];
  let init = 0;
  const parser = new WebmParser({ onInit: () => { init += 1; }, onBlock: (b) => blocks.push([b.track, b.time, b.key]) });
  for (let i = 0; i < data.length; i += step) parser.push(data.subarray(i, i + step));
  return { init, blocks };
}

test("reads blocks however the data is cut", () => {
  const expected = { init: 1, blocks: [[2, 5000, true], [1, 5010, false], [2, 5500, false], [1, 7000, false], [2, 7020, true], [2, 7900, false]] };
  for (const step of [1, 7, 64, stream.length]) assert.deepStrictEqual(parse(stream, step), expected);
});

test("rejects other data", () => {
  assert.throws(() => parse(Buffer.from("<html>not a video</html>"), 100));
});

test("writes a file that starts at zero and has a seek index", async () => {
  const out = path.join(os.tmpdir(), `sejbo-${process.pid}.webm`);
  const seconds = await writeSeekableWebm(async function* () { yield stream; }, out);
  const file = fs.readFileSync(out);
  fs.rmSync(out);
  assert.equal(seconds, 3);
  assert.deepStrictEqual(parse(file, 1000).blocks.map((b) => b[1]), [0, 10, 500, 2000, 2020, 2900]);

  // Every cue must point exactly at a cluster
  const segment = file.indexOf(Buffer.from("18538067", "hex")) + 12;
  assert.equal(segment + Number(file.readBigUInt64BE(segment - 8) & 0xffffffffffffffn), file.length);
  let at = -1;
  let cues = 0;
  while ((at = file.indexOf(Buffer.from("f10100000000000008", "hex"), at + 1)) !== -1) {
    const target = segment + Number(file.readBigUInt64BE(at + 9));
    assert.equal(file.readUInt32BE(target), 0x1f43b675);
    cues += 1;
  }
  assert.equal(cues, 2);
});
