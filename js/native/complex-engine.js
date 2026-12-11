import { collectExpressionDependencies, parseExpression } from '../math/expression/parser.js';
import { requireFiniteComplex, requireFiniteNumber, requireFiniteRange, requireInteger } from '../utils/numeric-contracts.js';

const wasmUrl = new URL('../../native/build/complex_engine.wasm', import.meta.url);

async function loadBytes() {
    if (wasmUrl.protocol === 'file:') {
        const mod = 'node:fs/promises';
        return (await import(/* @vite-ignore */ mod)).readFile(wasmUrl);
    }
    const res = await fetch(wasmUrl);
    if (!res.ok) throw new Error(`Native complex engine failed to load: HTTP ${res.status}`);
    return res.arrayBuffer();
}

let wasmMemory = null;
const wasi = {
    fd_close: () => 0,
    fd_seek(_fd, _lo, _hi, _whence, newOffset) {
        if (wasmMemory && newOffset) new DataView(wasmMemory.buffer).setBigUint64(newOffset, 0n, true);
        return 0;
    },
    fd_write(_fd, iovecs, count, written) {
        if (!wasmMemory) return 8;
        const view = new DataView(wasmMemory.buffer);
        let bytes = 0;
        for (let i = 0; i < count; i++) bytes += view.getUint32(iovecs + i * 8 + 4, true);
        view.setUint32(written, bytes, true);
        return 0;
    }
};

const { instance } = await WebAssembly.instantiate(await loadBytes(), {
    env: { emscripten_notify_memory_growth() {} },
    wasi_snapshot_preview1: wasi
});
const wasm = instance.exports;
wasmMemory = wasm.memory;
wasm._initialize();
if (wasm.ce_abi_version() !== 3) {
    throw new Error(`Unsupported native complex engine ABI ${wasm.ce_abi_version()}.`);
}

const NATIVE_FUNCTION_IDS = Object.freeze({
    c: 0, cos: 1, sin: 2, tan: 3, sec: 4, exp: 5, ln: 6, sinh: 7, tanh: 8,
    asin: 9, atan: 10, gamma: 11, loggamma: 12, bessel: 13, power: 14,
    mobius: 15, zeta: 16, polynomial: 17, algebraic_chaining: 18, identity: 19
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

// C ABI layout offsets for MapConfig (size 328 bytes)
const MAP_CONFIG_SIZE = 328;
const OFF = Object.freeze({
    fnBase: 16, polyPtr: 128, polyCount: 132, fracPower: 136, branchAngle: 144,
    branchRay: 152, zetaCont: 156, termsPtr: 160, termsCount: 164, factorsPtr: 168,
    factorsCount: 172, exprPtr: 176, exprCount: 180, taylorPtr: 184, taylorCount: 188,
    taylorCenter: 192, taylorRadSq: 208, useTaylor: 216, dynPtPtr: 224, dynPtCount: 228,
    dynTermPtr: 232, dynTermCount: 236, dynVarPtr: 240, dynFlagsPtr: 244, dynVarCount: 248,
    dynSrcCount: 252, dynReduction: 256, dynInvalid: 260, chainSeed: 312
});

const OPS = Object.freeze({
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
    i: [0, 1], pi: [Math.PI, 0], e: [Math.E, 0], true: [1, 0], false: [0, 0]
});
const NATIVE_CONSTANTS = new Set(Object.keys(CONST_VALUES));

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
const INPUT_SHAPES = Object.freeze({
    grid_cartesian: 0, grid_polar: 1, grid_logpolar: 2, grid_logcartesian: 3,
    grid_dots: 4, line: 7, circle: 8, ellipse: 9
});
const CONTOUR_COMPONENTS = Object.freeze({ real: 0, imaginary: 1, imag: 1, magnitude: 2, phase: 3 });
const SIGNAL_TYPES = Object.freeze({
    sine: 0, cosine: 1, square: 2, sawtooth: 3, triangle: 4, am: 5, fm: 6, chirp: 7,
    damped_sine: 8, exponential: 9, gaussian: 10, pulse: 11, harmonics: 12, beat: 13, noise: 14
});
const LAPLACE_FUNCTIONS = Object.freeze({
    step: 0, exponential: 1, sine: 2, cosine: 3, damped_sine: 4, damped_cosine: 5,
    ramp: 6, impulse: 7, exponential_sine: 8, underdamped: 9, critically_damped: 10, overdamped: 11
});

// ---------------------------------------------------------------------------
// Memory & validation primitives
// ---------------------------------------------------------------------------
const textEncoder = new TextEncoder();
let cachedBuf = null;
let cachedView = null;

function memoryView() {
    const buf = wasm.memory.buffer;
    if (buf !== cachedBuf) { cachedBuf = buf; cachedView = new DataView(buf); }
    return cachedView;
}

function copyWasm(Type, ptr, len) {
    return len ? new Type(wasm.memory.buffer, ptr, len).slice() : new Type();
}

function complexParts(value, defRe, defIm) {
    const re = typeof value?.re === 'number' ? value.re : Number(value?.re);
    const im = typeof value?.im === 'number' ? value.im : Number(value?.im);
    if (Number.isFinite(re) && Number.isFinite(im)) return [re, im];
    if (defRe !== undefined && defIm !== undefined) return [defRe, defIm];
    throw new Error('Native complex input requires finite real and imaginary components.');
}

function writeComplex(view, offset, value, defRe, defIm) {
    const [re, im] = complexParts(value, defRe, defIm);
    view.setFloat64(offset, re, true);
    view.setFloat64(offset + 8, im, true);
}

function readComplexAt(view, offset) {
    return { re: view.getFloat64(offset, true), im: view.getFloat64(offset + 8, true) };
}

function readComplexObjects(ptr, count) {
    const src = new Float64Array(wasm.memory.buffer, ptr, count * 2);
    const out = new Array(count);
    for (let i = 0, j = 0; i < count; i++, j += 2) out[i] = { re: src[j], im: src[j + 1] };
    return out;
}

function writePointBuffer(ptr, points, allowNaN = false) {
    const dst = new Float64Array(wasm.memory.buffer, ptr, points.length * 2);
    for (let i = 0, j = 0; i < points.length; i++, j += 2) {
        const p = points[i];
        const re = typeof p?.re === 'number' ? p.re : Number(p?.re);
        const im = typeof p?.im === 'number' ? p.im : Number(p?.im);
        if (Number.isFinite(re) && Number.isFinite(im)) {
            dst[j] = re; dst[j + 1] = im;
        } else if (allowNaN) {
            dst[j] = NaN; dst[j + 1] = NaN;
        } else {
            throw new Error('Native complex input requires finite real and imaginary components.');
        }
    }
}

function requireBool(v, label) {
    if (typeof v !== 'boolean') throw new Error(`${label} must be boolean.`);
    return v;
}

const requireRange = (range, label) => requireFiniteRange(range, label);

function requireIntIn(val, min, max, label) {
    const n = requireInteger(val, label);
    if (n < min || n > max) throw new Error(`${label} must be between ${min} and ${max}.`);
    return n;
}

function requirePosNum(val, label) {
    const n = requireFiniteNumber(val, label);
    if (n <= 0) throw new Error(`${label} must be positive.`);
    return n;
}

function requirePalette(palette, label) {
    if (!(palette instanceof Float32Array) || palette.length < 6 || palette.length % 3 ||
        !palette.every(v => Number.isFinite(v) && v >= 0 && v <= 1)) {
        throw new Error(`${label} requires a normalized RGB Float32 palette.`);
    }
}

function checkStatus(status, label, allowNonNeg = false) {
    if (allowNonNeg ? status < 0 : status !== 0) {
        throw new Error(`${label} failed with status ${status}.`);
    }
    return status;
}

function withArena(work) {
    const ptrs = [];
    const alloc = size => {
        const p = wasm.ce_alloc(size);
        if (!p) throw new Error(`Native complex engine could not allocate ${size} bytes.`);
        ptrs.push(p);
        return p;
    };
    const arena = {
        alloc,
        cstr(str) {
            const bytes = textEncoder.encode(String(str));
            const p = alloc(bytes.length + 1);
            const dst = new Uint8Array(wasm.memory.buffer, p, bytes.length + 1);
            dst.set(bytes);
            dst[bytes.length] = 0;
            return p;
        },
        typed(Type, data) {
            const p = alloc(data.byteLength);
            new Type(wasm.memory.buffer, p, data.length).set(data);
            return p;
        },
        points(pts, allowNaN = false) {
            if (!pts.length) return 0;
            const p = alloc(pts.length * 16);
            writePointBuffer(p, pts, allowNaN);
            return p;
        },
        instructions(program) {
            if (!program) return 0;
            const list = Array.isArray(program) ? program : program.instructions;
            if (!Array.isArray(list)) throw new Error('Native expression programs require an instruction array.');
            if (!list.length) return 0;
            const p = alloc(list.length * 24);
            const v = memoryView();
            list.forEach((ins, i) => {
                const o = p + i * 24;
                v.setUint32(o, requireInteger(ins.opcode, `Native instruction ${i} opcode`), true);
                v.setUint32(o + 4, requireInteger(ins.argument, `Native instruction ${i} argument`), true);
                v.setFloat64(o + 8, requireFiniteNumber(ins.re, `Native instruction ${i} real operand`), true);
                v.setFloat64(o + 16, requireFiniteNumber(ins.im, `Native instruction ${i} imaginary operand`), true);
            });
            return p;
        },
        mapConfig(options) {
            const p = alloc(MAP_CONFIG_SIZE);
            writeMapConfig(p, options, arena);
            return p;
        },
        optionalMap(options) {
            return options.mapPoints ? arena.mapConfig(options.mapOptions) : 0;
        }
    };
    try {
        return work(arena);
    } finally {
        for (let i = ptrs.length - 1; i >= 0; i--) wasm.ce_free(ptrs[i]);
    }
}

// ---------------------------------------------------------------------------
// Expression compilation (unified AST compiler for algebraic & generic modes)
// ---------------------------------------------------------------------------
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
    const id = NATIVE_FUNCTION_IDS[name === 'log' ? 'ln' : name];
    if (id === undefined || id === NATIVE_FUNCTION_IDS.algebraic_chaining) {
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
    const emit = (opcode, argument = 0, re = 0, im = 0) => (instructions.push({ opcode, argument, re, im }), instructions.length - 1);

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
                    emit(node.name === 'z' ? OPS.z : OPS.c);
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
            case 'group':
                visit(node.expression);
                return;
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
    const variables = variableNames.filter(n => !NATIVE_CONSTANTS.has(n));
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
    ])).filter(n => !NATIVE_CONSTANTS.has(n));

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

// ---------------------------------------------------------------------------
// MapConfig marshalling
// ---------------------------------------------------------------------------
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

