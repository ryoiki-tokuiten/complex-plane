import { state, subscribeState } from '../store/state.js';
import { DEFAULT_TAYLOR_SERIES_CENTER, MAX_POLY_DEGREE } from '../constants/numerical.js';
import { normalizeDomainDynamicsChainCount } from '../constants/domain-dynamics.js';
import {
    computeNativeTaylorCoefficients, evaluateNativeAlgebraic, evaluateNativePoints, nativeMapOptions
} from './complex-engine.js';
import { requireFiniteComplex, isFiniteComplex } from '../utils/numeric-contracts.js';
import { CPU_COMPLEX_OPS, isComplexBaseE } from '../math/expression/gpu-bytecode.js';

const INVALID = Object.freeze({ re: NaN, im: NaN });
const ENTIRE_FUNCTIONS = new Set(['identity', 'exp', 'sin', 'cos', 'sinh', 'polynomial']);

const profileCache = new Map();
const taylorCache = { key: null, coefficients: null };
let cacheDirty = true;
let activeTransformProvider = null;

export const MAP_RUNTIME_STATE_KEYS = Object.freeze([
    'currentFunction', 'mapPresentation', 'mobiusA', 'mobiusB', 'mobiusC', 'mobiusD',
    'polynomialN', 'polynomialCoeffs', 'fractionalPowerN', 'expBase', 'logBase', 'besselOrder',
    'branchCutAngle', 'zetaContinuationEnabled', 'chainingEnabled', 'chainingMode', 'chainSeed',
    'chainCount', 'progressiveIterationEnabled', 'progressiveIterationStep',
    'algebraicChainingEnabled', 'algebraicChainingZExpr', 'algebraicChainingTerms',
    'taylorSeriesEnabled', 'taylorSeriesOrder', 'taylorSeriesCenter', 'taylorSeriesConvergenceRadius', 'dynamicPlotting'
]);

subscribeState(() => { cacheDirty = true; profileCache.clear(); }, MAP_RUNTIME_STATE_KEYS);

const asPoint = (re, im) => re && typeof re === 'object' ? { re: Number(re.re), im: Number(re.im) } : { re: Number(re), im: Number(im) };

function evaluateMap(options, point) {
    const res = evaluateNativePoints(options, [point]);
    return res.valid[0] ? res.values[0] : { ...INVALID };
}

function wrapNativeTransform(metadata, evalFn) {
    Object.defineProperty(evalFn, 'nativeMapOptions', { value: metadata });
    return evalFn;
}

function nativeTransform(functionKey) {
    const meta = Object.freeze({ functionKey, chainingEnabled: false, chainCount: 1, derivativeOrder: 0 });
    return wrapNativeTransform(meta, (re, im, ctx = null) => {
        const pt = asPoint(re, im);
        if (!isFiniteComplex(pt)) return { ...INVALID };
        const opts = nativeMapOptions(state, meta);
        if (functionKey === 'algebraic_chaining' && ctx?.c) {
            const res = evaluateNativeAlgebraic(opts, [pt], [asPoint(ctx.c)]);
            return res.valid[0] ? res.values[0] : { ...INVALID };
        }
        return evaluateMap(opts, pt);
    });
}

export const transformFunctions = Object.freeze(Object.fromEntries([
    'identity', 'sin', 'cos', 'tan', 'sec', 'exp', 'ln', 'sinh', 'tanh', 'asin', 'atan',
    'gamma', 'loggamma', 'bessel', 'power', 'mobius', 'zeta', 'polynomial', 'algebraic_chaining'
].map(k => [k, nativeTransform(k)])));

const numKey = v => { if (!Number.isFinite(v)) throw new Error(`Native map profile requires a finite number: ${v}.`); return v.toFixed(12); };
const cplxKey = v => { if (!isFiniteComplex(v)) throw new Error('Native map profile requires a finite complex value.'); return `${numKey(v.re)},${numKey(v.im)}`; };

function appendMobius(parts, p = '') {
    parts.push(`${p}a:${cplxKey(state.mobiusA)}`, `${p}b:${cplxKey(state.mobiusB)}`, `${p}c:${cplxKey(state.mobiusC)}`, `${p}d:${cplxKey(state.mobiusD)}`);
}

