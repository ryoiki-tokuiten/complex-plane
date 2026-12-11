import test from 'node:test';
import assert from 'node:assert/strict';
import { createObservableStore } from '../js/store/observable-store.js';
import { state } from '../js/store/state.js';
import {
    bigFixedToNumber,
    bigFixedToQS,
    compileMathExpression,
    compileStateToUnifiedExpression,
    computeCertifiedPrecisionTier,
    computeWorkstationDispatchPlan,
    domainColorForValue,
    evalAstCPU,
    numberToBigFixed,
    qsToNumber,
    stringToBigFixed
} from '../js/rendering/domain-coloring.js';
import { BC_OP } from '../js/math/expression/gpu-bytecode.js';
import { projectNativePrecisePixels, nativeMapOptions } from '../js/native/complex-engine.js';
import { synchronizePreciseViewport } from '../js/native/precise-viewport.js';

import { parseExpression } from '../js/math/expression/parser.js';

const BASELINE = structuredClone(state);
const resetState = () => Object.assign(state, structuredClone(BASELINE));

test('high-precision BigInt fixed-point and quad-single conversions preserve deep-zoom values', () => {
    const val = -1.23456789012345;
    const bf = numberToBigFixed(val);
    assert.ok(Math.abs(bigFixedToNumber(bf) - val) < 1e-13);

    const qs = bigFixedToQS(bf);
    assert.equal(qs.length, 4);
    assert.ok(Math.abs(qsToNumber(qs) - val) < 1e-13);

    const tiny = stringToBigFixed('1e-35');
    assert.ok(tiny > 0n);
    const tinyPlusOne = stringToBigFixed('1') + tiny;
    assert.ok(tinyPlusOne > stringToBigFixed('1'));
});

test('formally verified domain coloring compiler and CPU evaluator agree with analytic values', () => {
    resetState();
    const compiled = compileMathExpression('z^2 + 1');
    assert.equal(compiled?.vmProgramKey, 'VM_UNIVERSAL');
    const out = evalAstCPU(parseExpression('z^2 + 1'), { re: 2, im: 3 });
    assert.ok(Math.abs(out.re - (-4)) < 1e-10 && Math.abs(out.im - 12) < 1e-10);

    for (const fn of ['sin', 'exp', 'zeta', 'gamma', 'mobius', 'polynomial']) {
        const unified = compileStateToUnifiedExpression({ ...state, currentFunction: fn });
        assert.equal(unified?.vmProgramKey, 'VM_UNIVERSAL', `compile ${fn}`);
    }

    const rgb = domainColorForValue(1.5, -0.75, state);
    assert.ok(Array.isArray(rgb) && rgb.length >= 3);
    assert.ok(rgb.slice(0, 3).every(c => Number.isFinite(c) && c >= 0 && c <= 255));
});

test('deep-zoom precise viewport projects pixels consistently at extreme magnification', () => {
    const plane = {
        width: 400,
        height: 400,
        origin: { x: 200, y: 200 },
        scale: { x: 100, y: 100 },
        currentVisXRange: [-2, 2],
        currentVisYRange: [-2, 2],
        preciseViewport: null
    };
    synchronizePreciseViewport(plane, 1e14);
    assert.ok(plane.preciseViewport);

    const projected = projectNativePrecisePixels(
        {
            inputViewport: plane.preciseViewport,
            outputViewport: plane.preciseViewport,
            mapOptions: nativeMapOptions(state, { functionKey: 'sin' }),
            mapPoints: true
        },
        [{ x: 200, y: 200 }, { x: 250, y: 150 }]
    );
    assert.equal(projected.length, 4);
    assert.ok(projected.every(Number.isFinite));
});

