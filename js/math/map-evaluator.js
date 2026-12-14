/**
 * Compile-once complex map evaluator, AST expression compiler/VM,
 * sheet evaluator, dynamic aggregates, discrete sequences, and Taylor coefficients.
 */

import { collectExpressionDependencies, parseExpression } from './expression/parser.js';
import { PI, TWO_PI, LIMITS } from '../constants/numerical.js';
import {
    requireBool, requireFiniteComplex, requireFiniteNumber, requireIntIn, requireInteger, requirePosNum
} from '../utils/numeric-contracts.js';
import {
    cHypot, cLogHypot, cDiv, cExp, cExpAtBase, cLn, cLnAtBase,
    cPow, cPowBranch, cSin, cCos, cTan, cSec, cSinh, cTanh, cAsin, cAtan,
    cGamma, cLogGamma, cBessel, cZeta, cEvalPoly, isPrimeInt
} from './complex-core.js';

const FUNCTION_IDS = Object.freeze({
    c: 0, cos: 1, sin: 2, tan: 3, sec: 4, exp: 5, ln: 6, sinh: 7, tanh: 8,
    asin: 9, atan: 10, gamma: 11, loggamma: 12, bessel: 13, power: 14,
    mobius: 15, zeta: 16, polynomial: 17, algebraic_chaining: 18, identity: 19,
    zeta_ac: 20
});

export const EXPRESSION_ERROR_MESSAGES = Object.freeze({
    1: 'Invalid native expression program',
    2: 'Division by zero',
    3: 'value must be real',
    4: 'value must be an integer',
    5: 'value must be a safe integer',
    6: 'factorial argument must be non-negative',
    7: 'factorial argument must not exceed 170',
    8: 'mod divisor must not be zero',
    9: 'Expression result is undefined or outside the supported numeric range'
});

export const OPS = Object.freeze({
    constant: 0, z: 1, c: 2, add: 3, subtract: 4, multiply: 5, divide: 6,
    power: 7, negate: 8, call: 9, conjugate: 10, absolute: 11, argument: 12,
    real: 13, imaginary: 14, variable: 15, not: 16, factorial: 17,
    equal: 18, notEqual: 19, less: 20, lessEqual: 21, greater: 22, greaterEqual: 23,
    truth: 24, jumpFalse: 25, jumpTrue: 26, jump: 27,
    floor: 28, ceil: 29, round: 30, trunc: 31, sign: 32,
    min: 33, max: 34, mod: 35, gcd: 36, isPrime: 37,
    complex: 38, bessel: 39, selected: 40, sqrt: 41
});

const CONST_VALUES = Object.freeze({
    i: [0, 1], pi: [PI, 0], e: [Math.E, 0], true: [1, 0], false: [0, 0]
});
const BUILTIN_CONSTANTS = new Set(Object.keys(CONST_VALUES));

const BINARY_OPS = Object.freeze({
    '+': OPS.add, '-': OPS.subtract, '*': OPS.multiply, '/': OPS.divide, '^': OPS.power,
    '==': OPS.equal, '!=': OPS.notEqual, '<': OPS.less, '<=': OPS.lessEqual,
    '>': OPS.greater, '>=': OPS.greaterEqual
});
const ALGEBRAIC_CALL_OPS = Object.freeze({
    conj: OPS.conjugate, abs: OPS.absolute, arg: OPS.argument,
    re: OPS.real, im: OPS.imaginary, sqrt: OPS.sqrt
});
const GENERIC_CALL_OPS = Object.freeze({
    ...ALGEBRAIC_CALL_OPS,
    floor: OPS.floor, ceil: OPS.ceil, round: OPS.round, trunc: OPS.trunc, sign: OPS.sign,
    mod: OPS.mod, gcd: OPS.gcd, factorial: OPS.factorial, isPrime: OPS.isPrime,
    complex: OPS.complex, min: OPS.min, max: OPS.max
});
const SOURCE_KINDS = Object.freeze({
    naturals: 0, integers: 0, arithmetic: 0, geometric: 2, harmonic: 3,
    primes: 4, gaussian_integers: 5, gaussian_primes: 6, expression: 7
});

const EXPR_EPS = LIMITS.eps.zero;
const MAX_EXPR_STACK = LIMITS.map.maxExprStack;
const MAX_SAFE = LIMITS.map.maxSafeInt;
const isRealFinite = (re, im) => Number.isFinite(re) && Number.isFinite(im) && Math.abs(im) <= EXPR_EPS;

function normalizeNode(node) {
    if (typeof node === 'number') return { type: 'literal', value: { re: node, im: 0 } };
    if (typeof node === 'string') return { type: 'variable', name: node };
    if (!node || typeof node !== 'object') throw new Error('Invalid native expression node.');
    if (node.type === 'number') return { type: 'literal', value: { re: Number(node.value), im: 0 } };
    if (node.op && node.left !== undefined && node.right !== undefined && !node.type) {
        return { type: 'binary', op: node.op, left: normalizeNode(node.left), right: normalizeNode(node.right) };
    }
    return node;
}

function functionIdFor(name) {
    const id = FUNCTION_IDS[name === 'log' ? 'ln' : name];
    if (id === undefined || id === FUNCTION_IDS.algebraic_chaining) {
        throw new Error(`Unsupported native expression function: ${name}`);
    }
    return id;
}

function expressionReturnsBoolean(node) {
    if (!node || typeof node !== 'object') return false;
    if (node.type === 'literal') return typeof node.value === 'boolean';
    if (node.type === 'group') return expressionReturnsBoolean(node.expression);
    if (node.type === 'unary') return node.op === '!';
    if (node.type === 'binary') return ['&&', '||', '==', '!=', '<', '<=', '>', '>='].includes(node.op);
    if (node.type === 'call') return node.name === 'isPrime';
    if (node.type === 'conditional') {
        return expressionReturnsBoolean(node.consequent) && expressionReturnsBoolean(node.alternate);
    }
    return false;
}

function compileAst(root, slots = null) {
    const generic = slots !== null;
    const instructions = [];
    const emit = (opcode, argument = 0, re = 0, im = 0) => (
        instructions.push({ opcode, argument, re, im }), instructions.length - 1
    );

    const visit = raw => {
        const node = normalizeNode(raw);
        switch (node.type) {
            case 'literal': {
                if (generic && typeof node.value === 'boolean') {
                    emit(OPS.constant, 0, node.value ? 1 : 0, 0);
                } else {
                    const v = typeof node.value === 'number'
                        ? { re: requireFiniteNumber(node.value, 'Native expression literal'), im: 0 }
                        : requireFiniteComplex(node.value, 'Native expression literal');
                    emit(OPS.constant, 0, v.re, v.im);
                }
                return;
            }
            case 'variable': {
                if (!generic && (node.name === 'z' || node.name === 'c')) {
                    emit(node.name === 'z' ? OPS.z : OPS.c, node.name === 'z' ? 0 : 1);
                    return;
                }
                const c = CONST_VALUES[node.name];
                if (c && (generic || (node.name !== 'true' && node.name !== 'false'))) {
                    emit(OPS.constant, 0, c[0], c[1]);
                    return;
                }
                if (generic) {
                    const slot = slots.get(node.name);
                    if (slot === undefined) throw new Error(`Unknown native expression variable: ${node.name}`);
                    emit(OPS.variable, slot);
                    return;
                }
                throw new Error(`Unsupported native expression variable: ${node.name}`);
            }
            case 'group': visit(node.expression); return;
            case 'unary':
                visit(node.argument);
                if (node.op === '-') emit(OPS.negate);
                else if (generic && node.op === '!') emit(OPS.not);
                else if (node.op !== '+') throw new Error(`Unsupported native unary operator: ${node.op}`);
                return;
            case 'postfix':
                if (!generic) throw new Error(`Unsupported native expression node: ${node.type}`);
                visit(node.argument);
                emit(OPS.factorial);
                return;
            case 'binary': {
                if (generic && (node.op === '&&' || node.op === '||')) {
                    visit(node.left);
                    const branch = emit(node.op === '&&' ? OPS.jumpFalse : OPS.jumpTrue);
                    visit(node.right);
                    emit(OPS.truth);
                    const done = emit(OPS.jump);
                    instructions[branch].argument = instructions.length;
                    emit(OPS.constant, 0, node.op === '&&' ? 0 : 1, 0);
                    instructions[done].argument = instructions.length;
                    return;
                }
                visit(node.left);
                visit(node.right);
                const op = BINARY_OPS[node.op];
                if (op === undefined || (!generic && op > OPS.power)) {
                    throw new Error(`Unsupported native binary operator: ${node.op}`);
                }
                emit(op);
                return;
            }
            case 'conditional': {
                if (!generic) throw new Error(`Unsupported native expression node: ${node.type}`);
                visit(node.test);
                const alt = emit(OPS.jumpFalse);
                visit(node.consequent);
                const done = emit(OPS.jump);
                instructions[alt].argument = instructions.length;
                visit(node.alternate);
                instructions[done].argument = instructions.length;
                return;
            }
            case 'call': {
                if (!Array.isArray(node.args)) throw new Error(`Native function ${node.name} requires an argument array.`);
                const name = node.name === 'log' ? 'ln' : node.name;
                if (generic) {
                    if (name === 'selected' || name === 'selectedFunction' || name === 'f') {
                        if (node.args.length !== 1) throw new Error(`${node.name} requires one argument.`);
                        visit(node.args[0]); emit(OPS.selected); return;
                    }
                    if (name === 'pow') {
                        if (node.args.length !== 2) throw new Error('pow requires two arguments.');
                        visit(node.args[0]); visit(node.args[1]); emit(OPS.power); return;
                    }
                    if (name === 'bessel' && node.args.length === 2) {
                        visit(node.args[0]); visit(node.args[1]); emit(OPS.bessel); return;
                    }
                    const special = GENERIC_CALL_OPS[name];
                    if (special !== undefined) {
                        if (name === 'sqrt' && node.args.length !== 1) throw new Error('sqrt requires one argument.');
                        for (const arg of node.args) visit(arg);
                        emit(special, name === 'complex' || name === 'min' || name === 'max' ? node.args.length : 0);
                        return;
                    }
                } else {
                    if (node.args.length !== 1) throw new Error(`Native function ${node.name} requires one argument here.`);
                    const special = ALGEBRAIC_CALL_OPS[name];
                    if (special !== undefined) { visit(node.args[0]); emit(special); return; }
                }
                if (node.args.length !== 1) throw new Error(`Native function ${node.name} requires one argument.`);
                visit(node.args[0]);
                emit(OPS.call, functionIdFor(name));
                return;
            }
            default:
                throw new Error(`Unsupported native expression node: ${node.type}`);
        }
    };
    visit(root);
    return instructions;
}