function appendPolynomial(parts, p = '') {
    const deg = state.polynomialN;
    if (!Number.isInteger(deg) || deg < 0 || deg > MAX_POLY_DEGREE) throw new Error(`Native polynomial degree must be an integer from 0 to ${MAX_POLY_DEGREE}.`);
    parts.push(`${p}n:${deg}`);
    for (let i = 0; i <= deg; i++) parts.push(`${p}p${i}:${cplxKey(state.polynomialCoeffs?.[i])}`);
}

function serializeAlgebraicTerms(terms) {
    if (!Array.isArray(terms)) throw new Error('Native algebraic terms must be an array.');
    return terms.map((t, ti) => {
        if (!Array.isArray(t?.factors)) throw new Error(`Native algebraic term ${ti} requires factors.`);
        return [ti, cplxKey(t.coeff), ...t.factors.map((f, fi) => {
            if (!f || typeof f.func !== 'string' || typeof f.chainedFunc !== 'string') throw new Error(`Native algebraic factor ${ti}:${fi} is malformed.`);
            return `${fi}:${f.func}:${f.chainedFunc}:${numKey(f.power)}:${f.reciprocal ? 1 : 0}:${f.log ? 1 : 0}:${f.exp ? 1 : 0}`;
        })].join('|');
    }).join('||');
}

export function buildMappedTransformProfileKey(functionKey = state.currentFunction) {
    const parts = [
        `f:${functionKey}`, `zetaC:${state.zetaContinuationEnabled ? 1 : 0}`, `frac:${numKey(state.fractionalPowerN)}`,
        `expBase:${cplxKey(state.expBase)}`, `logBase:${cplxKey(state.logBase)}`,
        `besselOrder:${cplxKey(state.besselOrder)}`, `branch:${numKey(state.branchCutAngle)}`
    ];
    if (functionKey === 'mobius') appendMobius(parts);
    else if (functionKey === 'polynomial') appendPolynomial(parts);
    else if (functionKey === 'algebraic_chaining') {
        const terms = state.algebraicChainingTerms;
        parts.push(`algOn:${state.algebraicChainingEnabled ? 1 : 0}`, `alg:${serializeAlgebraicTerms(terms)}`, `algZ:${state.algebraicChainingZExpr}`);
        const uses = k => terms.some(t => t.factors.some(f => f?.func === k || f?.chainedFunc === k));
        if (uses('mobius')) appendMobius(parts, 'algM');
        if (uses('polynomial')) appendPolynomial(parts, 'algP');
    }
    return parts.join('|');
}

export function getMappedTransformProfile(functionKey = state.currentFunction, transform = null) {
    if (cacheDirty) { profileCache.clear(); cacheDirty = false; }
    const resolved = transform === null ? transformFunctions[functionKey] : transform;
    if (typeof resolved !== 'function') throw new Error(`Unknown native transform profile: ${functionKey}.`);
    if (!resolved.nativeMapOptions) throw new Error(`Transform ${functionKey} is not owned by the native engine.`);
    const meta = resolved.nativeMapOptions;
    const key = `${buildMappedTransformProfileKey(functionKey)}|s:${meta.stage ?? 0}|d:${meta.derivativeOrder ?? 0}|c:${meta.chainingEnabled ? meta.chainCount : 0}|t:${meta.taylor ? 1 : 0}`;
    if (profileCache.has(key)) return profileCache.get(key);
    const metadata = { ...meta, functionKey };
    const profile = { functionKey, transformFunc: resolved, nativeMapOptions: metadata, renderCacheOwner: resolved, isConstant: false, constantValue: null };
    profileCache.set(key, profile);
    return profile;
}

export function setActiveTransformProvider(provider) {
    if (typeof provider !== 'function') throw new Error('Active transform provider must be a function.');
    activeTransformProvider = provider;
}

function getTaylorContourRadius(center) {
    const cfg = Number.isFinite(state.taylorSeriesConvergenceRadius) ? state.taylorSeriesConvergenceRadius : null;
    if (cfg !== null) return cfg <= 1e-12 ? 0 : Math.min(1.25, cfg * 0.45);
    const pt = asPoint(center);
    return Math.max(0.25, Math.min(1.25, Math.max(1, Math.abs(pt.re), Math.abs(pt.im)) * 0.35));
}

const taylorNum = v => (Number.isFinite(v) ? v.toFixed(9) : `${v}`);