test('observable store scopes notifications, batches transactions, and enforces cross-mode state invariants', () => {
    const local = createObservableStore({ a: 1, b: 2, c: 3 });
    const seen = [];
    const unsub = local.subscribe(evt => seen.push(evt.key), ['a']);
    local.state.b = 99;
    assert.equal(seen.length, 0, 'unrelated key does not fire scoped listener');
    local.state.a = 42;
    assert.deepEqual(seen, ['a']);

    const txEvents = [];
    const unsubTx = local.subscribe(evt => txEvents.push(evt.key));
    local.transaction(() => {
        local.state.a = 10;
        local.state.a = 11;
        local.state.b = 20;
    });
    assert.deepEqual(txEvents.sort(), ['a', 'b'], 'transaction deduplicates repeated updates per key');
    unsub();
    unsubTx();

    resetState();
    state.domainColoringEnabled = true;
    state.manifold3dViewEnabled = true;
    assert.equal(state.domainColoringEnabled, false);
    assert.equal(state.manifold3dViewEnabled, true);

    state.domainColoringEnabled = true;
    assert.equal(state.domainColoringEnabled, true);
    assert.equal(state.manifold3dViewEnabled, false);

    state.realPlotsEnabled = false;
    state.riemannSurfaceEnabled = false;
    state.laplaceModeEnabled = false;
    state.show2DContourPlot = true;
    assert.equal(state.show2DContourPlot, false);

    state.realPlotsEnabled = true;
    state.show2DContourPlot = true;
    assert.equal(state.show2DContourPlot, true);
    state.realPlotsEnabled = false;
    assert.equal(state.show2DContourPlot, false);
});

test('sparse polynomial expressions fold into compact stack ops while dense polynomials keep Horner', () => {
    resetState();
    const sparse = compileStateToUnifiedExpression({
        ...state,
        currentFunction: 'polynomial',
        polynomialN: 2,
        polynomialCoeffs: [{ re: 0, im: 0 }, { re: 0, im: 0 }, { re: 1, im: 0 }],
        chainingEnabled: true,
        chainingMode: 'zero_seed'
    });
    assert.equal(sparse.evalMode, 1);
    const sparseOps = Array.from(sparse.bytecode.ops.slice(0, sparse.bytecode.opCount));
    assert.ok(sparseOps.includes(BC_OP.SQ), 'z^2 folds into BC_OP.SQ');
    assert.ok(!sparseOps.includes(BC_OP.POLYNOMIAL), 'sparse monomial skips Horner loop');

    const dense = compileStateToUnifiedExpression({
        ...state,
        currentFunction: 'polynomial',
        polynomialN: 3,
        polynomialCoeffs: [{ re: 1, im: 0 }, { re: -1, im: 0 }, { re: 0.5, im: 0 }, { re: 1, im: 0 }]
    });
    const denseOps = Array.from(dense.bytecode.ops.slice(0, dense.bytecode.opCount));
    assert.ok(denseOps.includes(BC_OP.POLYNOMIAL), 'dense polynomial preserves Horner dispatch');
});

test('precision tier holds DF48 through moderate deep zoom and dynamic batch controller scales above cold-start cap', () => {
    resetState();
    const runtime = { ...state, chainingEnabled: true, chainCount: 600 };
    const compiled = { isDerivative: false, isHeavy: false, outerChainCount: 1 };
    const makeSyncedCam = (re, im, scaleMant, scaleExp10) => ({
        width: 800,
        height: 600,
        origin: { x: 400, y: 300 },
        scale: { x: 100, y: 100 },
        _lastSyncedOriginX: 400,
        _lastSyncedOriginY: 300,
        _lastSyncedScaleX: 100,
        _lastSyncedWidth: 800,
        _lastSyncedHeight: 600,
        centerBigX: numberToBigFixed(re),
        centerBigY: numberToBigFixed(im),
        scaleMant,
        scaleExp10
    });
    const camMod = makeSyncedCam(-0.75, 0.1, 1.0, -6);
    const camDeep = makeSyncedCam(-0.75, 0.1, 1.0, -12);
    assert.equal(computeCertifiedPrecisionTier(camMod, compiled, runtime, 3840), 1, '4K 600-step at 1e-6 stays in fast DF48');
    assert.equal(computeCertifiedPrecisionTier(camDeep, compiled, runtime, 3840), 2, '4K 600-step at 1e-12 promotes cleanly to QS96');

    const coldPlan = computeWorkstationDispatchPlan(1440, 900, 2, 1.5, 8192, 0, 1, 1, 1.0);
    const rampedPlan = computeWorkstationDispatchPlan(1440, 900, 2, 1.5, 8192, 0, 1, 1, 64.0);
    assert.ok(coldPlan.batchCap <= coldPlan.baseBatch, 'cold-start stays inside Bend safe launch cap');
    assert.ok(rampedPlan.batchCap > coldPlan.baseBatch && rampedPlan.batchCap <= 128, 'GPU-feedback ramp scales batchCap past cold-start cap');
});