export function compileNativeExpressionProgram(root, variableNames) {
    if (!Array.isArray(variableNames)) throw new Error('Native expression variable names must be an array.');
    variableNames.forEach((n, i) => {
        if (typeof n !== 'string' || !n) throw new Error(`Native expression variable ${i} is invalid.`);
    });
    const variables = variableNames.filter(n => !BUILTIN_CONSTANTS.has(n));
    if (new Set(variables).size !== variables.length) {
        throw new Error('Native expression variable names must be unique.');
    }
    const instructions = compileAst(root, new Map(variables.map((n, i) => [n, i])));
    return Object.freeze({ instructions, variableNames: variables, resultBoolean: expressionReturnsBoolean(root) });
}

export function compileNativeDynamicAggregate(agg) {
    if (!agg || !Array.isArray(agg.sourceRecords)) throw new Error('Native dynamic aggregate requires source records.');
    if (typeof agg.pointExpression !== 'string' || !agg.pointExpression.trim()) {
        throw new Error('Native dynamic aggregate requires a point expression.');
    }
    if (!agg.term || (agg.term.kind !== 'expression' && agg.term.kind !== 'selected-function')) {
        throw new Error('Native dynamic aggregate requires an explicit term kind.');
    }
    if (agg.term.kind === 'expression' && (typeof agg.term.expression !== 'string' || !agg.term.expression.trim())) {
        throw new Error('Native dynamic aggregate requires a term expression.');
    }
    if (!Array.isArray(agg.bindings) || !agg.bindingSeries || typeof agg.bindingSeries !== 'object') {
        throw new Error('Native dynamic aggregate requires explicit bindings and series.');
    }
    const reduction = ({ none: 0, sum: 1, product: 2 })[agg.reductionKind];
    if (reduction === undefined) throw new Error(`Unsupported native aggregate reduction: ${agg.reductionKind}.`);
    const invalidPolicy = ({ stop: 0, skip: 1 })[agg.invalidPolicy];
    if (invalidPolicy === undefined) throw new Error(`Unsupported native aggregate invalid policy: ${agg.invalidPolicy}.`);

    const pointAst = parseExpression(agg.pointExpression);
    const termAst = parseExpression(agg.term.kind === 'selected-function' ? 'selected(z)' : agg.term.expression);
    const variableNames = Array.from(new Set([
        ...collectExpressionDependencies(pointAst).variables,
        ...collectExpressionDependencies(termAst).variables
    ])).filter(n => !BUILTIN_CONSTANTS.has(n));

    const bindings = new Map(agg.bindings.map((b, i) => {
        if (!b || typeof b.symbol !== 'string' || !b.symbol) throw new Error(`Native aggregate binding ${i} requires a symbol.`);
        return [b.symbol, b];
    }));
    const variableFlags = variableNames.map(n =>
        n === 'z' ? 3 : (n === 's' || n === 'c') ? 1 : ({ parameter: 1, parameter_real: 2 })[bindings.get(n)?.kind] ?? 0
    );
    const variables = agg.sourceRecords.map((rec, idx) => variableNames.map(n => {
        if (n === 'd') return rec.domainValue;
        if (n === 'j') {
            if (!Number.isFinite(rec.ordinal)) throw new Error(`Native aggregate record ${idx} has invalid ordinal.`);
            return { re: Number(rec.ordinal), im: 0 };
        }
        if (n === 's' || n === 'c' || n === 'z') return { re: 0, im: 0 };
        if (!Array.isArray(agg.bindingSeries[n]) || agg.bindingSeries[n][idx] === undefined) {
            throw new Error(`Native aggregate is missing binding ${n} at source index ${idx}.`);
        }
        return agg.bindingSeries[n][idx];
    }));

    return {
        pointProgram: compileNativeExpressionProgram(pointAst, variableNames),
        termProgram: compileNativeExpressionProgram(termAst, variableNames),
        variableNames, variableFlags, variables, reduction, invalidPolicy
    };
}

export function validateNativeAlgebraicExpression(source) {
    const trimmed = String(source ?? '').trim();
    if (!trimmed) return 'Enter a complex expression in z (e.g. sin(z^2) + 1/z)';
    try {
        compileAst(parseExpression(trimmed));
        return '';
    } catch (error) {
        return error?.message || String(error);
    }
}

export function nativeMapOptions(runtimeState, overrides = {}) {
    if (!runtimeState || typeof runtimeState !== 'object') throw new Error('Native map runtime state is required.');
    if (!overrides || typeof overrides !== 'object') throw new Error('Native map overrides must be an object.');
    if (Object.prototype.hasOwnProperty.call(overrides, 'derivativeMode')) {
        throw new Error('Native map options require derivativeOrder; derivativeMode is not supported.');
    }
    const stage = overrides.stage === undefined ? null : requireIntIn(overrides.stage, 0, Infinity, 'Native map stage');
    const derivativeOrder = overrides.derivativeOrder === undefined
        ? (runtimeState.mapPresentation === 'derivative' ? 1 : 0)
        : requireIntIn(overrides.derivativeOrder, 0, LIMITS.map.maxDerivOrder, 'Native map derivative order');
    const chainingEnabled = requireBool(
        overrides.chainingEnabled === undefined ? runtimeState.chainingEnabled : overrides.chainingEnabled,
        'Native map chainingEnabled'
    );
    const rawChainCount = runtimeState.chainCount;
    const effectiveChainCount = chainingEnabled
        ? (runtimeState.progressiveIterationEnabled && rawChainCount > 1
            ? Math.max(1, Math.min(rawChainCount, Math.floor(Number(runtimeState.progressiveIterationStep) || rawChainCount)))
            : rawChainCount)
        : 1;
    const chainCount = overrides.chainCount === undefined
        ? (chainingEnabled ? (stage === null ? effectiveChainCount : stage + 1) : 1)
        : requireInteger(overrides.chainCount, 'Native map chain count');
    return {
        expBase: runtimeState.expBase,
        logBase: runtimeState.logBase,
        besselOrder: runtimeState.besselOrder,
        mobiusA: runtimeState.mobiusA,
        mobiusB: runtimeState.mobiusB,
        mobiusC: runtimeState.mobiusC,
        mobiusD: runtimeState.mobiusD,
        polynomialN: runtimeState.polynomialN,
        polynomialCoeffs: runtimeState.polynomialCoeffs,
        fractionalPowerN: runtimeState.fractionalPowerN,
        branchCutAngle: runtimeState.branchCutAngle,
        zetaContinuationEnabled: runtimeState.zetaContinuationEnabled,
        algebraicChainingTerms: runtimeState.algebraicChainingTerms,
        algebraicChainingZExpr: runtimeState.algebraicChainingZExpr,
        chainSeed: runtimeState.chainSeed ?? { re: 0, im: 0 },
        ...overrides,
        functionKey: overrides.functionKey ?? runtimeState.currentFunction,
        chainCount,
        chainingEnabled,
        chainMode: overrides.chainMode ?? runtimeState.chainingMode,
        derivativeOrder
    };
}

// ---------------------------------------------------------------------------
// Normalized MapConfig & compile-once evaluators
// ---------------------------------------------------------------------------

