import { state, zPlaneParams } from '../store/state.js';
import { resolveActiveMap } from '../math/active-map.js';
import { estimateNativeResidue, evaluateNativePoints, findNativePolynomialRoots } from '../native/complex-engine.js';
import { queryComputeChannel, cancelComputeChannel } from '../native/compute-scheduler.js';
import { nativeOptionsForActiveMap, resolveNativeMapOptions } from '../native/map-runtime.js';
import { requestUiRedraw } from '../rendering/redraw-scheduler.js';
import { CRITICAL_POINT_FIND_GRID_SIZE, ZERO_POLE_GRID_SIZE, ZETA_POLE } from '../constants/numerical.js';
import { requireVisibleViewport } from '../utils/numeric-contracts.js';

const mag2 = v => v.re * v.re + v.im * v.im;
const mul = (a, b) => ({ re: a.re * b.re - a.im * b.im, im: a.re * b.im + a.im * b.re });
const sub = (a, b) => ({ re: a.re - b.re, im: a.im - b.im });
function div(a, b) {
    const d = mag2(b);
    if (d === 0) throw new Error('Cannot divide by a zero complex coefficient.');
    return { re: (a.re * b.re + a.im * b.im) / d, im: (a.im * b.re - a.re * b.im) / d };
}

function cacheKey(active) {
    requireVisibleViewport(zPlaneParams, 'Feature-detection viewport');
    return `${active.signature}|${zPlaneParams.currentVisXRange.join(',')}|${zPlaneParams.currentVisYRange.join(',')}`;
}

const inRange = (p, xr, yr, pad) => p.re >= xr[0] - pad && p.re <= xr[1] + pad && p.im >= yr[0] - pad && p.im <= yr[1] + pad;
function unique(points, dist) {
    const out = [];
    for (const p of points) if (!out.some(o => Math.hypot(o.re - p.re, o.im - p.im) <= dist)) out.push(p);
    return out;
}

const activeNativeMap = (active, derivOrder = null) =>
    derivOrder === null ? nativeOptionsForActiveMap(active) : resolveNativeMapOptions(state.currentFunction, active.stage, derivOrder);

function lattice(range, offset, period, imaginary = false) {
    const out = [];
    for (let n = Math.ceil((range[0] - offset) / period); n <= Math.floor((range[1] - offset) / period); n++) {
        out.push(imaginary ? { re: 0, im: offset + n * period, order: 1 } : { re: offset + n * period, im: 0, order: 1 });
    }
    return out;
}

function mobiusFeatures() {
    const { mobiusA: a, mobiusB: b, mobiusC: c, mobiusD: d } = state;
    const det = sub(mul(a, d), mul(b, c));
    if (mag2(c) === 0 && mag2(d) === 0) throw new Error('Zero/pole analysis is undefined for a Möbius map with zero denominator.');
    if (mag2(det) === 0) {
        if (mag2(a) === 0 && mag2(b) === 0) throw new Error('The zero Möbius map has no isolated zeros.');
        return { zeros: [], poles: [] };
    }
    return {
        zeros: mag2(a) === 0 ? [] : [{ ...div({ re: -b.re, im: -b.im }, a), order: 1 }],
        poles: mag2(c) === 0 ? [] : [{ ...div({ re: -d.re, im: -d.im }, c), order: 1, residue: div({ re: -det.re, im: -det.im }, mul(c, c)) }]
    };
}

