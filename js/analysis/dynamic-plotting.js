import { context, state, mutateState, getEffectiveChainCount } from '../store/state.js';
import { buildMappedTransformProfileKey, setActiveTransformProvider, transformFunctions } from '../native/map-runtime.js';
import { asComplex } from '../math/expression/index.js';
import {
    compileNativeDynamicAggregate, evaluateNativePoints, nativeMapOptions
} from '../native/complex-engine.js';
import { queryComputeChannel } from '../native/compute-scheduler.js';
import { generateDiscreteSource } from './discrete-sources.js';
import { freeParameterSymbols, generateSequenceBindingSeries, synchronizeSequenceBindings } from './sequence-bindings.js';
import { isFiniteComplex, requireFiniteComplex, requireInteger } from '../utils/numeric-contracts.js';

const RESULT_CACHE_LIMIT = 24;
const REDUCTION_STATUS = Object.freeze(['included', 'skipped', 'stopped', 'not-evaluated']);
const transformIds = new WeakMap();
let nextTransformId = 1;
let providerInstalled = false;

const mkPreset = (label, description, category, mode, source, termExpr, reductionKind = 'none', extra = {}) => Object.freeze({
    label, description, category,
    config: {
        mode, source, pointExpression: 'd',
        term: typeof termExpr === 'string'
            ? { kind: termExpr === 'selected(z)' ? 'selected-function' : 'expression', expression: termExpr, bindings: [] }
            : termExpr,
        reduction: { kind: reductionKind, invalidPolicy: 'stop' },
        ...extra
    }
});

const PRESETS = Object.freeze({
    custom: Object.freeze({ label: 'Custom', description: 'Continue from the current construction', category: 'Custom', config: {} }),
    integers_selected: mkPreset('Integers through selected function', 'Map integer inputs through the selected function', 'Maps', 'map', { kind: 'integers', count: 50, start: 1, step: 1, ordering: 'ascending' }, 'selected(z)'),
    arithmetic_progression: mkPreset('Arithmetic progression', 'Map d_j = 1 + 2j as a finite discrete sequence', 'Sequences', 'map', { kind: 'arithmetic', count: 50, start: 1, step: 2 }, 'z'),
    geometric_progression: mkPreset('Geometric progression', 'Map d_j = 2(1.15)^j and watch its growth', 'Sequences', 'map', { kind: 'geometric', count: 40, start: 2, ratio: 1.15 }, 'z'),
    harmonic_progression: mkPreset('Harmonic progression', 'Map d_j = 1/(1+j) as a reciprocal progression', 'Sequences', 'map', { kind: 'harmonic', count: 50, start: 1, step: 1 }, 'z'),
    primes_selected: mkPreset('Primes through selected function', 'Map rational primes through the selected function', 'Maps', 'map', { kind: 'primes', count: 50, min: 2, includeNegative: false }, 'selected(z)'),
    gaussian_primes_square: mkPreset('Gaussian primes under z^2', 'Square Gaussian primes and compare both planes', 'Maps', 'map', { kind: 'gaussian_primes', count: 120, bound: 20, associatePolicy: 'all', includeConjugates: true }, 'z^2'),
    basel: mkPreset('Basel series', 'Approximate pi^2/6 with reciprocal squares', 'Sums', 'aggregate', { kind: 'integers', count: 200, start: 1, step: 1, ordering: 'ascending' }, '1 / d^2', 'sum', { aggregateParameter: { re: 0, im: 0 } }),
    geometric: mkPreset('Geometric series', 'Explore a finite geometric sum as a function of s', 'Sums', 'aggregate', { kind: 'naturals', count: 80, start: 0, step: 1, ordering: 'ascending' }, 's^d', 'sum', { aggregateParameter: { re: 0.5, im: 0.2 } }),
    alternating_harmonic: mkPreset('Alternating harmonic', 'Build 1 - 1/2 + 1/3 - 1/4 + ...', 'Sums', 'aggregate', { kind: 'integers', count: 200, start: 1, step: 1, ordering: 'ascending' }, '(-1)^(d+1) / d', 'sum'),
    zeta_sum: mkPreset('Truncated zeta sum', 'Treat sum n^(-s) as a finite complex function', 'Sums', 'aggregate', { kind: 'integers', count: 100, start: 1, step: 1, ordering: 'ascending' }, 'd^(-s)', 'sum', { aggregateParameter: { re: 2, im: 0 } }),
    euler_product: mkPreset('Euler product for zeta', 'Multiply prime factors (1 - p^(-s))^(-1)', 'Products', 'aggregate', { kind: 'primes', count: 80, min: 2, includeNegative: false }, '1 / (1 - d^(-s))', 'product', { aggregateParameter: { re: 2, im: 0 } }),
    wallis_product: mkPreset('Wallis product', 'Approximate pi/2 with rational factors', 'Products', 'aggregate', { kind: 'integers', count: 150, start: 1, step: 1, ordering: 'ascending' }, '(4d^2) / (4d^2 - 1)', 'product'),
    exponential_series: mkPreset('Exponential power series', 'Build sum x^n/n! with independent rules for x and n', 'Symbolic', 'aggregate',
        { kind: 'naturals', count: 24, start: 0, step: 1, ordering: 'ascending' },
        { kind: 'expression', expression: 'x^n / n!', bindings: [{ symbol: 'x', kind: 'parameter', value: { re: 1, im: 0 } }, { symbol: 'n', kind: 'naturals', start: 0, step: 1, ordering: 'ascending' }] },
        'sum', { aggregateParameter: { re: 1, im: 0 } }),
    dirichlet_eta: mkPreset('Dirichlet eta', 'Build an alternating parameterized Dirichlet series', 'Sums', 'aggregate', { kind: 'integers', count: 120, start: 1, step: 1, ordering: 'ascending' }, '(-1)^(d-1) * d^(-s)', 'sum', { aggregateParameter: { re: 1, im: 0 } })
});