export function normalizeMapConfig(options) {
    if (!options || typeof options !== 'object') throw new Error('Native map options are required.');
    const fnId = FUNCTION_IDS[options.functionKey];
    if (fnId === undefined) throw new Error(`Unsupported native function: ${options.functionKey}`);
    requireBool(options.chainingEnabled, 'Native map chainingEnabled');
    if (options.chainingEnabled) {
        requireIntIn(options.chainCount, 1, LIMITS.map.maxChain, 'Native map chain count');
        if (options.chainMode !== 'zero_seed' && options.chainMode !== 'recursion') {
            throw new Error(`Unsupported native chain mode: ${options.chainMode}`);
        }
    }
    const chainCount = options.chainingEnabled ? Number(options.chainCount) : 1;
    const zeroSeed = options.chainMode === 'zero_seed';
    const derivativeOrder = requireIntIn(options.derivativeOrder, 0, LIMITS.map.maxDerivOrder, 'Native map derivative order');
    const chainSeed = requireFiniteComplex(options.chainSeed ?? { re: 0, im: 0 }, 'Native chain seed');

    const expBase = requireFiniteComplex(options.expBase, 'Native exponential base');
    const logBase = requireFiniteComplex(options.logBase, 'Native logarithm base');
    const besselOrder = requireFiniteComplex(options.besselOrder, 'Native Bessel order');
    const mobiusA = requireFiniteComplex(options.mobiusA, 'Native Möbius a');
    const mobiusB = requireFiniteComplex(options.mobiusB, 'Native Möbius b');
    const mobiusC = requireFiniteComplex(options.mobiusC, 'Native Möbius c');
    const mobiusD = requireFiniteComplex(options.mobiusD, 'Native Möbius d');

    const deg = requireIntIn(options.polynomialN, 0, LIMITS.map.maxPolyDegree, 'Native polynomial degree');
    if (!Array.isArray(options.polynomialCoeffs) || options.polynomialCoeffs.length < deg + 1) {
        throw new Error(`Native map configuration requires complete polynomial coefficients for degree 0 through ${LIMITS.map.maxPolyDegree}.`);
    }
    const polyCount = deg + 1;
    const polyRe = new Float64Array(polyCount);
    const polyIm = new Float64Array(polyCount);
    for (let i = 0; i < polyCount; i++) {
        const c = requireFiniteComplex(options.polynomialCoeffs[i], `Native polynomial coefficient ${i}`);
        polyRe[i] = c.re;
        polyIm[i] = c.im;
    }

    const fractionalPower = requireFiniteNumber(options.fractionalPowerN, 'Native fractional power');
    const branchCutAngle = requireFiniteNumber(options.branchCutAngle, 'Native branch-cut angle');
    const zetaContinuation = Boolean(options.zetaContinuationEnabled);

    let algebraic = null;
    if (options.functionKey === 'algebraic_chaining') {
        if (!Array.isArray(options.algebraicChainingTerms)) {
            throw new Error('Native algebraic evaluation requires an explicit terms array.');
        }
        const terms = [];
        for (const [ti, term] of options.algebraicChainingTerms.entries()) {
            if (!Array.isArray(term?.factors)) throw new Error(`Native algebraic term ${ti} requires factors.`);
            const coeff = requireFiniteComplex(term.coeff, `Native algebraic coefficient ${ti}`);
            const factors = [];
            for (const [fi, f] of term.factors.entries()) {
                if (!f) throw new Error(`Native algebraic factor ${ti}:${fi} is missing.`);
                if (f.func === 'none') continue;
                const power = requireFiniteNumber(f.power, `Native algebraic factor ${ti}:${fi} power`);
                factors.push({
                    fnId: functionIdFor(f.func),
                    chainedId: f.chainedFunc && f.chainedFunc !== 'none' ? functionIdFor(f.chainedFunc) : -1,
                    reciprocal: Boolean(f.reciprocal),
                    log: Boolean(f.log),
                    exp: Boolean(f.exp),
                    power
                });
            }
            terms.push({ cRe: coeff.re, cIm: coeff.im, factors });
        }
        let zExpr = null;
        if (options.algebraicChainingZExpr !== 'z') {
            const src = options.algebraicChainingZExpr;
            if (src === null || src === undefined || src === '') {
                throw new Error('Native algebraic evaluation requires an explicit z expression.');
            }
            zExpr = compileAst(typeof src === 'string' ? parseExpression(src) : src);
        }
        algebraic = { terms, zExpr };
    }

    let taylor = null;
    if (options.taylor) {
        const tc = Array.isArray(options.taylor.coefficients) ? options.taylor.coefficients : [];
        if (!tc.length) throw new Error('Native Taylor map requires coefficients.');
        const tRe = new Float64Array(tc.length);
        const tIm = new Float64Array(tc.length);
        for (let i = 0; i < tc.length; i++) {
            const c = requireFiniteComplex(tc[i], `Native Taylor coefficient ${i}`);
            tRe[i] = c.re;
            tIm[i] = c.im;
        }
        const radius = Number(options.taylor.radius);
        if (!(radius >= 0) && radius !== Infinity) throw new Error('Native Taylor radius must be non-negative or infinite.');
        const center = requireFiniteComplex(options.taylor.center, 'Native Taylor center');
        taylor = { re: tRe, im: tIm, count: tc.length, cRe: center.re, cIm: center.im, radSq: radius * radius };
    }

    let dynamic = null;
    if (options.dynamicAggregate) {
        const dyn = options.dynamicAggregate;
        if (!dyn.pointProgram?.instructions?.length || !dyn.termProgram?.instructions?.length ||
            !dyn.variables?.length || !dyn.variableNames?.length) {
            throw new Error('Native dynamic aggregate is incomplete.');
        }
        const varCount = dyn.variableNames.length;
        const srcCount = dyn.variables.length;
        const varsRe = new Float64Array(srcCount * varCount);
        const varsIm = new Float64Array(srcCount * varCount);
        for (let s = 0; s < srcCount; s++) {
            const row = dyn.variables[s];
            for (let k = 0; k < varCount; k++) {
                const v = row[k];
                const vr = typeof v?.re === 'number' ? v.re : Number(v?.re);
                const vi = typeof v?.im === 'number' ? v.im : Number(v?.im);
                if (Number.isFinite(vr) && Number.isFinite(vi)) {
                    varsRe[s * varCount + k] = vr;
                    varsIm[s * varCount + k] = vi;
                } else {
                    varsRe[s * varCount + k] = NaN;
                    varsIm[s * varCount + k] = NaN;
                }
            }
        }
        dynamic = {
            pointIns: dyn.pointProgram.instructions,
            termIns: dyn.termProgram.instructions,
            varCount, srcCount, varsRe, varsIm,
            flags: Uint8Array.from(dyn.variableFlags),
            reduction: dyn.reduction,
            invalidPolicy: dyn.invalidPolicy
        };
    }

    return {
        fnId, chainCount, zeroSeed, derivativeOrder,
        seedRe: chainSeed.re, seedIm: chainSeed.im,
        expRe: expBase.re, expIm: expBase.im,
        logRe: logBase.re, logIm: logBase.im,
        besRe: besselOrder.re, besIm: besselOrder.im,
        mARe: mobiusA.re, mAIm: mobiusA.im,
        mBRe: mobiusB.re, mBIm: mobiusB.im,
        mCRe: mobiusC.re, mCIm: mobiusC.im,
        mDRe: mobiusD.re, mDIm: mobiusD.im,
        polyRe, polyIm, polyCount,
        fractionalPower, branchCutAngle, branchCutIsRay: true, zetaContinuation,
        algebraic, taylor, dynamic
    };
}

// Reusable scratch & pooled VM buffers (re-entrancy safe, zero hot-path allocation)
const _s1 = new Float64Array(2);
const _s2 = new Float64Array(2);
const _EXPR_POOL_DEPTH = LIMITS.map.exprPoolDepth;
const _exprPoolRe = Array.from({ length: _EXPR_POOL_DEPTH }, () => new Float64Array(MAX_EXPR_STACK));
const _exprPoolIm = Array.from({ length: _EXPR_POOL_DEPTH }, () => new Float64Array(MAX_EXPR_STACK));
const _exprPoolTmp = Array.from({ length: _EXPR_POOL_DEPTH }, () => new Float64Array(2));
const _algVarsRe = Array.from({ length: _EXPR_POOL_DEPTH }, () => new Float64Array(2));
const _algVarsIm = Array.from({ length: _EXPR_POOL_DEPTH }, () => new Float64Array(2));
let _exprPoolIdx = 0;

function evalFunction(fnId, zRe, zIm, cRe, cIm, cfg, out) {
    switch (fnId) {
        case 0: out[0] = cRe; out[1] = cIm; return;
        case 1: cCos(zRe, zIm, out); return;
        case 2: cSin(zRe, zIm, out); return;
        case 3: cTan(zRe, zIm, out); return;
        case 4: cSec(zRe, zIm, out); return;
        case 5: cExpAtBase(zRe, zIm, cfg.expRe, cfg.expIm, out); return;
        case 6: cLnAtBase(zRe, zIm, cfg.logRe, cfg.logIm, cfg.branchCutAngle, cfg.branchCutIsRay, out); return;
        case 7: cSinh(zRe, zIm, out); return;
        case 8: cTanh(zRe, zIm, out); return;
        case 9: cAsin(zRe, zIm, out); return;
        case 10: cAtan(zRe, zIm, out); return;
        case 11: cGamma(zRe, zIm, out); return;
        case 12: cLogGamma(zRe, zIm, out); return;
        case 13: cBessel(zRe, zIm, cfg.besRe, cfg.besIm, cfg.branchCutAngle, cfg.branchCutIsRay, out); return;
        case 14: cPowBranch(zRe, zIm, cfg.fractionalPower, cfg.branchCutAngle, cfg.branchCutIsRay, out); return;
        case 15: {
            const numRe = cfg.mARe * zRe - cfg.mAIm * zIm + cfg.mBRe;
            const numIm = cfg.mARe * zIm + cfg.mAIm * zRe + cfg.mBIm;
            const denRe = cfg.mCRe * zRe - cfg.mCIm * zIm + cfg.mDRe;
            const denIm = cfg.mCRe * zIm + cfg.mCIm * zRe + cfg.mDIm;
            cDiv(numRe, numIm, denRe, denIm, out);
            return;
        }
        case 16: cZeta(zRe, zIm, cfg.zetaContinuation, out); return;
        case 17: cEvalPoly(zRe, zIm, cfg.polyRe, cfg.polyIm, cfg.polyCount, out); return;
        case 18: evalAlgebraic(zRe, zIm, cRe, cIm, cfg, 0, out); return;
        case 19: out[0] = zRe; out[1] = zIm; return;
        case 20: cZeta(zRe, zIm, true, out); return;
        default: out[0] = NaN; out[1] = NaN; return;
    }
}

