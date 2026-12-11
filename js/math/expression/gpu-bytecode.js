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
    BESSEL: 48
});

const MAX_BC_OP = BC_OP.BESSEL;
const HEAVY_OPS = new Set([
    BC_OP.GAMMA, BC_OP.LOGGAMMA, BC_OP.BESSEL, BC_OP.BESSEL_2,
    BC_OP.BESSEL_SERIES, BC_OP.ZETA, BC_OP.ZETA_AC
]);
const BRANCH_OPS = new Set([
    BC_OP.LN, BC_OP.LN_CONFIG, BC_OP.LN_BRANCH, BC_OP.POW_COMPLEX,
    BC_OP.POW_REAL_PARAM, BC_OP.SQRT, BC_OP.ASIN, BC_OP.ATAN,
    BC_OP.LOGGAMMA, BC_OP.BESSEL, BC_OP.BESSEL_2, BC_OP.BESSEL_SERIES
]);

function getOpStackEffect(op) {
    if (!Number.isInteger(op) || op < 0 || op > MAX_BC_OP) return null;
    if (op === BC_OP.NOP) return [0, 0];
    if (op >= BC_OP.PUSH_Z && op <= BC_OP.DUP) return [op === BC_OP.DUP ? 1 : 0, 1];
    if (op >= BC_OP.ADD && op <= BC_OP.BESSEL_2) return [2, -1];
    if (op === BC_OP.STORE_Z_REG) return [1, -1];
    if (op === BC_OP.SWAP) return [2, 0];
    return [1, 0];
}

