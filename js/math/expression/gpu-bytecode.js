import { parseExpression, FUNCTION_ARITY } from './parser.js';

// ============================================================================
// UNIFIED GPU STACK BYTECODE VM COMPILER
// Shared across Domain Coloring (96-bit Quad-Single WebGL2) and
// Riemann Surface (3D WebGL). Compiles arbitrary ASTs and app states into a
// compact, deterministic instruction tape targeting a single universal shader.
// ============================================================================

export const BC_LIMITS = Object.freeze({
    MAX_OPS: 64,
    MAX_CONSTS: 32,
    MAX_STACK: 9,
    MAX_INT_POW: 64,
    MAX_POLY_DEGREE: 10,
    MAX_TAYLOR_ORDER: 15
});

// Opcodes grouped by execution class:
//   1..17 : Unary stage ops aligned 1:1 with GPU STAGE_OP_IDS (zero dispatch remapping)
//  18..22 : Stack push ops
//  23..30 : Binary ops (pop 2, push 1)
//  31..48 : Stack control, arithmetic, and configured ops
export const BC_OP = Object.freeze({
    NOP: 0,
    SIN: 1,
    COS: 2,
    TAN: 3,
    SEC: 4,
    SINH: 5,
    COSH: 6,
    TANH: 7,
    EXP: 8,
    LN: 9,
    ASIN: 10,
    ATAN: 11,
    SQRT: 12,
    CONJ: 13,
    ZETA: 14,
    ZETA_AC: 15,
    GAMMA: 16,
    LOGGAMMA: 17,
    PUSH_Z: 18,
    PUSH_C: 19,
    PUSH_CONST: 20,
    PUSH_Z_REG: 21,
    DUP: 22,
    ADD: 23,
    SUB: 24,
    MUL: 25,
    MUL_POW: 26,
    DIV: 27,
    BESSEL_SERIES: 28,
    POW_COMPLEX: 29,
    BESSEL_2: 30,
    STORE_Z_REG: 31,
    SWAP: 32,
    NEG: 33,
    SQ: 34,
    RCP: 35,
    POW_INT: 36,
    POW_REAL_PARAM: 37,
    EXP_BASE: 38,
    LN_CONFIG: 39,
    LN_BRANCH: 40,
    ABS: 41,
    RE: 42,
    IM: 43,
    ARG: 44,
    MOBIUS: 45,
    POLYNOMIAL: 46,
    TAYLOR: 47,
    BESSEL: 48,
    // Extended static profile opcodes (strictly compiled out of PROFILE_DC):
    PUSH_X: 49,
    PUSH_Y: 50,
    PACK_COMPLEX: 51,
    BRANCH_LN: 52,
    BRANCH_POW_REAL: 53,
    BRANCH_SQRT: 54,
    BRANCH_ASIN: 55,
    BRANCH_ATAN: 56,
    PUSH_SEQ_SLOT: 57,
    PUSH_POINT_REG: 58,
    STORE_POINT_REG: 59,
    FACTORIAL_EXACT: 60
});

const MAX_BC_OP = BC_OP.FACTORIAL_EXACT;
const HEAVY_OPS = new Set([
    BC_OP.GAMMA, BC_OP.LOGGAMMA, BC_OP.BESSEL, BC_OP.BESSEL_2,
    BC_OP.BESSEL_SERIES, BC_OP.ZETA, BC_OP.ZETA_AC
]);
const BRANCH_OPS = new Set([
    BC_OP.LN, BC_OP.LN_CONFIG, BC_OP.LN_BRANCH, BC_OP.POW_COMPLEX,
    BC_OP.POW_REAL_PARAM, BC_OP.SQRT, BC_OP.ASIN, BC_OP.ATAN,
    BC_OP.LOGGAMMA, BC_OP.BESSEL, BC_OP.BESSEL_2, BC_OP.BESSEL_SERIES,
    BC_OP.BRANCH_LN, BC_OP.BRANCH_POW_REAL, BC_OP.BRANCH_SQRT,
    BC_OP.BRANCH_ASIN, BC_OP.BRANCH_ATAN
]);

// Operand count and stack delta depend only on the opcode. Reuse them
// across all programs, without allocating a pair per instruction.
const stackEffects = Array.from({ length: MAX_BC_OP + 1 }, (_, op) => {
    if (op === BC_OP.NOP) return [0, 0];
    if (op >= BC_OP.PUSH_Z && op <= BC_OP.DUP) return [op === BC_OP.DUP ? 1 : 0, 1];
    if (op === BC_OP.PUSH_X || op === BC_OP.PUSH_Y || op === BC_OP.PUSH_SEQ_SLOT || op === BC_OP.PUSH_POINT_REG) return [0, 1];
    if (op >= BC_OP.ADD && op <= BC_OP.BESSEL_2) return [2, -1];
    if (op === BC_OP.PACK_COMPLEX) return [2, -1];
    if (op === BC_OP.STORE_Z_REG || op === BC_OP.STORE_POINT_REG) return [1, -1];
    if (op === BC_OP.SWAP) return [2, 0];
    return [1, 0];
});

