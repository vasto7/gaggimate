#!/usr/bin/env node
// Firmware-vs-page parity check for the piecewise valve-drop model.
//
// Every post-review defect in PR #1080 was src/display/core/ValveOffset.h and the settings page
// disagreeing about the same numbers: a guard in one and not the other, a field the page checked
// that the firmware never saw, and double-vs-float rounding landing two-decimal entries on
// opposite sides of a bound. The scripts that caught those were scratch files and were lost.
// This is the equivalent for the multi-point model, kept in the repo this time.
//
// It compiles src/display/core/ValveCurve.h behind a small probe, runs the same cases through
// web/src/utils/valveCurve.js, and requires both to agree on every case — including which ones
// fall back to the fixed offset.
//
//   node tools/valve-curve-parity/run.mjs
//
// Exits non-zero on any disagreement.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '..', '..');
const SENTINEL = -999;

const { parseValveCurve, valveCurveOffsetAt } = await import(
  join(repo, 'web', 'src', 'utils', 'valveCurve.js')
);

// --- cases ------------------------------------------------------------------------------------

const MEASURED = '4.500,0.500;5.000,1.110;5.500,1.800;6.000,2.670;6.500,4.100;6.835,4.609';
const cases = [];
const add = (csv, flow) => cases.push({ csv, flow });

// The real sweep, swept across and beyond its own range.
for (let q = -1; q <= 6; q += 0.013) add(MEASURED, Number(q.toFixed(4)));
// Exactly on each knot, where interpolation changes segment.
for (const f of [0.5, 1.11, 1.8, 2.67, 4.1, 4.609]) {
  add(MEASURED, f);
  add(MEASURED, f - 1e-4);
  add(MEASURED, f + 1e-4);
}
// Shapes and guard boundaries.
const edges = [
  '', ' ', '5.0', '5.0,', '5.0,1.1 x', 'abc', '5,1;;2',
  '5.000,1.000',                                   // single point
  '5.000,0.000;6.000,2.000',                       // unset first flow
  '0.000,1.000;6.000,2.000',                       // unset first drop
  '5.000,1.000;6.000,1.000',                       // equal flows
  '5.000,1.000;4.000,2.000',                       // falling drop
  '5.000,1.000;5.000,2.000;6.000,3.000',           // equal drops (allowed)
  '5.000,1.000;5.001,4.000',                       // chord too flat
  '5.000,1.000;19.000,1.500',                      // chord too steep
  '5.000,1.000;25.000,2.000',                      // drop out of range
  '5.000,1.000;6.000,25.000',                      // flow out of range
  '5.060,1.190;5.580,1.850;6.060,2.900;6.250,3.870', // the 0.20 segment — must be accepted
  MEASURED,
  // The optional third field (measurement temperature): record only, so it must parse on both
  // sides and change nothing. Mixed presence and a malformed fourth field are included.
  '4.500,0.500,92.000;5.000,1.110,91.500;6.835,4.609,90.000',
  '4.500,0.500,92.000;5.000,1.110;6.835,4.609,90.000',
  '4.500,0.500,0.000;5.000,1.110,0.000',
  '4.500,0.500,92.000,1.000',
  '4.500,0.500,',
];
for (const csv of edges) for (const q of [-1, 0, 0.25, 1, 1.5, 2.5, 4, 10]) add(csv, q);
// Values that sit right on a float boundary, where double-vs-float rounding bites.
for (const csv of [MEASURED]) {
  for (const q of [0.1, 0.3, 0.7, 1.1, 1.11, 2.67, 3.3333333, 4.6089999]) add(csv, q);
}
// Randomised monotone curves, plus deliberately corrupted ones.
let seed = 20261217;
const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
for (let n = 0; n < 4000; n++) {
  const count = 2 + Math.floor(rnd() * 8);
  let flow = Number((rnd() * 1.2).toFixed(3));
  let drop = Number((3.5 + rnd() * 2).toFixed(3));
  const pts = [];
  for (let i = 0; i < count; i++) {
    pts.push(`${drop.toFixed(3)},${flow.toFixed(3)}`);
    flow = Number((flow + rnd() * 1.1).toFixed(3));
    drop = Number((drop + (rnd() - 0.12) * 0.7).toFixed(3)); // sometimes falls, to trip the guard
  }
  add(pts.join(';'), Number((rnd() * 6 - 0.5).toFixed(4)));
}

// --- firmware side ------------------------------------------------------------------------------

const work = mkdtempSync(join(tmpdir(), 'valve-parity-'));
const bin = join(work, 'probe');
// -ffp-contract=off matters. At -O2 a compiler may contract `a + t * (b - a)` into a single FMA,
// which rounds once instead of twice; JavaScript cannot do that, so the two drift apart by ~5e-7
// bar on a runner whose g++ contracts and ~5e-9 on one that does not. That is physically nothing,
// but it is the difference between a check that is stable and one that goes red on a toolchain
// bump. Turning contraction off keeps the arithmetic step-for-step identical to the page's.
execFileSync('g++', [
  '-std=c++17', '-Wall', '-Wextra', '-O2', '-ffp-contract=off',
  '-I', join(repo, 'src'),
  '-o', bin,
  join(here, 'probe.cpp'),
], { stdio: 'inherit' });

const input = cases.map(c => `${c.csv}\t${c.flow}`).join('\n') + '\n';
const stdinFile = join(work, 'cases.tsv');
writeFileSync(stdinFile, input);
const run = spawnSync(bin, { input, encoding: 'utf8', maxBuffer: 1 << 28 });
if (run.status !== 0) {
  console.error('probe failed:', run.stderr);
  process.exit(1);
}
const firmware = run.stdout.trim().split('\n').map(Number);

// --- compare --------------------------------------------------------------------------------

let mismatches = 0;
let worst = 0;
let worstCase = null;
for (let i = 0; i < cases.length; i++) {
  const { csv, flow } = cases[i];
  const points = parseValveCurve(csv);
  const page = valveCurveOffsetAt(points ?? [], flow, SENTINEL, true);
  const fw = firmware[i];
  const fellBackFw = fw === SENTINEL;
  const fellBackPage = page === SENTINEL;
  if (fellBackFw !== fellBackPage) {
    if (mismatches < 20) {
      console.error(
        `VERDICT mismatch: csv=${JSON.stringify(csv)} flow=${flow} ` +
          `firmware=${fellBackFw ? 'fallback' : fw} page=${fellBackPage ? 'fallback' : page}`,
      );
    }
    mismatches++;
    continue;
  }
  if (fellBackFw) continue;
  const delta = Math.abs(fw - page);
  if (delta > worst) {
    worst = delta;
    worstCase = { csv, flow, fw, page };
  }
  // Headroom over the ~1e-9 the matched arithmetic actually achieves, so a compiler difference
  // cannot turn this red on its own. It costs nothing: the divergences this exists to catch — a
  // guard in one and not the other, a different formula — are tenths of a bar, and a verdict
  // mismatch is compared exactly above. For scale, the shot log stores pressure to 0.1 bar.
  if (delta > 1e-5) {
    if (mismatches < 20) {
      console.error(`VALUE mismatch: csv=${JSON.stringify(csv)} flow=${flow} firmware=${fw} page=${page}`);
    }
    mismatches++;
  }
}

console.log(`cases: ${cases.length}`);
console.log(`worst value delta: ${worst.toExponential(3)} bar${worstCase ? ` (flow ${worstCase.flow})` : ''}`);
if (mismatches > 0) {
  console.error(`FAIL: ${mismatches} mismatch(es)`);
  process.exit(1);
}
console.log('PASS: firmware and page agree on every case, verdicts included');