function buildTaylorSeriesCoefficientCacheKey(functionKey, center, order) {
    const pt = asPoint(center);
    const parts = [
        `f:${functionKey}`, `order:${order}`, `z0r:${taylorNum(pt.re)}`, `z0i:${taylorNum(pt.im)}`,
        `radius:${taylorNum(getTaylorContourRadius(pt))}`, buildMappedTransformProfileKey(functionKey)
    ];
    if (functionKey === 'algebraic_chaining') {
        const p = requireFiniteComplex(pt, 'Taylor cache center');
        parts.push(`centerr:${taylorNum(p.re)}`, `centeri:${taylorNum(p.im)}`);
    }
    return parts.join('|');
}

function buildTwoTermTaylor(c0, c1, order, sign) {
    const out = [c0];
    if (order >= 1) out.push(c1);
    for (let k = 2; k <= order; k++) {
        const prev = out[k - 2];
        const scale = sign / (k * (k - 1));
        out.push({ re: prev.re * scale, im: prev.im * scale });
    }
    return out;
}

function branchLog(z, cutAngle) {
    if (z.re === 0 && z.im === 0) return { re: NaN, im: NaN };
    let arg = Math.atan2(z.im, z.re);
    const twoPi = 2 * Math.PI;
    while (arg > cutAngle) arg -= twoPi;
    while (arg <= cutAngle - twoPi) arg += twoPi;
    return { re: Math.log(Math.hypot(z.re, z.im)), im: arg };
}

const ANALYTICAL_TAYLOR_COEFFS = Object.freeze({
    identity: (z0, n) => Array.from({ length: n + 1 }, (_, k) => (k === 0 ? { re: z0.re, im: z0.im } : k === 1 ? { re: 1, im: 0 } : { re: 0, im: 0 })),
    sin: (z0, n) => buildTwoTermTaylor(CPU_COMPLEX_OPS.sin(z0), CPU_COMPLEX_OPS.cos(z0), n, -1),
    cos: (z0, n) => {
        const s = CPU_COMPLEX_OPS.sin(z0);
        return buildTwoTermTaylor(CPU_COMPLEX_OPS.cos(z0), { re: -s.re, im: -s.im }, n, -1);
    },
    sinh: (z0, n) => buildTwoTermTaylor(CPU_COMPLEX_OPS.sinh(z0), CPU_COMPLEX_OPS.cosh(z0), n, 1),
    exp: (z0, n) => {
        const base = state.expBase;
        if (!isFiniteComplex(base)) return null;
        const useE = isComplexBaseE(base);
        const lam = useE ? { re: 1, im: 0 } : CPU_COMPLEX_OPS.ln(base);
        if (!isFiniteComplex(lam)) return null;
        const c0 = CPU_COMPLEX_OPS.exp(useE ? z0 : CPU_COMPLEX_OPS.mul(z0, lam));
        const out = [c0];
        for (let k = 1; k <= n; k++) {
            const p = CPU_COMPLEX_OPS.mul(out[k - 1], lam);
            out.push({ re: p.re / k, im: p.im / k });
        }
        return out;
    },
    ln: (z0, n) => {
        if ((z0.re === 0 && z0.im === 0) || !isFiniteComplex(state.logBase)) return null;
        const logZ0 = branchLog(z0, state.branchCutAngle);
        const useE = isComplexBaseE(state.logBase);
        const invLogBase = useE ? { re: 1, im: 0 } : CPU_COMPLEX_OPS.div({ re: 1, im: 0 }, CPU_COMPLEX_OPS.ln(state.logBase));
        if (!isFiniteComplex(invLogBase)) return null;
        const out = [useE ? logZ0 : CPU_COMPLEX_OPS.mul(logZ0, invLogBase)];
        const q = CPU_COMPLEX_OPS.div({ re: -1, im: 0 }, z0);
        let p = CPU_COMPLEX_OPS.div(invLogBase, z0);
        for (let k = 1; k <= n; k++) {
            out.push({ re: p.re / k, im: p.im / k });
            if (k < n) p = CPU_COMPLEX_OPS.mul(p, q);
        }
        return out;
    },
    power: (z0, n) => {
        if (z0.re === 0 && z0.im === 0) return null;
        const alpha = state.fractionalPowerN;
        const logZ0 = branchLog(z0, state.branchCutAngle);
        const out = [CPU_COMPLEX_OPS.exp({ re: alpha * logZ0.re, im: alpha * logZ0.im })];
        const invZ0 = CPU_COMPLEX_OPS.div({ re: 1, im: 0 }, z0);
        for (let k = 1; k <= n; k++) {
            const scale = (alpha - (k - 1)) / k;
            const prev = out[k - 1];
            out.push(CPU_COMPLEX_OPS.mul({ re: prev.re * scale, im: prev.im * scale }, invZ0));
        }
        return out;
    },
    mobius: (z0, n) => {
        const { mobiusA: a, mobiusB: b, mobiusC: c, mobiusD: d } = state;
        const denom = CPU_COMPLEX_OPS.add(CPU_COMPLEX_OPS.mul(c, z0), d);
        if (denom.re === 0 && denom.im === 0) return null;
        const num = CPU_COMPLEX_OPS.add(CPU_COMPLEX_OPS.mul(a, z0), b);
        const out = [CPU_COMPLEX_OPS.div(num, denom)];
        const det = CPU_COMPLEX_OPS.sub(CPU_COMPLEX_OPS.mul(a, d), CPU_COMPLEX_OPS.mul(b, c));
        let term = CPU_COMPLEX_OPS.div(det, CPU_COMPLEX_OPS.mul(denom, denom));
        const ratio = CPU_COMPLEX_OPS.div({ re: -c.re, im: -c.im }, denom);
        for (let k = 1; k <= n; k++) {
            out.push(term);
            if (k < n) term = CPU_COMPLEX_OPS.mul(term, ratio);
        }
        return out;
    }
});