function applySheetOffset(fnId, cfg, sheet, out) {
    const tps = TWO_PI * sheet;
    if (fnId === 6) {
        cDiv(0, tps, cLogHypot(cfg.logRe, cfg.logIm), Math.atan2(cfg.logIm, cfg.logRe), _s1);
        out[0] += _s1[0]; out[1] += _s1[1];
    } else if (fnId === 14) {
        const ang = tps * cfg.fractionalPower;
        const c = Math.cos(ang), s = Math.sin(ang);
        const nr = out[0] * c - out[1] * s;
        out[1] = out[0] * s + out[1] * c; out[0] = nr;
    } else if (fnId === 9) {
        const sign = (Math.abs(sheet) & 1) ? -1 : 1;
        out[0] = sheet * PI + sign * out[0]; out[1] = sign * out[1];
    } else if (fnId === 10) {
        out[0] += sheet * PI;
    } else if (fnId === 12) {
        out[1] += tps;
    } else if (fnId === 13) {
        cExp(-tps * cfg.besIm, tps * cfg.besRe, _s1);
        const nr = out[0] * _s1[0] - out[1] * _s1[1];
        out[1] = out[0] * _s1[1] + out[1] * _s1[0]; out[0] = nr;
    }
}

function evalFunctionSheet(fnId, zRe, zIm, cRe, cIm, cfg, sheet, out) {
    if (!sheet) { evalFunction(fnId, zRe, zIm, cRe, cIm, cfg, out); return; }
    if (fnId === 18) { evalAlgebraic(zRe, zIm, cRe, cIm, cfg, sheet, out); return; }
    evalFunction(fnId, zRe, zIm, cRe, cIm, cfg, out);
    applySheetOffset(fnId, cfg, sheet, out);
}

function evalAlgebraic(inRe, inIm, cRe, cIm, cfg, sheet, out) {
    const alg = cfg.algebraic;
    if (!alg || !alg.terms.length) { out[0] = NaN; out[1] = NaN; return; }
    let zRe = inRe, zIm = inIm;
    if (alg.zExpr) {
        const d = _exprPoolIdx < _EXPR_POOL_DEPTH ? _exprPoolIdx : -1;
        const vr = d >= 0 ? _algVarsRe[d] : new Float64Array(2);
        const vi = d >= 0 ? _algVarsIm[d] : new Float64Array(2);
        vr[0] = inRe; vi[0] = inIm;
        vr[1] = cRe; vi[1] = cIm;
        if (evalExpressionOne(cfg, alg.zExpr, vr, vi, 2, sheet, _s2) !== 0) {
            out[0] = NaN; out[1] = NaN; return;
        }
        zRe = _s2[0]; zIm = _s2[1];
    }
    let sumRe = 0, sumIm = 0;
    const terms = alg.terms;
    for (let ti = 0; ti < terms.length; ti++) {
        const t = terms[ti];
        let vRe = t.cRe, vIm = t.cIm;
        const isOne = !sheet && vRe === 1 && vIm === 0;
        const factors = t.factors;
        for (let fi = 0; fi < factors.length; fi++) {
            const f = factors[fi];
            let aRe = zRe, aIm = zIm;
            if (f.chainedId >= 0) {
                evalFunctionSheet(f.chainedId, aRe, aIm, cRe, cIm, cfg, sheet, _s2);
                aRe = _s2[0]; aIm = _s2[1];
            }
            evalFunctionSheet(f.fnId, aRe, aIm, cRe, cIm, cfg, sheet, _s2);
            if (f.power !== 1) {
                if (!sheet || Math.floor(f.power) === f.power) cPow(_s2[0], _s2[1], f.power, 0, _s2);
                else {
                    cLn(_s2[0], _s2[1], cfg.branchCutAngle, cfg.branchCutIsRay, _s2);
                    cExp(f.power * _s2[0], f.power * (_s2[1] + TWO_PI * sheet), _s2);
                }
            }
            if (f.reciprocal) cDiv(1, 0, _s2[0], _s2[1], _s2);
            if (f.log) {
                cLnAtBase(_s2[0], _s2[1], cfg.logRe, cfg.logIm, cfg.branchCutAngle, cfg.branchCutIsRay, _s2);
                if (sheet) applySheetOffset(6, cfg, sheet, _s2);
            }
            if (f.exp) cExpAtBase(_s2[0], _s2[1], cfg.expRe, cfg.expIm, _s2);
            if (fi === 0 && isOne) {
                vRe = _s2[0]; vIm = _s2[1];
            } else {
                const nr = vRe * _s2[0] - vIm * _s2[1];
                vIm = vRe * _s2[1] + vIm * _s2[0];
                vRe = nr;
            }
        }
        if (!Number.isFinite(vRe) || !Number.isFinite(vIm)) { out[0] = NaN; out[1] = NaN; return; }
        sumRe += vRe;
        sumIm += vIm;
    }
    out[0] = sumRe;
    out[1] = sumIm;
}

// ---------------------------------------------------------------------------
// Unified expression VM (powers algebraic z-exprs, real surfaces, and dynamic aggregates)
// ---------------------------------------------------------------------------

function truthy(re, im) {
    return Number.isFinite(re) && Number.isFinite(im) && (Math.abs(re) > EXPR_EPS || Math.abs(im) > EXPR_EPS);
}

function evalExpressionOne(cfg, ins, varsRe, varsIm, varCount, sheet, out) {
    const depth = _exprPoolIdx++;
    const sr = depth < _EXPR_POOL_DEPTH ? _exprPoolRe[depth] : new Float64Array(MAX_EXPR_STACK);
    const si = depth < _EXPR_POOL_DEPTH ? _exprPoolIm[depth] : new Float64Array(MAX_EXPR_STACK);
    const tmp = depth < _EXPR_POOL_DEPTH ? _exprPoolTmp[depth] : new Float64Array(2);
    try {
        return evalExpressionInner(cfg, ins, varsRe, varsIm, varCount, sheet, out, sr, si, tmp);
    } finally {
        _exprPoolIdx = depth;
    }
}