export function preprocessCustomExpression(raw) {
    const s = String(raw ?? '').trim();
    if (!s) throw new Error('GPU bytecode compiler received an empty expression.');
    let out = s
        .replace(/zeta-ac/gi, 'zeta_ac')
        .replace(/\b(sin|cos|tan|sec|sinh|cosh|tanh|ln|log|asin|atan|gamma|loggamma|zeta_ac|zeta)\s*\^\s*([0-9]+)\s*\(/gi, '($1#$2)(');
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
        const effect = getOpStackEffect(op);
        if (!effect) throw new Error(`Invalid GPU bytecode opcode: ${op}.`);
        const [need, delta] = effect;
        if (this.stackDepth < need) {
            throw new Error(`GPU bytecode stack underflow emitting opcode ${op}.`);
        }
        this.ops[this.opCount] = op;
        this.args[this.opCount] = arg | 0;
        this.opCount++;
        this.stackDepth += delta;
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
    if (Math.abs(nuIm) < 1e-14 && Math.floor(nuRe) === nuRe && nuRe < 0) {
        if (Math.abs(nuRe) % 2 !== 0) sign = -1;
        nuRe = -nuRe;
        nuIm = 0;
    }
    if (nuRe === 0 && nuIm === 0) {
        builder.emitConst(0, 0);
        builder.emit(BC_OP.BESSEL_SERIES);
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
    { useConfiguredExpLog = true, lowerConfiguredOps = false } = {}
) {
    if (fnKey === 'identity' || fnKey === 'none') return;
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
            if (name === 'z') { builder.emit(options.zFromReg ? BC_OP.PUSH_Z_REG : BC_OP.PUSH_Z); return; }
            if (name === 'c') { builder.emit(BC_OP.PUSH_C); return; }
            const cVal = CONST_SYMBOLS[name];
            if (cVal) { builder.emitConst(cVal[0], cVal[1]); return; }
            throw new Error(`Unsupported symbol "${name}" in GPU expression.`);
        }
        case 'unary': {
            compileAstNode(n.argument, builder, runtimeState, options);
            if (n.op === '+') return;
            if (n.op === '-') { builder.emit(BC_OP.NEG); return; }
            throw new Error(`Unsupported unary operator "${n.op}" in GPU expression.`);
        }
        case 'binary': {
            const left = unwrapGroup(n.left);
            const right = unwrapGroup(n.right);
            if (n.op === '+' || n.op === '*') {
                if (estimateStackNeed(right) > estimateStackNeed(left)) {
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
                    builder.emit(hasCustomBranchCut(runtimeState) ? BC_OP.LN_BRANCH : BC_OP.LN);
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
        case 'call': {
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
            if (fnName === 'selected' || fnName === 'selectedfunction' || fnName === 'f') {
                const selectedFn = runtimeState?.currentFunction || 'cos';
                if (selectedFn === 'algebraic_chaining' || selectedFn === 'dynamic_aggregate') {
                    throw new Error(`Function "${fnName}" cannot recursively invoke "${selectedFn}" in GPU bytecode.`);
                }
                compileAstNode(args[0], builder, runtimeState, options);
                emitCoreFunctionOp(builder, selectedFn, runtimeState, {
                    useConfiguredExpLog: true,
                    lowerConfiguredOps: Boolean(options.lowerConfiguredOps)
                });
                return;
            }
            compileAstNode(args[0], builder, runtimeState, options);
            emitCoreFunctionOp(builder, fnName, runtimeState, {
                useConfiguredExpLog: Boolean(options.useConfiguredExpLog),
                lowerConfiguredOps: Boolean(options.lowerConfiguredOps)
            });
            return;
        }
        default:
            throw new Error(`Unsupported AST node type "${n.type}" in GPU expression.`);
    }
}

export function compileAstToBytecode(astOrSource, runtimeState = null, options = {}) {
    const ast = typeof astOrSource === 'string'
        ? parseExpression(preprocessCustomExpression(astOrSource))
        : astOrSource;
    const builder = new BytecodeBuilder();
    compileAstNode(ast, builder, runtimeState, {
        zFromReg: false,
        useConfiguredExpLog: Boolean(options.useConfiguredExpLog),
        lowerConfiguredOps: Boolean(options.lowerConfiguredOps)
    });
    return builder.build();
}

function compileAlgebraicChainingInto(builder, runtimeState, { lowerConfiguredOps = false } = {}) {
    const zExprRaw = String(runtimeState?.algebraicChainingZExpr ?? 'z').trim();
    if (!zExprRaw) throw new Error('Algebraic chaining requires a non-empty z expression.');
    const useCustomZ = zExprRaw !== 'z';
    if (useCustomZ) {
        const zAst = parseExpression(preprocessCustomExpression(zExprRaw));
        compileAstNode(zAst, builder, runtimeState, { zFromReg: false, useConfiguredExpLog: true, lowerConfiguredOps });
        builder.emit(BC_OP.STORE_Z_REG);
    }

    const terms = Array.isArray(runtimeState?.algebraicChainingTerms) ? runtimeState.algebraicChainingTerms : [];
    const nonZeroTerms = terms.filter(t => {
        const re = Number(t?.coeff?.re ?? 1);
        const im = Number(t?.coeff?.im ?? 0);
        if (!Number.isFinite(re) || !Number.isFinite(im)) {
            throw new Error('Algebraic chaining term coefficient must be finite.');
        }
        return re !== 0 || im !== 0;
    });

    if (nonZeroTerms.length === 0) { builder.emitConst(0, 0); return; }

    let emittedTerms = 0;
    for (const term of nonZeroTerms) {
        const coeffRe = Number(term?.coeff?.re ?? 1);
        const coeffIm = Number(term?.coeff?.im ?? 0);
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
                            emitCoreFunctionOp(builder, chainedKey, runtimeState, { useConfiguredExpLog: true, lowerConfiguredOps });
                        }
                    }
                    emitCoreFunctionOp(builder, funcKey, runtimeState, { useConfiguredExpLog: true, lowerConfiguredOps });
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
                if (factor?.log) emitCoreFunctionOp(builder, 'ln', runtimeState, { useConfiguredExpLog: true, lowerConfiguredOps });
                if (factor?.exp) emitCoreFunctionOp(builder, 'exp', runtimeState, { useConfiguredExpLog: true, lowerConfiguredOps });
                if (!isCoeffOne || emittedFactors > 0) builder.emit(BC_OP.MUL);
                emittedFactors++;
            }
            if (emittedFactors === 0 && isCoeffOne) builder.emitConst(1, 0);
        }

        if (emittedTerms > 0) builder.emit(BC_OP.ADD);
        emittedTerms++;
    }
}

