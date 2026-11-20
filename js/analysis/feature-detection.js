import { state, zPlaneParams } from '../store/state.js';
import { resolveActiveMap } from '../math/active-map.js';
import { estimateNativeResidue, evaluateNativePoints, findNativePolynomialRoots, findNativePreimages } from '../native/complex-engine.js';
import { nativeOptionsForActiveMap, resolveNativeMapOptions } from '../native/map-runtime.js';
import { CRITICAL_POINT_FIND_GRID_SIZE, TWO_PI, ZERO_POLE_GRID_SIZE, ZETA_POLE } from '../constants/numerical.js';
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

function simpleFeaturePlan(xRange, yRange) {
    const real = (off = 0) => lattice(xRange, off, Math.PI);
    const imag = (off = 0) => lattice(yRange, off, Math.PI, true);
    switch (state.currentFunction) {
        case 'identity': case 'asin': case 'atan': return { zeros: [{ re: 0, im: 0, order: 1 }], poles: [] };
        case 'exp': return { zeros: [], poles: [] };
        case 'sin': return { zeros: real(), poles: [] };
        case 'cos': return { zeros: real(Math.PI / 2), poles: [] };
        case 'tan': return { zeros: real(), poles: real(Math.PI / 2).map(p => ({ ...p, residue: { re: -1, im: 0 } })) };
        case 'sec': return { zeros: [], poles: real(Math.PI / 2).map(p => ({ ...p, residue: { re: -1 / Math.sin(p.re), im: 0 } })) };
        case 'sinh': return { zeros: imag(), poles: [] };
        case 'tanh': return { zeros: imag(), poles: imag(Math.PI / 2).map(p => ({ ...p, residue: { re: 1, im: 0 } })) };
        case 'ln': return { zeros: [{ re: 1, im: 0, order: 1 }], poles: [] };
        case 'gamma': {
            const poles = [];
            for (let n = 0, fact = 1; -n >= xRange[0]; n++, fact *= n) {
                poles.push({ re: -n, im: 0, order: 1, residue: { re: (n % 2 ? -1 : 1) / fact, im: 0 } });
            }
            return { zeros: [], poles };
        }
        case 'loggamma': case 'bessel': return { zeros: null, poles: [] };
        case 'power': {
            const n = state.fractionalPowerN;
            if (!Number.isInteger(n) || n === 0) return { zeros: [], poles: [] };
            return n > 0
                ? { zeros: [{ re: 0, im: 0, order: n }], poles: [] }
                : { zeros: [], poles: [{ re: 0, im: 0, order: -n, residue: { re: n === -1 ? 1 : 0, im: 0 } }] };
        }
        case 'mobius': return mobiusFeatures();
        case 'polynomial':
            if (state.polynomialCoeffs.every(c => mag2(c) === 0)) throw new Error('The zero polynomial has no isolated zeros.');
            return { zeros: findNativePolynomialRoots([...state.polynomialCoeffs].reverse(), { maxIterations: 1000, tolerance: 1e-7 }), poles: [] };
        case 'zeta':
            return { zeros: state.zetaContinuationEnabled ? null : [], poles: [{ ...ZETA_POLE, order: 1, residue: { re: 1, im: 0 } }] };
        default: return null;
    }
}

function winding(values, valid, start, count) {
    for (let i = 0; i < count; i++) if (!valid[start + i]) return null;
    let prev = Math.atan2(values[start + count - 1].im, values[start + count - 1].re), total = 0;
    for (let i = 0; i < count; i++) {
        const v = values[start + i];
        if (v.re === 0 && v.im === 0) return null;
        const angle = Math.atan2(v.im, v.re);
        let d = angle - prev;
        if (d > Math.PI) d -= TWO_PI; else if (d < -Math.PI) d += TWO_PI;
        total += d; prev = angle;
    }
    const turns = total / TWO_PI, integer = Math.round(turns);
    return Math.abs(turns - integer) <= 0.08 ? integer : null;
}

function certifyCandidates(map, candidates, allCandidates, sign, span) {
    if (!candidates.length) return [];
    const samples = 48, points = [];
    const radii = candidates.map(c => {
        let r = span / 300;
        for (const o of allCandidates) {
            const d = Math.hypot(c.re - o.re, c.im - o.im);
            if (d > 0) r = Math.min(r, d / 3);
        }
        return Math.max(span * 1e-7, r);
    });
    candidates.forEach((c, i) => {
        for (const scale of [1, 0.5]) {
            for (let s = 0; s < samples; s++) {
                const a = (s / samples) * TWO_PI;
                points.push({ re: c.re + radii[i] * scale * Math.cos(a), im: c.im + radii[i] * scale * Math.sin(a) });
            }
        }
    });
    const ev = evaluateNativePoints(map, points);
    return candidates.flatMap((c, i) => {
        const off = i * samples * 2;
        const outer = winding(ev.values, ev.valid, off, samples);
        const inner = winding(ev.values, ev.valid, off + samples, samples);
        return outer !== null && outer === inner && Math.sign(outer) === sign
            ? [{ ...c, order: Math.abs(outer), analysisRadius: radii[i] * 0.5 }]
            : [];
    });
}

