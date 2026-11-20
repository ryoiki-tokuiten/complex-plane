import test from 'node:test';
import assert from 'node:assert/strict';
import { state, zPlaneParams } from '../js/store/state.js';
import {
    analyzeNativeContour,
    buildNativeVectorField,
    estimateNativeResidue,
    generateNativeContourPoints,
    nativeMapOptions
} from '../js/native/complex-engine.js';
import { isPointInsideContour } from '../js/analysis/cauchy.js';
import { findCriticalPoints, findZerosAndPoles } from '../js/analysis/feature-detection.js';
import { traceStreamlines } from '../js/analysis/streamline.js';
import {
    generateTissotIndicatrices,
    getTissotViewportBounds,
    selectStableTissotIndicatrices
} from '../js/analysis/tissot.js';
import {
    buildLaplaceSurfaceGeometry,
    buildLaplaceWinding,
    computeCenterOfMassFrequencySweep,
    computeLaplaceSpectrum,
    generateLaplaceSignal,
    updateLaplaceTransform
} from '../js/analysis/laplace-transform.js';

const BASELINE = structuredClone(state);
const resetState = () => {
    Object.assign(state, structuredClone(BASELINE));
    zPlaneParams.currentVisXRange = [-3.5, 3.5];
    zPlaneParams.currentVisYRange = [-3.5, 3.5];
    zPlaneParams.preciseViewport = null;
};

test('Cauchy integral theorem, residue theorem, argument principle, and contour classification hold', () => {
    resetState();
    const unitCircle = generateNativeContourPoints('circle', { type: 'circle', cx: 0, cy: 0, r: 1 }, 256);

    const holo = analyzeNativeContour(nativeMapOptions(state, { functionKey: 'sin' }), unitCircle);
    assert.ok(Math.hypot(holo.integral.re, holo.integral.im) < 1e-6, 'Cauchy integral theorem for sin(z)');

    const recipMap = nativeMapOptions(state, { functionKey: 'power', fractionalPowerN: -1 });
    const mero = analyzeNativeContour(recipMap, unitCircle);
    assert.ok(Math.abs(mero.integral.re) < 1e-3 && Math.abs(mero.integral.im - 2 * Math.PI) < 1e-2, 'Residue theorem for 1/z');
    assert.equal(Math.round(mero.winding), -1, 'Argument principle for 1/z');

    const res = estimateNativeResidue(recipMap, { re: 0, im: 0 }, 0.05, 160);
    assert.ok(Math.hypot(res.re - 1, res.im) < 1e-3, 'Residue of 1/z at 0 equals 1');

    const square = [
        { re: -1, im: -1 }, { re: 1, im: -1 }, { re: 1, im: 1 }, { re: -1, im: 1 }, { re: -1, im: -1 }
    ];
    assert.equal(isPointInsideContour({ re: 0.2, im: -0.3 }, 'contour', { points: square }), true);
    assert.equal(isPointInsideContour({ re: 2.0, im: 0.0 }, 'contour', { points: square }), false);
});

test('feature detection locates zeros, poles, and critical points accurately', () => {
    resetState();
    Object.assign(state, {
        currentFunction: 'sin',
        showZerosPoles: true,
        showCriticalPoints: true
    });
    findZerosAndPoles();
    findCriticalPoints();

    const zeroReals = state.zeros.map(z => z.re).sort((a, b) => a - b);
    assert.equal(zeroReals.length, 3);
    assert.ok(Math.abs(zeroReals[0] + Math.PI) < 1e-5);
    assert.ok(Math.abs(zeroReals[1]) < 1e-5);
    assert.ok(Math.abs(zeroReals[2] - Math.PI) < 1e-5);

    const critReals = state.criticalPoints.map(p => p.re).sort((a, b) => a - b);
    assert.equal(critReals.length, 2);
    assert.ok(Math.abs(critReals[0] + Math.PI / 2) < 1e-5);
    assert.ok(Math.abs(critReals[1] - Math.PI / 2) < 1e-5);

    Object.assign(state, { currentFunction: 'power', fractionalPowerN: -1 });
    findZerosAndPoles();
    assert.equal(state.poles.length, 1);
    assert.ok(Math.hypot(state.poles[0].re, state.poles[0].im) < 1e-5);
    assert.ok(Math.hypot(state.poles[0].residue.re - 1, state.poles[0].residue.im) < 1e-3);
});

