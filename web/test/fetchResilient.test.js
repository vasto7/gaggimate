import assert from 'node:assert/strict';
import test from 'node:test';

import { fetchResilient } from '../src/components/PumpFlowCalibration/net.js';

// Deterministic cover for the calibration retry (no machine, no lucky timing). Fakes a dropped
// connection the way a real Wi-Fi blip does — fetch() rejecting with "Failed to fetch" — and checks
// the finalize read rides it out instead of discarding a run whose .slog is already saved on device.

test('rides out a dropped-then-restored connection', async () => {
  let calls = 0;
  const flaky = async () => {
    calls += 1;
    if (calls < 3) throw new TypeError('Failed to fetch'); // drop twice...
    return { ok: true, status: 200, tag: 'slog' }; // ...then the machine answers
  };
  const r = await fetchResilient(
    '/api/history/index.bin',
    { cache: 'no-store' },
    { fetchImpl: flaky, delayMs: 1 },
  );
  assert.equal(calls, 3);
  assert.equal(r.ok, true);
  assert.equal(r.tag, 'slog');
});

test('gives up after the retry budget and rethrows the last error', async () => {
  let calls = 0;
  const dead = async () => {
    calls += 1;
    throw new TypeError('Failed to fetch');
  };
  await assert.rejects(
    () => fetchResilient('/api/settings', {}, { fetchImpl: dead, retries: 4, delayMs: 1 }),
    /Failed to fetch/,
  );
  assert.equal(calls, 4); // exactly the budget, no more
});

test('passes a non-ok HTTP response straight through, no retry', async () => {
  let calls = 0;
  const notFound = async () => {
    calls += 1;
    return { ok: false, status: 404 };
  };
  const r = await fetchResilient(
    '/api/history/000321.slog',
    {},
    { fetchImpl: notFound, delayMs: 1 },
  );
  assert.equal(calls, 1); // an HTTP status is the caller's business, not a network retry
  assert.equal(r.status, 404);
});