let criticalKey = null;
let zerosPolesKey = null;

export function findCriticalPoints() {
    if (!state.showCriticalPoints || (state.manifold3dViewEnabled && state.manifoldTransformationEnabled) || zPlaneParams.preciseViewport) {
        state.criticalPoints = []; state.criticalValues = []; criticalKey = null; return;
    }
    const active = resolveActiveMap(), key = cacheKey(active);
    if (key === criticalKey) return;
    const xRange = zPlaneParams.currentVisXRange, yRange = zPlaneParams.currentVisYRange;
    const map = activeNativeMap(active);
    const simple = active.presentation === 'function' && !map.chainingEnabled && !map.taylor && !map.dynamicAggregate;
    const span = Math.max(xRange[1] - xRange[0], yRange[1] - yRange[0]);
    const merge = Math.max(1e-8, span * 1e-7);

    let points = [];
    if (simple && ['exp', 'tan', 'ln'].includes(state.currentFunction)) {
        points = [];
    } else if (simple && ['sin', 'cos', 'sec'].includes(state.currentFunction)) {
        const off = state.currentFunction === 'sin' ? 0.5 : 0;
        for (let n = Math.ceil(xRange[0] / Math.PI - off) - 1; n <= Math.floor(xRange[1] / Math.PI - off) + 1; n++) {
            points.push({ re: (n + off) * Math.PI, im: 0 });
        }
    } else {
        const dMap = activeNativeMap(active, active.presentation === 'derivative' ? 2 : 1);
        const raw = findNativePreimages({ map: dMap, target: { re: 0, im: 0 }, xRange, yRange, density: Math.min(32, CRITICAL_POINT_FIND_GRID_SIZE), maxIterations: 30 });
        points = certifyCandidates(dMap, raw, raw, 1, span);
    }
    state.criticalPoints = unique(points.filter(p => inRange(p, xRange, yRange, merge)), merge).map(({ analysisRadius: _, ...p }) => p);
    const values = evaluateNativePoints(map, state.criticalPoints);
    state.criticalValues = values.values.map((v, i) => (values.valid[i] ? v : { re: NaN, im: NaN }));
    criticalKey = key;
}

export function findZerosAndPoles() {
    if (!state.showZerosPoles || (state.manifold3dViewEnabled && state.manifoldTransformationEnabled) || zPlaneParams.preciseViewport) {
        state.zeros = []; state.poles = []; zerosPolesKey = null; return;
    }
    const active = resolveActiveMap(), key = cacheKey(active);
    if (key === zerosPolesKey) return;
    const xRange = zPlaneParams.currentVisXRange, yRange = zPlaneParams.currentVisYRange;
    const span = Math.max(xRange[1] - xRange[0], yRange[1] - yRange[0]);
    const merge = Math.max(1e-8, span * 1e-7);
    const map = activeNativeMap(active);
    const simple = active.presentation === 'function' && !map.chainingEnabled && !map.taylor && !map.dynamicAggregate;
    const plan = simple ? simpleFeaturePlan(xRange, yRange) : null;
    const density = Math.min(32, ZERO_POLE_GRID_SIZE), candDist = span / (density * 120);
    const search = (inverseOutput, m = map) => findNativePreimages({ map: m, target: { re: 0, im: 0 }, xRange, yRange, density, maxIterations: 30, inverseOutput });

    let zeroCands = plan?.zeros ?? search(false);
    if (simple && state.currentFunction === 'polynomial') zeroCands = unique(zeroCands, candDist);
    let poleCands = plan?.poles ?? search(true);
    if (!plan && active.presentation === 'derivative') poleCands = unique([...search(true, activeNativeMap(active, 0)), ...poleCands], candDist);

    const all = [...zeroCands, ...poleCands];
    let zeros = (plan?.zeros === null || !plan || (simple && state.currentFunction === 'polynomial'))
        ? certifyCandidates(map, zeroCands, all, 1, span) : zeroCands;
    const poles = (plan?.poles === null || !plan) ? certifyCandidates(map, poleCands, all, -1, span) : poleCands;

    if (simple && state.currentFunction === 'zeta' && state.zetaContinuationEnabled) {
        for (let r = -2; r >= Math.floor(xRange[0]); r -= 2) {
            if (r <= xRange[1]) {
                zeros = zeros.filter(p => Math.hypot(p.re - r, p.im) > candDist);
                zeros.push({ re: r, im: 0, order: 1 });
            }
        }
    }
    state.zeros = unique(zeros.filter(p => inRange(p, xRange, yRange, merge)), merge)
        .map(({ analysisRadius: _, ...p }) => ({ ...p, type: 'zero', order: p.order ?? 1, residue: null }));
    state.poles = unique(poles.filter(p => inRange(p, xRange, yRange, merge)), merge)
        .map(p => {
            const residue = p.residue ?? estimateNativeResidue(map, p, p.analysisRadius, 160);
            const { analysisRadius: _, ...rest } = p;
            return { ...rest, type: 'pole', order: p.order ?? 1, residue };
        });
    zerosPolesKey = key;
}
