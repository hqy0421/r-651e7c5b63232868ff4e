
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildSurveyVolume } from '../folio/volume.mjs';
import { TraceBook } from '../delivery/timeline.mjs';
import { WholeVolumeCache } from '../delivery/whole-volume.mjs';
import { wholeVolumeSummary } from '../bench/measure.mjs';

const volume = buildSurveyVolume('spring');
const { directory, bytes } = volume;

function streamingResponse(body, { status = 200, contentRange = null } = {}) {
  return new Response(body, {
    status,
    headers: contentRange ? { 'Content-Range': contentRange } : {},
  });
}

function installFetch(handler) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input, init) => {
    calls.push({ input: String(input), init });
    return handler(calls.length);
  };
  return {
    calls,
    restore() { globalThis.fetch = original; },
  };
}

test('whole-volume cache fetches once for concurrent pages and slices each entry', async () => {
  const trace = new TraceBook();
  const cache = new WholeVolumeCache({
    address: '/binary/spring.rfv?line=whole',
    directory,
    trace,
  });
  const fake = installFetch(() => streamingResponse(bytes));
  try {
    const [first, second, third] = directory.pages.slice(0, 3);
    const [a, b, c] = await Promise.all([
      cache.read(first, '阅读窗'),
      cache.read(second, '阅读窗'),
      cache.read(third, '阅读窗'),
    ]);
    assert.equal(fake.calls.length, 1);
    assert.ok(cache.isResident());
    directory.verify(first, a);
    directory.verify(second, b);
    directory.verify(third, c);

    // 后续跳读到远端页直接切缓存，不再产生请求。
    const later = directory.pages[20];
    const d = await cache.read(later, '阅读窗');
    assert.equal(fake.calls.length, 1);
    directory.verify(later, d);
  } finally {
    fake.restore();
  }
});

test('a failed delivery clears the pending fetch and a retry pulls a fresh whole volume', async () => {
  const trace = new TraceBook();
  const cache = new WholeVolumeCache({ address: '/binary/spring.rfv?line=whole', directory, trace });
  let attempt = 0;
  const fake = installFetch(() => {
    attempt += 1;
    if (attempt === 1) {
      const stream = new ReadableStream({
        pull(controller) {
          controller.enqueue(bytes.subarray(0, 1024));
          controller.error(new TypeError('network reset'));
        },
      });
      return streamingResponse(stream);
    }
    return streamingResponse(bytes);
  });
  try {
    const entry = directory.pages[0];
    await assert.rejects(() => cache.read(entry, '阅读窗'), /交付连接提前关闭|network reset/);
    assert.equal(cache.isResident(), false);
    assert.equal(attempt, 1);

    const retry = await cache.read(entry, '重读');
    assert.equal(attempt, 2);
    directory.verify(entry, retry);
    assert.ok(cache.isResident());
  } finally {
    fake.restore();
  }
});

test('wholeVolumeSummary reconstructs copies, useful and unused byte counts', async () => {
  const trace = new TraceBook();
  const cache = new WholeVolumeCache({ address: '/binary/spring.rfv?line=whole', directory, trace });
  const fake = installFetch(() => streamingResponse(bytes));
  const entries = directory.pages.slice(0, 3);
  try {
    await Promise.all(entries.map((entry) => cache.read(entry, '阅读窗')));
  } finally {
    fake.restore();
  }

  const summary = wholeVolumeSummary(trace.snapshot(), directory);
  assert.equal(summary.copies, 1);
  assert.equal(summary.volumeSize, directory.size);
  assert.equal(summary.deliveredBytes, directory.size);
  const useful = entries.reduce((sum, entry) => sum + entry.bytes, 0);
  assert.equal(summary.usefulBytes, useful);
  assert.equal(summary.unusedBytes, directory.size - useful);
  assert.deepEqual(summary.batches[0].pages.sort(), entries.map((entry) => entry.id).sort());
});