function evalExpressionInner(cfg, ins, varsRe, varsIm, varCount, sheet, out, sr, si, tmp) {
    let sp = 0;
    let pc = 0;
    const len = ins.length;

    while (pc < len) {
        const op = ins[pc++];
        switch (op.opcode) {
            case OPS.constant:
                if (sp === MAX_EXPR_STACK) return 1;
                sr[sp] = op.re; si[sp++] = op.im; break;
            case OPS.z:
            case OPS.c:
            case OPS.variable:
                if (sp === MAX_EXPR_STACK || op.argument >= varCount) return 1;
                sr[sp] = varsRe[op.argument]; si[sp++] = varsIm[op.argument]; break;
            case OPS.negate:
                if (!sp) return 1;
                sr[sp - 1] = -sr[sp - 1]; si[sp - 1] = -si[sp - 1]; break;
            case OPS.not:
                if (!sp) return 1;
                sr[sp - 1] = truthy(sr[sp - 1], si[sp - 1]) ? 0 : 1; si[sp - 1] = 0; break;
            case OPS.truth:
                if (!sp) return 1;
                sr[sp - 1] = truthy(sr[sp - 1], si[sp - 1]) ? 1 : 0; si[sp - 1] = 0; break;
            case OPS.conjugate:
                if (!sp) return 1;
                si[sp - 1] = -si[sp - 1]; break;
            case OPS.absolute:
                if (!sp) return 1;
                sr[sp - 1] = cHypot(sr[sp - 1], si[sp - 1]); si[sp - 1] = 0; break;
            case OPS.argument:
                if (!sp) return 1;
                if (sheet) {
                    cLn(sr[sp - 1], si[sp - 1], cfg.branchCutAngle, cfg.branchCutIsRay, tmp);
                    sr[sp - 1] = tmp[1] + TWO_PI * sheet;
                } else {
                    sr[sp - 1] = Math.atan2(si[sp - 1], sr[sp - 1]);
                }
                si[sp - 1] = 0; break;
            case OPS.real:
                if (!sp) return 1;
                si[sp - 1] = 0; break;
            case OPS.imaginary:
                if (!sp) return 1;
                sr[sp - 1] = si[sp - 1]; si[sp - 1] = 0; break;
            case OPS.factorial: {
                if (!sp) return 1;
                const re = sr[sp - 1], im = si[sp - 1];
                if (!isRealFinite(re, im)) return 3;
                if (Math.floor(re) !== re) return 4;
                if (Math.abs(re) > MAX_SAFE) return 5;
                if (re < 0) return 6;
                if (re > LIMITS.map.maxFactorial) return 7;
                let v = 1;
                for (let n = 2; n <= re; n++) v *= n;
                sr[sp - 1] = v; si[sp - 1] = 0; break;
            }
            case OPS.floor:
            case OPS.ceil:
            case OPS.round:
            case OPS.trunc:
            case OPS.sign: {
                if (!sp) return 1;
                const re = sr[sp - 1], im = si[sp - 1];
                if (!isRealFinite(re, im)) return 3;
                sr[sp - 1] = op.opcode === OPS.floor ? Math.floor(re)
                    : op.opcode === OPS.ceil ? Math.ceil(re)
                    : op.opcode === OPS.round ? Math.floor(re + 0.5)
                    : op.opcode === OPS.trunc ? Math.trunc(re)
                    : (re > 0 ? 1 : re < 0 ? -1 : re);
                si[sp - 1] = 0; break;
            }
            case OPS.call: {
                if (!sp || op.argument === 18) return 1;
                const aRe = sr[sp - 1], aIm = si[sp - 1];
                evalFunction(op.argument, aRe, aIm, aRe, aIm, cfg, tmp);
                if (sheet) applySheetOffset(op.argument, cfg, sheet, tmp);
                sr[sp - 1] = tmp[0]; si[sp - 1] = tmp[1]; break;
            }
            case OPS.sqrt: {
                if (!sp) return 1;
                if (sheet) {
                    cLn(sr[sp - 1], si[sp - 1], cfg.branchCutAngle, cfg.branchCutIsRay, tmp);
                    cExp(0.5 * tmp[0], 0.5 * (tmp[1] + TWO_PI * sheet), tmp);
                } else {
                    cPow(sr[sp - 1], si[sp - 1], 0.5, 0, tmp);
                }
                sr[sp - 1] = tmp[0]; si[sp - 1] = tmp[1]; break;
            }
            case OPS.selected: {
                if (!sp) return 1;
                if (!evalMapDerivative(cfg, sr[sp - 1], si[sp - 1], cfg.derivativeOrder, tmp)) return 9;
                sr[sp - 1] = tmp[0]; si[sp - 1] = tmp[1]; break;
            }
            case OPS.bessel: {
                if (sp < 2) return 1;
                const zRe = sr[--sp], zIm = si[sp];
                cBessel(zRe, zIm, sr[sp - 1], si[sp - 1], cfg.branchCutAngle, cfg.branchCutIsRay, tmp);
                sr[sp - 1] = tmp[0]; si[sp - 1] = tmp[1]; break;
            }
            case OPS.complex: {
                if (!op.argument || op.argument > 2 || sp < op.argument) return 1;
                if (op.argument === 1) {
                    if (!isRealFinite(sr[sp - 1], si[sp - 1])) return 3;
                    si[sp - 1] = 0;
                } else {
                    const rRe = sr[--sp], rIm = si[sp];
                    if (!isRealFinite(sr[sp - 1], si[sp - 1]) || !isRealFinite(rRe, rIm)) return 3;
                    si[sp - 1] = rRe;
                }
                break;
            }
            case OPS.min:
            case OPS.max: {
                const cnt = op.argument;
                if (!cnt || sp < cnt) return 1;
                let chosen = op.opcode === OPS.min ? Infinity : -Infinity;
                for (let idx = sp - cnt; idx < sp; idx++) {
                    const re = sr[idx], im = si[idx];
                    if (!isRealFinite(re, im)) return 3;
                    if ((op.opcode === OPS.min && re < chosen) || (op.opcode === OPS.max && re > chosen)) chosen = re;
                }
                sp -= cnt - 1;
                sr[sp - 1] = chosen; si[sp - 1] = 0; break;
            }
            case OPS.mod: {
                if (sp < 2) return 1;
                const rRe = sr[--sp], rIm = si[sp];
                const lRe = sr[sp - 1], lIm = si[sp - 1];
                if (!isRealFinite(lRe, lIm) || !isRealFinite(rRe, rIm)) return 3;
                if (rRe === 0) return 8;
                sr[sp - 1] = lRe % rRe; si[sp - 1] = 0; break;
            }
            case OPS.gcd: {
                if (sp < 2) return 1;
                const rRe = sr[--sp], rIm = si[sp];
                const lRe = sr[sp - 1], lIm = si[sp - 1];
                if (!isRealFinite(lRe, lIm) || !isRealFinite(rRe, rIm)) return 3;
                if (Math.floor(lRe) !== lRe || Math.floor(rRe) !== rRe) return 4;
                if (Math.abs(lRe) > MAX_SAFE || Math.abs(rRe) > MAX_SAFE) return 5;
                let a = Math.abs(lRe), b = Math.abs(rRe);
                while (b !== 0) { const next = a % b; a = b; b = next; }
                sr[sp - 1] = a; si[sp - 1] = 0; break;
            }
            case OPS.isPrime: {
                if (!sp) return 1;
                const re = sr[sp - 1], im = si[sp - 1];
                if (!isRealFinite(re, im)) return 3;
                if (Math.floor(re) !== re) return 4;
                if (Math.abs(re) > MAX_SAFE) return 5;
                sr[sp - 1] = isPrimeInt(re) ? 1 : 0; si[sp - 1] = 0; break;
            }
            case OPS.jumpFalse:
            case OPS.jumpTrue: {
                if (!sp || op.argument > len) return 1;
                const t = truthy(sr[--sp], si[sp]);
                if ((op.opcode === OPS.jumpFalse && !t) || (op.opcode === OPS.jumpTrue && t)) pc = op.argument;
                break;
            }
            case OPS.jump:
                if (op.argument > len) return 1;
                pc = op.argument; break;
            default: {
                if (sp < 2) return 1;
                const rRe = sr[--sp], rIm = si[sp];
                const lRe = sr[sp - 1], lIm = si[sp - 1];
                if (op.opcode === OPS.add) { sr[sp - 1] = lRe + rRe; si[sp - 1] = lIm + rIm; }
                else if (op.opcode === OPS.subtract) { sr[sp - 1] = lRe - rRe; si[sp - 1] = lIm - rIm; }
                else if (op.opcode === OPS.multiply) {
                    sr[sp - 1] = lRe * rRe - lIm * rIm;
                    si[sp - 1] = lRe * rIm + lIm * rRe;
                } else if (op.opcode === OPS.divide) {
                    if (rRe === 0 && rIm === 0) return 2;
                    cDiv(lRe, lIm, rRe, rIm, tmp);
                    if (!Number.isFinite(tmp[0]) || !Number.isFinite(tmp[1])) return 2;
                    sr[sp - 1] = tmp[0]; si[sp - 1] = tmp[1];
                } else if (op.opcode === OPS.power) {
                    if (sheet) {
                        cLn(lRe, lIm, cfg.branchCutAngle, cfg.branchCutIsRay, tmp);
                        const lnIm = tmp[1] + TWO_PI * sheet;
                        cExp(rRe * tmp[0] - rIm * lnIm, rRe * lnIm + rIm * tmp[0], tmp);
                    } else {
                        cPow(lRe, lIm, rRe, rIm, tmp);
                    }
                    sr[sp - 1] = tmp[0]; si[sp - 1] = tmp[1];
                } else if (op.opcode >= OPS.equal && op.opcode <= OPS.greaterEqual) {
                    let cmp = false;
                    if (op.opcode === OPS.equal || op.opcode === OPS.notEqual) {
                        cmp = Math.abs(lRe - rRe) <= EXPR_EPS && Math.abs(lIm - rIm) <= EXPR_EPS;
                        if (op.opcode === OPS.notEqual) cmp = !cmp;
                    } else {
                        if (!isRealFinite(lRe, lIm) || !isRealFinite(rRe, rIm)) return 3;
                        cmp = op.opcode === OPS.less ? lRe < rRe
                            : op.opcode === OPS.lessEqual ? lRe <= rRe
                            : op.opcode === OPS.greater ? lRe > rRe : lRe >= rRe;
                    }
                    sr[sp - 1] = cmp ? 1 : 0; si[sp - 1] = 0;
                } else return 1;
                break;
            }
        }
    }
    if (sp !== 1 || !Number.isFinite(sr[0]) || !Number.isFinite(si[0])) return 9;
    out[0] = sr[0];
    out[1] = si[0];
    return 0;
}

