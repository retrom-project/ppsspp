import {test} from 'node:test';
import assert from 'node:assert/strict';
import {discReader, mountDisc} from '../ppsspp-disc.mjs';
const B = 262144, source = {sha256: 'a'.repeat(64), sizeBytes: B * 10 + 3};
function transport() {
  const calls = []; let closed = false;
  const reader = {readInto(position, output, timeout) {
    if (closed) throw Error('CONTENT_IO_ABORTED');
    calls.push({position, length: output.length, timeout});
    for (let n = 0; n < output.length; n++) output[n] = Math.floor((position + n) / B) + 1;
    return output.length;
  }, close() {closed = true;}};
  return {calls, reader};
}
test('[BR-03] UNIT/ppsspp-disc preserves native offset, length, EOF and read-only virtual size', () => {
  const t = transport(), read = discReader(source, t.reader), bytes = new Uint8Array(10);
  assert.equal(read(bytes, 2, 6, B - 2), 6); assert.deepEqual([...bytes], [0, 0, 1, 1, 2, 2, 2, 2, 0, 0]);
  assert.equal(read(bytes, 0, 10, source.sizeBytes - 2), 2); assert.equal(bytes[0], 11);
  assert.equal(read(bytes, 0, 10, source.sizeBytes), 0); assert.throws(() => read(bytes, 0, 11, 0), /BOUNDS/);
  t.reader.close(); assert.throws(() => read(bytes, 0, 0, source.sizeBytes), /ABORTED/);
});
test('[X-30] UNIT/ppsspp-disc splits native reads larger than the public logical limit', () => {
  const t = transport(), big = {...source, sizeBytes: 20 * 1024 * 1024};
  const output = new Uint8Array(17 * 1024 * 1024 + 19), read = discReader(big, t.reader);
  assert.equal(read(output, 0, output.length, 13), output.length);
  assert.equal(t.calls.length, Math.ceil(output.length / B));
  for (const call of t.calls) {assert.ok(call.length <= B); assert.equal(call.timeout, undefined);}
  assert.equal(output.at(-1), Math.floor((13 + output.length - 1) / B) + 1);
});
test('[NET-13] UNIT/ppsspp-disc lets each portion wait for the network without a shared deadline', t => {
  const transfer = transport(), read = discReader(source, transfer.reader);
  let clock = 0; t.mock.method(performance, 'now', () => clock);
  const readInto = transfer.reader.readInto;
  // Each portion takes longer than the old 15-second logical deadline, as while waiting for the network.
  transfer.reader.readInto = (...args) => {clock += 20000; return readInto(...args);};
  const output = new Uint8Array(3 * B);
  assert.equal(read(output, 0, output.length, 0), output.length);
  assert.equal(transfer.calls.length, 3); assert.equal(output.at(-1), 3);
});
test('virtual disc exposes full size and seeking while its backing allocation stays empty', () => {
  const t = transport(); let node;
  const FS = {createDataFile(_directory, _name, bytes, canRead, canWrite) {
    assert.equal(bytes.length, 0); assert.equal(canRead, true); assert.equal(canWrite, false);
    node = {node_ops: {getattr: () => ({mode: 0o100444, size: 0})}};
  }, lookupPath: path => {assert.equal(path, '/game/content.iso'); return {node};}, ErrnoError: class extends Error {}};
  assert.equal(mountDisc(FS, source, t.reader), '/game/content.iso'); assert.equal(node.node_ops.getattr(node).size, source.sizeBytes);
  assert.equal(node.stream_ops.llseek({position: 8}, -2, 1), 6);
  assert.equal(node.stream_ops.llseek({position: 0}, -3, 2), source.sizeBytes - 3);
  assert.throws(() => node.stream_ops.llseek({position: 0}, -1, 0)); assert.equal(t.calls.length, 1);
});
test('discReader skips IO callbacks on L1 tryReadInto hits and wraps blocking readInto calls', () => {
  const events = [], calls = [];
  let cacheHit = true;
  const reader = {
    tryReadInto(position, output) {
      if (!cacheHit) return null;
      output.fill(7);
      return output.length;
    },
    readInto(position, output) {
      calls.push({position, length: output.length});
      output.fill(9);
      return output.length;
    },
    close() {},
  };
  const read = discReader(source, reader, phase => events.push(phase));
  const out = new Uint8Array(16);
  assert.equal(read(out, 0, 16, 0), 16);
  assert.equal(out[0], 7);
  assert.deepEqual(events, []);
  assert.equal(calls.length, 0);

  cacheHit = false;
  assert.equal(read(out, 0, 16, 0), 16);
  assert.equal(out[0], 9);
  assert.deepEqual(events, ['start', 'end']);
  assert.equal(calls.length, 1);
});