export function computeTaylorSeriesCoefficients(functionKey, center, order) {
    if (!transformFunctions[functionKey]) throw new Error(`Unknown native Taylor transform: ${functionKey}.`);
    const pt = asPoint(center);
    const key = buildTaylorSeriesCoefficientCacheKey(functionKey, pt, order);
    if (taylorCache.key === key) return taylorCache.coefficients;
    const radius = getTaylorContourRadius(pt);
    if (!(radius > 0)) throw new Error('Taylor approximation requires a positive contour radius.');
    const n = Number(order);
    let coefficients = null;
    const analytic = ANALYTICAL_TAYLOR_COEFFS[functionKey];
    if (analytic && isFiniteComplex(pt) && Number.isInteger(n) && n >= 0 && n <= 128) {
        const exact = analytic(pt, n);
        if (exact && exact.every(isFiniteComplex)) coefficients = exact;
    }
    if (!coefficients) {
        coefficients = computeNativeTaylorCoefficients(
            nativeMapOptions(state, { functionKey, chainingEnabled: false, chainCount: 1, derivativeOrder: 0 }),
            pt, radius, order
        );
    }
    taylorCache.key = key;
    taylorCache.coefficients = coefficients;
    return coefficients;
}

function createTaylorApproximationTransform(functionKey, center, order) {
    const pt = asPoint(center);
    if (!(getTaylorContourRadius(pt) > 0)) {
        const meta = {
            functionKey, chainingEnabled: false, chainCount: 1, derivativeOrder: 0,
            taylor: { center: pt, radius: 0, coefficients: [{ re: NaN, im: NaN }] }
        };
        return wrapNativeTransform(meta, () => ({ ...INVALID }));
    }
    const coefficients = computeTaylorSeriesCoefficients(functionKey, pt, order);
    const meta = {
        functionKey, chainingEnabled: false, chainCount: 1, derivativeOrder: 0,
        taylor: { center: pt, radius: state.taylorSeriesConvergenceRadius, coefficients }
    };
    return wrapNativeTransform(meta, (re, im) => evaluateMap(nativeMapOptions(state, meta), asPoint(re, im)));
}

function getEffectiveBaseTransformFunction(functionKey = state.currentFunction) {
    let fn = transformFunctions[functionKey];
    if (!fn) throw new Error(`Unknown native transform: ${functionKey}.`);
    if (state.taylorSeriesEnabled) fn = createTaylorApproximationTransform(functionKey, state.taylorSeriesCenter, state.taylorSeriesOrder);
    if (activeTransformProvider) {
        const provided = activeTransformProvider({ funcKey: functionKey, baseFunc: fn, state });
        if (typeof provided !== 'function' || !provided.nativeMapOptions) throw new Error('Active transform providers must return a native transform.');
        fn = provided;
    }
    return fn;
}

function stageTransform(functionKey, stage) {
    if (!Number.isInteger(stage) || stage < 0 || stage >= 3000) throw new Error('Native map stage must be an integer from zero through 2999.');
    const base = getEffectiveBaseTransformFunction(functionKey);
    if (!state.chainingEnabled) {
        if (stage !== 0) throw new Error('Unchained native maps expose only stage zero.');
        return base;
    }
    const meta = { ...base.nativeMapOptions, functionKey, chainingEnabled: true, chainCount: stage + 1, derivativeOrder: 0, stage };
    return wrapNativeTransform(meta, (re, im) => evaluateMap(nativeMapOptions(state, meta), asPoint(re, im)));
}