test('streamlines preserve radius under pure rotational flow and vector fields produce finite vectors', () => {
    resetState();
    const rotMap = nativeMapOptions(state, {
        functionKey: 'mobius',
        mobiusA: { re: 0, im: 1 },
        mobiusB: { re: 0, im: 0 },
        mobiusC: { re: 0, im: 0 },
        mobiusD: { re: 1, im: 0 }
    });
    const traces = traceStreamlines(
        [{ re: 1, im: 0 }],
        rotMap,
        { currentVisXRange: [-3, 3], currentVisYRange: [-3, 3] },
        { vectorFieldFunction: 'f(z)', streamlineStepSize: 0.04, streamlineMaxLength: 80 }
    );
    assert.equal(traces.length, 1);
    assert.ok(traces[0].length > 20);
    for (const pt of traces[0]) {
        assert.ok(Math.abs(Math.hypot(pt.x, pt.y) - 1) < 0.03, `circular streamline radius drift: ${Math.hypot(pt.x, pt.y)}`);
    }

    const field = buildNativeVectorField({
        map: rotMap,
        inverse: false,
        xRange: [-2, 2],
        yRange: [-2, 2],
        density: 5
    });
    assert.ok(field.length > 0);
    for (const v of field) {
        assert.ok([v.x, v.y, v.re, v.im, v.magnitude].every(Number.isFinite));
    }
});

test('Tissot indicatrices scale by |f\'(z)| and produce finite stable viewport bounds', () => {
    resetState();
    const scaleMap = nativeMapOptions(state, {
        functionKey: 'mobius',
        mobiusA: { re: 2, im: 0 },
        mobiusB: { re: 0, im: 0 },
        mobiusC: { re: 0, im: 0 },
        mobiusD: { re: 1, im: 0 }
    });
    const indicatrices = generateTissotIndicatrices(scaleMap, [-2, 2], [-2, 2], 4, 36);
    assert.ok(indicatrices.length > 0);
    for (const ind of indicatrices) {
        assert.ok(Math.abs(ind.outputRadius / ind.inputRadius - 2) < 1e-2, 'conformal scale factor = 2');
    }
    const stable = selectStableTissotIndicatrices(indicatrices);
    assert.equal(stable.length, indicatrices.length);
    const bounds = getTissotViewportBounds(stable);
    assert.ok(bounds && bounds.xRange[0] < bounds.xRange[1] && bounds.yRange[0] < bounds.yRange[1]);
});

test('Laplace and Fourier transforms detect dominant signal frequencies and build finite 3D surfaces', () => {
    resetState();
    const signal = generateLaplaceSignal('sine', 2.0, 1.0, 4.0, 256);
    assert.equal(signal.length, 256);

    const sweep = computeCenterOfMassFrequencySweep(signal, { minFreq: 0.2, maxFreq: 4.5, steps: 90 });
    assert.equal(sweep.length, 91);
    const peak = sweep.reduce((best, p) => (p.magnitude > best.magnitude ? p : best), sweep[0]);
    assert.ok(Math.abs(peak.freq - 2.0) < 0.15, `COM peak near 2 Hz, got ${peak.freq}`);

    const spectrum = computeLaplaceSpectrum(signal);
    assert.ok(spectrum.length > 0 && spectrum.every(p => Number.isFinite(p.magnitude)));

    const winding = buildLaplaceWinding(signal, { sigma: 0, omega: 2.0 * 2 * Math.PI, progress: 1 });
    assert.equal(winding.points.length, signal.length);
    assert.ok(Number.isFinite(winding.integral.real) && Number.isFinite(winding.integral.imag));

    Object.assign(state, {
        laplaceModeEnabled: true,
        laplaceFunction: 'sine',
        laplaceFrequency: 2.0
    });
    updateLaplaceTransform();
    assert.ok(state.laplaceSurface);
    const geom = buildLaplaceSurfaceGeometry(state.laplaceSurface);
    assert.ok(geom.positions.length > 0 && geom.positions.every(Number.isFinite));
});