function evalDynamicCore(cfg, paramRe, paramIm, sheet, out, detail = null) {
    const dyn = cfg.dynamic;
    if (!dyn || dyn.varCount > MAX_EXPR_STACK || dyn.reduction > 2) {
        out[0] = NaN; out[1] = NaN; return false;
    }
    const baseCfg = { ...cfg, chainCount: 1, zeroSeed: false, seedRe: 0, seedIm: 0, derivativeOrder: 0, dynamic: null };
    const varsRe = new Float64Array(dyn.varCount);
    const varsIm = new Float64Array(dyn.varCount);
    const ptOut = new Float64Array(2);
    const tmOut = new Float64Array(2);

    let finRe = dyn.reduction === 2 ? 1 : 0;
    let finIm = 0;
    let compRe = 0, compIm = 0;
    let logAbs = 0, arg = 0;
    let prodZero = false, prodFinite = true, stopped = false, hasValue = false;

    for (let s = 0; s < dyn.srcCount; s++) {
        const base = s * dyn.varCount;
        for (let k = 0; k < dyn.varCount; k++) {
            const fl = dyn.flags[k];
            if (fl === 1) { varsRe[k] = paramRe; varsIm[k] = paramIm; }
            else if (fl === 2) { varsRe[k] = paramRe; varsIm[k] = 0; }
            else { varsRe[k] = dyn.varsRe[base + k]; varsIm[k] = dyn.varsIm[base + k]; }
        }
        ptOut[0] = NaN; ptOut[1] = NaN;
        tmOut[0] = NaN; tmOut[1] = NaN;
        const ptErr = evalExpressionOne(baseCfg, dyn.pointIns, varsRe, varsIm, dyn.varCount, sheet, ptOut);
        const ptOk = ptErr === 0 && Number.isFinite(ptOut[0]) && Number.isFinite(ptOut[1]);
        if (ptOk) {
            for (let k = 0; k < dyn.varCount; k++) {
                if (dyn.flags[k] === 3) { varsRe[k] = ptOut[0]; varsIm[k] = ptOut[1]; }
            }
        }
        let tmErr = 0;
        let tmOk = false;
        if (ptOk) {
            tmErr = evalExpressionOne(baseCfg, dyn.termIns, varsRe, varsIm, dyn.varCount, sheet, tmOut);
            tmOk = tmErr === 0 && Number.isFinite(tmOut[0]) && Number.isFinite(tmOut[1]);
        }
        if (detail) {
            detail.pointValues[s] = { re: ptOut[0], im: ptOut[1] };
            detail.termValues[s] = { re: tmOut[0], im: tmOut[1] };
            detail.errors[s] = ptOk ? tmErr : (ptErr || 9);
        }

        if (stopped) {
            if (detail) {
                detail.reductionStatus[s] = 3;
                detail.partialValues[s] = { re: NaN, im: NaN };
                detail.partialProducts[s] = { normalized: { re: NaN, im: NaN }, logAbs: NaN, argument: NaN, zero: true, finite: true };
            }
            continue;
        }
        if (!tmOk) {
            if (dyn.invalidPolicy) {
                if (detail) detail.reductionStatus[s] = 1;
            } else {
                stopped = true;
                if (detail) detail.reductionStatus[s] = 2;
            }
            if (detail) {
                detail.partialValues[s] = { re: NaN, im: NaN };
                detail.partialProducts[s] = { normalized: { re: NaN, im: NaN }, logAbs: NaN, argument: NaN, zero: true, finite: true };
            }
            continue;
        }
        hasValue = true;
        if (detail) detail.reductionStatus[s] = 0;
        const tRe = tmOut[0], tIm = tmOut[1];
        if (dyn.reduction === 1) {
            const nRe = finRe + tRe;
            compRe += Math.abs(finRe) >= Math.abs(tRe) ? (finRe - nRe + tRe) : (tRe - nRe + finRe);
            finRe = nRe;
            const nIm = finIm + tIm;
            compIm += Math.abs(finIm) >= Math.abs(tIm) ? (finIm - nIm + tIm) : (tIm - nIm + finIm);
            finIm = nIm;
            if (detail) detail.partialValues[s] = { re: finRe + compRe, im: finIm + compIm };
        } else if (dyn.reduction === 2) {
            const mag = cHypot(tRe, tIm);
            if (mag === 0) {
                prodZero = true;
                logAbs = -Infinity;
                finRe = 0; finIm = 0;
            } else if (!Number.isFinite(mag)) {
                prodFinite = false;
                finRe = NaN; finIm = NaN;
            } else {
                logAbs += Math.log(mag);
                arg += Math.atan2(tIm, tRe);
                const nr = finRe * tRe - finIm * tIm;
                finIm = finRe * tIm + finIm * tRe;
                finRe = nr;
            }
            if (detail) {
                detail.partialValues[s] = { re: finRe, im: finIm };
                detail.partialProducts[s] = {
                    normalized: prodZero || !prodFinite ? { re: finRe, im: finIm } : { re: Math.cos(arg), im: Math.sin(arg) },
                    logAbs, argument: arg, zero: prodZero, finite: prodFinite
                };
            }
        } else {
            finRe = tRe; finIm = tIm;
            if (detail) detail.partialValues[s] = { re: finRe, im: finIm };
        }
    }
    if (dyn.reduction === 1) { finRe += compRe; finIm += compIm; }
    out[0] = finRe;
    out[1] = finIm;
    if (detail && dyn.reduction === 2) {
        detail.product = {
            value: { re: finRe, im: finIm },
            normalized: prodZero || !prodFinite ? { re: finRe, im: finIm } : { re: Math.cos(arg), im: Math.sin(arg) },
            logAbs, argument: arg, zero: prodZero, finite: prodFinite
        };
    }
    return (hasValue || dyn.reduction !== 0) && Number.isFinite(finRe) && Number.isFinite(finIm);
}

function evalTaylor(taylor, zRe, zIm, out) {
    const dRe = zRe - taylor.cRe;
    const dIm = zIm - taylor.cIm;
    if (Number.isFinite(taylor.radSq) && dRe * dRe + dIm * dIm > taylor.radSq * 1.000001) {
        out[0] = NaN; out[1] = NaN; return false;
    }
    cEvalPoly(dRe, dIm, taylor.re, taylor.im, taylor.count, out);
    return Number.isFinite(out[0]) && Number.isFinite(out[1]);
}

const wrap1 = fn => (r, i, _cr, _ci, o) => { fn(r, i, o); return Number.isFinite(o[0]) && Number.isFinite(o[1]); };
const SIMPLE_STEP_FNS = Object.freeze({
    1: wrap1(cCos), 2: wrap1(cSin), 3: wrap1(cTan), 4: wrap1(cSec),
    7: wrap1(cSinh), 8: wrap1(cTanh), 9: wrap1(cAsin), 10: wrap1(cAtan),
    11: wrap1(cGamma), 12: wrap1(cLogGamma)
});

function buildStepEvaluator(cfg) {
    if (cfg.taylor) { const t = cfg.taylor; return (r, i, _cr, _ci, o) => evalTaylor(t, r, i, o); }
    if (cfg.dynamic) return (r, i, _cr, _ci, o) => evalDynamicCore(cfg, r, i, 0, o, null);
    const simple = SIMPLE_STEP_FNS[cfg.fnId];
    if (simple) return simple;
    switch (cfg.fnId) {
        case 0: return (_r, _i, cr, ci, o) => { o[0] = cr; o[1] = ci; return Number.isFinite(cr) && Number.isFinite(ci); };
        case 5: {
            const { expRe: br, expIm: bi } = cfg;
            return bi === 0 && Math.abs(br - Math.E) < EXPR_EPS
                ? wrap1(cExp)
                : (r, i, _cr, _ci, o) => { cExpAtBase(r, i, br, bi, o); return Number.isFinite(o[0]) && Number.isFinite(o[1]); };
        }
        case 6: {
            const { logRe: br, logIm: bi, branchCutAngle: ang } = cfg;
            return (r, i, _cr, _ci, o) => { cLnAtBase(r, i, br, bi, ang, true, o); return Number.isFinite(o[0]) && Number.isFinite(o[1]); };
        }
        case 13: {
            const { besRe: or, besIm: oi, branchCutAngle: ang } = cfg;
            return (r, i, _cr, _ci, o) => { cBessel(r, i, or, oi, ang, true, o); return Number.isFinite(o[0]) && Number.isFinite(o[1]); };
        }
        case 14: {
            const { fractionalPower: p, branchCutAngle: ang } = cfg;
            return (r, i, _cr, _ci, o) => { cPowBranch(r, i, p, ang, true, o); return Number.isFinite(o[0]) && Number.isFinite(o[1]); };
        }
        case 15: {
            const { mARe, mAIm, mBRe, mBIm, mCRe, mCIm, mDRe, mDIm } = cfg;
            return (r, i, _cr, _ci, o) => {
                cDiv(mARe * r - mAIm * i + mBRe, mARe * i + mAIm * r + mBIm,
                     mCRe * r - mCIm * i + mDRe, mCRe * i + mCIm * r + mDIm, o);
                return Number.isFinite(o[0]) && Number.isFinite(o[1]);
            };
        }
        case 16: {
            const cont = cfg.zetaContinuation;
            return (r, i, _cr, _ci, o) => { cZeta(r, i, cont, o); return Number.isFinite(o[0]) && Number.isFinite(o[1]); };
        }
        case 17: {
            const { polyRe, polyIm, polyCount } = cfg;
            return (r, i, _cr, _ci, o) => { cEvalPoly(r, i, polyRe, polyIm, polyCount, o); return Number.isFinite(o[0]) && Number.isFinite(o[1]); };
        }
        case 18: {
            // Fast path for Mandelbrot / Julia z^2 + c
            const alg = cfg.algebraic;
            if (alg && !alg.zExpr && alg.terms.length === 2 &&
                cfg.polyCount === 3 && cfg.polyRe[0] === 0 && cfg.polyIm[0] === 0 &&
                cfg.polyRe[1] === 0 && cfg.polyIm[1] === 0 && cfg.polyRe[2] === 1 && cfg.polyIm[2] === 0) {
                const isPlain = (t, id) => t.cRe === 1 && t.cIm === 0 && t.factors.length === 1 &&
                    t.factors[0].fnId === id && t.factors[0].chainedId < 0 && t.factors[0].power === 1 &&
                    !t.factors[0].reciprocal && !t.factors[0].log && !t.factors[0].exp;
                const [t0, t1] = alg.terms;
                if ((isPlain(t0, 17) && isPlain(t1, 0)) || (isPlain(t1, 17) && isPlain(t0, 0))) {
                    return (r, i, cr, ci, o) => {
                        const nr = r * r - i * i + cr, ni = 2 * r * i + ci;
                        o[0] = nr; o[1] = ni;
                        return Number.isFinite(nr) && Number.isFinite(ni);
                    };
                }
            }
            return (r, i, cr, ci, o) => { evalAlgebraic(r, i, cr, ci, cfg, 0, o); return Number.isFinite(o[0]) && Number.isFinite(o[1]); };
        }
        case 19: return (r, i, _cr, _ci, o) => { o[0] = r; o[1] = i; return Number.isFinite(r) && Number.isFinite(i); };
        default: return (_r, _i, _cr, _ci, o) => { o[0] = NaN; o[1] = NaN; return false; };
    }
}

function evalMapPoint(cfg, stepFn, zRe, zIm, out) {
    const count = cfg.chainCount;
    let curRe = cfg.zeroSeed ? cfg.seedRe : zRe;
    let curIm = cfg.zeroSeed ? cfg.seedIm : zIm;
    if (count === 1) {
        if (!stepFn(curRe, curIm, zRe, zIm, out)) {
            out[0] = NaN; out[1] = NaN; return false;
        }
        return true;
    }
    for (let i = 0; i < count; i++) {
        const pRe = curRe, pIm = curIm;
        if (!stepFn(curRe, curIm, zRe, zIm, out)) {
            out[0] = NaN; out[1] = NaN; return false;
        }
        curRe = out[0];
        curIm = out[1];
        if (curRe === pRe && curIm === pIm) break;
    }
    out[0] = curRe;
    out[1] = curIm;
    return true;
}