const cache = () => (context.dynamicPlotting ||= { sourceSignature: null, source: null, results: new Map() });

function stableStringify(v) {
    if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
    if (!v || typeof v !== 'object') return JSON.stringify(v);
    return `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${stableStringify(v[k])}`).join(',')}}`;
}

function getTransformId(fn) {
    if (typeof fn !== 'function') return 'none';
    if (!transformIds.has(fn)) transformIds.set(fn, nextTransformId++);
    return transformIds.get(fn);
}

function dynamicConfig() {
    if (!state.dynamicPlotting || typeof state.dynamicPlotting !== 'object') throw new Error('Dynamic plotting requires explicit configuration.');
    return state.dynamicPlotting;
}

function termBindings() {
    const term = dynamicConfig().term;
    if (!term || typeof term !== 'object') throw new Error('Dynamic plotting requires a term.');
    if (term.kind !== 'expression') return [];
    if (typeof term.expression !== 'string' || (term.bindings !== undefined && !Array.isArray(term.bindings))) {
        throw new Error('Dynamic expression terms require source text and bindings.');
    }
    return synchronizeSequenceBindings(term.expression, term.bindings ?? []);
}

function getSource() {
    const rt = cache();
    const raw = dynamicConfig().source;
    if (!raw || typeof raw !== 'object') throw new Error('Dynamic plotting requires a source.');
    const sig = stableStringify(raw);
    if (rt.sourceSignature === sig && rt.source) return rt.source;
    const cfg = structuredClone(raw);
    if (cfg.kind === 'custom_points' && !Array.isArray(cfg.points)) throw new Error('Custom dynamic sources require a points array.');
    rt.sourceSignature = sig;
    rt.source = generateDiscreteSource(cfg);
    rt.results.clear();
    return rt.source;
}

function visibleCount(recordCount) {
    const req = Number(dynamicConfig().playback?.visibleCount);
    if (!Number.isFinite(req)) throw new Error('Dynamic playback requires a finite visible count.');
    return Math.max(0, Math.min(recordCount, Math.floor(req)));
}

function selectedNativeMap(fn) {
    const meta = fn?.nativeMapOptions;
    if (!meta) throw new Error('Dynamic selected functions must expose native map options.');
    if (!transformFunctions[meta.functionKey]) throw new Error('Dynamic selected functions must be owned by the native engine.');
    return nativeMapOptions(state, {
        ...meta, functionKey: meta.functionKey,
        chainingEnabled: meta.chainingEnabled, chainCount: meta.chainCount, derivativeOrder: meta.derivativeOrder
    });
}

function nativeAggregateDef(source, bindings, bindingResult, count) {
    const cfg = dynamicConfig();
    if (typeof cfg.pointExpression !== 'string' || !cfg.term || !cfg.reduction) throw new Error('Dynamic aggregate configuration is incomplete.');
    return compileNativeDynamicAggregate({
        pointExpression: cfg.pointExpression,
        term: structuredClone(cfg.term),
        bindings: structuredClone(bindings),
        reductionKind: cfg.reduction.kind,
        invalidPolicy: cfg.reduction.invalidPolicy,
        sourceRecords: source.records.slice(0, count).map(r => ({ ordinal: r.ordinal, domainValue: r.domainValue })),
        bindingSeries: bindingResult.series
    });
}

function transformEnvSig() {
    return {
        profile: buildMappedTransformProfileKey(state.currentFunction),
        presentation: state.mapPresentation,
        taylor: { enabled: state.taylorSeriesEnabled, order: state.taylorSeriesOrder, center: state.taylorSeriesCenter, radius: state.taylorSeriesConvergenceRadius },
        chaining: { enabled: state.chainingEnabled, mode: state.chainingMode, seed: state.chainSeed, count: getEffectiveChainCount(state) }
    };
}

function evaluateSamples(selectedFn, aggregateParameter, sig) {
    const source = getSource();
    const count = source.records.length;
    const bindings = termBindings();
    const bindingResult = generateSequenceBindingSeries(bindings, count, { aggregateParameter });
    const aggregate = nativeAggregateDef(source, bindings, bindingResult, count);
    const res = queryComputeChannel('dynamic-plot', sig, 'evaluateNativeDynamic', [
        selectedNativeMap(selectedFn), aggregate, aggregateParameter
    ]);
    if (!res.ready || !res.value) return null;
    const evaluated = res.value;
    const kind = dynamicConfig().reduction.kind;
    const samples = Array.from({ length: count }, (_, i) => {
        const rec = source.records[i];
        const env = bindingResult.environments[i];
        if (!env) throw new Error(`Dynamic binding environment ${i} is missing.`);
        const err = evaluated.errors[i];
        const redStatus = REDUCTION_STATUS[evaluated.reductionStatus[i]];
        if (!redStatus) throw new Error(`Unknown native reduction status at index ${i}.`);
        const pt = evaluated.pointValues[i], tm = evaluated.termValues[i];
        const valid = !err && isFiniteComplex(pt) && isFiniteComplex(tm);
        const partial = kind === 'sum' ? { value: evaluated.partialValues[i] }
            : kind === 'product' ? { value: evaluated.partialValues[i], ...evaluated.partialProducts[i] } : null;
        return {
            id: `${source.kind}:${rec.ordinal}:${rec.label}`, ordinal: rec.ordinal,
            domainValue: rec.domainValue, label: rec.label, metadata: rec.metadata,
            symbolValues: env, inputPoint: pt, termValue: tm,
            status: valid ? 'valid' : err ? 'evaluation-error' : (!tm || Number.isNaN(tm.re) || Number.isNaN(tm.im)) ? 'not-finite' : 'overflow',
            error: err ? `Native expression error ${err}` : null,
            reductionStatus: redStatus, partial
        };
    });
    return {
        source, samples,
        reduction: { kind, stopped: samples.some(s => s.reductionStatus === 'stopped'), finalValue: evaluated.finalValue, product: evaluated.product },
        bindingDiagnostics: bindingResult.diagnostics, nativeAggregate: aggregate
    };
}

function reductionForVisible(samples, kind) {
    const included = [...samples].reverse().find(s => s.reductionStatus === 'included');
    const stopped = samples.some(s => s.reductionStatus === 'stopped');
    if (kind === 'sum') return { kind, stopped, finalValue: included?.partial?.value ?? { re: 0, im: 0 }, product: null };
    if (kind === 'product') {
        const p = included?.partial ?? { value: { re: 1, im: 0 }, normalized: { re: 1, im: 0 }, logAbs: 0, argument: 0, zero: false, finite: true };
        return { kind, stopped, finalValue: p.value, product: { value: p.value, normalized: p.normalized, logAbs: p.logAbs, argument: p.argument, zero: p.zero, finite: p.finite } };
    }
    return { kind, stopped, finalValue: included?.termValue || null, product: null };
}

export function getDynamicPlotResult(options = {}) {
    if (!dynamicConfig().enabled) return null;
    const selectedFn = typeof options.transform === 'function' ? options.transform : transformFunctions[state.currentFunction];
    if (!selectedFn) throw new Error(`Unknown native transform: ${state.currentFunction}.`);
    const aggParam = asComplex(options.aggregateParameter === undefined ? dynamicConfig().aggregateParameter : options.aggregateParameter);
    requireFiniteComplex(aggParam, 'Dynamic aggregate parameter');
    const stageIndex = options.stageIndex === undefined ? 0 : requireInteger(options.stageIndex, 'Dynamic stage index');
    if (stageIndex < 0) throw new Error('Dynamic stage index must be non-negative.');
    const cfg = dynamicConfig();
    const sig = stableStringify({
        source: cfg.source, pointExpression: cfg.pointExpression, term: cfg.term, reduction: cfg.reduction,
        aggregateParameter: aggParam, stageIndex, transformId: getTransformId(selectedFn), transformEnvironment: transformEnvSig()
    });
    const rt = cache();
    let result = rt.results.get(sig);
    if (!result) {
        const evaluated = evaluateSamples(selectedFn, aggParam, sig);
        if (!evaluated) return null;
        result = { ...evaluated, aggregateParameter: aggParam, sourceDiagnostics: evaluated.source.diagnostics };
        rt.results.set(sig, result);
        while (rt.results.size > RESULT_CACHE_LIMIT) rt.results.delete(rt.results.keys().next().value);
    }
    const count = visibleCount(result.samples.length);
    const visibleSamples = result.samples.slice(0, count);
    const kind = cfg.reduction?.kind;
    if (kind !== 'none' && kind !== 'sum' && kind !== 'product') throw new Error(`Unsupported dynamic reduction: ${kind}.`);
    return {
        ...result, visibleCount: count, visibleSamples,
        reduction: reductionForVisible(visibleSamples, kind),
        validCount: visibleSamples.filter(s => s.status === 'valid').length,
        invalidCount: visibleSamples.filter(s => s.status !== 'valid').length,
        diagnostics: [
            ...result.sourceDiagnostics, ...result.bindingDiagnostics,
            ...visibleSamples.filter(s => s.error).slice(0, 5).map(s => `Term ${s.ordinal}: ${s.error}`)
        ]
    };
}

function createDynamicAggregateTransform(selectedFn) {
    const source = getSource();
    const count = visibleCount(source.records.length);
    const bindings = termBindings();
    const bindingResult = generateSequenceBindingSeries(bindings, count, { aggregateParameter: { re: 0, im: 0 } });
    const aggregate = nativeAggregateDef(source, bindings, bindingResult, count);
    const metadata = { ...selectedNativeMap(selectedFn), chainingEnabled: false, chainCount: 1, dynamicAggregate: aggregate };
    const transform = (re, im) => {
        const res = evaluateNativePoints(metadata, [{ re, im }]);
        return res.valid[0] ? res.values[0] : { re: NaN, im: NaN };
    };
    transform.dynamicPlottingTransform = true;
    transform.dynamicPlottingBaseTransform = selectedFn;
    Object.defineProperty(transform, 'nativeMapOptions', { value: metadata });
    return transform;
}

export function isDynamicAggregateActive() {
    const c = dynamicConfig();
    return Boolean(c.enabled && c.mode === 'aggregate' && (c.reduction?.kind === 'sum' || c.reduction?.kind === 'product'));
}

export function initializeDynamicPlottingEngine() {
    if (providerInstalled) return;
    setActiveTransformProvider(({ baseFunc }) => {
        if (!isDynamicAggregateActive()) return baseFunc;
        const rt = cache();
        const c = dynamicConfig();
        const sig = stableStringify({
            baseTransform: getTransformId(baseFunc),
            profile: buildMappedTransformProfileKey(state.currentFunction),
            taylor: { enabled: state.taylorSeriesEnabled, order: state.taylorSeriesOrder, center: state.taylorSeriesCenter, radius: state.taylorSeriesConvergenceRadius },
            config: { source: c.source, pointExpression: c.pointExpression, term: c.term, reduction: c.reduction, visibleCount: c.playback?.visibleCount }
        });
        if (rt.activeTransformSignature !== sig) {
            rt.activeTransformSignature = sig;
            rt.activeTransform = createDynamicAggregateTransform(baseFunc);
        }
        return rt.activeTransform;
    });
    providerInstalled = true;
}

export function invalidateDynamicPlotting() {
    const rt = cache();
    rt.sourceSignature = rt.source = rt.activeTransformSignature = rt.activeTransform = null;
    rt.results.clear();
}

export const getDynamicPlottingPresets = () => Object.entries(PRESETS).map(([id, { label, description, category }]) => ({ id, label, description, category }));
export const getDynamicTermBindings = () => termBindings();

export function getDynamicFreeParameterSymbols() {
    const term = dynamicConfig().term;
    if (!term || typeof term !== 'object') throw new Error('Dynamic plotting requires a term.');
    if (term.kind !== 'expression') return [];
    if (typeof term.expression !== 'string') throw new Error('Dynamic expression terms require source text.');
    return freeParameterSymbols(term.expression, termBindings());
}

function mergeConfig(target, src) {
    for (const [k, v] of Object.entries(src || {})) {
        if (Array.isArray(v)) target[k] = structuredClone(v);
        else if (v && typeof v === 'object') { if (!target[k] || typeof target[k] !== 'object') target[k] = {}; mergeConfig(target[k], v); }
        else target[k] = v;
    }
}

export function applyDynamicPlottingPreset(presetId) {
    const preset = PRESETS[presetId];
    if (!preset) throw new Error(`Unknown Dynamic Plotting preset "${presetId}"`);
    mutateState('dynamicPlotting', dynamic => {
        mergeConfig(dynamic, structuredClone(preset.config));
        dynamic.preset = presetId;
        const srcCount = requireInteger(dynamic.source?.count, 'Dynamic source count');
        const visCount = requireInteger(dynamic.playback?.visibleCount, 'Dynamic visible count');
        if (srcCount < 0 || visCount < 0) throw new Error('Dynamic counts must be non-negative.');
        dynamic.playback.visibleCount = presetId === 'custom' ? Math.min(srcCount, visCount) : srcCount;
    });
    invalidateDynamicPlotting();
}

export function formatDynamicValue(value, digits = 6) {
    if (!isFiniteComplex(value)) return 'undefined';
    const norm = n => Number((Math.abs(n) < 1e-12 ? 0 : n).toFixed(digits));
    const re = norm(value.re), im = norm(value.im);
    if (im === 0) return `${re}`;
    if (re === 0) return `${im}i`;
    return `${re}${im >= 0 ? '+' : ''}${im}i`;
}

export function getDynamicFunctionFormulaHtml() {
    const c = dynamicConfig();
    const r = c.reduction?.kind;
    if (!c.enabled || c.mode !== 'aggregate' || (r !== 'sum' && r !== 'product')) return null;
    const count = requireInteger(c.playback?.visibleCount, 'Dynamic visible count');
    if (count < 0) throw new Error('Dynamic visible count must be non-negative.');
    const syms = getDynamicFreeParameterSymbols();
    return `${r === 'sum' ? 'S' : 'P'}<sub>${count}</sub>${syms.length ? `(${syms.join(',')})` : ''}`;
}
