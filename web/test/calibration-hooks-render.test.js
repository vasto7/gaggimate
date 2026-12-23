import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

// Executes the calibration hooks through a real (server) render, so an init-time throw
// in any of them — e.g. a useCallback whose dependency array reads a const declared later (temporal dead
// zone) — fails here instead of silently compiling and then blanking the Calibration page on-device.
// The off-machine suite (lint, build, unit tests) cannot catch that: nothing else runs the hook body.
//
// Vite-only imports (Lingui macros, platform/machine shims) are stubbed for plain Node, same approach
// as api-service-reconnect.test.js. We render only the hooks, not the full daisyUI/Trans tree, to keep
// the stub surface small — the defect class this guards against lives in the hooks.
const stubs = {
  '@lingui/core/macro':
    'export const t = (s, ...v) => (Array.isArray(s) && s.raw ? s.reduce((a, p, i) => a + p + (i < v.length ? v[i] : ""), "") : s);',
  '/utils/warnings.js':
    'export const parseWarningStates = () => ({}); export const activeWarnings = () => [];',
  '/app/platform.js': "export const isApp = false; export const nativePlatform = () => 'web';",
  '/app/machines.js': 'export const machineSocketUrl = () => null;',
};
registerHooks({
  resolve(specifier, context, next) {
    const key = Object.keys(stubs).find(s => specifier === s || specifier.endsWith(s));
    if (key)
      return { url: `data:text/javascript,${encodeURIComponent(stubs[key])}`, shortCircuit: true };
    return next(specifier, context);
  },
});

const { h } = await import('preact');
const { default: renderToString } = await import('preact-render-to-string');
const { useCustomCalibration } = await import(
  '../src/components/PumpFlowCalibration/useCustomCalibration.js'
);
const { usePumpFlowCalibration } = await import(
  '../src/components/PumpFlowCalibration/usePumpFlowCalibration.js'
);
const { useValveSweepCalibration } = await import(
  '../src/components/ValveSweepCalibration/useValveSweepCalibration.js'
);

const coeffs = { F1: 0.6, F9: 0.5 };

test('useCustomCalibration initializes without throwing on render', () => {
  function Probe() {
    const custom = useCustomCalibration({ currentCoeffs: coeffs, onApplied() {} });
    assert.equal(typeof custom.redoPoint, 'function');
    assert.equal(typeof custom.cancel, 'function');
    assert.equal(custom.errorRedoable, false);
    return h('div', null, 'ok');
  }
  assert.doesNotThrow(() => renderToString(h(Probe)));
});

test('usePumpFlowCalibration initializes without throwing on render', () => {
  function Probe() {
    const guided = usePumpFlowCalibration({ currentCoeffs: coeffs, onApplied() {} });
    assert.equal(typeof guided.start, 'function');
    return h('div', null, 'ok');
  }
  assert.doesNotThrow(() => renderToString(h(Probe)));
});

test('useValveSweepCalibration initializes without throwing on render', () => {
  function Probe() {
    const sweep = useValveSweepCalibration({ currentCoeffs: coeffs, onApplied() {} });
    // The recovery surface specifically: these are the callbacks whose definition order caused the
    // crash in the custom hook, and they are the ones a failed step depends on.
    assert.equal(typeof sweep.redoFromFailedStep, 'function');
    assert.equal(typeof sweep.finishWithMeasured, 'function');
    assert.equal(typeof sweep.finishCalculation, 'function');
    assert.equal(typeof sweep.cancel, 'function');
    assert.equal(sweep.errorRedoable, false);
    assert.deepEqual(sweep.steps, []);
    return h('div', null, 'ok');
  }
  assert.doesNotThrow(() => renderToString(h(Probe)));
});