const _derivLeft = Array.from({ length: 8 }, () => new Float64Array(2));
const _derivRight = Array.from({ length: 8 }, () => new Float64Array(2));

function evalMapDerivative(cfg, zRe, zIm, order, out, stepFn = null) {
    const step = stepFn || buildStepEvaluator(cfg);
    if (order === 0) return evalMapPoint(cfg, step, zRe, zIm, out);
    const mult = order > 1 ? 100 : 1;
    const scale = Math.max(Math.abs(zRe), Math.abs(zIm));
    let h = 1e-6 * mult * (scale > 1 ? scale : 1);
    const left = order < 8 ? _derivLeft[order] : new Float64Array(2);
    const right = order < 8 ? _derivRight[order] : new Float64Array(2);
    let okL = evalMapDerivative(cfg, zRe - h, zIm, order - 1, left, step);
    let okR = evalMapDerivative(cfg, zRe + h, zIm, order - 1, right, step);
    if ((!okL || !okR) && scale > 0 && scale < 1) {
        h = 1e-4 * mult * scale;
        okL = evalMapDerivative(cfg, zRe - h, zIm, order - 1, left, step);
        okR = evalMapDerivative(cfg, zRe + h, zIm, order - 1, right, step);
    }
    const rRe = (right[0] - left[0]) * 0.5 / h;
    const rIm = (right[1] - left[1]) * 0.5 / h;
    out[0] = rRe;
    out[1] = rIm;
    return okL && okR && Number.isFinite(rRe) && Number.isFinite(rIm);
}

/**
 * Compile map options once into a fast zero-allocation point evaluator `(re, im, out) => boolean`.
 */
export function compileMapEvaluator(options) {
    const cfg = normalizeMapConfig(options);
    const step = buildStepEvaluator(cfg);
    const order = cfg.derivativeOrder;
    const evalPoint = order === 0
        ? (re, im, out) => evalMapPoint(cfg, step, re, im, out)
        : (re, im, out) => evalMapDerivative(cfg, re, im, order, out, step);
    evalPoint.config = cfg;
    evalPoint.step = step;
    return evalPoint;
}

// ---------------------------------------------------------------------------
// Public engine functions (exact contracts)
// ---------------------------------------------------------------------------

export function evaluateNativePoints(options, points) {
    if (!Array.isArray(points) || !points.length) return { values: [], valid: new Uint8Array() };
    const evalPt = compileMapEvaluator(options);
    const n = points.length;
    const values = new Array(n);
    const valid = new Uint8Array(n);
    const out = new Float64Array(2);
    for (let i = 0; i < n; i++) {
        const p = points[i];
        const re = typeof p?.re === 'number' ? p.re : Number(p?.re);
        const im = typeof p?.im === 'number' ? p.im : Number(p?.im);
        if (!Number.isFinite(re) || !Number.isFinite(im)) {
            throw new Error('Native complex input requires finite real and imaginary components.');
        }
        const ok = evalPt(re, im, out);
        valid[i] = ok ? 1 : 0;
        values[i] = ok ? { re: out[0], im: out[1] } : { re: NaN, im: NaN };
    }
    return { values, valid };
}

export function evaluateNativeAlgebraic(options, points, parameters = points) {
    if (!Array.isArray(points) || !Array.isArray(parameters) || parameters.length !== points.length) {
        throw new Error('Native algebraic evaluation requires equally sized point and parameter arrays.');
    }
    if (!points.length) return { values: [], valid: new Uint8Array() };
    const cfg = normalizeMapConfig({ ...options, functionKey: 'algebraic_chaining' });
    const step = buildStepEvaluator(cfg);
    const n = points.length;
    const values = new Array(n);
    const valid = new Uint8Array(n);
    const out = new Float64Array(2);
    const count = cfg.chainCount;
    for (let i = 0; i < n; i++) {
        const p = requireFiniteComplex(points[i], 'Native algebraic input');
        const c = requireFiniteComplex(parameters[i], 'Native algebraic parameter');
        let curRe = cfg.zeroSeed ? cfg.seedRe : p.re;
        let curIm = cfg.zeroSeed ? cfg.seedIm : p.im;
        let ok = true;
        for (let iter = 0; iter < count; iter++) {
            const pRe = curRe, pIm = curIm;
            if (!step(curRe, curIm, c.re, c.im, out)) { ok = false; break; }
            curRe = out[0]; curIm = out[1];
            if (curRe === pRe && curIm === pIm) break;
        }
        valid[i] = ok ? 1 : 0;
        values[i] = ok ? { re: curRe, im: curIm } : { re: NaN, im: NaN };
    }
    return { values, valid };
}

export function evaluateNativeSheets(options, points, sheets) {
    if (!Array.isArray(points) || !Array.isArray(sheets) || sheets.length !== points.length) {
        throw new Error('Native sheet evaluation requires equally sized point and sheet arrays.');
    }
    if (!points.length) return { values: [], valid: new Uint8Array() };
    const cfg = normalizeMapConfig(options);
    const n = points.length;
    const values = new Array(n);
    const valid = new Uint8Array(n);
    const out = new Float64Array(2);
    const count = cfg.chainCount;
    for (let i = 0; i < n; i++) {
        const p = requireFiniteComplex(points[i], 'Native sheet input');
        const sheet = requireInteger(sheets[i], `Native sheet ${i}`);
        let curRe = cfg.zeroSeed ? cfg.seedRe : p.re;
        let curIm = cfg.zeroSeed ? cfg.seedIm : p.im;
        let ok = true;
        for (let iter = 0; iter < count; iter++) {
            const pRe = curRe, pIm = curIm;
            if (cfg.dynamic) {
                ok = evalDynamicCore(cfg, curRe, curIm, sheet, out, null);
                if (!ok) break;
            } else {
                evalFunctionSheet(cfg.fnId, curRe, curIm, p.re, p.im, cfg, sheet, out);
                ok = Number.isFinite(out[0]) && Number.isFinite(out[1]);
                if (!ok) break;
            }
            curRe = out[0]; curIm = out[1];
            if (curRe === pRe && curIm === pIm) break;
        }
        valid[i] = ok ? 1 : 0;
        values[i] = ok ? { re: curRe, im: curIm } : { re: NaN, im: NaN };
    }
    return { values, valid };
}


export function evaluateNativeDynamic(mapOptions, dynamic, parameter) {
    if (!dynamic?.variables?.length) {
        return {
            pointValues: [], termValues: [], errors: new Uint8Array(), reductionStatus: new Uint8Array(),
            partialValues: [], finalValue: dynamic?.reduction === 2 ? { re: 1, im: 0 } : { re: 0, im: 0 },
            product: null, valid: true
        };
    }
    const count = dynamic.variables.length;
    const cfg = normalizeMapConfig({ ...mapOptions, dynamicAggregate: dynamic });
    const p = requireFiniteComplex(parameter, 'Native dynamic parameter');
    const detail = {
        pointValues: new Array(count),
        termValues: new Array(count),
        errors: new Uint8Array(count),
        reductionStatus: new Uint8Array(count),
        partialValues: new Array(count),
        partialProducts: Array.from({ length: count }, () => ({
            normalized: { re: 0, im: 0 }, logAbs: 0, argument: 0, zero: false, finite: false
        })),
        product: null
    };
    const out = new Float64Array(2);
    const valid = evalDynamicCore(cfg, p.re, p.im, 0, out, detail);
    return {
        ...detail,
        finalValue: { re: out[0], im: out[1] },
        valid
    };
}

export function computeNativeTaylorCoefficients(map, center, radius, order) {
    requireFiniteComplex(center, 'Native Taylor center');
    const r = requirePosNum(radius, 'Native Taylor sampling radius');
    const n = requireIntIn(order, 0, LIMITS.map.maxTaylorOrder, 'Native Taylor order');
    const steps = Math.max(128, 24 * (n + 1));
    const evalPt = compileMapEvaluator({ ...map, taylor: null });
    const accRe = new Float64Array(n + 1);
    const accIm = new Float64Array(n + 1);
    const out = new Float64Array(2);

    for (let k = 0; k < steps; k++) {
        const theta = (k / steps) * TWO_PI;
        const ok = evalPt(center.re + r * Math.cos(theta), center.im + r * Math.sin(theta), out);
        if (!ok || !Number.isFinite(out[0]) || !Number.isFinite(out[1])) {
            throw new Error('Native Taylor coefficient job failed with status -3.');
        }
        const vRe = out[0], vIm = out[1];
        const stepRe = Math.cos(-theta), stepIm = Math.sin(-theta);
        let rotRe = 1, rotIm = 0;
        for (let m = 0; m <= n; m++) {
            accRe[m] += vRe * rotRe - vIm * rotIm;
            accIm[m] += vRe * rotIm + vIm * rotRe;
            const nr = rotRe * stepRe - rotIm * stepIm;
            rotIm = rotRe * stepIm + rotIm * stepRe;
            rotRe = nr;
        }
    }
    const invN = 1 / steps;
    const coeffs = new Array(n + 1);
    for (let m = 0; m <= n; m++) {
        const denom = Math.pow(r, m);
        const cr = (accRe[m] * invN) / denom;
        const ci = (accIm[m] * invN) / denom;
        if (!Number.isFinite(cr) || !Number.isFinite(ci)) {
            throw new Error('Native Taylor coefficient job failed with status -3.');
        }
        coeffs[m] = { re: cr, im: ci };
    }
    return coeffs;
}