export function compileStateToBytecode(runtimeState, { taylorActive = null, lowerConfiguredOps = false } = {}) {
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
        compileAlgebraicChainingInto(builder, runtimeState, { lowerConfiguredOps });
        return builder.build();
    }
    if (fnKey === 'c') {
        builder.emit(BC_OP.PUSH_C);
        return builder.build();
    }
    builder.emit(BC_OP.PUSH_Z);
    emitCoreFunctionOp(builder, fnKey, runtimeState, { useConfiguredExpLog: true, lowerConfiguredOps });
    return builder.build();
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

// ============================================================================
// SHARED PURE CPU COMPLEX MATH & REFERENCE BYTECODE EVALUATOR
// ============================================================================
function cAdd(a, b) { return { re: a.re + b.re, im: a.im + b.im }; }
function cSub(a, b) { return { re: a.re - b.re, im: a.im - b.im }; }
function cMul(a, b) { return { re: a.re * b.re - a.im * b.im, im: a.re * b.im + a.im * b.re }; }
function cDiv(a, b) {
    const d = b.re * b.re + b.im * b.im;
    if (d === 0) return { re: NaN, im: NaN };
    return { re: (a.re * b.re + a.im * b.im) / d, im: (a.im * b.re - a.re * b.im) / d };
}
function cExp(z) { const e = Math.exp(z.re); return { re: e * Math.cos(z.im), im: e * Math.sin(z.im) }; }
function cLn(z) { return { re: Math.log(Math.hypot(z.re, z.im)), im: Math.atan2(z.im, z.re) }; }
function cLnBranch(z, branchCutAngle = Math.PI) {
    const mag = Math.hypot(z.re, z.im);
    if (mag === 0) return { re: -Infinity, im: 0 };
    let arg = Math.atan2(z.im, z.re);
    const tau = 2 * Math.PI;
    if (arg > branchCutAngle) arg -= tau;
    if (arg <= branchCutAngle - tau) arg += tau;
    return { re: Math.log(mag), im: arg };
}
function cSqrt(z) {
    const r = Math.hypot(z.re, z.im);
    return {
        re: Math.sqrt(Math.max(0, (r + z.re) * 0.5)),
        im: (z.im < 0 ? -1 : 1) * Math.sqrt(Math.max(0, (r - z.re) * 0.5))
    };
}
function cPowInt(z, n) {
    if (n === 0) return { re: 1, im: 0 };
    let base = n < 0 ? cDiv({ re: 1, im: 0 }, z) : z;
    let e = Math.abs(n);
    let acc = { re: 1, im: 0 };
    while (e > 0) {
        if (e & 1) acc = cMul(acc, base);
        e >>= 1;
        if (e > 0) base = cMul(base, base);
    }
    return acc;
}
function cPowComplex(a, b, branchCutAngle = Math.PI) {
    const r = Math.hypot(a.re, a.im);
    if (r === 0) return b.re === 0 && b.im === 0 ? { re: 1, im: 0 } : b.re > 0 ? { re: 0, im: 0 } : { re: NaN, im: NaN };
    return cExp(cMul(b, cLnBranch(a, branchCutAngle)));
}
function cSin(z) { return { re: Math.sin(z.re) * Math.cosh(z.im), im: Math.cos(z.re) * Math.sinh(z.im) }; }
function cCos(z) { return { re: Math.cos(z.re) * Math.cosh(z.im), im: -Math.sin(z.re) * Math.sinh(z.im) }; }
function cTan(z) { return cDiv(cSin(z), cCos(z)); }
function cSec(z) { return cDiv({ re: 1, im: 0 }, cCos(z)); }
function cSinh(z) { return { re: Math.sinh(z.re) * Math.cos(z.im), im: Math.cosh(z.re) * Math.sin(z.im) }; }
function cCosh(z) { return { re: Math.cosh(z.re) * Math.cos(z.im), im: Math.sinh(z.re) * Math.sin(z.im) }; }
function cTanh(z) { return cDiv(cSinh(z), cCosh(z)); }
function cAsin(a) {
    const root = cSqrt({ re: 1 - (a.re * a.re - a.im * a.im), im: -2 * a.re * a.im });
    const lg = cLn({ re: -a.im + root.re, im: a.re + root.im });
    return { re: lg.im, im: -lg.re };
}
function cAtan(a) {
    const upper = cLn({ re: 1 - a.im, im: a.re });
    const lower = cLn({ re: 1 + a.im, im: -a.re });
    return { re: (upper.im - lower.im) * 0.5, im: -(upper.re - lower.re) * 0.5 };
}