const ORIGIN_ZERO = () => ({ zeros: [{ re: 0, im: 0, order: 1 }], poles: [] });
const UNKNOWN_ZEROS = () => ({ zeros: null, poles: [] });
const SIMPLE_FEATURE_PLANS = Object.freeze({
    identity: ORIGIN_ZERO,
    asin: ORIGIN_ZERO,
    atan: ORIGIN_ZERO,
    exp: () => ({ zeros: [], poles: [] }),
    sin: (xr) => ({ zeros: lattice(xr, 0, Math.PI), poles: [] }),
    cos: (xr) => ({ zeros: lattice(xr, Math.PI / 2, Math.PI), poles: [] }),
    tan: (xr) => ({ zeros: lattice(xr, 0, Math.PI), poles: lattice(xr, Math.PI / 2, Math.PI).map(p => ({ ...p, residue: { re: -1, im: 0 } })) }),
    sec: (xr) => ({ zeros: [], poles: lattice(xr, Math.PI / 2, Math.PI).map(p => ({ ...p, residue: { re: -1 / Math.sin(p.re), im: 0 } })) }),
    sinh: (_xr, yr) => ({ zeros: lattice(yr, 0, Math.PI, true), poles: [] }),
    tanh: (_xr, yr) => ({ zeros: lattice(yr, 0, Math.PI, true), poles: lattice(yr, Math.PI / 2, Math.PI, true).map(p => ({ ...p, residue: { re: 1, im: 0 } })) }),
    ln: () => ({ zeros: [{ re: 1, im: 0, order: 1 }], poles: [] }),
    gamma: (xr) => {
        const poles = [];
        for (let n = 0, fact = 1; -n >= xr[0]; n++, fact *= n) {
            poles.push({ re: -n, im: 0, order: 1, residue: { re: (n % 2 ? -1 : 1) / fact, im: 0 } });
        }
        return { zeros: [], poles };
    },
    loggamma: UNKNOWN_ZEROS,
    bessel: UNKNOWN_ZEROS,
    power: () => {
        const n = state.fractionalPowerN;
        if (!Number.isInteger(n) || n === 0) return { zeros: [], poles: [] };
        return n > 0
            ? { zeros: [{ re: 0, im: 0, order: n }], poles: [] }
            : { zeros: [], poles: [{ re: 0, im: 0, order: -n, residue: { re: n === -1 ? 1 : 0, im: 0 } }] };
    },
    mobius: mobiusFeatures,
    polynomial: () => {
        if (state.polynomialCoeffs.every(c => mag2(c) === 0)) throw new Error('The zero polynomial has no isolated zeros.');
        return { zeros: findNativePolynomialRoots([...state.polynomialCoeffs].reverse(), { maxIterations: 1000, tolerance: 1e-7 }), poles: [] };
    },
    zeta: () => ({ zeros: state.zetaContinuationEnabled ? null : [], poles: [{ ...ZETA_POLE, order: 1, residue: { re: 1, im: 0 } }] })
});

function simpleFeaturePlan(xRange, yRange) {
    const fn = SIMPLE_FEATURE_PLANS[state.currentFunction];
    return fn ? fn(xRange, yRange) : null;
}

let criticalKey = null;
let zerosPolesKey = null;

