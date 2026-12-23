// Minimal WebM (Matroska) reader and writer for live browser streams.
// MediaRecorder output cannot be joined halfway and has no seek index. This splits it
// into self-contained pieces for late viewers, and writes proper seekable files.
const fs = require("fs");
const { once } = require("events");

const ID = {
  EBML: 0x1a45dfa3, SEGMENT: 0x18538067, INFO: 0x1549a966, TRACKS: 0x1654ae6b, CLUSTER: 0x1f43b675,
  TIMECODE: 0xe7, SIMPLE_BLOCK: 0xa3, BLOCK_GROUP: 0xa0, BLOCK: 0xa1, REFERENCE: 0xfb,
  TRACK_ENTRY: 0xae, TRACK_NUMBER: 0xd7, TRACK_TYPE: 0x83
};
const MAX_ELEMENT = 16 * 1024 * 1024;

// Returns null when more bytes are needed
function readVint(buf, pos, keepMarker) {
  if (pos >= buf.length) return null;
  const length = Math.clz32(buf[pos]) - 23;
  if (length > 8) throw new Error("Invalid WebM data");
  if (pos + length > buf.length) return null;
  let value = keepMarker ? buf[pos] : buf[pos] & (0xff >> length);
  let unknown = !keepMarker && value === (0xff >> length);
  for (let i = 1; i < length; i += 1) {
    if (buf[pos + i] !== 0xff) unknown = false;
    value = value * 256 + buf[pos + i];
  }
  return { length, value: unknown ? -1 : value };
}

function readHeader(buf, pos) {
  const id = readVint(buf, pos, true);
  if (!id) return null;
  const size = readVint(buf, pos + id.length, false);
  if (!size) return null;
  return { id: id.value, size: size.value, body: pos + id.length + size.length };
}

function* children(buf, start, end) {
  let pos = start;
  while (pos < end) {
    const el = readHeader(buf, pos);
    if (!el || el.size < 0 || el.body + el.size > end) return;
    yield el;
    pos = el.body + el.size;
  }
}

function readUint(buf, start, size) {
  let value = 0;
  for (let i = 0; i < size; i += 1) value = value * 256 + buf[start + i];
  return value;
}

function uint64(value) {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(value));
  return buf;
}

function idBytes(id) {
  const hex = id.toString(16);
  return Buffer.from(hex.length % 2 ? `0${hex}` : hex, "hex");
}

function element(id, ...parts) {
  const body = Buffer.concat(parts);
  const size = uint64(body.length);
  size[0] = 0x01; // 8-byte length marker
  return Buffer.concat([idBytes(id), size, body]);
}