// ---------------------------------------------------------------------------
// Discrete source generator (matches discrete.c exactly)
// ---------------------------------------------------------------------------

function isGaussianPrime(a, b) {
    if ((!a && !b) || Math.abs(a) > 94906265 || Math.abs(b) > 94906265) return false;
    if (a && b) return isPrimeInt(a * a + b * b);
    const axis = Math.abs(a || b);
    return isPrimeInt(axis) && axis % 4 === 3;
}

function gaussianCompare(l, r) {
    const ln = l.re * l.re + l.im * l.im;
    const rn = r.re * r.re + r.im * r.im;
    if (ln !== rn) return ln < rn ? -1 : 1;
    const la = Math.atan2(l.im, l.re);
    const ra = Math.atan2(r.im, r.re);
    if (la !== ra) return la < ra ? -1 : 1;
    if (l.re !== r.re) return l.re < r.re ? -1 : 1;
    return l.im - r.im;
}

const DEFAULT_EXPR_CFG = Object.freeze({
    fnId: 19, chainCount: 1, zeroSeed: false, derivativeOrder: 0,
    seedRe: 0, seedIm: 0, expRe: Math.E, expIm: 0, logRe: Math.E, logIm: 0,
    besRe: 0, besIm: 0, mARe: 1, mAIm: 0, mBRe: 0, mBIm: 0, mCRe: 0, mCIm: 0, mDRe: 1, mDIm: 0,
    polyRe: new Float64Array(1), polyIm: new Float64Array(1), polyCount: 1,
    fractionalPower: 0.5, branchCutAngle: PI, branchCutIsRay: false, zetaContinuation: false,
    algebraic: null, taylor: null, dynamic: null
});

export function generateNativeDiscreteValues(config, runtime = {}) {
    if (!config || typeof config !== 'object') throw new Error('Native discrete source requires configuration.');
    const count = requireIntIn(config.count, 0, Infinity, 'Native discrete source count');
    if (!count) return { values: [], attempts: 0, invalidCount: 0, attemptErrors: [] };
    let kind = SOURCE_KINDS[config.kind];
    if (kind === undefined) throw new Error(`Unknown native discrete source kind "${config.kind}".`);
    if ((config.kind === 'integers' || config.kind === 'naturals') && config.ordering === 'symmetric') kind = 1;

    const includeZero = Boolean(config.includeZero);
    const includeNegative = Boolean(config.includeNegative);
    const allAssociates = config.associatePolicy !== 'representatives';
    const includeConjugates = config.includeConjugates !== false;
    const normBound = (config.kind === 'gaussian_integers' && config.boundType === 'norm') ||
        (config.kind === 'gaussian_primes' && config.boundType !== 'square');

    if (!runtime.parameters || typeof runtime.parameters !== 'object' || Array.isArray(runtime.parameters)) {
        throw new Error('Native discrete source requires an explicit parameter environment.');
    }
    const paramEntries = Object.entries(runtime.parameters);
    const paramNames = paramEntries.map(([name]) => name);

    let genProg = null, predProg = null;
    if (config.kind === 'expression') {
        if (typeof config.generatorExpression !== 'string' || !config.generatorExpression.trim()) {
            throw new Error('Native expression sources require a generator expression.');
        }
        genProg = compileNativeExpressionProgram(parseExpression(config.generatorExpression), ['j', ...paramNames]);
        if (typeof config.filterExpression !== 'string') {
            throw new Error('Native expression-source filters must be strings.');
        }
        if (config.filterExpression.trim()) {
            predProg = compileNativeExpressionProgram(parseExpression(config.filterExpression.trim()), ['d', 'j', ...paramNames]);
        }
    }

    const maxAttempts = config.kind === 'expression'
        ? requireIntIn(config.maxAttempts, count, Infinity, 'Native discrete-source attempt limit')
        : count;
    const start = requireFiniteNumber(config.start, 'Native discrete-source start');
    const step = requireFiniteNumber(config.step, 'Native discrete-source step');
    const ratio = requireFiniteNumber(config.ratio, 'Native discrete-source ratio');
    const min = requireFiniteNumber(config.min, 'Native discrete-source minimum');
    const max = requireFiniteNumber(config.max, 'Native discrete-source maximum');
    const bound = requireIntIn(config.bound, 1, Infinity, 'Native discrete-source bound');

    if (kind === 7) {
        const pCount = paramEntries.length;
        const genRe = new Float64Array(pCount + 1), genIm = new Float64Array(pCount + 1);
        const predRe = predProg ? new Float64Array(pCount + 2) : null;
        const predIm = predProg ? new Float64Array(pCount + 2) : null;
        for (let i = 0; i < pCount; i++) {
            const v = paramEntries[i][1];
            const vr = typeof v?.re === 'number' ? v.re : Number(v?.re);
            const vi = typeof v?.im === 'number' ? v.im : Number(v?.im);
            const ok = Number.isFinite(vr) && Number.isFinite(vi);
            genRe[i + 1] = ok ? vr : NaN;
            genIm[i + 1] = ok ? vi : NaN;
            if (predRe) { predRe[i + 2] = genRe[i + 1]; predIm[i + 2] = genIm[i + 1]; }
        }
        const values = [];
        const attemptErrors = new Uint8Array(maxAttempts);
        const out = new Float64Array(2);
        const keep = new Float64Array(2);
        let attempts = 0;
        while (values.length < count && attempts < maxAttempts) {
            genRe[0] = attempts; genIm[0] = 0;
            let err = evalExpressionOne(DEFAULT_EXPR_CFG, genProg.instructions, genRe, genIm, pCount + 1, 0, out);
            let ok = err === 0;
            if (ok && predProg) {
                predRe[0] = out[0]; predIm[0] = out[1];
                predRe[1] = attempts; predIm[1] = 0;
                err = evalExpressionOne(DEFAULT_EXPR_CFG, predProg.instructions, predRe, predIm, pCount + 2, 0, keep);
                ok = err === 0 && Number.isFinite(keep[0]) && Number.isFinite(keep[1]) && (keep[0] !== 0 || keep[1] !== 0);
            }
            if (ok) values.push({ re: out[0], im: out[1] });
            attemptErrors[attempts] = err;
            attempts++;
        }
        return { values, attempts, invalidCount: 0, attemptErrors: attemptErrors.subarray(0, attempts) };
    }

    if (kind === 5 || kind === 6) {
        let searchBound = Math.max(1, bound, Math.ceil(Math.sqrt(count)));
        for (;;) {
            const side = searchBound * 2 + 1;
            if (side > 100000) throw new Error('Native discrete source job failed with status -3.');
            const cand = [];
            const rSq = searchBound * searchBound;
            for (let a = -searchBound; a <= searchBound; a++) {
                for (let b = -searchBound; b <= searchBound; b++) {
                    if (normBound && a * a + b * b > rSq) continue;
                    if (kind === 5) {
                        if (!includeZero && !a && !b) continue;
                    } else {
                        if (!isGaussianPrime(a, b)) continue;
                        if (!includeConjugates && b < 0) continue;
                        if (!allAssociates) {
                            const canonical = includeConjugates ? (a > 0 || (!a && b > 0)) : (a > 0 && b >= 0);
                            if (!canonical) continue;
                        }
                    }
                    cand.push({ re: a, im: b });
                }
            }
            cand.sort(gaussianCompare);
            if (cand.length >= count) {
                const values = cand.slice(0, count);
                return { values, attempts: values.length, invalidCount: 0, attemptErrors: new Uint8Array() };
            }
            searchBound *= 2;
        }
    }

    const values = [];
    let invalidCount = 0;
    const append = re => {
        if (!Number.isFinite(re)) { invalidCount++; return; }
        values.push({ re, im: 0 });
    };

    if (kind === 1) {
        let radius = Math.max(1, Math.abs(start));
        if (includeZero && values.length < count) append(0);
        while (values.length + invalidCount < count) {
            append(radius);
            if (values.length + invalidCount < count) append(-radius);
            radius += Math.abs(step);
        }
    } else if (kind === 0) {
        for (let i = 0; i < count; i++) append(start + i * step);
    } else if (kind === 2) {
        let cur = start;
        for (let i = 0; i < count; i++) { append(cur); cur *= ratio; }
    } else if (kind === 3) {
        for (let i = 0; i < count; i++) {
            const d = start + i * step;
            append(d === 0 ? NaN : 1 / d);
        }
    } else if (kind === 4) {
        let cand = min <= 2 ? 2 : Math.ceil(min);
        if (cand > 2 && cand % 2 === 0) cand++;
        const target = includeNegative ? Math.floor((count + 1) / 2) : count;
        while (values.length < target && cand <= max) {
            if (isPrimeInt(cand)) values.push({ re: cand, im: 0 });
            cand = cand === 2 ? 3 : cand + 2;
        }
        if (includeNegative) {
            const expanded = [];
            for (let i = 0; i < values.length && expanded.length < count; i++) {
                expanded.push(values[i]);
                if (expanded.length < count) expanded.push({ re: -values[i].re, im: 0 });
            }
            return { values: expanded, attempts: expanded.length, invalidCount: 0, attemptErrors: new Uint8Array() };
        }
    }
    return { values, attempts: values.length + invalidCount, invalidCount, attemptErrors: new Uint8Array() };
}

export function evalExpressionAt(cfg, instructions, varsRe, varsIm, varCount, sheet, out) {
    return evalExpressionOne(cfg, instructions, varsRe, varsIm, varCount, sheet, out);
}