const LANCZOS_C = [
    0.99999999999980993, 676.5203681218851, -1259.1392167224028,
    771.32342877765313, -176.61502916214059, 12.507343278686905,
    -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7
];
function cLogGammaRhp(z) {
    const zm = { re: z.re - 1, im: z.im };
    let sr = LANCZOS_C[0], si = 0;
    for (let k = 1; k < LANCZOS_C.length; k++) {
        const dr = zm.re + k, di = zm.im;
        const dd = dr * dr + di * di;
        sr += (LANCZOS_C[k] * dr) / dd;
        si -= (LANCZOS_C[k] * di) / dd;
    }
    const t = { re: z.re + 6.5, im: z.im };
    const prod = cMul({ re: z.re - 0.5, im: z.im }, cLn(t));
    const logSum = cLn({ re: sr, im: si });
    return { re: 0.9189385332046727 + prod.re - t.re + logSum.re, im: prod.im - t.im + logSum.im };
}
function cLogGamma(z) {
    if (z.re < 0.5) {
        const refl = cLogGammaRhp({ re: 1 - z.re, im: -z.im });
        const snLog = cLn(cSin({ re: Math.PI * z.re, im: Math.PI * z.im }));
        return { re: Math.log(Math.PI) - snLog.re - refl.re, im: -snLog.im - refl.im };
    }
    return cLogGammaRhp(z);
}
function cGamma(z) {
    if (z.re < 0.5) {
        const refl = cExp(cLogGammaRhp({ re: 1 - z.re, im: -z.im }));
        const sn = cSin({ re: Math.PI * z.re, im: Math.PI * z.im });
        return cDiv({ re: Math.PI, im: 0 }, cMul(sn, refl));
    }
    return cExp(cLogGammaRhp(z));
}
function cBesselSeries(argZ, nu) {
    let term = { re: 1, im: 0 };
    let sum = { re: 1, im: 0 };
    const step = { re: -(argZ.re * argZ.re - argZ.im * argZ.im) * 0.25, im: -argZ.re * argZ.im * 0.5 };
    for (let k = 0; k < 48; k++) {
        const k1 = k + 1;
        term = cDiv(cMul(term, step), { re: k1 * (k1 + nu.re), im: k1 * nu.im });
        sum = cAdd(sum, term);
        if (Math.hypot(term.re, term.im) <= 1e-14 * Math.max(1, Math.hypot(sum.re, sum.im))) break;
    }
    return sum;
}
function cBessel(z, order) {
    let sign = 1;
    let nu = { re: Number(order.re) || 0, im: Number(order.im) || 0 };
    if (Math.abs(nu.im) < 1e-14 && Math.floor(nu.re) === nu.re && nu.re < 0) {
        if (Math.abs(nu.re) % 2 !== 0) sign = -1;
        nu = { re: -nu.re, im: 0 };
    }
    if (z.re === 0 && z.im === 0) {
        if (nu.re === 0 && nu.im === 0) return { re: sign, im: 0 };
        return nu.re > 0 ? { re: 0, im: 0 } : { re: NaN, im: NaN };
    }
    const nuh = cMul(nu, cLn({ re: z.re * 0.5, im: z.im * 0.5 }));
    const lg = cLogGamma({ re: nu.re + 1, im: nu.im });
    const pref = cExp({ re: nuh.re - lg.re, im: nuh.im - lg.im });
    const res = cMul(pref, cBesselSeries(z, nu));
    return { re: res.re * sign, im: res.im * sign };
}
function cZetaEm(s) {
    const sm1 = { re: s.re - 1, im: s.im };
    if (Math.hypot(sm1.re, sm1.im) === 0) return { re: Infinity, im: Infinity };
    const M = Math.min(256, Math.max(16, Math.ceil(1.25 * Math.abs(s.im) + 16)));
    let sr = 0, si = 0, mr = 0, mi = 0;
    for (let n = 1; n <= M; n++) {
        const ln = Math.log(n);
        const mag = Math.exp(-s.re * ln);
        const ang = -s.im * ln;
        const tr = mag * Math.cos(ang), ti = mag * Math.sin(ang);
        if (n < M) { sr += tr; si += ti; } else { mr = tr; mi = ti; }
    }
    const poleTerm = cDiv({ re: mr * M, im: mi * M }, sm1);
    sr += poleTerm.re + 0.5 * mr;
    si += poleTerm.im + 0.5 * mi;
    const B = [1 / 12, -1 / 720, 1 / 30240, -1 / 1209600, 1 / 47900160, -691 / 1307674368000, 1 / 74724249600, -3617 / 10670622842880000];
    let term = cMul(s, { re: mr / M, im: mi / M });
    const invM2 = 1 / (M * M);
    for (let k = 0; k < B.length; k++) {
        sr += term.re * B[k];
        si += term.im * B[k];
        if (k + 1 < B.length) {
            term = cMul(term, cMul({ re: s.re + 2 * k + 1, im: s.im }, { re: s.re + 2 * k + 2, im: s.im }));
            term = { re: term.re * invM2, im: term.im * invM2 };
        }
    }
    return { re: sr, im: si };
}
function cLogSinPi(z) {
    const ay = Math.abs(z.im);
    const xr = z.re - 2 * Math.floor(z.re * 0.5);
    if (ay > 15) {
        const re = Math.PI * ay - Math.LN2;
        let im = z.im > 0 ? (0.5 * Math.PI - Math.PI * xr) : (-0.5 * Math.PI + Math.PI * xr);
        im -= 2 * Math.PI * Math.floor((im + Math.PI) / (2 * Math.PI));
        return { re, im };
    }
    return cLn(cSin({ re: Math.PI * xr, im: Math.PI * z.im }));
}
function cZeta(z) {
    if (z.re === 0 && z.im === 0) return { re: -0.5, im: 0 };
    if (z.im === 0 && z.re < 0 && Math.floor(z.re) === z.re && Math.abs(z.re) % 2 === 0) return { re: 0, im: 0 };
    if (z.re >= 0.5) return cZetaEm(z);
    const oms = { re: 1 - z.re, im: -z.im };
    const zRef = cZetaEm(oms);
    const lg = cLogGamma(oms);
    const lsin = cLogSinPi({ re: 0.5 * z.re, im: 0.5 * z.im });
    const lpi = Math.log(Math.PI);
    const logPref = {
        re: z.re * Math.LN2 + (z.re - 1) * lpi + lsin.re + lg.re,
        im: z.im * Math.LN2 + z.im * lpi + lsin.im + lg.im
    };
    return cMul(cExp(logPref), zRef);
}