export function findCriticalPoints() {
    if (!state.showCriticalPoints || (state.manifold3dViewEnabled && state.manifoldTransformationEnabled) || zPlaneParams.preciseViewport) {
        cancelComputeChannel('features-cp');
        state.criticalPoints = []; state.criticalValues = []; criticalKey = null; return;
    }
    const active = resolveActiveMap(), key = cacheKey(active);
    if (key === criticalKey) return;
    const xRange = zPlaneParams.currentVisXRange, yRange = zPlaneParams.currentVisYRange;
    const map = activeNativeMap(active);
    const simple = active.presentation === 'function' && !map.chainingEnabled && !map.taylor && !map.dynamicAggregate;
    const span = Math.max(xRange[1] - xRange[0], yRange[1] - yRange[0]);
    const merge = span * 1e-7;

    if (simple && ['exp', 'tan', 'ln'].includes(state.currentFunction)) {
        state.criticalPoints = []; state.criticalValues = []; criticalKey = key; return;
    }
    if (simple && ['sin', 'cos', 'sec'].includes(state.currentFunction)) {
        const points = [];
        const off = state.currentFunction === 'sin' ? 0.5 : 0;
        for (let n = Math.ceil(xRange[0] / Math.PI - off) - 1; n <= Math.floor(xRange[1] / Math.PI - off) + 1; n++) {
            points.push({ re: (n + off) * Math.PI, im: 0 });
        }
        state.criticalPoints = unique(points.filter(p => inRange(p, xRange, yRange, merge)), merge);
        const values = evaluateNativePoints(map, state.criticalPoints);
        state.criticalValues = values.values.map((v, i) => (values.valid[i] ? v : { re: NaN, im: NaN }));
        criticalKey = key;
        return;
    }

    const dMap = activeNativeMap(active, active.presentation === 'derivative' ? 2 : 1);
    const res = queryComputeChannel('features-cp', key, 'computeCriticalPointsTask', [{
        map, dMap, xRange, yRange, density: Math.min(32, CRITICAL_POINT_FIND_GRID_SIZE), span, merge
    }], {
        onReady: result => {
            state.criticalPoints = result.criticalPoints;
            state.criticalValues = result.criticalValues;
            criticalKey = key;
            requestUiRedraw();
        }
    });
    if (res.ready && res.value) {
        state.criticalPoints = res.value.criticalPoints;
        state.criticalValues = res.value.criticalValues;
        criticalKey = key;
    }
}

export function findZerosAndPoles() {
    if (!state.showZerosPoles || (state.manifold3dViewEnabled && state.manifoldTransformationEnabled) || zPlaneParams.preciseViewport) {
        cancelComputeChannel('features-zp');
        state.zeros = []; state.poles = []; zerosPolesKey = null; return;
    }
    const active = resolveActiveMap(), key = cacheKey(active);
    if (key === zerosPolesKey) return;
    const xRange = zPlaneParams.currentVisXRange, yRange = zPlaneParams.currentVisYRange;
    const span = Math.max(xRange[1] - xRange[0], yRange[1] - yRange[0]);
    const merge = span * 1e-7;
    const map = activeNativeMap(active);
    const simple = active.presentation === 'function' && !map.chainingEnabled && !map.taylor && !map.dynamicAggregate;
    const plan = simple ? simpleFeaturePlan(xRange, yRange) : null;

    if (plan && plan.zeros !== null && plan.poles !== null && !(simple && state.currentFunction === 'polynomial')) {
        state.zeros = unique(plan.zeros.filter(p => inRange(p, xRange, yRange, merge)), merge)
            .map(({ analysisRadius: _, ...p }) => ({ ...p, type: 'zero', order: p.order ?? 1, residue: null }));
        state.poles = unique(plan.poles.filter(p => inRange(p, xRange, yRange, merge)), merge).map(p => {
            const residue = p.residue ?? estimateNativeResidue(map, p, p.analysisRadius, 160);
            const { analysisRadius: _, ...rest } = p;
            return { ...rest, type: 'pole', order: p.order ?? 1, residue };
        });
        zerosPolesKey = key;
        return;
    }

    const density = Math.min(32, ZERO_POLE_GRID_SIZE), candDist = span / (density * 120);
    const res = queryComputeChannel('features-zp', key, 'computeZerosAndPolesTask', [{
        map,
        baseMap: !plan && active.presentation === 'derivative' ? activeNativeMap(active, 0) : null,
        planZeros: plan ? plan.zeros : null,
        planPoles: plan ? plan.poles : null,
        xRange, yRange, density, candDist, span, merge,
        addTrivialZetaZeros: Boolean(simple && state.currentFunction === 'zeta' && state.zetaContinuationEnabled),
        certZeroPoly: Boolean(simple && state.currentFunction === 'polynomial')
    }], {
        onReady: result => {
            state.zeros = result.zeros;
            state.poles = result.poles;
            zerosPolesKey = key;
            requestUiRedraw();
        }
    });
    if (res.ready && res.value) {
        state.zeros = res.value.zeros;
        state.poles = res.value.poles;
        zerosPolesKey = key;
    }
}