function getChainedStageTransformFunction(functionKey = state.currentFunction, stageIndex = 0) {
    if (!Number.isInteger(stageIndex) || stageIndex < 0) throw new Error('Native map stage must be a non-negative integer.');
    return stageTransform(functionKey, normalizeDomainDynamicsChainCount(stageIndex + 1) - 1);
}

export function resolveNativeMapOptions(functionKey = state.currentFunction, stageIndex = 0, derivativeOrder = 0) {
    const fn = getChainedStageTransformFunction(functionKey, stageIndex);
    if (!fn?.nativeMapOptions) throw new Error(`Active transform ${functionKey} is not owned by the native engine.`);
    return nativeMapOptions(state, { ...fn.nativeMapOptions, functionKey, stage: stageIndex, derivativeOrder });
}

export function nativeOptionsForActiveMap(map) {
    const meta = map?.evaluate?.nativeMapOptions;
    if (!meta || !Number.isInteger(map.stage) || (map.presentation !== 'function' && map.presentation !== 'derivative')) {
        throw new Error('Rendering requires a resolved native active map.');
    }
    return nativeMapOptions(state, { ...meta, stage: map.stage, derivativeOrder: map.presentation === 'derivative' ? 1 : 0 });
}

const SINGULARITY_DISTANCE = Object.freeze({
    tan: (c, d) => d((Math.round(c.re / Math.PI - 0.5) + 0.5) * Math.PI, 0),
    sec: (c, d) => d((Math.round(c.re / Math.PI - 0.5) + 0.5) * Math.PI, 0),
    tanh: (c, d) => d(0, (Math.round(c.im / Math.PI - 0.5) + 0.5) * Math.PI),
    ln: (_, d) => d(0, 0),
    asin: (_, d) => Math.min(d(1, 0), d(-1, 0)),
    atan: (_, d) => Math.min(d(0, 1), d(0, -1)),
    gamma: (c, d) => d(-Math.max(0, Math.round(-c.re)), 0),
    loggamma: (c, d) => d(-Math.max(0, Math.round(-c.re)), 0),
    zeta: (_, d) => d(1, 0),
    power: (_, d) => (Number.isInteger(state.fractionalPowerN) && state.fractionalPowerN >= 0 ? Infinity : d(0, 0)),
    mobius: (_, d) => {
        const { mobiusC: c, mobiusD: dm } = state;
        const c2 = c.re * c.re + c.im * c.im;
        return c2 === 0 ? Infinity : d(-(dm.re * c.re + dm.im * c.im) / c2, -(dm.im * c.re - dm.re * c.im) / c2);
    }
});

function nearestKnownSingularityDistance(functionKey, center) {
    const fn = SINGULARITY_DISTANCE[functionKey];
    return fn ? fn(center, (re, im) => Math.hypot(center.re - re, center.im - im)) : null;
}

export function updateTaylorSeriesCenterAndRadius() {
    const center = state.taylorSeriesCustomCenter
        ? { re: state.taylorSeriesCustomCenter.re, im: state.taylorSeriesCustomCenter.im }
        : { ...DEFAULT_TAYLOR_SERIES_CENTER };
    if (state.taylorSeriesCenter.re !== center.re || state.taylorSeriesCenter.im !== center.im) state.taylorSeriesCenter = center;
    if (!Array.isArray(state.poles)) throw new Error('Taylor analysis requires a poles array.');
    let minDist = Infinity;
    for (const p of state.poles) {
        if (isFiniteComplex(p)) minDist = Math.min(minDist, Math.hypot(p.re - center.re, p.im - center.im));
    }
    const analytical = nearestKnownSingularityDistance(state.currentFunction, center);
    if (analytical !== null && Number.isFinite(analytical)) minDist = Math.min(minDist, analytical);
    let radius = Number.isFinite(minDist)
        ? (minDist < 1e-12 ? 0 : minDist)
        : (ENTIRE_FUNCTIONS.has(state.currentFunction) || analytical === Infinity ? Infinity : null);
    if (state.taylorSeriesConvergenceRadius !== radius) state.taylorSeriesConvergenceRadius = radius;
}