export const CPU_COMPLEX_OPS = Object.freeze({
    add: cAdd, sub: cSub, mul: cMul, div: cDiv, exp: cExp, ln: cLn, lnBranch: cLnBranch,
    sqrt: cSqrt, powInt: cPowInt, powComplex: cPowComplex,
    sin: cSin, cos: cCos, tan: cTan, sec: cSec, sinh: cSinh, cosh: cCosh, tanh: cTanh,
    asin: cAsin, atan: cAtan, gamma: cGamma, loggamma: cLogGamma, bessel: cBessel,
    zetaEm: cZetaEm, zeta: cZeta
});

const UNARY_CPU_EVAL = Object.freeze({
    [BC_OP.SIN]: cSin,
    [BC_OP.COS]: cCos,
    [BC_OP.TAN]: cTan,
    [BC_OP.SEC]: cSec,
    [BC_OP.SINH]: cSinh,
    [BC_OP.COSH]: cCosh,
    [BC_OP.TANH]: cTanh,
    [BC_OP.EXP]: cExp,
    [BC_OP.LN]: cLn,
    [BC_OP.ASIN]: cAsin,
    [BC_OP.ATAN]: cAtan,
    [BC_OP.SQRT]: cSqrt,
    [BC_OP.CONJ]: a => ({ re: a.re, im: -a.im }),
    [BC_OP.ZETA]: a => (a.re > 1 ? cZetaEm(a) : { re: NaN, im: NaN }),
    [BC_OP.ZETA_AC]: cZeta,
    [BC_OP.GAMMA]: cGamma,
    [BC_OP.LOGGAMMA]: cLogGamma,
    [BC_OP.NEG]: a => ({ re: -a.re, im: -a.im }),
    [BC_OP.SQ]: a => cMul(a, a),
    [BC_OP.RCP]: a => cDiv({ re: 1, im: 0 }, a),
    [BC_OP.ABS]: a => ({ re: Math.hypot(a.re, a.im), im: 0 }),
    [BC_OP.RE]: a => ({ re: a.re, im: 0 }),
    [BC_OP.IM]: a => ({ re: a.im, im: 0 }),
    [BC_OP.ARG]: a => ({ re: Math.atan2(a.im, a.re), im: 0 })
});

