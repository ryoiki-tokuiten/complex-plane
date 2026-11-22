import { state, subscribeState, getEffectiveChainCount } from '../store/state.js';
import { DEFAULT_TAYLOR_SERIES_CENTER, MAX_POLY_DEGREE } from '../constants/numerical.js';
import { normalizeDomainDynamicsChainCount } from '../constants/domain-dynamics.js';
import {
    computeNativeTaylorCoefficients, evaluateNativeAlgebraic, evaluateNativePoints, nativeMapOptions
} from './complex-engine.js';
import { requireFiniteComplex, isFiniteComplex } from '../utils/numeric-contracts.js';

const INVALID = Object.freeze({ re: NaN, im: NaN });
const ENTIRE_FUNCTIONS = new Set(['identity', 'exp', 'sin', 'cos', 'sinh', 'polynomial']);

const profileCache = new Map();
const chainedCache = new Map();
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

subscribeState(() => { cacheDirty = true; profileCache.clear(); chainedCache.clear(); }, MAP_RUNTIME_STATE_KEYS);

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
    if (cacheDirty) { profileCache.clear(); chainedCache.clear(); cacheDirty = false; }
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
    chainedCache.clear();
}

export function getTaylorContourRadius(center) {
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

export function computeTaylorSeriesCoefficients(functionKey, center, order) {
    if (!transformFunctions[functionKey]) throw new Error(`Unknown native Taylor transform: ${functionKey}.`);
    const pt = asPoint(center);
    const key = buildTaylorSeriesCoefficientCacheKey(functionKey, pt, order);
    if (taylorCache.key === key) return taylorCache.coefficients;
    const radius = getTaylorContourRadius(pt);
    if (!(radius > 0)) throw new Error('Taylor approximation requires a positive contour radius.');
    const coefficients = computeNativeTaylorCoefficients(
        nativeMapOptions(state, { functionKey, chainingEnabled: false, chainCount: 1, derivativeOrder: 0 }),
        pt, radius, order
    );
    taylorCache.key = key;
    taylorCache.coefficients = coefficients;
    return coefficients;
}

export function createTaylorApproximationTransform(functionKey, center, order) {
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

export function getChainedTransformFunction(functionKey = state.currentFunction) {
    const chainCount = normalizeDomainDynamicsChainCount(getEffectiveChainCount(state));
    const key = `${functionKey}|${buildMappedTransformProfileKey(functionKey)}|${state.chainingEnabled ? 1 : 0}|${state.chainingMode}|${state.chainSeed?.re}|${state.chainSeed?.im}|${chainCount}|${state.taylorSeriesEnabled ? 1 : 0}|${state.taylorSeriesConvergenceRadius}`;
    if (chainedCache.has(key)) return chainedCache.get(key);
    const fn = state.chainingEnabled ? stageTransform(functionKey, chainCount - 1) : getEffectiveBaseTransformFunction(functionKey);
    chainedCache.set(key, fn);
    return fn;
}

function nearestKnownSingularityDistance(functionKey, center) {
    const dist = (re, im) => Math.hypot(center.re - re, center.im - im);
    switch (functionKey) {
        case 'tan':
        case 'sec': {
            const k = Math.round(center.re / Math.PI - 0.5);
            return dist((k + 0.5) * Math.PI, 0);
        }
        case 'tanh': {
            const k = Math.round(center.im / Math.PI - 0.5);
            return dist(0, (k + 0.5) * Math.PI);
        }
        case 'ln':
            return dist(0, 0);
        case 'asin':
            return Math.min(dist(1, 0), dist(-1, 0));
        case 'atan':
            return Math.min(dist(0, 1), dist(0, -1));
        case 'gamma':
        case 'loggamma': {
            const n = Math.max(0, Math.round(-center.re));
            return dist(-n, 0);
        }
        case 'zeta':
            return dist(1, 0);
        case 'power': {
            const p = state.fractionalPowerN;
            return Number.isInteger(p) && p >= 0 ? Infinity : dist(0, 0);
        }
        case 'mobius': {
            const c = state.mobiusC, d = state.mobiusD;
            const c2 = c.re * c.re + c.im * c.im;
            if (c2 === 0) return Infinity;
            return dist(-(d.re * c.re + d.im * c.im) / c2, -(d.im * c.re - d.re * c.im) / c2);
        }
        default:
            return null;
    }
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