function writeAlgebraicConfig(view, ptr, options, arena) {
    if (!Array.isArray(options.algebraicChainingTerms)) {
        throw new Error('Native algebraic evaluation requires an explicit terms array.');
    }
    const packedTerms = [];
    const packedFactors = [];
    for (const [ti, term] of options.algebraicChainingTerms.entries()) {
        if (!Array.isArray(term?.factors)) throw new Error(`Native algebraic term ${ti} requires factors.`);
        const factorOffset = packedFactors.length;
        for (const [fi, f] of term.factors.entries()) {
            if (!f) throw new Error(`Native algebraic factor ${ti}:${fi} is missing.`);
            if (f.func === 'none') continue;
            const power = requireFiniteNumber(f.power, `Native algebraic factor ${ti}:${fi} power`);
            packedFactors.push({
                functionId: functionIdFor(f.func),
                chainedId: f.chainedFunc && f.chainedFunc !== 'none' ? functionIdFor(f.chainedFunc) : -1,
                flags: (f.reciprocal ? 1 : 0) | (f.log ? 2 : 0) | (f.exp ? 4 : 0),
                power
            });
        }
        packedTerms.push({ coeff: term.coeff, factorOffset, factorCount: packedFactors.length - factorOffset });
    }
    if (packedTerms.length) {
        const tp = arena.alloc(packedTerms.length * 24);
        const tv = memoryView();
        packedTerms.forEach((t, i) => {
            const at = tp + i * 24;
            writeComplex(tv, at, requireFiniteComplex(t.coeff, `Native algebraic coefficient ${i}`));
            tv.setUint32(at + 16, t.factorOffset, true);
            tv.setUint32(at + 20, t.factorCount, true);
        });
        tv.setUint32(ptr + OFF.termsPtr, tp, true);
        tv.setUint32(ptr + OFF.termsCount, packedTerms.length, true);
    }
    if (packedFactors.length) {
        const fp = arena.alloc(packedFactors.length * 24);
        const fv = memoryView();
        packedFactors.forEach((f, i) => {
            const at = fp + i * 24;
            fv.setUint32(at, f.functionId, true);
            fv.setInt32(at + 4, f.chainedId, true);
            fv.setUint32(at + 8, f.flags, true);
            fv.setUint32(at + 12, 0, true);
            fv.setFloat64(at + 16, f.power, true);
        });
        fv.setUint32(ptr + OFF.factorsPtr, fp, true);
        fv.setUint32(ptr + OFF.factorsCount, packedFactors.length, true);
    }
    let exprInstructions = [];
    if (options.algebraicChainingZExpr !== 'z') {
        const src = options.algebraicChainingZExpr;
        if (src === null || src === undefined || src === '') {
            throw new Error('Native algebraic evaluation requires an explicit z expression.');
        }
        exprInstructions = compileAst(typeof src === 'string' ? parseExpression(src) : src);
    }
    if (exprInstructions.length) {
        const ep = arena.instructions(exprInstructions);
        memoryView().setUint32(ptr + OFF.exprPtr, ep, true);
        memoryView().setUint32(ptr + OFF.exprCount, exprInstructions.length, true);
    }
}

function writeDynamicConfig(ptr, dyn, arena) {
    if (!dyn) return;
    if (!dyn.pointProgram?.instructions?.length || !dyn.termProgram?.instructions?.length ||
        !dyn.variables?.length || !dyn.variableNames?.length) {
        throw new Error('Native dynamic aggregate is incomplete.');
    }
    const ptPtr = arena.instructions(dyn.pointProgram);
    const tmPtr = arena.instructions(dyn.termProgram);
    const varCount = dyn.variableNames.length;
    const srcCount = dyn.variables.length;
    const varPtr = arena.alloc(srcCount * varCount * 16);
    const vv = memoryView();
    dyn.variables.forEach((row, s) => row.forEach((val, slot) =>
        writeComplex(vv, varPtr + (s * varCount + slot) * 16, val, NaN, NaN)));
    const flagsPtr = arena.typed(Uint8Array, dyn.variableFlags);
    const v = memoryView();
    v.setUint32(ptr + OFF.dynPtPtr, ptPtr, true);
    v.setUint32(ptr + OFF.dynPtCount, dyn.pointProgram.instructions.length, true);
    v.setUint32(ptr + OFF.dynTermPtr, tmPtr, true);
    v.setUint32(ptr + OFF.dynTermCount, dyn.termProgram.instructions.length, true);
    v.setUint32(ptr + OFF.dynVarPtr, varPtr, true);
    v.setUint32(ptr + OFF.dynFlagsPtr, flagsPtr, true);
    v.setUint32(ptr + OFF.dynVarCount, varCount, true);
    v.setUint32(ptr + OFF.dynSrcCount, srcCount, true);
    v.setUint32(ptr + OFF.dynReduction, dyn.reduction, true);
    v.setUint32(ptr + OFF.dynInvalid, dyn.invalidPolicy, true);
}