const BINARY_CPU_EVAL = Object.freeze({
    [BC_OP.ADD]: cAdd,
    [BC_OP.SUB]: cSub,
    [BC_OP.MUL]: cMul,
    [BC_OP.DIV]: cDiv
});

function evalHornerCPU(x, coeffs, degree) {
    let acc = { re: Number(coeffs[degree]?.re) || 0, im: Number(coeffs[degree]?.im) || 0 };
    for (let k = degree - 1; k >= 0; k--) {
        acc = cAdd(cMul(acc, x), { re: Number(coeffs[k]?.re) || 0, im: Number(coeffs[k]?.im) || 0 });
    }
    return acc;
}

export function evalBytecodeCPU(program, z, c = z, runtimeState = null, taylorCoeffs = null) {
    const stack = new Array(BC_LIMITS.MAX_STACK);
    let sp = 0;
    let zReg = z;
    const branchAngle = Number.isFinite(Number(runtimeState?.branchCutAngle)) ? Number(runtimeState.branchCutAngle) : Math.PI;
    const expBase = runtimeState?.expBase ?? { re: Math.E, im: 0 };
    const logBase = runtimeState?.logBase ?? { re: Math.E, im: 0 };

    for (let pc = 0; pc < program.opCount; pc++) {
        const op = program.ops[pc];
        const unaryFn = UNARY_CPU_EVAL[op];
        if (unaryFn) { stack[sp - 1] = unaryFn(stack[sp - 1]); continue; }
        const binaryFn = BINARY_CPU_EVAL[op];
        if (binaryFn) { const b = stack[--sp]; stack[sp - 1] = binaryFn(stack[sp - 1], b); continue; }

        const arg = program.args[pc];
        switch (op) {
            case BC_OP.NOP: break;
            case BC_OP.PUSH_Z: stack[sp++] = z; break;
            case BC_OP.PUSH_C: stack[sp++] = c; break;
            case BC_OP.PUSH_CONST: stack[sp++] = { re: program.constRe[arg], im: program.constIm[arg] }; break;
            case BC_OP.STORE_Z_REG: zReg = stack[--sp]; break;
            case BC_OP.PUSH_Z_REG: stack[sp++] = zReg; break;
            case BC_OP.DUP: stack[sp] = stack[sp - 1]; sp++; break;
            case BC_OP.SWAP: { const tmp = stack[sp - 1]; stack[sp - 1] = stack[sp - 2]; stack[sp - 2] = tmp; break; }
            case BC_OP.POW_INT: stack[sp - 1] = cPowInt(stack[sp - 1], arg); break;
            case BC_OP.POW_COMPLEX: { const b = stack[--sp]; stack[sp - 1] = cPowComplex(stack[sp - 1], b, branchAngle); break; }
            case BC_OP.POW_REAL_PARAM: {
                const p = Number(runtimeState?.fractionalPowerN ?? 1);
                stack[sp - 1] = Number.isInteger(p) && p >= -BC_LIMITS.MAX_INT_POW && p <= BC_LIMITS.MAX_INT_POW
                    ? cPowInt(stack[sp - 1], p)
                    : cPowComplex(stack[sp - 1], { re: p, im: 0 }, branchAngle);
                break;
            }
            case BC_OP.EXP_BASE: stack[sp - 1] = cExp(cMul(stack[sp - 1], cLn(expBase))); break;
            case BC_OP.LN_CONFIG: stack[sp - 1] = cDiv(cLnBranch(stack[sp - 1], branchAngle), cLn(logBase)); break;
            case BC_OP.LN_BRANCH: stack[sp - 1] = cLnBranch(stack[sp - 1], branchAngle); break;
            case BC_OP.MUL_POW: {
                const expVal = stack[--sp];
                const lnVal = stack[sp - 1];
                if (!Number.isFinite(lnVal.re) && lnVal.re < 0 && lnVal.im === 0) {
                    stack[sp - 1] = expVal.re > 0 ? { re: -Infinity, im: 0 }
                        : (expVal.re === 0 && expVal.im === 0 ? { re: 0, im: 0 } : { re: Infinity, im: 0 });
                } else {
                    stack[sp - 1] = cMul(lnVal, expVal);
                }
                break;
            }
            case BC_OP.MOBIUS: {
                const a = stack[sp - 1];
                const mA = runtimeState?.mobiusA ?? { re: 1, im: 0 };
                const mB = runtimeState?.mobiusB ?? { re: 0, im: 0 };
                const mC = runtimeState?.mobiusC ?? { re: 0, im: 0 };
                const mD = runtimeState?.mobiusD ?? { re: 1, im: 0 };
                stack[sp - 1] = cDiv(cAdd(cMul(mA, a), mB), cAdd(cMul(mC, a), mD));
                break;
            }
            case BC_OP.POLYNOMIAL: {
                const deg = Math.max(0, Math.min(BC_LIMITS.MAX_POLY_DEGREE, Math.floor(Number(runtimeState?.polynomialN ?? 0))));
                stack[sp - 1] = evalHornerCPU(stack[sp - 1], runtimeState?.polynomialCoeffs || [], deg);
                break;
            }
            case BC_OP.TAYLOR: {
                const coeffs = taylorCoeffs || [];
                const order = Math.min(coeffs.length - 1, BC_LIMITS.MAX_TAYLOR_ORDER);
                stack[sp - 1] = order < 0
                    ? { re: NaN, im: NaN }
                    : evalHornerCPU(cSub(stack[sp - 1], runtimeState?.taylorSeriesCenter ?? { re: 0, im: 0 }), coeffs, order);
                break;
            }
            case BC_OP.BESSEL: stack[sp - 1] = cBessel(stack[sp - 1], runtimeState?.besselOrder ?? { re: 0, im: 0 }); break;
            case BC_OP.BESSEL_2: { const argZ = stack[--sp]; stack[sp - 1] = cBessel(argZ, stack[sp - 1]); break; }
            case BC_OP.BESSEL_SERIES: { const nu = stack[--sp]; stack[sp - 1] = cBesselSeries(stack[sp - 1], nu); break; }
            default:
                throw new Error(`Unknown GPU bytecode opcode ${op} in CPU evaluator.`);
        }
    }
    return stack[0];
}