const UNKNOWN_SIZE = Buffer.from([0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);

// Cluster of open length, as used while streaming live
function liveClusterHeader(timecode) {
  return Buffer.concat([idBytes(ID.CLUSTER), UNKNOWN_SIZE, element(ID.TIMECODE, uint64(timecode))]);
}

class WebmParser {
  constructor({ onInit, onBlock }) {
    this.onInit = onInit;
    this.onBlock = onBlock;
    this.pending = Buffer.alloc(0);
    this.initParts = [];
    this.tracks = null;
    this.trackTypes = new Map();
    this.timecode = 0;
    this.started = false;
    this.seenHeader = false;
  }

  push(chunk) {
    const buf = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk;
    let pos = 0;
    while (pos < buf.length) {
      const el = readHeader(buf, pos);
      if (!el) break;
      if (!this.seenHeader && el.id !== ID.EBML) throw new Error("Not a WebM stream");
      this.seenHeader = true;

      if (el.id === ID.SEGMENT) {
        this.initParts.push(idBytes(ID.SEGMENT), UNKNOWN_SIZE);
        pos = el.body;
        continue;
      }
      if (el.id === ID.CLUSTER) {
        if (!this.started) {
          if (!this.tracks) throw new Error("WebM stream has no tracks");
          this.started = true;
          this.onInit(Buffer.concat(this.initParts), this.tracks);
        }
        pos = el.body;
        continue;
      }
      if (el.size < 0 || el.size > MAX_ELEMENT) throw new Error("Unsupported WebM element");
      const end = el.body + el.size;
      if (end > buf.length) break;
      this.handle(el, buf, pos, end);
      pos = end;
    }
    this.pending = Buffer.from(buf.subarray(pos));
  }

  handle(el, buf, start, end) {
    if (el.id === ID.TIMECODE) {
      this.timecode = readUint(buf, el.body, el.size);
    } else if (el.id === ID.SIMPLE_BLOCK) {
      this.block(buf, start, end, el.body, null);
    } else if (el.id === ID.BLOCK_GROUP) {
      let block = null;
      let key = true;
      for (const child of children(buf, el.body, end)) {
        if (child.id === ID.BLOCK) block = child;
        if (child.id === ID.REFERENCE) key = false;
      }
      if (block) this.block(buf, start, end, block.body, key);
    } else if (!this.started && [ID.EBML, ID.INFO, ID.TRACKS].includes(el.id)) {
      const raw = Buffer.from(buf.subarray(start, end));
      this.initParts.push(raw);
      if (el.id === ID.TRACKS) {
        this.tracks = raw;
        for (const entry of children(buf, el.body, end)) {
          if (entry.id !== ID.TRACK_ENTRY) continue;
          let number = 0;
          let type = 0;
          for (const f of children(buf, entry.body, entry.body + entry.size)) {
            if (f.id === ID.TRACK_NUMBER) number = readUint(buf, f.body, f.size);
            if (f.id === ID.TRACK_TYPE) type = readUint(buf, f.body, f.size);
          }
          this.trackTypes.set(number, type);
        }
      }
    }
  }

  block(buf, start, end, body, groupKey) {
    const track = readVint(buf, body, false);
    const timeAt = body + track.length;
    const video = this.trackTypes.get(track.value) === 1;
    this.onBlock({
      data: Buffer.from(buf.subarray(start, end)),
      timeOffset: timeAt - start,
      clusterTime: this.timecode,
      time: this.timecode + buf.readInt16BE(timeAt),
      track: track.value,
      video,
      key: video && (groupKey ?? Boolean(buf[timeAt + 2] & 0x80))
    });
  }
}

// Feeds a stream through the parser and returns blocks grouped into clusters
async function readClusters(source, onCluster) {
  let tracks = null;
  let current = null;
  const ready = [];
  const parser = new WebmParser({
    onInit: (_init, t) => { tracks = t; },
    onBlock: (b) => {
      if (!current || b.key || Math.abs(b.time - current.time) > 5000) {
        if (current) ready.push(current);
        current = { time: b.time, key: b.key, track: b.track, blocks: [], size: 0, last: b.time };
      }
      current.blocks.push(b);
      current.size += b.data.length;
      current.last = Math.max(current.last, b.time);
    }
  });
  for await (const chunk of source()) {
    parser.push(chunk);
    while (ready.length) await onCluster(ready.shift());
  }
  if (current) await onCluster(current);
  return tracks;
}

// Rewrites a recording into a seekable file starting at 0:00. `source` is called twice.
// Resolves to the duration in seconds (0 when there was nothing to save).
async function writeSeekableWebm(source, outPath) {
  const index = [];
  const tracks = await readClusters(source, (c) => {
    index.push({ time: c.time, key: c.key, track: c.track, size: c.size, last: c.last });
  });
  if (!tracks || !index.length) return 0;

  const base = index[0].time;
  const durationMs = Math.max(...index.map((c) => c.last)) - base + 33;
  const float = Buffer.alloc(8);
  float.writeDoubleBE(durationMs);
  const info = element(ID.INFO,
    element(0x2ad7b1, uint64(1000000)), element(0x4489, float),
    element(0x4d80, Buffer.from("sejbosejbo")), element(0x5741, Buffer.from("sejbosejbo")));

  const makeCues = (offset) => {
    let pos = offset;
    const points = [];
    for (const c of index) {
      if (c.key) {
        points.push(element(0xbb, element(0xb3, uint64(c.time - base)),
          element(0xb7, element(0xf7, Buffer.from([c.track])), element(0xf1, uint64(pos)))));
      }
      pos += 12 + 17 + c.size; // cluster header + timecode element + blocks
    }
    return { cues: element(0x1c53bb6b, ...points), end: pos };
  };
  const before = info.length + tracks.length;
  const { cues, end } = makeCues(before + makeCues(0).cues.length);

  const out = fs.createWriteStream(outPath);
  const failed = once(out, "error").then(([err]) => { throw err; });
  failed.catch(() => {});
  const write = async (buf) => {
    if (!out.write(buf)) await Promise.race([once(out, "drain"), failed]);
  };
  const segmentSize = uint64(end);
  segmentSize[0] = 0x01;
  await write(Buffer.concat([
    element(ID.EBML, element(0x4286, Buffer.from([1])), element(0x42f7, Buffer.from([1])),
      element(0x42f2, Buffer.from([4])), element(0x42f3, Buffer.from([8])),
      element(0x4282, Buffer.from("webm")), element(0x4287, Buffer.from([4])), element(0x4285, Buffer.from([2]))),
    idBytes(ID.SEGMENT), segmentSize, info, tracks, cues
  ]));
  await readClusters(source, async (c) => {
    for (const b of c.blocks) b.data.writeInt16BE(b.time - c.time, b.timeOffset);
    await write(element(ID.CLUSTER, element(ID.TIMECODE, uint64(c.time - base)), ...c.blocks.map((b) => b.data)));
  });
  out.end();
  await Promise.race([once(out, "finish"), failed]);
  return Math.max(1, Math.round(durationMs / 1000));
}

module.exports = { WebmParser, liveClusterHeader, writeSeekableWebm };