export function preprocessCustomExpression(raw) {
    const s = String(raw ?? '').trim();
    if (!s) throw new Error('GPU bytecode compiler received an empty expression.');
    let out = s.includes('-') ? s.replace(/zeta-ac/gi, 'zeta_ac') : s;
    if (out.includes('^') && out.includes('(')) {
        out = out.replace(/\b(sin|cos|tan|sec|sinh|cosh|tanh|ln|log|asin|atan|gamma|loggamma|zeta_ac|zeta)\s*\^\s*([0-9]+)\s*\(/gi, '($1#$2)(');
    }
    while (out.includes('#')) {
        const idx = out.indexOf('#');
        const start = out.lastIndexOf('(', idx);
        const closeFn = out.indexOf(')', idx);
        if (start < 0 || closeFn < 0) throw new Error(`Malformed exponentiated function notation in "${raw}"`);
        const fn = out.slice(start + 1, idx);
        const pow = out.slice(idx + 1, closeFn);
        let d = 0;
        let endArg = closeFn + 1;
        for (; endArg < out.length; endArg++) {
            if (out[endArg] === '(') d++;
            else if (out[endArg] === ')' && --d === 0) break;
        }
        if (d !== 0) throw new Error(`Unmatched parenthesis in "${raw}"`);
        const arg = out.slice(closeFn + 2, endArg);
        out = `${out.slice(0, start)}(${fn}(${arg})^${pow})${out.slice(endArg + 1)}`;
    }
    return out;
}

export function unwrapGroup(node) {
    let cur = node;
    while (cur && cur.type === 'group') cur = cur.expression;
    return cur;
}

export function getCallName(node) {
    return node?.type === 'call' ? String(node.name || '').toLowerCase() : null;
}

export function extractRealLiteral(node) {
    const n = unwrapGroup(node);
    if (!n) return null;
    if (n.type === 'literal') {
        const re = typeof n.value === 'object' ? Number(n.value.re) : Number(n.value);
        const im = typeof n.value === 'object' ? Number(n.value.im) || 0 : 0;
        return im === 0 && Number.isFinite(re) ? re : null;
    }
    if (n.type === 'unary' && n.op === '-') {
        const inner = extractRealLiteral(n.argument);
        return inner !== null ? -inner : null;
    }
    return null;
}

export function isComplexBaseE(base) {
    if (!base) return true;
    return Math.abs(Number(base.re) - Math.E) < 1e-12 && Math.abs(Number(base.im)) < 1e-14;
}

export function hasCustomBranchCut(runtimeState) {
    const branchAngle = Number(runtimeState?.branchCutAngle);
    return Number.isFinite(branchAngle) && Math.abs(branchAngle - Math.PI) > 1e-7;
}

class BytecodeBuilder {
    constructor() {
        this.ops = new Int32Array(BC_LIMITS.MAX_OPS);
        this.args = new Int32Array(BC_LIMITS.MAX_OPS);
        this.constRe = new Float64Array(BC_LIMITS.MAX_CONSTS);
        this.constIm = new Float64Array(BC_LIMITS.MAX_CONSTS);
        this.constLookup = new Map();
        this.opCount = 0;
        this.constCount = 0;
        this.stackDepth = 0;
        this.maxStackDepth = 0;
        this.isHeavy = false;
        this.usesC = false;
        this.usesZReg = false;
        this.usesBranches = false;
    }

    emit(op, arg = 0) {
        if (this.opCount >= BC_LIMITS.MAX_OPS) {
            throw new Error(`GPU bytecode expression exceeds maximum instruction count (${BC_LIMITS.MAX_OPS}).`);
        }
        const effect = Number.isInteger(op) && stackEffects[op];
        if (!effect) throw new Error(`Invalid GPU bytecode opcode: ${op}.`);
        if (this.stackDepth < effect[0]) {
            throw new Error(`GPU bytecode stack underflow emitting opcode ${op}.`);
        }
        this.ops[this.opCount] = op;
        this.args[this.opCount] = arg | 0;
        this.opCount++;
        this.stackDepth += effect[1];
        if (this.stackDepth > this.maxStackDepth) this.maxStackDepth = this.stackDepth;
        if (this.stackDepth > BC_LIMITS.MAX_STACK) {
            throw new Error(`GPU bytecode expression exceeds maximum evaluation stack depth (${BC_LIMITS.MAX_STACK}).`);
        }
        if (HEAVY_OPS.has(op)) this.isHeavy = true;
        if (op === BC_OP.PUSH_C) this.usesC = true;
        if (op === BC_OP.STORE_Z_REG || op === BC_OP.PUSH_Z_REG) this.usesZReg = true;
        if (BRANCH_OPS.has(op)) this.usesBranches = true;
    }

    internConst(re, im = 0) {
        const r = Number(re);
        const i = Number(im);
        if (!Number.isFinite(r) || !Number.isFinite(i)) {
            throw new Error(`GPU bytecode constant must be finite (got ${re} + ${im}i).`);
        }
        const nr = Object.is(r, -0) ? 0 : r;
        const ni = Object.is(i, -0) ? 0 : i;
        const key = `${nr},${ni}`;
        const existing = this.constLookup.get(key);
        if (existing !== undefined) return existing;
        if (this.constCount >= BC_LIMITS.MAX_CONSTS) {
            throw new Error(`GPU bytecode expression exceeds maximum constant table size (${BC_LIMITS.MAX_CONSTS}).`);
        }
        const idx = this.constCount++;
        this.constRe[idx] = nr;
        this.constIm[idx] = ni;
        this.constLookup.set(key, idx);
        return idx;
    }

    emitConst(re, im = 0) {
        this.emit(BC_OP.PUSH_CONST, this.internConst(re, im));
    }

    build() {
        if (this.opCount === 0) throw new Error('GPU bytecode program cannot be empty.');
        if (this.stackDepth !== 1) {
            throw new Error(`GPU bytecode program must leave exactly 1 value on the stack (left ${this.stackDepth}).`);
        }
        return {
            ops: this.ops,
            args: this.args,
            constRe: this.constRe,
            constIm: this.constIm,
            opCount: this.opCount,
            constCount: this.constCount,
            maxStackDepth: this.maxStackDepth,
            isHeavy: this.isHeavy,
            usesC: this.usesC,
            usesZReg: this.usesZReg,
            usesBranches: this.usesBranches
        };
    }
}

function emitIntegerPowerOps(builder, p) {
    if (p === 1) return;
    if (p === 2) { builder.emit(BC_OP.SQ); return; }
    if (p === -1) { builder.emit(BC_OP.RCP); return; }
    if (p === -2) { builder.emit(BC_OP.SQ); builder.emit(BC_OP.RCP); return; }
    builder.emit(BC_OP.POW_INT, p);
}

function emitBesselConstOrder(builder, order) {
    let sign = 1;
    let nuRe = Number(order?.re) || 0;
    let nuIm = Number(order?.im) || 0;
    if (nuIm === 0 && Number.isInteger(nuRe) && nuRe < 0) {
        if (Math.abs(nuRe) % 2 !== 0) sign = -1;
        nuRe = -nuRe;
        nuIm = 0;
    }
    // For integral order the multiplier is a monomial. Emit the same
    // power instructions as an algebraic term, with the exact factorial
    // as divisor. 22! is the last factorial representable exactly in f64.
    if (nuIm === 0 && Number.isInteger(nuRe) && nuRe <= 22) {
        if (nuRe > 0) {
            let factorial = 1;
            for (let k = 2; k <= nuRe; k++) factorial *= k;
            // Balance the power and divisor without rounding the constant.
            const shift = Math.floor(Math.log2(factorial) / nuRe);
            const divisor = factorial * 2 ** (-shift * nuRe);
            builder.emit(BC_OP.DUP);
            builder.emitConst(2 ** (-1 - shift), 0);
            builder.emit(BC_OP.MUL);
            emitIntegerPowerOps(builder, nuRe);
            if (divisor !== 1) {
                builder.emitConst(divisor, 0);
                builder.emit(BC_OP.DIV);
            }
            builder.emit(BC_OP.SWAP);
        }
        builder.emitConst(nuRe, 0);
        builder.emit(BC_OP.BESSEL_SERIES);
        if (nuRe > 0) builder.emit(BC_OP.MUL);
        if (sign === -1) builder.emit(BC_OP.NEG);
        return;
    }
    // Stack has [z]; compute sign * exp(nu * ln(0.5*z) - loggamma(nu+1)) * bessel_series(z, nu)
    builder.emit(BC_OP.DUP);
    builder.emitConst(0.5, 0);
    builder.emit(BC_OP.MUL);
    builder.emit(BC_OP.LN);
    builder.emitConst(nuRe, nuIm);
    builder.emit(BC_OP.MUL_POW);
    builder.emitConst(nuRe + 1, nuIm);
    builder.emit(BC_OP.LOGGAMMA);
    builder.emit(BC_OP.SUB);
    builder.emit(BC_OP.EXP);
    if (sign === -1) builder.emit(BC_OP.NEG);
    builder.emit(BC_OP.SWAP);
    builder.emitConst(nuRe, nuIm);
    builder.emit(BC_OP.BESSEL_SERIES);
    builder.emit(BC_OP.MUL);
}

const SIMPLE_UNARY_OP = Object.freeze({
    sin: BC_OP.SIN, cos: BC_OP.COS, tan: BC_OP.TAN, sec: BC_OP.SEC,
    sinh: BC_OP.SINH, cosh: BC_OP.COSH, tanh: BC_OP.TANH,
    sqrt: BC_OP.SQRT, conj: BC_OP.CONJ, abs: BC_OP.ABS,
    re: BC_OP.RE, im: BC_OP.IM, arg: BC_OP.ARG,
    asin: BC_OP.ASIN, atan: BC_OP.ATAN,
    gamma: BC_OP.GAMMA, loggamma: BC_OP.LOGGAMMA, zeta_ac: BC_OP.ZETA_AC
});

const CONFIGURED_CORE_EMITTERS = Object.freeze({
    polynomial(builder, runtimeState, _u, lowerConfiguredOps) {
        if (!lowerConfiguredOps) { builder.emit(BC_OP.POLYNOMIAL); return; }
        const deg = Math.max(0, Math.min(BC_LIMITS.MAX_POLY_DEGREE, Math.floor(Number(runtimeState?.polynomialN ?? 0))));
        const coeffs = Array.isArray(runtimeState?.polynomialCoeffs) ? runtimeState.polynomialCoeffs : [];
        let c0Re = 0, c0Im = 0, hasC0 = false;
        const posTerms = [];
        for (let k = 0; k <= deg; k++) {
            const re = Number(coeffs[k]?.re) || 0;
            const im = Number(coeffs[k]?.im) || 0;
            if (re === 0 && im === 0) continue;
            if (k === 0) {
                c0Re = re;
                c0Im = im;
                hasC0 = true;
            } else {
                posTerms.push({ k, re, im });
            }
        }
        // General algebraic folding: a_k * z^k (+ a_0) compiles directly to stack power/sq/mul/add ops
        // instead of walking a full Horner loop across zero coefficients.
        if (posTerms.length === 1) {
            const { k, re, im } = posTerms[0];
            emitIntegerPowerOps(builder, k);
            if (re !== 1 || im !== 0) {
                builder.emitConst(re, im);
                builder.emit(BC_OP.MUL);
            }
            if (hasC0) {
                builder.emitConst(c0Re, c0Im);
                builder.emit(BC_OP.ADD);
            }
            return;
        }
        builder.emit(BC_OP.POLYNOMIAL);
    },
    exp(builder, runtimeState, useConfiguredExpLog, lowerConfiguredOps) {
        if (!useConfiguredExpLog) { builder.emit(BC_OP.EXP); return; }
        if (!lowerConfiguredOps) { builder.emit(BC_OP.EXP_BASE); return; }
        const expBase = runtimeState?.expBase;
        if (isComplexBaseE(expBase)) { builder.emit(BC_OP.EXP); return; }
        const br = Number(expBase?.re) || 0;
        const bi = Number(expBase?.im) || 0;
        if (br === 0 && bi === 0) {
            builder.emitConst(0, 0);
            builder.emit(BC_OP.MUL);
            builder.emit(BC_OP.RCP);
            return;
        }
        builder.emitConst(Math.log(Math.hypot(br, bi)), Math.atan2(bi, br));
        builder.emit(BC_OP.MUL);
        builder.emit(BC_OP.EXP);
    },
    ln(builder, runtimeState, useConfiguredExpLog, lowerConfiguredOps) {
        if (!useConfiguredExpLog) { builder.emit(BC_OP.LN); return; }
        if (!lowerConfiguredOps) { builder.emit(BC_OP.LN_CONFIG); return; }
        builder.emit(hasCustomBranchCut(runtimeState) ? BC_OP.LN_BRANCH : BC_OP.LN);
        const logBase = runtimeState?.logBase;
        if (!isComplexBaseE(logBase)) {
            const br = Number(logBase?.re) || 0;
            const bi = Number(logBase?.im) || 0;
            const lnRe = Math.log(Math.hypot(br, bi));
            const lnIm = Math.atan2(bi, br);
            const den = lnRe * lnRe + lnIm * lnIm;
            if (!Number.isFinite(den) || den === 0) {
                builder.emitConst(0, 0);
                builder.emit(BC_OP.MUL);
                builder.emit(BC_OP.RCP);
                return;
            }
            builder.emitConst(lnRe / den, -lnIm / den);
            builder.emit(BC_OP.MUL);
        }
    },
    mobius(builder, runtimeState, _u, lowerConfiguredOps) {
        if (!lowerConfiguredOps) { builder.emit(BC_OP.MOBIUS); return; }
        const aRe = Number(runtimeState?.mobiusA?.re ?? 1) || 0;
        const aIm = Number(runtimeState?.mobiusA?.im ?? 0) || 0;
        const bRe = Number(runtimeState?.mobiusB?.re ?? 0) || 0;
        const bIm = Number(runtimeState?.mobiusB?.im ?? 0) || 0;
        const cRe = Number(runtimeState?.mobiusC?.re ?? 0) || 0;
        const cIm = Number(runtimeState?.mobiusC?.im ?? 0) || 0;
        const dRe = Number(runtimeState?.mobiusD?.re ?? 1) || 0;
        const dIm = Number(runtimeState?.mobiusD?.im ?? 0) || 0;
        builder.emit(BC_OP.DUP);
        builder.emitConst(aRe, aIm);
        builder.emit(BC_OP.MUL);
        if (bRe !== 0 || bIm !== 0) { builder.emitConst(bRe, bIm); builder.emit(BC_OP.ADD); }
        builder.emit(BC_OP.SWAP);
        builder.emitConst(cRe, cIm);
        builder.emit(BC_OP.MUL);
        if (dRe !== 0 || dIm !== 0) { builder.emitConst(dRe, dIm); builder.emit(BC_OP.ADD); }
        builder.emit(BC_OP.DIV);
    },
    power(builder, runtimeState, _u, lowerConfiguredOps) {
        if (!lowerConfiguredOps) { builder.emit(BC_OP.POW_REAL_PARAM); return; }
        const p = Number(runtimeState?.fractionalPowerN ?? 1);
        if (!Number.isFinite(p)) throw new Error(`GPU power exponent must be finite (got ${runtimeState?.fractionalPowerN}).`);
        if (Number.isInteger(p) && p >= -BC_LIMITS.MAX_INT_POW && p <= BC_LIMITS.MAX_INT_POW) {
            emitIntegerPowerOps(builder, p);
            return;
        }
        const customBranch = hasCustomBranchCut(runtimeState);
        if (Math.abs(p - 0.5) < 1e-12 && !customBranch) { builder.emit(BC_OP.SQRT); return; }
        builder.emit(customBranch ? BC_OP.LN_BRANCH : BC_OP.LN);
        builder.emitConst(p, 0);
        builder.emit(BC_OP.MUL_POW);
        builder.emit(BC_OP.EXP);
    },
    bessel(builder, runtimeState, _u, lowerConfiguredOps) {
        if (lowerConfiguredOps) emitBesselConstOrder(builder, runtimeState?.besselOrder ?? { re: 0, im: 0 });
        else builder.emit(BC_OP.BESSEL);
    },
    zeta(builder, runtimeState) {
        builder.emit(runtimeState?.zetaContinuationEnabled ? BC_OP.ZETA_AC : BC_OP.ZETA);
    }
});

function emitCoreFunctionOp(
    builder,
    fnKey,
    runtimeState = null,
    { useConfiguredExpLog = true, lowerConfiguredOps = false, sheetAware = false } = {}
) {
    if (fnKey === 'identity' || fnKey === 'none') return;
    if (sheetAware) {
        if (fnKey === 'ln' || fnKey === 'log') {
            builder.emit(BC_OP.BRANCH_LN);
            if (useConfiguredExpLog && !isComplexBaseE(runtimeState?.logBase)) {
                const br = Number(runtimeState.logBase?.re) || 0;
                const bi = Number(runtimeState.logBase?.im) || 0;
                const lnRe = Math.log(Math.hypot(br, bi));
                const lnIm = Math.atan2(bi, br);
                const den = lnRe * lnRe + lnIm * lnIm;
                if (!Number.isFinite(den) || den === 0) {
                    builder.emitConst(0, 0); builder.emit(BC_OP.MUL); builder.emit(BC_OP.RCP);
                    return;
                }
                builder.emitConst(lnRe / den, -lnIm / den);
                builder.emit(BC_OP.MUL);
            }
            return;
        }
        if (fnKey === 'sqrt') { builder.emit(BC_OP.BRANCH_SQRT); return; }
        if (fnKey === 'asin') { builder.emit(BC_OP.BRANCH_ASIN); return; }
        if (fnKey === 'atan') { builder.emit(BC_OP.BRANCH_ATAN); return; }
        if (fnKey === 'power') {
            const p = Number(runtimeState?.fractionalPowerN ?? 1);
            if (Number.isInteger(p) && p >= -BC_LIMITS.MAX_INT_POW && p <= BC_LIMITS.MAX_INT_POW) {
                emitIntegerPowerOps(builder, p);
                return;
            }
            builder.emit(BC_OP.BRANCH_LN);
            builder.emitConst(p, 0);
            builder.emit(BC_OP.MUL_POW);
            builder.emit(BC_OP.EXP);
            return;
        }
    }
    const simpleOp = SIMPLE_UNARY_OP[fnKey];
    if (simpleOp !== undefined) { builder.emit(simpleOp); return; }
    const emitter = CONFIGURED_CORE_EMITTERS[fnKey === 'log' ? 'ln' : fnKey];
    if (emitter) { emitter(builder, runtimeState, useConfiguredExpLog, lowerConfiguredOps); return; }
    throw new Error(`Unsupported GPU complex function "${fnKey}".`);
}

function estimateStackNeed(node) {
    const n = unwrapGroup(node);
    if (!n || typeof n !== 'object') return 1;
    if (n.type === 'unary') return estimateStackNeed(n.argument);
    if (n.type === 'binary') {
        const l = estimateStackNeed(n.left);
        const r = estimateStackNeed(n.right);
        return l === r ? l + 1 : Math.max(l, r);
    }
    if (n.type === 'call') {
        const args = Array.isArray(n.args) ? n.args : [];
        if (args.length === 0) return 1;
        if (args.length === 1) return estimateStackNeed(args[0]);
        const l = estimateStackNeed(args[0]);
        const r = estimateStackNeed(args[1]);
        return l === r ? l + 1 : Math.max(l, r);
    }
    return 1;
}

const CONST_SYMBOLS = Object.freeze({
    i: [0, 1], pi: [Math.PI, 0], PI: [Math.PI, 0], e: [Math.E, 0], E: [Math.E, 0]
});

function compileAstNode(node, builder, runtimeState, options) {
    const n = unwrapGroup(node);
    if (!n || typeof n !== 'object') {
        throw new Error('Invalid AST node passed to GPU bytecode compiler.');
    }

    switch (n.type) {
        case 'literal': {
            const re = typeof n.value === 'object' ? Number(n.value.re) : Number(n.value);
            const im = typeof n.value === 'object' ? Number(n.value.im) || 0 : 0;
            builder.emitConst(re, im);
            return;
        }
        case 'variable': {
            const name = String(n.name || '');
            const symMap = options.symbolBindings;
            if (symMap && Object.hasOwn(symMap, name)) {
                const entry = symMap[name];
                builder.emit(entry.op, entry.arg ?? 0);
                return;
            }
            if (name === 'z') { builder.emit(options.zFromReg ? BC_OP.PUSH_Z_REG : BC_OP.PUSH_Z); return; }
            if (name === 'c') { builder.emit(BC_OP.PUSH_C); return; }
            if (options.allowXY) {
                if (name === 'x') { builder.emit(BC_OP.PUSH_X); return; }
                if (name === 'y') { builder.emit(BC_OP.PUSH_Y); return; }
            }
            const cVal = CONST_SYMBOLS[name];
            if (cVal) { builder.emitConst(cVal[0], cVal[1]); return; }
            throw new Error(`Unsupported symbol "${name}" in GPU expression.`);
        }
        case 'unary': {
            compileAstNode(n.argument, builder, runtimeState, options);
            if (n.op === '+') return;
            if (n.op === '-') { builder.emit(BC_OP.NEG); return; }
            if (n.op === '!') { builder.emit(BC_OP.FACTORIAL_EXACT); return; }
            throw new Error(`Unsupported unary operator "${n.op}" in GPU expression.`);
        }
        case 'postfix': {
            compileAstNode(n.argument, builder, runtimeState, options);
            if (n.op === '!') { builder.emit(BC_OP.FACTORIAL_EXACT); return; }
            throw new Error(`Unsupported postfix operator "${n.op}" in GPU expression.`);
        }
        case 'binary': {
            const left = unwrapGroup(n.left);
            const right = unwrapGroup(n.right);
            if (n.op === '+' || n.op === '*') {
                // A leaf uses one slot. No need to walk the entire left subtree.
                if (right.type !== 'literal' && right.type !== 'variable' &&
                    estimateStackNeed(right) > estimateStackNeed(left)) {
                    compileAstNode(right, builder, runtimeState, options);
                    compileAstNode(left, builder, runtimeState, options);
                } else {
                    compileAstNode(left, builder, runtimeState, options);
                    compileAstNode(right, builder, runtimeState, options);
                }
                builder.emit(n.op === '+' ? BC_OP.ADD : BC_OP.MUL);
                return;
            }
            if (n.op === '-' || n.op === '/') {
                compileAstNode(left, builder, runtimeState, options);
                compileAstNode(right, builder, runtimeState, options);
                builder.emit(n.op === '-' ? BC_OP.SUB : BC_OP.DIV);
                return;
            }
            if (n.op === '^') {
                if (left.type === 'variable' && String(left.name) === 'e') {
                    compileAstNode(right, builder, runtimeState, options);
                    builder.emit(BC_OP.EXP);
                    return;
                }
                const expLit = extractRealLiteral(right);
                compileAstNode(left, builder, runtimeState, options);
                if (expLit !== null && Number.isInteger(expLit) && expLit >= -BC_LIMITS.MAX_INT_POW && expLit <= BC_LIMITS.MAX_INT_POW) {
                    emitIntegerPowerOps(builder, expLit);
                    return;
                }
                if (options.lowerConfiguredOps) {
                    builder.emit(options.sheetAware ? BC_OP.BRANCH_LN : (hasCustomBranchCut(runtimeState) ? BC_OP.LN_BRANCH : BC_OP.LN));
                    compileAstNode(right, builder, runtimeState, options);
                    builder.emit(BC_OP.MUL_POW);
                    builder.emit(BC_OP.EXP);
                    return;
                }
                compileAstNode(right, builder, runtimeState, options);
                builder.emit(BC_OP.POW_COMPLEX);
                return;
            }
            throw new Error(`Unsupported binary operator "${n.op}" in GPU expression.`);
        }
        case 'call':
            return compileAstCall(n, builder, runtimeState, options);
        default:
            throw new Error(`Unsupported AST node type "${n.type}" in GPU expression.`);
    }
}

function compileAstCall(n, builder, runtimeState, options) {
    const fnName = getCallName(n);
    const args = Array.isArray(n.args) ? n.args : [];
    const range = FUNCTION_ARITY[fnName];
    if (!range) throw new Error(`Unknown GPU function "${fnName}".`);
    if (args.length < range[0] || args.length > range[1]) {
        throw new Error(`Function "${fnName}" expects ${range[0]}..${range[1]} argument(s), received ${args.length}.`);
    }
    if (fnName === 'pow') {
        compileAstNode({ type: 'binary', op: '^', left: args[0], right: args[1] }, builder, runtimeState, options);
        return;
    }
    if (fnName === 'complex') {
        compileAstNode(args[0], builder, runtimeState, options);
        builder.emit(BC_OP.RE);
        if (args.length === 2) {
            compileAstNode(args[1], builder, runtimeState, options);
            builder.emit(BC_OP.RE);
            builder.emitConst(0, 1);
            builder.emit(BC_OP.MUL);
            builder.emit(BC_OP.ADD);
        }
        return;
    }
    if (fnName === 'bessel' && args.length === 2) {
        if (options.lowerConfiguredOps) {
            const nuLit = extractRealLiteral(args[0]);
            if (nuLit !== null) {
                compileAstNode(args[1], builder, runtimeState, options);
                emitBesselConstOrder(builder, { re: nuLit, im: 0 });
                return;
            }
            compileAstNode(args[1], builder, runtimeState, options);
            compileAstNode(args[0], builder, runtimeState, options);
            builder.emit(BC_OP.BESSEL_SERIES);
            compileAstNode(args[1], builder, runtimeState, options);
            builder.emitConst(0.5, 0);
            builder.emit(BC_OP.MUL);
            builder.emit(BC_OP.LN);
            compileAstNode(args[0], builder, runtimeState, options);
            builder.emit(BC_OP.MUL_POW);
            compileAstNode(args[0], builder, runtimeState, options);
            builder.emitConst(1, 0);
            builder.emit(BC_OP.ADD);
            builder.emit(BC_OP.LOGGAMMA);
            builder.emit(BC_OP.SUB);
            builder.emit(BC_OP.EXP);
            builder.emit(BC_OP.MUL);
            return;
        }
        compileAstNode(args[0], builder, runtimeState, options);
        compileAstNode(args[1], builder, runtimeState, options);
        builder.emit(BC_OP.BESSEL_2);
        return;
    }
    if (fnName === 'factorial') {
        compileAstNode(args[0], builder, runtimeState, options);
        builder.emit(BC_OP.FACTORIAL_EXACT);
        return;
    }
    if (fnName === 'selected' || fnName === 'selectedfunction' || fnName === 'f') {
        const selectedFn = options.selectedFunction || runtimeState?.currentFunction || 'cos';
        if (selectedFn === 'algebraic_chaining' || selectedFn === 'dynamic_aggregate') {
            throw new Error(`Function "${fnName}" cannot recursively invoke "${selectedFn}" in GPU bytecode.`);
        }
        compileAstNode(args[0], builder, runtimeState, options);
        emitCoreFunctionOp(builder, selectedFn, runtimeState, {
            useConfiguredExpLog: true,
            lowerConfiguredOps: Boolean(options.lowerConfiguredOps),
            sheetAware: Boolean(options.sheetAware)
        });
        return;
    }
    compileAstNode(args[0], builder, runtimeState, options);
    emitCoreFunctionOp(builder, fnName, runtimeState, {
        useConfiguredExpLog: Boolean(options.useConfiguredExpLog),
        lowerConfiguredOps: Boolean(options.lowerConfiguredOps),
        sheetAware: Boolean(options.sheetAware)
    });
    return;
}

export function compileAstToBytecode(astOrSource, runtimeState = null, options = {}) {
    const ast = typeof astOrSource === 'string'
        ? parseExpression(preprocessCustomExpression(astOrSource))
        : astOrSource;
    const builder = new BytecodeBuilder();
    compileAstNode(ast, builder, runtimeState, {
        zFromReg: false,
        useConfiguredExpLog: Boolean(options.useConfiguredExpLog),
        lowerConfiguredOps: Boolean(options.lowerConfiguredOps),
        sheetAware: Boolean(options.sheetAware),
        allowXY: Boolean(options.allowXY),
        symbolBindings: options.symbolBindings || null,
        selectedFunction: options.selectedFunction || null
    });
    return builder.build();
}

// Edits to coefficients and parameters leave the input syntax unchanged.
// Retain only the last parsed input. Always lower it against the current state.
let lastInputSource, lastInputAst;
function compileAlgebraicChainingInto(builder, runtimeState, { lowerConfiguredOps = false, sheetAware = false } = {}) {
    const zExprRaw = String(runtimeState?.algebraicChainingZExpr ?? 'z').trim();
    if (!zExprRaw) throw new Error('Algebraic chaining requires a non-empty z expression.');
    const useCustomZ = zExprRaw !== 'z';
    const options = { zFromReg: false, useConfiguredExpLog: true, lowerConfiguredOps, sheetAware };
    if (useCustomZ) {
        if (zExprRaw !== lastInputSource) {
            lastInputAst = parseExpression(preprocessCustomExpression(zExprRaw));
            lastInputSource = zExprRaw;
        }
        compileAstNode(lastInputAst, builder, runtimeState, options);
        builder.emit(BC_OP.STORE_Z_REG);
    }

    const terms = Array.isArray(runtimeState?.algebraicChainingTerms) ? runtimeState.algebraicChainingTerms : [];
    let emittedTerms = 0;
    for (const term of terms) {
        const coeffRe = Number(term?.coeff?.re ?? 1);
        const coeffIm = Number(term?.coeff?.im ?? 0);
        if (!Number.isFinite(coeffRe) || !Number.isFinite(coeffIm)) {
            throw new Error('Algebraic chaining term coefficient must be finite.');
        }
        if (coeffRe === 0 && coeffIm === 0) continue;
        const isCoeffOne = coeffRe === 1 && coeffIm === 0;
        const factors = Array.isArray(term?.factors) ? term.factors : [];

        if (factors.length === 0) {
            builder.emitConst(coeffRe, coeffIm);
        } else {
            let emittedFactors = 0;
            if (!isCoeffOne) builder.emitConst(coeffRe, coeffIm);
            for (const factor of factors) {
                const funcKey = factor?.func || 'identity';
                const chainedKey = factor?.chainedFunc || 'none';
                if (funcKey === 'none') continue;

                if (funcKey === 'c') {
                    builder.emit(BC_OP.PUSH_C);
                } else {
                    if (chainedKey === 'c') {
                        builder.emit(BC_OP.PUSH_C);
                    } else {
                        builder.emit(useCustomZ ? BC_OP.PUSH_Z_REG : BC_OP.PUSH_Z);
                        if (chainedKey && chainedKey !== 'none' && chainedKey !== 'identity') {
                            emitCoreFunctionOp(builder, chainedKey, runtimeState, options);
                        }
                    }
                    emitCoreFunctionOp(builder, funcKey, runtimeState, options);
                }

                const pow = Number(factor?.power ?? 1);
                if (!Number.isFinite(pow)) {
                    throw new Error(`Algebraic chaining factor power must be finite (got ${factor?.power}).`);
                }
                if (pow !== 1) {
                    if (Number.isInteger(pow) && pow >= -BC_LIMITS.MAX_INT_POW && pow <= BC_LIMITS.MAX_INT_POW) {
                        emitIntegerPowerOps(builder, pow);
                    } else if (Math.abs(pow - 0.5) < 1e-12 && !hasCustomBranchCut(runtimeState)) {
                        builder.emit(BC_OP.SQRT);
                    } else if (lowerConfiguredOps) {
                        builder.emit(hasCustomBranchCut(runtimeState) ? BC_OP.LN_BRANCH : BC_OP.LN);
                        builder.emitConst(pow, 0);
                        builder.emit(BC_OP.MUL_POW);
                        builder.emit(BC_OP.EXP);
                    } else {
                        builder.emitConst(pow, 0);
                        builder.emit(BC_OP.POW_COMPLEX);
                    }
                }
                if (factor?.reciprocal) builder.emit(BC_OP.RCP);
                if (factor?.log) emitCoreFunctionOp(builder, 'ln', runtimeState, options);
                if (factor?.exp) emitCoreFunctionOp(builder, 'exp', runtimeState, options);
                if (!isCoeffOne || emittedFactors > 0) builder.emit(BC_OP.MUL);
                emittedFactors++;
            }
            if (emittedFactors === 0 && isCoeffOne) builder.emitConst(1, 0);
        }

        if (emittedTerms > 0) builder.emit(BC_OP.ADD);
        emittedTerms++;
    }
    if (emittedTerms === 0) builder.emitConst(0, 0);
}

export function compileStateToBytecode(runtimeState, { taylorActive = null, lowerConfiguredOps = false, sheetAware = false } = {}) {
    if (!runtimeState || typeof runtimeState !== 'object') {
        throw new Error('compileStateToBytecode requires a runtime state object.');
    }
    const builder = new BytecodeBuilder();
    const useTaylor = taylorActive !== null ? Boolean(taylorActive) : Boolean(runtimeState.taylorSeriesEnabled);
    const fnKey = runtimeState.currentFunction || 'cos';

    if (useTaylor) {
        builder.emit(BC_OP.PUSH_Z);
        builder.emit(BC_OP.TAYLOR);
        return builder.build();
    }
    if (fnKey === 'algebraic_chaining') {
        compileAlgebraicChainingInto(builder, runtimeState, { lowerConfiguredOps, sheetAware });
        return builder.build();
    }
    if (fnKey === 'c') {
        builder.emit(BC_OP.PUSH_C);
        return builder.build();
    }
    builder.emit(BC_OP.PUSH_Z);
    emitCoreFunctionOp(builder, fnKey, runtimeState, { useConfiguredExpLog: true, lowerConfiguredOps, sheetAware });
    return builder.build();
}

// Compile Real Plots 3D/2D pullback u(x,y) + i*v(x,y) -> f(u + i*v) into a single static bytecode program.
// Executes inside PROFILE_FIELD with 0 dynamic GLSL recompilation.
export function compileRealPullbackToBytecode(uSource, vSource = null, runtimeState = null, { includeActiveFunction = true, lowerConfiguredOps = true } = {}) {
    const builder = new BytecodeBuilder();
    const uAst = typeof uSource === 'string' ? parseExpression(preprocessCustomExpression(uSource)) : uSource;
    const opts = { zFromReg: false, useConfiguredExpLog: true, lowerConfiguredOps, allowXY: true };
    compileAstNode(uAst, builder, runtimeState, opts);
    if (vSource !== null && vSource !== undefined && String(vSource).trim() !== '') {
        const vAst = typeof vSource === 'string' ? parseExpression(preprocessCustomExpression(vSource)) : vSource;
        compileAstNode(vAst, builder, runtimeState, opts);
        builder.emit(BC_OP.PACK_COMPLEX);
    } else {
        builder.emit(BC_OP.RE);
    }

    if (includeActiveFunction && runtimeState && typeof runtimeState === 'object') {
        const fnKey = runtimeState.currentFunction || 'cos';
        const useTaylor = Boolean(runtimeState.taylorSeriesEnabled);
        if (useTaylor) {
            builder.emit(BC_OP.TAYLOR);
        } else if (fnKey === 'identity') {
            // Pullback u(x,y)+i*v(x,y) is already on top of stack
        } else if (fnKey === 'c') {
            builder.emit(BC_OP.STORE_Z_REG);
            builder.emit(BC_OP.PUSH_C);
        } else if (fnKey === 'custom') {
            builder.emit(BC_OP.STORE_Z_REG);
            const customSrc = preprocessCustomExpression(runtimeState.customFunctionText || 'z');
            const customAst = parseExpression(customSrc);
            compileAstNode(customAst, builder, runtimeState, {
                zFromReg: true,
                useConfiguredExpLog: true,
                lowerConfiguredOps,
                allowXY: false
            });
        } else if (fnKey === 'algebraic_chaining') {
            builder.emit(BC_OP.STORE_Z_REG);
            compileAlgebraicChainingInto(builder, runtimeState, {
                useCustomZ: true,
                lowerConfiguredOps,
                sheetAware: false
            });
        } else {
            emitCoreFunctionOp(builder, fnKey, runtimeState, {
                useConfiguredExpLog: true,
                lowerConfiguredOps,
                sheetAware: false
            });
        }
    }
    return builder.build();
}

// Compile Dynamic Plotting aggregate (sum/product over discrete sequence) into a single static
// bytecode program reading sequence entries from u_seqTex via PUSH_SEQ_SLOT (0 shader recompiles).
export function compileDynamicAggregateToBytecode(aggSpec, runtimeState = null, { sheetAware = false } = {}) {
    const builder = new BytecodeBuilder();
    const pointSrc = String(aggSpec?.pointExpression ?? 'd').trim() || 'd';
    const termKind = aggSpec?.term?.kind === 'selected-function' ? 'selected-function' : 'expression';
    const termSrc = termKind === 'selected-function' ? 'selected(z)' : (String(aggSpec?.term?.expression ?? 'z').trim() || 'z');
    const bindings = Array.isArray(aggSpec?.bindings) ? aggSpec.bindings : [];

    // Row 0 of u_seqTex is always `d` (domainValue[idx]); rows 1..K are non-parameter sequence bindings.
    const symbolBindings = {
        d: { op: BC_OP.PUSH_SEQ_SLOT, arg: 0 },
        s: { op: BC_OP.PUSH_Z, arg: 0 },
        c: { op: BC_OP.PUSH_C, arg: 0 }
    };
    const sequenceRows = ['d'];
    for (const b of bindings) {
        if (!b?.symbol) continue;
        if (b.kind === 'parameter') {
            symbolBindings[b.symbol] = { op: BC_OP.PUSH_Z, arg: 0 };
        } else if (b.kind === 'parameter_real') {
            symbolBindings[b.symbol] = { op: BC_OP.PUSH_X, arg: 0 };
        } else {
            const slot = sequenceRows.length;
            sequenceRows.push(b.symbol);
            symbolBindings[b.symbol] = { op: BC_OP.PUSH_SEQ_SLOT, arg: slot };
        }
    }

    const commonOpts = {
        useConfiguredExpLog: true,
        lowerConfiguredOps: true,
        sheetAware: Boolean(sheetAware),
        allowXY: false,
        symbolBindings,
        selectedFunction: aggSpec?.selectedFunction || runtimeState?.currentFunction || 'cos'
    };

    // Evaluate pointExpression -> store into zReg so termExpression's `z` reads zReg
    const ptAst = parseExpression(preprocessCustomExpression(pointSrc));
    compileAstNode(ptAst, builder, runtimeState, { ...commonOpts, zFromReg: false });
    builder.emit(BC_OP.STORE_Z_REG);

    const tmAst = parseExpression(preprocessCustomExpression(termSrc));
    compileAstNode(tmAst, builder, runtimeState, { ...commonOpts, zFromReg: true });

    const program = builder.build();
    return {
        ...program,
        sequenceRows,
        reductionKind: aggSpec?.reduction?.kind === 'product' ? 'product' : 'sum',
        skipInvalid: aggSpec?.reduction?.invalidPolicy === 'skip'
    };
}

export function bytecodeSignature(program) {
    if (!program) return 'empty';
    let s = `n${program.opCount}:c${program.constCount}:`;
    for (let i = 0; i < program.opCount; i++) {
        s += `${program.ops[i]}`;
        if (program.args[i] !== 0) s += `(${program.args[i]})`;
        s += ',';
    }
    for (let i = 0; i < program.constCount; i++) {
        s += `${program.constRe[i]},${program.constIm[i]};`;
    }
    return s;
}