function writeMapConfig(ptr, options, arena) {
    if (!options || typeof options !== 'object') throw new Error('Native map options are required.');
    new Uint8Array(wasm.memory.buffer, ptr, MAP_CONFIG_SIZE).fill(0);
    const fnId = NATIVE_FUNCTION_IDS[options.functionKey];
    if (fnId === undefined) throw new Error(`Unsupported native function: ${options.functionKey}`);
    requireBool(options.chainingEnabled, 'Native map chainingEnabled');
    if (options.chainingEnabled) {
        requireIntIn(options.chainCount, 1, 3000, 'Native map chain count');
        if (options.chainMode !== 'zero_seed' && options.chainMode !== 'recursion') {
            throw new Error(`Unsupported native chain mode: ${options.chainMode}`);
        }
    }
    const derivOrder = requireIntIn(options.derivativeOrder, 0, 2, 'Native map derivative order');
    const v = memoryView();
    v.setUint32(ptr, fnId, true);
    v.setUint32(ptr + 4, options.chainingEnabled ? Number(options.chainCount) : 1, true);
    v.setUint32(ptr + 8, options.chainMode === 'zero_seed' ? 1 : 0, true);
    v.setUint32(ptr + 12, derivOrder, true);
    writeComplex(v, ptr + OFF.chainSeed, requireFiniteComplex(options.chainSeed ?? { re: 0, im: 0 }, 'Native chain seed'));

    const params = [
        [options.expBase, 'exponential base'], [options.logBase, 'logarithm base'],
        [options.besselOrder, 'Bessel order'], [options.mobiusA, 'Möbius a'],
        [options.mobiusB, 'Möbius b'], [options.mobiusC, 'Möbius c'], [options.mobiusD, 'Möbius d']
    ];
    params.forEach(([val, label], i) => writeComplex(v, ptr + OFF.fnBase + i * 16, requireFiniteComplex(val, `Native ${label}`)));

    const deg = requireIntIn(options.polynomialN, 0, 10, 'Native polynomial degree');
    if (!Array.isArray(options.polynomialCoeffs) || options.polynomialCoeffs.length < deg + 1) {
        throw new Error('Native map configuration requires complete polynomial coefficients for degree 0 through 10.');
    }
    const coeffs = options.polynomialCoeffs.slice(0, deg + 1);
    coeffs.forEach((c, i) => requireFiniteComplex(c, `Native polynomial coefficient ${i}`));
    const polyPtr = arena.points(coeffs);
    const v2 = memoryView();
    v2.setUint32(ptr + OFF.polyPtr, polyPtr, true);
    v2.setUint32(ptr + OFF.polyCount, coeffs.length, true);

    v2.setFloat64(ptr + OFF.fracPower, requireFiniteNumber(options.fractionalPowerN, 'Native fractional power'), true);
    v2.setFloat64(ptr + OFF.branchAngle, requireFiniteNumber(options.branchCutAngle, 'Native branch-cut angle'), true);
    v2.setUint32(ptr + OFF.branchRay, 1, true);
    v2.setUint32(ptr + OFF.zetaCont, options.zetaContinuationEnabled ? 1 : 0, true);

    if (options.functionKey === 'algebraic_chaining') writeAlgebraicConfig(v2, ptr, options, arena);

    if (options.taylor) {
        const tc = Array.isArray(options.taylor.coefficients) ? options.taylor.coefficients : [];
        if (!tc.length) throw new Error('Native Taylor map requires coefficients.');
        tc.forEach((c, i) => requireFiniteComplex(c, `Native Taylor coefficient ${i}`));
        const tp = arena.points(tc);
        const radius = Number(options.taylor.radius);
        if (!(radius >= 0) && radius !== Infinity) throw new Error('Native Taylor radius must be non-negative or infinite.');
        const tv = memoryView();
        tv.setUint32(ptr + OFF.taylorPtr, tp, true);
        tv.setUint32(ptr + OFF.taylorCount, tc.length, true);
        writeComplex(tv, ptr + OFF.taylorCenter, requireFiniteComplex(options.taylor.center, 'Native Taylor center'));
        tv.setFloat64(ptr + OFF.taylorRadSq, radius * radius, true);
        tv.setUint32(ptr + OFF.useTaylor, 1, true);
    }
    writeDynamicConfig(ptr, options.dynamicAggregate, arena);
    wasm.ce_prepare_map_config(ptr);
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
        : requireIntIn(overrides.derivativeOrder, 0, 2, 'Native map derivative order');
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
// Core evaluation, expressions, discrete sources, dynamics, Taylor
// ---------------------------------------------------------------------------
export function evaluateNativeExpressionProgram(program, environments, mapOptions, settled = false) {
    if (!program || !Array.isArray(program.instructions) || !Array.isArray(program.variableNames)) {
        throw new Error('Native expression evaluation requires a compiled program.');
    }
    if (!Array.isArray(environments)) throw new Error('Native expression environments must be an array.');
    if (!environments.length) return [];
    if (!program.instructions.length) throw new Error('Native expression programs cannot be empty.');
    return withArena(a => {
        const cfg = a.mapConfig(mapOptions);
        const insPtr = a.instructions(program);
        const varCount = program.variableNames.length;
        const varPtr = varCount ? a.alloc(environments.length * varCount * 16) : 0;
        if (varCount) {
            const vv = memoryView();
            environments.forEach((env, job) => program.variableNames.forEach((name, i) => {
                if (!Object.prototype.hasOwnProperty.call(env, name)) throw new Error(`Unknown variable "${name}"`);
                const raw = env[name];
                const val = typeof raw === 'boolean' ? { re: raw ? 1 : 0, im: 0 }
                    : typeof raw === 'number' ? { re: raw, im: 0 } : raw;
                writeComplex(vv, varPtr + (job * varCount + i) * 16, val, NaN, NaN);
            }));
        }
        const outPtr = a.alloc(environments.length * 16);
        const errPtr = a.alloc(environments.length);
        const sheetsPtr = a.typed(Int32Array, Int32Array.from(environments, (e, i) =>
            e.__sheet === undefined ? 0 : requireInteger(e.__sheet, `Native expression sheet ${i}`)
        ));
        checkStatus(wasm.ce_evaluate_expression(
            cfg, insPtr, program.instructions.length, varPtr, varCount, sheetsPtr,
            environments.length, outPtr, errPtr
        ), 'Native expression job');
        const rv = memoryView();
        const errs = new Uint8Array(wasm.memory.buffer, errPtr, environments.length);
        return environments.map((_, i) => {
            const err = errs[i];
            if (err) {
                const failure = new Error(EXPRESSION_ERROR_MESSAGES[err] || `Native expression error ${err}`);
                failure.nativeExpressionError = err;
                if (settled) return { ok: false, error: failure };
                throw failure;
            }
            const c = readComplexAt(rv, outPtr + i * 16);
            const value = program.resultBoolean ? c.re !== 0 : c;
            return settled ? { ok: true, value } : value;
        });
    });
}

export function generateNativeDiscreteValues(config, runtime = {}) {
    if (!config || typeof config !== 'object') throw new Error('Native discrete source requires configuration.');
    const count = requireIntIn(config.count, 0, Infinity, 'Native discrete source count');
    if (!count) return { values: [], attempts: 0, invalidCount: 0, attemptErrors: [] };
    let kind = SOURCE_KINDS[config.kind];
    if (kind === undefined) throw new Error(`Unknown native discrete source kind "${config.kind}".`);
    if ((config.kind === 'integers' || config.kind === 'naturals') && config.ordering === 'symmetric') kind = 1;
    let flags = (config.includeZero ? 1 : 0) | (config.includeNegative ? 2 : 0)
        | (config.associatePolicy !== 'representatives' ? 8 : 0)
        | (config.includeConjugates !== false ? 16 : 0);
    if ((config.kind === 'gaussian_integers' && config.boundType === 'norm') ||
        (config.kind === 'gaussian_primes' && config.boundType !== 'square')) flags |= 4;
    if (!runtime.parameters || typeof runtime.parameters !== 'object' || Array.isArray(runtime.parameters)) {
        throw new Error('Native discrete source requires an explicit parameter environment.');
    }
    const paramEntries = Object.entries(runtime.parameters);
    const paramNames = paramEntries.map(([name]) => name);
    let genProg = null;
    let predProg = null;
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

    return withArena(a => {
        const outPtr = a.alloc(count * 16);
        const statsPtr = a.alloc(12);
        const genPtr = a.instructions(genProg);
        const predPtr = a.instructions(predProg);
        const paramsPtr = a.points(paramEntries.map(([, v]) => v), true);
        const errPtr = config.kind === 'expression' ? a.alloc(maxAttempts) : 0;
        if (errPtr) new Uint8Array(wasm.memory.buffer, errPtr, maxAttempts).fill(0);
        checkStatus(wasm.ce_generate_discrete_values(
            kind, count, start, step, ratio, min, max, bound, flags, maxAttempts,
            genPtr, genProg?.instructions.length || 0, predPtr, predProg?.instructions.length || 0,
            paramsPtr, paramEntries.length, outPtr, count, errPtr, errPtr ? maxAttempts : 0, statsPtr
        ), 'Native discrete source job');
        const v = memoryView();
        const actual = v.getUint32(statsPtr, true);
        const attempts = v.getUint32(statsPtr + 4, true);
        const invalidCount = v.getUint32(statsPtr + 8, true);
        return {
            values: readComplexObjects(outPtr, actual),
            attempts,
            invalidCount,
            attemptErrors: errPtr ? copyWasm(Uint8Array, errPtr, attempts) : new Uint8Array()
        };
    });
}

export function evaluateNativePoints(options, points) {
    if (!Array.isArray(points) || !points.length) return { values: [], valid: new Uint8Array() };
    return withArena(a => {
        const cfg = a.mapConfig(options);
        const inPtr = a.points(points);
        const outPtr = a.alloc(points.length * 16);
        const validPtr = a.alloc(points.length);
        checkStatus(wasm.ce_evaluate_points(cfg, inPtr, points.length, outPtr, validPtr), 'Native point evaluation');
        return { values: readComplexObjects(outPtr, points.length), valid: copyWasm(Uint8Array, validPtr, points.length) };
    });
}

export function evaluateNativeAlgebraic(options, points, parameters = points) {
    if (!Array.isArray(points) || !Array.isArray(parameters) || parameters.length !== points.length) {
        throw new Error('Native algebraic evaluation requires equally sized point and parameter arrays.');
    }
    if (!points.length) return { values: [], valid: new Uint8Array() };
    return withArena(a => {
        const cfg = a.mapConfig({ ...options, functionKey: 'algebraic_chaining' });
        const inPtr = a.points(points);
        const paramPtr = a.points(parameters);
        const outPtr = a.alloc(points.length * 16);
        const validPtr = a.alloc(points.length);
        checkStatus(wasm.ce_evaluate_algebraic_points(cfg, inPtr, paramPtr, points.length, outPtr, validPtr), 'Native algebraic evaluation');
        return { values: readComplexObjects(outPtr, points.length), valid: copyWasm(Uint8Array, validPtr, points.length) };
    });
}

export function evaluateNativeSheets(options, points, sheets) {
    if (!Array.isArray(points) || !Array.isArray(sheets) || sheets.length !== points.length) {
        throw new Error('Native sheet evaluation requires equally sized point and sheet arrays.');
    }
    if (!points.length) return { values: [], valid: new Uint8Array() };
    return withArena(a => {
        const cfg = a.mapConfig(options);
        const inPtr = a.points(points);
        const sheetsPtr = a.typed(Int32Array, Int32Array.from(sheets, (s, i) => requireInteger(s, `Native sheet ${i}`)));
        const outPtr = a.alloc(points.length * 16);
        const validPtr = a.alloc(points.length);
        checkStatus(wasm.ce_evaluate_sheets(cfg, inPtr, sheetsPtr, points.length, outPtr, validPtr), 'Native sheet evaluation');
        return { values: readComplexObjects(outPtr, points.length), valid: copyWasm(Uint8Array, validPtr, points.length) };
    });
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
    return withArena(a => {
        const cfg = a.mapConfig({ ...mapOptions, dynamicAggregate: dynamic });
        const ptPtr = a.alloc(count * 16);
        const tmPtr = a.alloc(count * 16);
        const errPtr = a.alloc(count);
        const stPtr = a.alloc(count);
        const partPtr = a.alloc(count * 16);
        const partProdPtr = a.alloc(count * 48);
        const finPtr = a.alloc(16);
        const prodPtr = a.alloc(48);
        const [pRe, pIm] = complexParts(parameter);
        const status = checkStatus(wasm.ce_evaluate_dynamic(
            cfg, pRe, pIm, ptPtr, tmPtr, errPtr, stPtr, partPtr, partProdPtr, finPtr, prodPtr
        ), 'Native dynamic aggregate', true);
        const v = memoryView();
        const readProd = off => ({
            normalized: readComplexAt(v, off),
            logAbs: v.getFloat64(off + 16, true),
            argument: v.getFloat64(off + 24, true),
            zero: v.getFloat64(off + 32, true) !== 0,
            finite: v.getFloat64(off + 40, true) !== 0
        });
        const finalValue = readComplexAt(v, finPtr);
        return {
            pointValues: readComplexObjects(ptPtr, count),
            termValues: readComplexObjects(tmPtr, count),
            errors: copyWasm(Uint8Array, errPtr, count),
            reductionStatus: copyWasm(Uint8Array, stPtr, count),
            partialValues: readComplexObjects(partPtr, count),
            partialProducts: Array.from({ length: count }, (_, i) => readProd(partProdPtr + i * 48)),
            finalValue,
            product: dynamic.reduction === 2 ? { value: finalValue, ...readProd(prodPtr) } : null,
            valid: status === 0
        };
    });
}

export function computeNativeTaylorCoefficients(map, center, radius, order) {
    requireFiniteComplex(center, 'Native Taylor center');
    const r = requirePosNum(radius, 'Native Taylor sampling radius');
    const n = requireIntIn(order, 0, 128, 'Native Taylor order');
    const steps = Math.max(128, 24 * (n + 1));
    return withArena(a => {
        const cfg = a.mapConfig({ ...map, taylor: null });
        const outPtr = a.alloc((n + 1) * 16);
        checkStatus(wasm.ce_compute_taylor_coefficients(cfg, center.re, center.im, r, steps, n, outPtr), 'Native Taylor coefficient job');
        return readComplexObjects(outPtr, n + 1);
    });
}

// ---------------------------------------------------------------------------
// Input shapes, planar geometry, streamlines, vector fields, Tissot
// ---------------------------------------------------------------------------
function requirePlanarOpts(o) {
    const x0 = requireFiniteNumber(o.visXMin, 'Native planar visible x min');
    const x1 = requireFiniteNumber(o.visXMax, 'Native planar visible x max');
    const y0 = requireFiniteNumber(o.visYMin, 'Native planar visible y min');
    const y1 = requireFiniteNumber(o.visYMax, 'Native planar visible y max');
    const sx = requireFiniteNumber(o.scaleX, 'Native planar x scale');
    const sy = requireFiniteNumber(o.scaleY, 'Native planar y scale');
    const lim = requirePosNum(o.renderLimit, 'Native planar render limit');
    const jump = requireFiniteNumber(o.jumpThresholdSq, 'Native planar jump threshold');
    const tol = requireFiniteNumber(o.toleranceSq, 'Native planar simplification tolerance');
    if (!(x1 > x0) || !(y1 > y0) || sx === 0 || sy === 0 || lim <= 0 || jump < 0 || tol < 0) {
        throw new Error('Native planar viewport, scale, render limit, or squared tolerances are invalid.');
    }
    requireBool(o.hasBranchCuts, 'Native planar hasBranchCuts');
    requireFiniteNumber(o.branchCutAngle, 'Native planar branch-cut angle');
}

export function generateNativeInputShape(config, mapOptions) {
    const density = requireIntIn(config.gridDensity, 1, Infinity, 'Native input-shape density');
    const curvePoints = requireIntIn(config.curvePoints, 2, Infinity, 'Native input-shape curve-point count');
    let shape = INPUT_SHAPES[config.currentInputShape];
    let exprProg = null;
    const drawPoints = [];
    if (config.currentInputShape === 'arbitrary') {
        if (config.arbitraryShapeMode === 'draw') {
            shape = 6;
            if (!Array.isArray(config.arbitraryShapePoints)) throw new Error('Drawn arbitrary shapes require a points array.');
            for (const p of config.arbitraryShapePoints) {
                drawPoints.push(p && Number.isFinite(p.re) && Number.isFinite(p.im) ? p : { re: NaN, im: NaN });
            }
        } else {
            shape = 5;
            const src = String(config.arbitraryShapeExpression ?? '').trim();
            if (!src) throw new Error('Parametric arbitrary shapes require an expression.');
            exprProg = compileNativeExpressionProgram(parseExpression(src), ['t']);
            const tMin = requireFiniteNumber(config.arbitraryShapeTMin, 'Arbitrary-shape parameter minimum');
            const tMax = requireFiniteNumber(config.arbitraryShapeTMax, 'Arbitrary-shape parameter maximum');
            if (tMin === tMax) throw new Error('Arbitrary-shape parameter range must be nonzero.');
        }
    }
    if (shape === undefined) throw new Error(`Unsupported native input shape: ${config.currentInputShape}.`);

    const lin = Math.max(2, Math.floor(curvePoints / 2));
    const ang = Math.max(4, density);
    const caps = {
        0: [2 * (density + 1), 2 * (density + 1) * (lin + 1)],
        1: [ang + density, (ang + density) * (curvePoints + 1)],
        2: [ang + density + 1, (ang + density + 1) * (curvePoints + 1)],
        3: [4 * (density + 1), 4 * (density + 1) * (lin + 1)],
        4: [1, (density + 1) ** 2],
        5: (() => { const c = Math.max(32, curvePoints, density * 16) + 1; return [c, c * 2]; })(),
        6: [Math.max(1, drawPoints.length), Math.max(1, drawPoints.length * 2 + 2)],
        7: [2, 2 * (curvePoints + 1)]
    };
    const [lineCap, ptCap] = caps[shape] ?? [1, curvePoints + 1];

    return withArena(a => {
        const cfg = a.mapConfig(mapOptions);
        const exprPtr = a.instructions(exprProg);
        const drawPtr = a.points(drawPoints, true);
        const outPtr = a.alloc(ptCap * 16);
        const offPtr = a.alloc((lineCap + 1) * 4);
        const rolesPtr = a.alloc(lineCap * 4);
        const statsPtr = a.alloc(8);
        checkStatus(wasm.ce_generate_input_shape(
            cfg, shape,
            Number(config.xRange?.[0]), Number(config.xRange?.[1]),
            Number(config.yRange?.[0]), Number(config.yRange?.[1]),
            density, curvePoints,
            Number(config.a0), Number(config.b0), Number(config.circleR),
            Number(config.ellipseA), Number(config.ellipseB),
            config.currentFunction === 'zeta' && !config.zetaContinuationEnabled ? 1 : 0,
            exprPtr, exprProg?.instructions.length || 0,
            Number(config.arbitraryShapeTMin), Number(config.arbitraryShapeTMax),
            drawPtr, drawPoints.length, config.arbitraryShapeClosed ? 1 : 0,
            outPtr, ptCap, offPtr, rolesPtr, lineCap, statsPtr
        ), 'Native input-shape job');
        const v = memoryView();
        const ptCount = v.getUint32(statsPtr, true);
        const lineCount = v.getUint32(statsPtr + 4, true);
        if (ptCount > ptCap) throw new Error('Native input-shape job exceeded its output capacity.');
        return Array.from({ length: lineCount }, (_, l) => {
            const s = v.getUint32(offPtr + l * 4, true);
            const e = v.getUint32(offPtr + (l + 1) * 4, true);
            return { role: v.getUint32(rolesPtr + l * 4, true), points: readComplexObjects(outPtr + s * 16, e - s) };
        });
    });
}

export function generateNativeViewportGridPixels(config) {
    const shape = config.currentInputShape === 'grid_cartesian' ? 0 : config.currentInputShape === 'grid_dots' ? 4 : -1;
    if (shape < 0) throw new Error(`Unsupported native viewport-grid shape: ${config.currentInputShape}.`);
    const density = requireIntIn(config.gridDensity, 1, Infinity, 'Native viewport-grid density');
    const curvePoints = requireIntIn(config.curvePoints, 2, Infinity, 'Native viewport-grid curve points');
    const w = requireIntIn(config.preciseViewport?.width, 1, Infinity, 'Native viewport-grid width');
    const h = requireIntIn(config.preciseViewport?.height, 1, Infinity, 'Native viewport-grid height');
    const samples = Math.max(2, Math.floor(curvePoints / 2));
    const lineCap = shape === 0 ? 2 * (density + 1) : 1;
    const ptCap = shape === 0 ? lineCap * (samples + 1) : (density + 1) ** 2;
    return withArena(a => {
        const outPtr = a.alloc(ptCap * 8);
        const offPtr = a.alloc((lineCap + 1) * 4);
        const rolesPtr = a.alloc(lineCap * 4);
        const statsPtr = a.alloc(8);
        checkStatus(wasm.ce_generate_viewport_grid_pixels(
            shape, density, curvePoints, w, h, outPtr, ptCap, offPtr, rolesPtr, lineCap, statsPtr
        ), 'Native precise grid job');
        const v = memoryView();
        const lineCount = v.getUint32(statsPtr + 4, true);
        return Array.from({ length: lineCount }, (_, l) => {
            const s = v.getUint32(offPtr + l * 4, true);
            const e = v.getUint32(offPtr + (l + 1) * 4, true);
            return { role: v.getUint32(rolesPtr + l * 4, true), canvasPoints: copyWasm(Float32Array, outPtr + s * 8, (e - s) * 2) };
        });
    });
}

export function generateNativeRadialSteps(mapOptions, domain, stepCount, curvePoints) {
    const steps = requireIntIn(stepCount, 0, Infinity, 'Native radial-step count');
    if (steps < 2) return [];
    const cp = requireIntIn(curvePoints, 24, Infinity, 'Native radial curve points');
    const [dMin, dMax] = requireRange([domain?.min, domain?.max], 'Native radial domain');
    const ptCap = steps * (cp + 1);
    return withArena(a => {
        const cfg = a.mapConfig(mapOptions);
        const outPtr = a.alloc(ptCap * 16);
        const offPtr = a.alloc((steps + 1) * 4);
        const statsPtr = a.alloc(8);
        checkStatus(wasm.ce_generate_radial_steps(cfg, dMin, dMax, steps, cp, outPtr, ptCap, offPtr, steps, statsPtr), 'Native radial-step job');
        const v = memoryView();
        const lineCount = v.getUint32(statsPtr + 4, true);
        return Array.from({ length: lineCount }, (_, l) => {
            const s = v.getUint32(offPtr + l * 4, true);
            const e = v.getUint32(offPtr + (l + 1) * 4, true);
            return readComplexObjects(outPtr + s * 16, e - s);
        });
    });
}


export function buildNativePlanarLines(options) {
    if (!Array.isArray(options.lines) || !options.lines.length) return [];
    requirePlanarOpts(options);
    return withArena(a => {
        const cfg = a.mapConfig(options.map);
        const n = options.lines.length;
        const starts = [];
        const ends = [];
        const counts = new Uint32Array(n);
        options.lines.forEach((line, i) => {
            const sc = requireIntIn(line.sampleCount, 1, 1_000_000, `Native planar line ${i} sample count`);
            starts.push(requireFiniteComplex(line.start, `Native planar line ${i} start`));
            ends.push(requireFiniteComplex(line.end, `Native planar line ${i} end`));
            counts[i] = sc;
        });
        const outCap = Math.min(1_000_000, Math.max(32768, n * 16384));
        const startsPtr = a.points(starts);
        const endsPtr = a.points(ends);
        const countsPtr = a.typed(Uint32Array, counts);
        const offPtr = a.alloc((n + 1) * 4);
        const outPtr = a.alloc(outCap * 16);
        const total = checkStatus(wasm.ce_build_planar_lines(
            cfg, startsPtr, endsPtr, countsPtr, n,
            options.visXMin, options.visXMax, options.visYMin, options.visYMax,
            options.scaleX, options.scaleY, options.renderLimit, options.jumpThresholdSq,
            options.toleranceSq, options.hasBranchCuts ? 1 : 0, options.branchCutAngle,
            outPtr, outCap, offPtr
        ), 'Native planar lines job', true);
        const offsets = copyWasm(Uint32Array, offPtr, n + 1);
        const packed = copyWasm(Float64Array, outPtr, total * 2);
        return options.lines.map((_, i) => packed.slice(offsets[i] * 2, offsets[i + 1] * 2));
    });
}

export function buildNativePlanarPolyline(options) {
    if (!Array.isArray(options.points) || !options.points.length) return new Float64Array();
    const maxDepth = requireIntIn(options.maxDepth, 0, 20, 'Native planar-polyline subdivision depth');
    requirePlanarOpts(options);
    requireFiniteNumber(options.originX, 'Native planar-polyline x origin');
    requireFiniteNumber(options.originY, 'Native planar-polyline y origin');
    requirePosNum(options.maxSegmentSq, 'Native planar-polyline segment limit');
    const n = options.points.length;
    const limit = 1_000_000;
    if (n * 2 - 1 > limit) throw new Error('Native planar polyline input exceeds the one-million-point output budget.');
    const outCap = Math.min(limit, Math.max(16384, n * 16));
    return withArena(a => {
        const cfg = a.mapConfig(options.map);
        const inPtr = a.points(options.points, true);
        const outPtr = a.alloc(outCap * 16);
        const count = checkStatus(wasm.ce_build_planar_polyline(
            cfg, inPtr, n,
            options.visXMin, options.visXMax, options.visYMin, options.visYMax,
            options.originX, options.originY, options.scaleX, options.scaleY,
            options.renderLimit, options.jumpThresholdSq, options.toleranceSq,
            options.maxSegmentSq, maxDepth, options.hasBranchCuts ? 1 : 0, options.branchCutAngle,
            outPtr, outCap
        ), 'Native planar polyline job', true);
        return copyWasm(Float64Array, outPtr, count * 2);
    });
}

export function buildNativeManifoldCurves(options) {
    if (!Array.isArray(options.curves) || !options.curves.length) return [];
    const boundLimit = requirePosNum(options.boundLimit, 'Native manifold bound limit');
    const tolSq = requirePosNum(options.toleranceSq, 'Native manifold tolerance');
    const maxSegSq = requirePosNum(options.maxSegmentSq, 'Native manifold segment limit');
    const jumpSq = requirePosNum(options.jumpThresholdSq, 'Native manifold jump threshold');
    const maxDepth = requireIntIn(options.maxDepth, 0, 16, 'Native manifold subdivision depth');
    requireBool(options.stereographic, 'Native manifold stereographic');
    requireBool(options.hasBranchCuts, 'Native manifold hasBranchCuts');
    const cutAngle = requireFiniteNumber(options.branchCutAngle, 'Native manifold branch-cut angle');

    const n = options.curves.length;
    const inOffsets = new Uint32Array(n + 1);
    const flatIn = [];
    for (let i = 0; i < n; i++) {
        inOffsets[i] = flatIn.length;
        const pts = options.curves[i];
        if (Array.isArray(pts)) {
            for (const pt of pts) flatIn.push(pt);
        }
    }
    inOffsets[n] = flatIn.length;
    if (!flatIn.length) return options.curves.map(() => new Float64Array());

    const outCap = Math.min(500_000, Math.max(8192, n * 2048));
    return withArena(a => {
        const cfg = a.mapConfig(options.map);
        const inPtr = a.points(flatIn, true);
        const inOffPtr = a.typed(Uint32Array, inOffsets);
        const outOffPtr = a.alloc((n + 1) * 4);
        const outPtr = a.alloc(outCap * 16);
        const total = checkStatus(wasm.ce_build_manifold_curves(
            cfg, inPtr, inOffPtr, n,
            boundLimit, tolSq, maxSegSq, jumpSq, maxDepth,
            options.stereographic ? 1 : 0, options.hasBranchCuts ? 1 : 0, cutAngle,
            outPtr, outCap, outOffPtr
        ), 'Native manifold curves job', true);
        const offsets = copyWasm(Uint32Array, outOffPtr, n + 1);
        const packed = copyWasm(Float64Array, outPtr, total * 2);
        return options.curves.map((_, i) => packed.slice(offsets[i] * 2, offsets[i + 1] * 2));
    });
}

export function traceNativeStreamlines(options) {
    if (!Array.isArray(options.seeds)) throw new Error('Native streamline seeds must be an array.');
    const maxSteps = requireIntIn(options.maxSteps, 1, 10000, 'Native streamline step limit');
    if (!options.seeds.length) return [];
    const seeds = options.seeds.map((s, i) => requireFiniteComplex({ re: s?.x ?? s?.re, im: s?.y ?? s?.im }, `Native streamline seed ${i}`));
    const xr = requireRange(options.xRange, 'Native streamline x range');
    const yr = requireRange(options.yRange, 'Native streamline y range');
    const stepSize = requirePosNum(options.stepSize, 'Native streamline step size');
    requireBool(options.inverse, 'Native streamline inverse');
    const cap = seeds.length * maxSteps;
    return withArena(a => {
        const cfg = a.mapConfig(options.map);
        const seedsPtr = a.points(seeds);
        const posPtr = a.alloc(cap * 16);
        const magPtr = a.alloc(cap * 8);
        const offPtr = a.alloc((seeds.length + 1) * 4);
        checkStatus(wasm.ce_trace_streamlines(
            cfg, seedsPtr, seeds.length, xr[0], xr[1], yr[0], yr[1],
            stepSize, maxSteps, options.inverse ? 1 : 0, posPtr, magPtr, cap, offPtr
        ), 'Native streamline job', true);
        const v = memoryView();
        const offs = new Uint32Array(wasm.memory.buffer, offPtr, seeds.length + 1);
        return seeds.map((_, si) => Array.from({ length: offs[si + 1] - offs[si] }, (_, li) => {
            const idx = offs[si] + li;
            return {
                x: v.getFloat64(posPtr + idx * 16, true),
                y: v.getFloat64(posPtr + idx * 16 + 8, true),
                magnitude: v.getFloat64(magPtr + idx * 8, true)
            };
        }));
    });
}

export function buildNativeVectorField(options) {
    const density = requireIntIn(options.density, 1, 256, 'Native vector-field density');
    const xr = requireRange(options.xRange, 'Native vector-field x range');
    const yr = requireRange(options.yRange, 'Native vector-field y range');
    requireBool(options.inverse, 'Native vector-field inverse');
    const count = (density + 1) ** 2;
    return withArena(a => {
        const cfg = a.mapConfig(options.map);
        const posPtr = a.alloc(count * 16);
        const vecPtr = a.alloc(count * 16);
        const magPtr = a.alloc(count * 8);
        const valPtr = a.alloc(count);
        const st = wasm.ce_build_vector_field(
            cfg, xr[0], xr[1], yr[0], yr[1], density, options.inverse ? 1 : 0,
            posPtr, vecPtr, magPtr, valPtr
        );
        if (st !== count) throw new Error(`Native vector-field job failed with status ${st}.`);
        const v = memoryView();
        const valid = new Uint8Array(wasm.memory.buffer, valPtr, count);
        const res = [];
        for (let i = 0; i < count; i++) {
            if (!valid[i]) continue;
            res.push({
                x: v.getFloat64(posPtr + i * 16, true),
                y: v.getFloat64(posPtr + i * 16 + 8, true),
                re: v.getFloat64(vecPtr + i * 16, true),
                im: v.getFloat64(vecPtr + i * 16 + 8, true),
                magnitude: v.getFloat64(magPtr + i * 8, true)
            });
        }
        return res;
    });
}

export function buildNativeTissot(options) {
    const density = requireIntIn(options.density, 1, Infinity, 'Native Tissot density');
    const segments = requireIntIn(options.segments, 3, Infinity, 'Native Tissot segment count');
    const cols = Math.max(4, Math.min(10, Math.round(density * 0.48)));
    const cap = (cols - 1) ** 2;
    const cp = segments + 1;
    return withArena(a => {
        const cfg = a.mapConfig(options.map);
        const srcC = a.alloc(cap * 16), mapC = a.alloc(cap * 16);
        const inR = a.alloc(cap * 8), outR = a.alloc(cap * 8), crit = a.alloc(cap);
        const srcCirc = a.alloc(cap * cp * 16), mapCirc = a.alloc(cap * cp * 16);
        const srcSpoke = a.alloc(cap * 32), mapSpoke = a.alloc(cap * 32);
        const srcArr = a.alloc(cap * 48), mapArr = a.alloc(cap * 48);
        const count = checkStatus(wasm.ce_build_tissot(
            cfg, options.xRange[0], options.xRange[1], options.yRange[0], options.yRange[1],
            density, segments, srcC, mapC, inR, outR, crit,
            srcCirc, mapCirc, srcSpoke, mapSpoke, srcArr, mapArr, cap
        ), 'Native Tissot job', true);
        const v = memoryView();
        const critBuf = new Uint8Array(wasm.memory.buffer, crit, count);
        return Array.from({ length: count }, (_, i) => ({
            sourceCenter: readComplexAt(v, srcC + i * 16),
            mappedCenter: readComplexAt(v, mapC + i * 16),
            inputRadius: v.getFloat64(inR + i * 8, true),
            outputRadius: v.getFloat64(outR + i * 8, true),
            sourceCircle: readComplexObjects(srcCirc + i * cp * 16, cp),
            mappedCircle: readComplexObjects(mapCirc + i * cp * 16, cp),
            sourceSpoke: readComplexObjects(srcSpoke + i * 32, 2),
            mappedSpoke: readComplexObjects(mapSpoke + i * 32, 2),
            sourceArrowhead: readComplexObjects(srcArr + i * 48, 3).filter(p => Number.isFinite(p.re)),
            mappedArrowhead: readComplexObjects(mapArr + i * 48, 3).filter(p => Number.isFinite(p.re)),
            isCritical: critBuf[i] !== 0
        }));
    });
}

// ---------------------------------------------------------------------------
// Roots, preimages, Cauchy contours, domain contours
// ---------------------------------------------------------------------------
export function findNativePreimages(options) {
    requireFiniteComplex(options?.target, 'Native preimage target');
    const xr = requireRange(options?.xRange, 'Native preimage x range');
    const yr = requireRange(options?.yRange, 'Native preimage y range');
    const density = requireIntIn(options.density, 8, 64, 'Native preimage density');
    const span = Math.max(xr[1] - xr[0], yr[1] - yr[0]);
    const tol = requirePosNum(options.tolerance ?? span * 2e-6, 'Native preimage tolerance');
    const dStep = requirePosNum(options.derivativeStep ?? span * 2e-6, 'Native preimage derivative step');
    const merge = requirePosNum(options.mergeDistance ?? Math.max(tol * 12, span / (density * 120)), 'Native preimage merge distance');
    const maxIter = requireIntIn(options.maxIterations, 1, Infinity, 'Native preimage iteration limit');
    const cap = Math.max(16, (density + 1) ** 2);
    return withArena(a => {
        const cfg = a.mapConfig(options.map);
        const rootsPtr = a.alloc(cap * 16);
        const count = checkStatus(wasm.ce_find_preimages(
            cfg, options.target.re, options.target.im, xr[0], xr[1], yr[0], yr[1],
            density, maxIter, tol, dStep, merge, options.inverseOutput ? 1 : 0, rootsPtr, cap
        ), 'Native preimage job', true);
        return readComplexObjects(rootsPtr, count);
    });
}

export function findNativePolynomialRoots(coefficients, options) {
    if (!Array.isArray(coefficients) || coefficients.length < 2) return [];
    const maxIter = requireIntIn(options?.maxIterations, 1, Infinity, 'Native polynomial-root iteration limit');
    const tol = requirePosNum(options?.tolerance, 'Native polynomial-root tolerance');
    return withArena(a => {
        const coeffPtr = a.points(coefficients.map(c => typeof c === 'number' ? { re: c, im: 0 } : c));
        const rootsPtr = a.alloc((coefficients.length - 1) * 16);
        const count = checkStatus(wasm.ce_find_polynomial_roots(
            coeffPtr, coefficients.length, maxIter, tol, rootsPtr
        ), 'Native polynomial-root job', true);
        return readComplexObjects(rootsPtr, count);
    });
}

export function analyzeNativeContour(map, points) {
    if (!Array.isArray(points) || points.length < 2) return null;
    points.forEach((p, i) => requireFiniteComplex(p, `Native contour point ${i}`));
    return withArena(a => {
        const cfg = a.mapConfig(map);
        const ptsPtr = a.points(points);
        const intPtr = a.alloc(16), windPtr = a.alloc(8), stPtr = a.alloc(4);
        checkStatus(wasm.ce_analyze_contour(cfg, ptsPtr, points.length, intPtr, windPtr, stPtr), 'Native contour job');
        const v = memoryView();
        return { integral: readComplexAt(v, intPtr), winding: v.getFloat64(windPtr, true), status: v.getUint32(stPtr, true) };
    });
}

export function estimateNativeResidue(map, pole, radius, samples) {
    requireFiniteComplex(pole, 'Native residue pole');
    const r = requirePosNum(radius, 'Native residue radius');
    const n = requireIntIn(samples, 8, Infinity, 'Native residue sample count');
    return withArena(a => {
        const cfg = a.mapConfig(map);
        const outPtr = a.alloc(16);
        checkStatus(wasm.ce_estimate_residue(cfg, pole.re, pole.im, r, n, outPtr), 'Native residue estimation');
        return readComplexAt(memoryView(), outPtr);
    });
}

export function generateNativeContourPoints(type, params, stepCount) {
    const count = requireIntIn(stepCount, 1, Infinity, 'Native contour step count');
    const typeId = type === 'circle' ? 1 : type === 'ellipse' ? 2 : 0;
    if (!typeId) throw new Error(`Unsupported native contour type: ${type}.`);
    const cx = requireFiniteNumber(params?.cx, 'Native contour center x');
    const cy = requireFiniteNumber(params?.cy, 'Native contour center y');
    const pA = requirePosNum(typeId === 1 ? params?.r : params?.a, 'Native contour first radius');
    const pB = typeId === 1 ? 0 : requirePosNum(params?.b, 'Native contour second radius');
    return withArena(a => {
        const outPtr = a.alloc((count + 1) * 16);
        const total = checkStatus(wasm.ce_generate_contour_points(typeId, cx, cy, pA, pB, count, outPtr), 'Native contour generation', true);
        return readComplexObjects(outPtr, total);
    });
}

export function classifyNativeContourSingularities(contourType, params, polygonContours, epsilon, singularities) {
    if (!Array.isArray(singularities) || !singularities.length) return [];
    const typeId = contourType === 'circle' ? 1 : contourType === 'ellipse' ? 2
        : (contourType === 'contour' || contourType === 'contours') ? 3 : 0;
    if (!typeId) throw new Error(`Unsupported native contour type: ${contourType}.`);
    const cx = typeId === 3 ? 0 : requireFiniteNumber(params?.cx, 'Native contour center x');
    const cy = typeId === 3 ? 0 : requireFiniteNumber(params?.cy, 'Native contour center y');
    const pA = typeId === 1 ? requireFiniteNumber(params?.r, 'Native contour radius')
        : typeId === 2 ? requireFiniteNumber(params?.a, 'Native contour first radius') : 0;
    const pB = typeId === 2 ? requireFiniteNumber(params?.b, 'Native contour second radius') : 0;
    const eps = requireFiniteNumber(epsilon, 'Native contour epsilon');
    if (eps < 0) throw new Error('Native contour epsilon must be non-negative.');
    singularities.forEach((s, i) => requireFiniteComplex(s, `Native contour singularity ${i}`));
    return withArena(a => {
        let polyPtsPtr = 0, polyOffPtr = 0, polyCount = 0;
        if (typeId === 3) {
            if (!Array.isArray(polygonContours) || !polygonContours.length ||
                polygonContours.some(pts => !Array.isArray(pts) || !pts.length)) {
                throw new Error('Native polygon contour classification requires non-empty contours.');
            }
            polyCount = polygonContours.length;
            const flat = [];
            const offs = new Uint32Array(polyCount + 1);
            polygonContours.forEach((pts, pi) => {
                offs[pi] = flat.length;
                pts.forEach((pt, idx) => flat.push(requireFiniteComplex(pt, `Native polygon ${pi} point ${idx}`)));
            });
            offs[polyCount] = flat.length;
            polyPtsPtr = a.points(flat);
            polyOffPtr = a.typed(Uint32Array, offs);
        }
        const singPtr = a.points(singularities);
        const inPtr = a.alloc(singularities.length);
        const safePtr = a.alloc(singularities.length);
        checkStatus(wasm.ce_classify_contour_singularities(
            typeId, cx, cy, pA, pB, polyPtsPtr, polyOffPtr, polyCount, eps,
            singPtr, singularities.length, inPtr, safePtr
        ), 'Native singularity classification');
        const inBuf = new Uint8Array(wasm.memory.buffer, inPtr, singularities.length);
        const safeBuf = new Uint8Array(wasm.memory.buffer, safePtr, singularities.length);
        return Array.from({ length: singularities.length }, (_, i) => ({
            inside: inBuf[i] !== 0, safeForResidue: safeBuf[i] !== 0
        }));
    });
}

export function renderNativeMapContour(options) {
    const w = requireIntIn(options.width, 1, Infinity, 'Native contour width');
    const h = requireIntIn(options.height, 1, Infinity, 'Native contour height');
    if (w * h > 0x3fffffff) throw new Error('Native contour dimensions overflow.');
    const component = CONTOUR_COMPONENTS[options.component];
    if (component === undefined) throw new Error(`Unsupported native contour component: ${options.component}`);
    requireBool(options.contoursEnabled, 'Native contour contoursEnabled');
    const xr = requireRange(options.xRange, 'Native contour x range');
    const yr = requireRange(options.yRange, 'Native contour y range');
    const interval = requirePosNum(options.contourInterval, 'Native contour interval');
    const thickness = requirePosNum(options.contourThickness, 'Native contour thickness');
    const st = options.style;
    if (!st || ![st.brightness, st.contrast, st.saturation, st.lightnessCycles].every(Number.isFinite)) {
        throw new Error('Native contour rendering requires finite style parameters.');
    }
    const stops = options.paletteStops;
    if (!Array.isArray(stops) || stops.length < 2) throw new Error('Native domain rendering requires at least two palette stops.');
    const rg = new Float64Array(stops.length * 2);
    const b = new Float64Array(stops.length);
    stops.forEach((stop, i) => {
        if (!Array.isArray(stop) || stop.length < 3 || !stop.slice(0, 3).every(Number.isFinite)) {
            throw new Error(`Invalid native domain palette stop at index ${i}.`);
        }
        rg[i * 2] = stop[0]; rg[i * 2 + 1] = stop[1]; b[i] = stop[2];
    });
    return withArena(a => {
        const cfg = a.mapConfig(options.mapOptions);
        const rgPtr = a.typed(Float64Array, rg);
        const bPtr = a.typed(Float64Array, b);
        const outLen = w * h * 4;
        const outPtr = a.alloc(outLen);
        checkStatus(wasm.ce_render_map_contour(
            cfg, xr[0], xr[1], yr[0], yr[1], w, h, component, options.contoursEnabled ? 1 : 0,
            interval, thickness, rgPtr, bPtr, stops.length,
            st.brightness, st.contrast, st.saturation, st.lightnessCycles, outPtr
        ), 'Native contour rendering');
        return copyWasm(Uint8ClampedArray, outPtr, outLen);
    });
}

// ---------------------------------------------------------------------------
// Arbitrary-precision viewport projections
// ---------------------------------------------------------------------------
function preciseViewportArgs(vp) {
    const width = requireIntIn(vp?.width, 1, Infinity, 'Precise viewport width');
    const height = requireIntIn(vp?.height, 1, Infinity, 'Precise viewport height');
    const precisionBits = requireIntIn(vp?.precisionBits, 128, 4096, 'Precise viewport precision');
    const zoomPower = requireFiniteNumber(vp?.zoomPower, 'Precise viewport zoomPower');
    if (typeof vp?.centerRe !== 'string' || typeof vp?.centerIm !== 'string') {
        throw new Error('Native precise geometry requires a precise viewport.');
    }
    return { width, height, zoomPower, precisionBits };
}

function packPixelPairs(pixels, label) {
    if (pixels instanceof Float32Array) {
        if (pixels.length % 2) throw new Error(`${label} requires x/y pairs.`);
        return pixels;
    }
    if (!Array.isArray(pixels)) throw new Error(`${label} requires pixel pairs.`);
    const packed = new Float32Array(pixels.length * 2);
    pixels.forEach((p, i) => {
        packed[i * 2] = requireFiniteNumber(p?.x, `${label} point ${i} x`);
        packed[i * 2 + 1] = requireFiniteNumber(p?.y, `${label} point ${i} y`);
    });
    return packed;
}

export function projectNativePrecisePixels(options, pixels) {
    const input = preciseViewportArgs(options.inputViewport);
    const output = preciseViewportArgs(options.outputViewport);
    const packed = packPixelPairs(pixels, 'Native precise pixel geometry');
    const n = packed.length / 2;
    if (!n) return new Float32Array();
    return withArena(a => {
        const mapPtr = a.optionalMap(options);
        const inRe = a.cstr(options.inputViewport.centerRe), inIm = a.cstr(options.inputViewport.centerIm);
        const outRe = a.cstr(options.outputViewport.centerRe), outIm = a.cstr(options.outputViewport.centerIm);
        const pxPtr = a.typed(Float32Array, packed);
        const resPtr = a.alloc(packed.byteLength);
        const valPtr = a.alloc(n);
        checkStatus(wasm.ce_project_precise_pixels(
            mapPtr, inRe, inIm, input.zoomPower, input.precisionBits, input.width, input.height,
            pxPtr, n, options.mapPoints ? 1 : 0, outRe, outIm, output.zoomPower, output.width, output.height,
            resPtr, valPtr
        ), 'Native precise pixel geometry');
        return copyWasm(Float32Array, resPtr, packed.length);
    });
}

export function projectNativePrecisePixelsToCanvas(options, pixels) {
    const input = preciseViewportArgs(options.inputViewport);
    const packed = packPixelPairs(pixels, 'Native precise canvas geometry');
    const n = packed.length / 2;
    if (!n) return new Float32Array();
    const ox = requireFiniteNumber(options.outputOrigin?.x, 'Precise canvas origin x');
    const oy = requireFiniteNumber(options.outputOrigin?.y, 'Precise canvas origin y');
    const sx = requireFiniteNumber(options.outputScale?.x, 'Precise canvas scale x');
    const sy = requireFiniteNumber(options.outputScale?.y, 'Precise canvas scale y');
    return withArena(a => {
        const mapPtr = a.optionalMap(options);
        const inRe = a.cstr(options.inputViewport.centerRe), inIm = a.cstr(options.inputViewport.centerIm);
        const pxPtr = a.typed(Float32Array, packed);
        const resPtr = a.alloc(packed.byteLength);
        const valPtr = a.alloc(n);
        checkStatus(wasm.ce_project_precise_pixels_to_canvas(
            mapPtr, inRe, inIm, input.zoomPower, input.precisionBits, input.width, input.height,
            pxPtr, n, options.mapPoints ? 1 : 0, ox, oy, sx, sy, resPtr, valPtr
        ), 'Native precise-to-canvas geometry');
        return copyWasm(Float32Array, resPtr, packed.length);
    });
}

export function projectNativeValuesToPrecise(options, points) {
    if (!Array.isArray(points) || !points.length) return new Float32Array();
    const output = preciseViewportArgs(options.outputViewport);
    return withArena(a => {
        const mapPtr = a.optionalMap(options);
        const outRe = a.cstr(options.outputViewport.centerRe), outIm = a.cstr(options.outputViewport.centerIm);
        const ptsPtr = a.points(points, true);
        const resPtr = a.alloc(points.length * 8);
        const valPtr = a.alloc(points.length);
        checkStatus(wasm.ce_project_values_to_precise(
            mapPtr, ptsPtr, points.length, options.mapPoints ? 1 : 0,
            outRe, outIm, output.zoomPower, output.precisionBits, output.width, output.height,
            resPtr, valPtr
        ), 'Native precise value geometry');
        return copyWasm(Float32Array, resPtr, points.length * 2);
    });
}

export function buildNativePreciseCurve(options) {
    const hasInputVp = !!options.inputViewport;
    const hasOutputVp = !!options.outputViewport;
    const input = hasInputVp ? preciseViewportArgs(options.inputViewport) : null;
    const output = hasOutputVp ? preciseViewportArgs(options.outputViewport) : null;
    const packedPx = hasInputVp ? packPixelPairs(options.pixels || [], 'Native precise curve pixels') : null;
    const n = hasInputVp ? packedPx.length / 2 : (options.points?.length || 0);
    if (n < 2) return new Float32Array();
    const precBits = input?.precisionBits || output?.precisionBits || 128;
    const tolSq = requirePosNum(options.toleranceSq ?? 0.25, 'Precise curve tolerance');
    const maxDepth = requireIntIn(options.maxDepth ?? 10, 0, 14, 'Precise curve max depth');
    const outCap = Math.min(16384, Math.max(2048, n * 16));
    return withArena(a => {
        const mapPtr = a.optionalMap(options);
        const inRe = hasInputVp ? a.cstr(options.inputViewport.centerRe) : 0;
        const inIm = hasInputVp ? a.cstr(options.inputViewport.centerIm) : 0;
        const outRe = hasOutputVp ? a.cstr(options.outputViewport.centerRe) : 0;
        const outIm = hasOutputVp ? a.cstr(options.outputViewport.centerIm) : 0;
        const pxPtr = hasInputVp ? a.typed(Float32Array, packedPx) : 0;
        const ptsPtr = hasInputVp ? 0 : a.points(options.points, true);
        const resPtr = a.alloc(outCap * 8);
        const count = checkStatus(wasm.ce_build_precise_curve(
            mapPtr, options.mapPoints ? 1 : 0, precBits,
            inRe, inIm, input?.zoomPower || 0, input?.width || 0, input?.height || 0,
            pxPtr, ptsPtr, n,
            outRe, outIm, output?.zoomPower || 0, output?.width || 0, output?.height || 0,
            options.outputOrigin?.x || 0, options.outputOrigin?.y || 0,
            options.outputScale?.x || 1, options.outputScale?.y || 1,
            tolSq, maxDepth, resPtr, outCap
        ), 'Native precise curve', true);
        return copyWasm(Float32Array, resPtr, count * 2);
    });
}

// ---------------------------------------------------------------------------
// Fourier / Laplace transforms
// ---------------------------------------------------------------------------
function laplaceFnId(name) {
    const id = LAPLACE_FUNCTIONS[name];
    if (id === undefined) throw new Error(`Unsupported native Laplace function: ${name}`);
    return id;
}

export function generateNativeTransformSignal(funcType, frequency, amplitude, timeWindow, sampleCount, randomSeed) {
    const samples = requireIntIn(sampleCount, 1, Infinity, 'Transform sample count');
    const sigType = SIGNAL_TYPES[funcType];
    if (sigType === undefined) throw new Error(`Unsupported transform signal type: ${funcType}.`);
    const freq = requireFiniteNumber(frequency, 'Transform frequency');
    const amp = requireFiniteNumber(amplitude, 'Transform amplitude');
    const win = requirePosNum(timeWindow, 'Transform time window');
    const seed = requireIntIn(randomSeed, 0, 0xffffffff, 'Transform random seed');
    return withArena(a => {
        const tPtr = a.alloc(samples * 8), vPtr = a.alloc(samples * 8);
        checkStatus(wasm.ce_generate_transform_signal(sigType, freq, amp, win, samples, seed, tPtr, vPtr), 'Native transform signal generation');
        const ts = new Float64Array(wasm.memory.buffer, tPtr, samples);
        const vs = new Float64Array(wasm.memory.buffer, vPtr, samples);
        return Array.from({ length: samples }, (_, i) => ({ t: ts[i], value: vs[i] }));
    });
}

export function computeNativeSpectrum(values) {
    if (!Array.isArray(values) || !values.length) return [];
    const n = values.length;
    const input = Float64Array.from(values, (v, i) => requireFiniteNumber(v, `Transform sample ${i}`));
    return withArena(a => {
        const valPtr = a.typed(Float64Array, input);
        const fPtr = a.alloc(n * 8), rPtr = a.alloc(n * 8), iPtr = a.alloc(n * 8), mPtr = a.alloc(n * 8), pPtr = a.alloc(n * 8);
        checkStatus(wasm.ce_compute_spectrum(valPtr, n, fPtr, rPtr, iPtr, mPtr, pPtr), 'Native spectrum computation');
        const f = new Float64Array(wasm.memory.buffer, fPtr, n);
        const re = new Float64Array(wasm.memory.buffer, rPtr, n);
        const im = new Float64Array(wasm.memory.buffer, iPtr, n);
        const mag = new Float64Array(wasm.memory.buffer, mPtr, n);
        const ph = new Float64Array(wasm.memory.buffer, pPtr, n);
        return Array.from({ length: n }, (_, k) => ({ k, frequency: f[k], real: re[k], imag: im[k], magnitude: mag[k], phase: ph[k] }));
    });
}

export function buildNativeLaplaceWinding(signal, sigma, omega, progress = 1) {
    if (!Array.isArray(signal) || signal.length < 2) throw new Error('Native Laplace winding requires at least two signal samples.');
    const n = signal.length;
    const s = requireFiniteNumber(sigma, 'Laplace sigma');
    const w = requireFiniteNumber(omega, 'Laplace omega');
    const prog = requireFiniteNumber(progress, 'Laplace animation progress');
    if (prog < 0 || prog > 1) throw new Error('Laplace animation progress must be between zero and one.');
    const ts = Float64Array.from(signal, (x, i) => requireFiniteNumber(x?.t, `Laplace sample ${i} time`));
    const vs = Float64Array.from(signal, (x, i) => requireFiniteNumber(x?.value, `Laplace sample ${i} value`));
    return withArena(a => {
        const tPtr = a.typed(Float64Array, ts), vPtr = a.typed(Float64Array, vs);
        const woundPtr = a.alloc(n * 16), wtdPtr = a.alloc(n * 8), envPtr = a.alloc(n * 8);
        const intPtr = a.alloc(16), maxRPtr = a.alloc(8), maxAPtr = a.alloc(8);
        const visible = checkStatus(wasm.ce_build_laplace_winding(
            tPtr, vPtr, n, s, w, prog, woundPtr, wtdPtr, envPtr, intPtr, maxRPtr, maxAPtr
        ), 'Native Laplace winding', true);
        const v = memoryView();
        return {
            points: Array.from({ length: visible }, (_, i) => ({
                t: ts[i], real: v.getFloat64(woundPtr + i * 16, true), imag: v.getFloat64(woundPtr + i * 16 + 8, true)
            })),
            weighted: copyWasm(Float64Array, wtdPtr, n),
            envelope: copyWasm(Float64Array, envPtr, n),
            integral: { real: v.getFloat64(intPtr, true), imag: v.getFloat64(intPtr + 8, true) },
            maxRadius: v.getFloat64(maxRPtr, true),
            maxAmplitude: v.getFloat64(maxAPtr, true),
            sigma: s, omega: w, animTime: prog
        };
    });
}

export function buildNativeLaplaceAnalysis(options) {
    const n = requireIntIn(options.sampleCount, 1, Infinity, 'Laplace sample count');
    const freq = requireFiniteNumber(options.frequency, 'Laplace frequency');
    const damp = requireFiniteNumber(options.damping, 'Laplace damping');
    const amp = requireFiniteNumber(options.amplitude, 'Laplace amplitude');
    const win = requirePosNum(options.timeWindow, 'Laplace time window');
    return withArena(a => {
        const tPtr = a.alloc(n * 8), sPtr = a.alloc(n * 8);
        const pPtr = a.alloc(32), pOrdPtr = a.alloc(8), zPtr = a.alloc(32);
        const pCntPtr = a.alloc(4), zCntPtr = a.alloc(4), rocPtr = a.alloc(8);
        checkStatus(wasm.ce_generate_laplace_analysis(
            laplaceFnId(options.functionKey), freq, damp, amp, win, n,
            tPtr, sPtr, pPtr, pOrdPtr, zPtr, pCntPtr, zCntPtr, rocPtr
        ), 'Native Laplace analysis');
        const v = memoryView();
        const pCnt = v.getUint32(pCntPtr, true), zCnt = v.getUint32(zCntPtr, true);
        const feat = (p, i) => ({ sigma: v.getFloat64(p + i * 16, true), omega: v.getFloat64(p + i * 16 + 8, true) });
        return {
            samples: Array.from({ length: n }, (_, i) => ({ t: v.getFloat64(tPtr + i * 8, true), value: v.getFloat64(sPtr + i * 8, true) })),
            poles: Array.from({ length: pCnt }, (_, i) => ({ ...feat(pPtr, i), order: v.getUint32(pOrdPtr + i * 4, true) })),
            zeros: Array.from({ length: zCnt }, (_, i) => feat(zPtr, i)),
            rocBoundary: v.getFloat64(rocPtr, true)
        };
    });
}

export function buildNativeLaplaceSurface(spec, options) {
    const sSteps = requireIntIn(spec.sigmaSteps, 1, Infinity, 'Laplace sigma steps');
    const wSteps = requireIntIn(spec.omegaSteps, 1, Infinity, 'Laplace omega steps');
    const [sMin, sMax] = requireRange(spec.sigmaRange, 'Laplace sigma range');
    const [wMin, wMax] = requireRange(spec.omegaRange, 'Laplace omega range');
    const freq = requireFiniteNumber(spec.frequency, 'Laplace frequency');
    const damp = requireFiniteNumber(spec.damping, 'Laplace damping');
    const amp = requireFiniteNumber(spec.amplitude, 'Laplace amplitude');
    const clip = requirePosNum(options.clipHeight, 'Laplace clip height');
    const mode = ({ magnitude: 0, phase: 1, combined: 2 })[options.mode];
    if (mode === undefined) throw new Error(`Unsupported Laplace surface mode: ${options.mode}.`);
    const vCount = (sSteps + 1) * (wSteps + 1);
    const iCap = sSteps * wSteps * 6;
    return withArena(a => {
        const pos = a.alloc(vCount * 12), norm = a.alloc(vCount * 12);
        const mag = a.alloc(vCount * 4), ph = a.alloc(vCount * 4), idx = a.alloc(iCap * 4);
        const iCount = checkStatus(wasm.ce_build_laplace_surface(
            laplaceFnId(spec.functionKey), freq, damp, amp, sMin, sMax, wMin, wMax,
            sSteps, wSteps, mode, clip, pos, norm, mag, ph, idx
        ), 'Native Laplace surface', true);
        return {
            positions: copyWasm(Float32Array, pos, vCount * 3),
            normals: copyWasm(Float32Array, norm, vCount * 3),
            magnitudeValues: copyWasm(Float32Array, mag, vCount),
            phaseValues: copyWasm(Float32Array, ph, vCount),
            indices: copyWasm(Uint32Array, idx, iCount),
            minSigma: sMin, maxSigma: sMax, minOmega: wMin, maxOmega: wMax
        };
    });
}

// ---------------------------------------------------------------------------
// Image meshes, 3D grid folds, real surfaces & real contours
// ---------------------------------------------------------------------------
export function buildNativeImageMesh(options) {
    const baseRes = requireIntIn(options.baseResolution, 1, 127, 'Native image-mesh base resolution');
    const maxDepth = requireIntIn(options.maxDepth, 0, 12, 'Native image-mesh depth');
    const maxCells = requireIntIn(options.maxCells, baseRes ** 2, 16383, 'Native image-mesh cell budget');
    const maxVerts = requireIntIn(options.maxVertices, 1, 65535, 'Native image-mesh vertex budget');
    const maxSamples = requireIntIn(options.maxSamples, 1, Infinity, 'Native image-mesh sample budget');
    const pw = requireIntIn(options.pixelWidth, 1, Infinity, 'Native image-mesh pixel width');
    const ph = requireIntIn(options.pixelHeight, 1, Infinity, 'Native image-mesh pixel height');
    const srcC = requireFiniteComplex(options.sourceCenter, 'Native image-mesh source center');
    const srcW = requirePosNum(options.sourceSize?.width, 'Native image-mesh source width');
    const srcH = requirePosNum(options.sourceSize?.height, 'Native image-mesh source height');
    const buildFold = options.buildFold === true;
    const foldScale = requirePosNum(options.foldHeightScale, 'Native image-fold height scale');
    let bx = null, by = null;
    if (!options.preciseViewport) {
        bx = requireRange([options.bounds?.x0, options.bounds?.x1], 'Native image-mesh x bounds');
        by = requireRange([options.bounds?.y0, options.bounds?.y1], 'Native image-mesh y bounds');
    }
    const iCap = maxCells * 24;
    return withArena(a => {
        const cfg = a.mapConfig(options.mapOptions);
        const texPtr = a.alloc(maxVerts * 8), mapPtr = a.alloc(maxVerts * 8);
        const idxPtr = a.alloc(iCap * 2), stPtr = a.alloc(16);
        const fPos = buildFold ? a.alloc(maxVerts * 12) : 0;
        const fUvs = buildFold ? a.alloc(maxVerts * 8) : 0;
        const fMap = buildFold ? a.alloc(32) : 0;
        if (options.preciseViewport) {
            if (buildFold) throw new Error('Arbitrary-precision raster folds are not supported.');
            const vp = preciseViewportArgs(options.preciseViewport);
            checkStatus(wasm.ce_build_image_mesh_precise(
                cfg, srcC.re, srcC.im, srcW, srcH,
                a.cstr(options.preciseViewport.centerRe), a.cstr(options.preciseViewport.centerIm),
                vp.zoomPower, vp.precisionBits, pw, ph, baseRes, maxDepth, maxCells, maxVerts, maxSamples,
                texPtr, mapPtr, idxPtr, iCap, stPtr
            ), 'Native image mesh');
        } else {
            checkStatus(wasm.ce_build_image_mesh(
                cfg, srcC.re, srcC.im, srcW, srcH, bx[0], bx[1], by[0], by[1],
                pw, ph, baseRes, maxDepth, maxCells, maxVerts, maxSamples,
                texPtr, mapPtr, idxPtr, iCap, stPtr, buildFold ? 1 : 0, foldScale, fPos, fUvs, fMap
            ), 'Native image mesh');
        }
        const v = memoryView();
        const vCnt = v.getUint32(stPtr, true), iCnt = v.getUint32(stPtr + 4, true);
        const res = {
            vertices: copyWasm(Float32Array, texPtr, vCnt * 2),
            mappedPositions: copyWasm(Float32Array, mapPtr, vCnt * 2),
            indices: copyWasm(Uint16Array, idxPtr, iCnt),
            cellCount: v.getUint32(stPtr + 8, true),
            sampleCount: v.getUint32(stPtr + 12, true)
        };
        if (!buildFold) return res;
        return Object.assign(res, {
            foldPositions: copyWasm(Float32Array, fPos, vCnt * 3),
            foldUvs: copyWasm(Float32Array, fUvs, vCnt * 2),
            foldMapping: {
                mappedCenterX: v.getFloat64(fMap, true), mappedCenterY: v.getFloat64(fMap + 8, true),
                sourceCenter: v.getFloat64(fMap + 16, true), scale: v.getFloat64(fMap + 24, true)
            }
        });
    });
}

export function buildNativeGridFold(options, pointSets) {
    if (!Array.isArray(pointSets) || !pointSets.length) throw new Error('Native grid-fold rendering requires at least one point set.');
    const sx = requireRange(options.sourceXRange, 'Native grid-fold source x');
    const ox = requireRange(options.outputXRange, 'Native grid-fold output x');
    const oy = requireRange(options.outputYRange, 'Native grid-fold output y');
    const hScale = requirePosNum(options.heightScale, 'Native grid-fold height scale');
    const offsets = new Uint32Array(pointSets.length + 1);
    const flattened = [];
    pointSets.forEach((set, i) => {
        if (!Array.isArray(set?.points)) throw new Error(`Native grid-fold set ${i} requires points.`);
        if (set.color === undefined || set.color === null) throw new Error(`Native grid-fold set ${i} requires a color.`);
        offsets[i] = flattened.length;
        for (const p of set.points) flattened.push(p);
    });
    offsets[pointSets.length] = flattened.length;
    if (!flattened.length) throw new Error('Native grid-fold rendering requires source points.');
    const lineCap = flattened.length + pointSets.length * 4096 + 8;
    const ptCap = flattened.length;
    return withArena(a => {
        const cfg = a.mapConfig(options.mapOptions);
        const srcPtr = a.points(flattened);
        const offPtr = a.typed(Uint32Array, offsets);
        const rolesPtr = a.typed(Uint8Array, Uint8Array.from(pointSets, s => s?.role === 'grid-dots' ? 1 : 0));
        const lPos = a.alloc(lineCap * 12), lOff = a.alloc((lineCap + 1) * 4), lSets = a.alloc((lineCap + 1) * 4);
        const pPos = a.alloc(Math.max(1, ptCap) * 12), pOff = a.alloc((pointSets.length + 1) * 4), pSets = a.alloc((pointSets.length + 1) * 4);
        const stPtr = a.alloc(16), mapPtr = a.alloc(32);
        checkStatus(wasm.ce_build_grid_fold(
            cfg, srcPtr, offPtr, rolesPtr, pointSets.length, sx[0], sx[1], ox[0], ox[1], oy[0], oy[1],
            hScale, lPos, lineCap, lOff, lSets, pPos, ptCap, pOff, pSets, stPtr, mapPtr
        ), 'Native grid fold');
        const v = memoryView();
        const lCnt = v.getUint32(stPtr, true), lVerts = v.getUint32(stPtr + 4, true);
        const pCnt = v.getUint32(stPtr + 8, true), pVerts = v.getUint32(stPtr + 12, true);
        const lBuf = new Float32Array(wasm.memory.buffer, lPos, lVerts * 3);
        const pBuf = new Float32Array(wasm.memory.buffer, pPos, pVerts * 3);
        const readGroups = (cnt, oPtr, sPtr, buf) => Array.from({ length: cnt }, (_, i) => ({
            positions: new Float32Array(buf.subarray(v.getUint32(oPtr + i * 4, true) * 3, v.getUint32(oPtr + (i + 1) * 4, true) * 3)),
            color: pointSets[v.getUint32(sPtr + i * 4, true)].color
        }));
        return {
            lines: readGroups(lCnt, lOff, lSets, lBuf),
            points: readGroups(pCnt, pOff, pSets, pBuf),
            mapping: {
                mappedCenterX: v.getFloat64(mapPtr, true), mappedCenterY: v.getFloat64(mapPtr + 8, true),
                sourceCenter: v.getFloat64(mapPtr + 16, true), scale: v.getFloat64(mapPtr + 24, true)
            }
        };
    });
}

export function buildNativeFoldPreimageMarkers(options, roots) {
    if (!Array.isArray(roots) || !roots.length) return new Float32Array();
    return withArena(a => {
        const cfg = a.mapConfig(options.mapOptions);
        const rPtr = a.points(roots);
        const posPtr = a.alloc(roots.length * 12);
        const cnt = checkStatus(wasm.ce_build_fold_preimage_markers(
            cfg, rPtr, roots.length,
            Number(options.mapping.mappedCenterX), Number(options.mapping.mappedCenterY),
            Number(options.mapping.sourceCenter), Number(options.mapping.scale), Number(options.heightScale),
            posPtr
        ), 'Native fold preimage geometry', true);
        return copyWasm(Float32Array, posPtr, cnt * 3);
    });
}

function validateRealInputs(o, label) {
    const xr = requireRange(o.xRange, `${label} x range`);
    const yr = requireRange(o.yRange, `${label} y range`);
    const comp = requireIntIn(o.component, 0, 2, `${label} component`);
    if (!o.inputUProgram?.instructions?.length || !o.inputVProgram?.instructions?.length) {
        throw new Error(`${label} inputs require compiled expression programs.`);
    }
    return { xr, yr, comp };
}

export function buildNativeRealSurface(options) {
    const segments = requireIntIn(options.segments, 1, Infinity, 'Native real-surface segment count');
    const { xr, yr, comp } = validateRealInputs(options, 'Native real-surface');
    const hScale = requirePosNum(options.heightScale, 'Native real-surface height scale');
    const valuesOnly = options.valuesOnly === true;
    if (!valuesOnly) requirePalette(options.palette, 'Native real surface');
    const vCount = (segments + 1) ** 2;
    const iCap = segments * segments * 6;
    return withArena(a => {
        const cfg = a.mapConfig(options.mapOptions);
        const uPtr = a.instructions(options.inputUProgram), vPtr = a.instructions(options.inputVProgram);
        const palPtr = valuesOnly ? 0 : a.typed(Float32Array, options.palette);
        const pos = valuesOnly ? 0 : a.alloc(vCount * 12);
        const norm = valuesOnly ? 0 : a.alloc(vCount * 12);
        const col = valuesOnly ? 0 : a.alloc(vCount * 12);
        const raw = valuesOnly ? 0 : a.alloc(vCount * 4);
        const ph = valuesOnly ? 0 : a.alloc(vCount * 4);
        const idx = valuesOnly ? 0 : a.alloc(iCap * 4);
        const vals = a.alloc(vCount * 8), minPtr = a.alloc(8), maxPtr = a.alloc(8), finPtr = a.alloc(4);
        const iCount = checkStatus(wasm.ce_build_real_surface(
            cfg, xr[0], xr[1], yr[0], yr[1], segments,
            uPtr, options.inputUProgram.instructions.length,
            vPtr, options.inputVProgram.instructions.length,
            comp, hScale, options.phaseColor ? 1 : 0,
            palPtr, valuesOnly ? 0 : options.palette.length / 3, valuesOnly ? 1 : 0,
            pos, norm, col, raw, vals, ph, idx, minPtr, maxPtr, finPtr
        ), 'Native real surface', true);
        const v = memoryView();
        const res = {
            segments, vertexCount: vCount,
            values: copyWasm(Float64Array, vals, vCount),
            minValue: v.getFloat64(minPtr, true),
            maxValue: v.getFloat64(maxPtr, true),
            finiteResultCount: v.getUint32(finPtr, true)
        };
        if (valuesOnly) return res;
        return Object.assign(res, {
            positions: copyWasm(Float32Array, pos, vCount * 3),
            normals: copyWasm(Float32Array, norm, vCount * 3),
            colors: copyWasm(Float32Array, col, vCount * 3),
            rawValues: copyWasm(Float32Array, raw, vCount),
            phases: copyWasm(Float32Array, ph, vCount),
            indices: copyWasm(Uint32Array, idx, iCount)
        });
    });
}

export function renderNativeRealContour(options) {
    const grid = options.scalarGrid;
    const gridEnabled = Boolean(grid);
    const w = requireIntIn(options.width, 1, Infinity, 'Native real-contour width');
    const h = requireIntIn(options.height, 1, Infinity, 'Native real-contour height');
    if (w * h > 0x3fffffff) throw new Error('Native real-contour dimensions overflow.');
    const srcW = gridEnabled ? requireIntIn(grid.sourceWidth, 2, Infinity, 'Native real-contour source width') : 0;
    const srcH = gridEnabled ? requireIntIn(grid.sourceHeight, 2, Infinity, 'Native real-contour source height') : 0;
    if (gridEnabled && (!(grid.values instanceof Float32Array) || !(grid.colors instanceof Float32Array) ||
        grid.values.length !== srcW * srcH || grid.colors.length !== grid.values.length * 3)) {
        throw new Error('Native real-contour scalar grid dimensions are inconsistent.');
    }
    let xr = [0, 1], yr = [0, 1], comp = 0;
    if (!gridEnabled) {
        ({ xr, yr, comp } = validateRealInputs(options, 'Native real-contour'));
        requirePalette(options.palette, 'Native real-contour rendering');
    }
    requireBool(options.contoursEnabled, 'Native real-contour contoursEnabled');
    const interval = requirePosNum(options.contourInterval, 'Native real-contour interval');
    const thickness = requirePosNum(options.contourThickness, 'Native real-contour thickness');
    return withArena(a => {
        const cfg = gridEnabled ? 0 : a.mapConfig(options.mapOptions);
        const uPtr = gridEnabled ? 0 : a.instructions(options.inputUProgram);
        const vPtr = gridEnabled ? 0 : a.instructions(options.inputVProgram);
        const palPtr = gridEnabled ? 0 : a.typed(Float32Array, options.palette);
        const valPtr = gridEnabled ? a.typed(Float32Array, grid.values) : 0;
        const colPtr = gridEnabled ? a.typed(Float32Array, grid.colors) : 0;
        const outLen = w * h * 4;
        const outPtr = a.alloc(outLen);
        checkStatus(wasm.ce_render_real_contour(
            cfg, xr[0], xr[1], yr[0], yr[1], w, h,
            uPtr, gridEnabled ? 0 : options.inputUProgram.instructions.length,
            vPtr, gridEnabled ? 0 : options.inputVProgram.instructions.length,
            comp, options.contoursEnabled ? 1 : 0, interval, thickness,
            palPtr, gridEnabled ? 0 : options.palette.length / 3,
            valPtr, colPtr, srcW, srcH, outPtr
        ), 'Native real-contour rendering');
        return copyWasm(Uint8ClampedArray, outPtr, outLen);
    });
}
