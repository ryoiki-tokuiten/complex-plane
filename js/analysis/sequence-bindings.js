import { collectExpressionDependencies, parseExpression } from '../math/expression/index.js';
import { generateDiscreteSource } from './discrete-sources.js';
import { requireFiniteComplex, requireFiniteNumber, requireInteger } from '../utils/numeric-contracts.js';

const BUILT_IN_VARIABLES = new Set(['c', 'd', 'j', 'z', 's', 'i', 'pi', 'e', 'true', 'false']);
const BINDABLE_SYMBOL_CACHE = new Map();

export const SEQUENCE_BINDING_KINDS = Object.freeze([
    ['parameter', 'Free complex parameter'], ['parameter_real', 'Free real parameter'],
    ['constant', 'Fixed complex value'], ['naturals', 'Natural numbers'], ['integers', 'Integers'],
    ['primes', 'Prime numbers'], ['gaussian_integers', 'Gaussian integers'], ['gaussian_primes', 'Gaussian primes'],
    ['arithmetic', 'Arithmetic progression'], ['geometric', 'Geometric progression'],
    ['harmonic', 'Harmonic progression'], ['expression', 'Custom rule in j'], ['custom_points', 'Explicit value list']
].map(([id, label]) => Object.freeze({ id, label })));

const VALID_KINDS = new Set(SEQUENCE_BINDING_KINDS.map(k => k.id));
const DEFAULT_VALUE = Object.freeze({ re: 1, im: 0 });
const optNum = (v, d, l) => (v === undefined ? d : requireFiniteNumber(v, l));

function normalizeBinding(binding, symbol = binding?.symbol) {
    const sym = String(symbol ?? binding?.symbol ?? '').trim();
    const indexLike = sym.length === 1 && 'nkmr'.includes(sym.toLowerCase());
    if (binding !== undefined && (!binding || typeof binding !== 'object' || Array.isArray(binding))) {
        throw new Error('Sequence bindings must be objects.');
    }
    const src = binding ?? {};
    const kind = src.kind ?? (sym.toLowerCase() === 'x' ? 'parameter' : indexLike ? 'naturals' : 'constant');
    if (!VALID_KINDS.has(kind)) throw new Error(`Unsupported sequence-binding kind: ${kind}.`);
    const min = optNum(src.min, 2, 'Sequence-binding prime minimum');
    const bound = optNum(src.bound, 12, 'Sequence-binding Gaussian bound');
    if (!Number.isInteger(min) || min < 2) throw new Error('Sequence-binding prime minimum must be an integer of at least 2.');
    if (!Number.isInteger(bound) || bound < 1) throw new Error('Sequence-binding Gaussian bound must be a positive integer.');
    const val = src.value === undefined ? DEFAULT_VALUE : requireFiniteComplex(src.value, 'Sequence-binding value');
    return {
        id: String(src.id ?? `binding-${sym}`), symbol: sym, kind,
        value: { re: val.re, im: val.im },
        start: optNum(src.start, indexLike ? 0 : 1, 'Sequence-binding start'),
        step: optNum(src.step, 1, 'Sequence-binding step'),
        ratio: optNum(src.ratio, 2, 'Sequence-binding ratio'),
        ordering: src.ordering ?? 'ascending',
        includeZero: Boolean(src.includeZero),
        includeNegative: Boolean(src.includeNegative),
        min, max: src.max ?? '', bound,
        boundType: src.boundType ?? 'norm',
        associatePolicy: src.associatePolicy ?? 'all',
        includeConjugates: src.includeConjugates !== undefined ? Boolean(src.includeConjugates) : true,
        generatorExpression: src.generatorExpression ?? 'j + 1',
        filterExpression: src.filterExpression ?? '',
        pointsText: src.pointsText ?? '1; 2; 3'
    };
}

function getBindableSymbols(source, parameterNames = []) {
    if (typeof source !== 'string') throw new Error('Bindable expression source must be a string.');
    if (!Array.isArray(parameterNames)) throw new Error('Expression parameter names must be an array.');
    const trimmed = parameterNames.map((p, i) => {
        if (typeof p !== 'string' || !p.trim()) throw new Error(`Expression parameter name ${i} must be a non-empty string.`);
        return p.trim();
    });
    const key = [source, ...trimmed].join('\u0000');
    const cached = BINDABLE_SYMBOL_CACHE.get(key);
    if (cached) return cached.slice();
    const excluded = new Set([...BUILT_IN_VARIABLES, ...trimmed]);
    const out = [...collectExpressionDependencies(parseExpression(source)).variables]
        .filter(n => !excluded.has(n))
        .sort((a, b) => a.localeCompare(b));
    if (BINDABLE_SYMBOL_CACHE.size > 256) BINDABLE_SYMBOL_CACHE.delete(BINDABLE_SYMBOL_CACHE.keys().next().value);
    BINDABLE_SYMBOL_CACHE.set(key, out);
    return out.slice();
}

export function synchronizeSequenceBindings(source, bindings = [], parameterNames = []) {
    if (!Array.isArray(bindings)) throw new Error('Sequence bindings must be an array.');
    const existing = new Map();
    bindings.forEach((b, i) => {
        if (!b || typeof b !== 'object' || typeof b.symbol !== 'string') throw new Error(`Sequence binding ${i} is malformed.`);
        existing.set(b.symbol, b);
    });
    return getBindableSymbols(source, parameterNames).map(sym => normalizeBinding(existing.get(sym), sym));
}

export function generateSequenceBindingSeries(bindings, count, runtime = {}) {
    if (!Array.isArray(bindings)) throw new Error('Sequence bindings must be an array.');
    const n = requireInteger(count, 'Sequence-binding sample count');
    if (n < 0) throw new Error('Sequence-binding sample count must be non-negative.');
    const aggParam = bindings.some(b => b?.kind === 'parameter' || b?.kind === 'parameter_real')
        ? requireFiniteComplex(runtime.aggregateParameter, 'Sequence aggregate parameter')
        : { re: 0, im: 0 };
    const series = {}, diagnostics = [], symbols = [], valueSets = [];
    for (const raw of bindings) {
        const b = normalizeBinding(raw);
        if (!b.symbol) continue;
        let values;
        if (b.kind === 'parameter') values = new Array(n).fill({ re: aggParam.re, im: aggParam.im });
        else if (b.kind === 'parameter_real') values = new Array(n).fill({ re: aggParam.re, im: 0 });
        else if (b.kind === 'constant') values = new Array(n).fill({ re: b.value.re, im: b.value.im });
        else {
            const gen = generateDiscreteSource({ ...b, count: n, points: [] }, { parameters: runtime.parameters ?? {} });
            values = gen.records.map(r => r.domainValue);
            gen.diagnostics.forEach(m => diagnostics.push(`${b.symbol}: ${m}`));
        }
        series[b.symbol] = values;
        symbols.push(b.symbol);
        valueSets.push(values);
    }
    const environments = Array.from({ length: n }, (_, row) =>
        Object.fromEntries(symbols.map((sym, i) => [sym, valueSets[i][row] ?? { re: NaN, im: NaN }]))
    );
    return { series, environments, diagnostics };
}

export function freeParameterSymbols(source, bindings = []) {
    if (!Array.isArray(bindings)) throw new Error('Sequence bindings must be an array.');
    const syms = [];
    if (collectExpressionDependencies(parseExpression(source)).variables.has('s')) syms.push('s');
    for (const b of bindings) {
        if ((b?.kind === 'parameter' || b?.kind === 'parameter_real') && b.symbol && !syms.includes(b.symbol)) syms.push(b.symbol);
    }
    return syms;
}
