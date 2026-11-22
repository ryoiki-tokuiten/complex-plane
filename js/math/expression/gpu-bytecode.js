import { parseExpression, FUNCTION_ARITY } from './parser.js';

// ============================================================================
// UNIFIED GPU STACK BYTECODE VM COMPILER
// Shared across Domain Coloring (96-bit Quad-Single WebGL2) and
// Riemann Surface (3D WebGL). Eliminates per-expression / per-parameter
// shader recompilation by compiling arbitrary ASTs and app states into a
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

export const BC_OP = Object.freeze({
    NOP: 0,
    PUSH_Z: 1,
    PUSH_C: 2,
    PUSH_CONST: 3,
    STORE_Z_REG: 4,
    PUSH_Z_REG: 5,
    ADD: 6,
    SUB: 7,
    MUL: 8,
    DIV: 9,
    NEG: 10,
    SQ: 11,
    RCP: 12,
    POW_INT: 13,
    POW_COMPLEX: 14,
    POW_REAL_PARAM: 15,
    SIN: 16,
    COS: 17,
    TAN: 18,
    SEC: 19,
    SINH: 20,
    COSH: 21,
    TANH: 22,
    EXP: 23,
    EXP_BASE: 24,
    SQRT: 25,
    CONJ: 26,
    ABS: 27,
    RE: 28,
    IM: 29,
    ARG: 30,
    LN: 31,
    LN_CONFIG: 32,
    ASIN: 33,
    ATAN: 34,
    MOBIUS: 35,
    POLYNOMIAL: 36,
    TAYLOR: 37,
    GAMMA: 38,
    LOGGAMMA: 39,
    BESSEL: 40,
    BESSEL_2: 41,
    ZETA: 42,
    ZETA_AC: 43,
    DUP: 44,
    SWAP: 45,
    LN_BRANCH: 46,
    MUL_POW: 47,
    BESSEL_SERIES: 48
});

const HEAVY_OPS = new Set([
    BC_OP.GAMMA,
    BC_OP.LOGGAMMA,
    BC_OP.BESSEL,
    BC_OP.BESSEL_2,
    BC_OP.BESSEL_SERIES,
    BC_OP.ZETA,
    BC_OP.ZETA_AC
]);

const OP_STACK_DELTA = Object.freeze({
    [BC_OP.NOP]: 0,
    [BC_OP.PUSH_Z]: 1,
    [BC_OP.PUSH_C]: 1,
    [BC_OP.PUSH_CONST]: 1,
    [BC_OP.STORE_Z_REG]: -1,
    [BC_OP.PUSH_Z_REG]: 1,
    [BC_OP.ADD]: -1,
    [BC_OP.SUB]: -1,
    [BC_OP.MUL]: -1,
    [BC_OP.DIV]: -1,
    [BC_OP.NEG]: 0,
    [BC_OP.SQ]: 0,
    [BC_OP.RCP]: 0,
    [BC_OP.POW_INT]: 0,
    [BC_OP.POW_COMPLEX]: -1,
    [BC_OP.POW_REAL_PARAM]: 0,
    [BC_OP.SIN]: 0,
    [BC_OP.COS]: 0,
    [BC_OP.TAN]: 0,
    [BC_OP.SEC]: 0,
    [BC_OP.SINH]: 0,
    [BC_OP.COSH]: 0,
    [BC_OP.TANH]: 0,
    [BC_OP.EXP]: 0,
    [BC_OP.EXP_BASE]: 0,
    [BC_OP.SQRT]: 0,
    [BC_OP.CONJ]: 0,
    [BC_OP.ABS]: 0,
    [BC_OP.RE]: 0,
    [BC_OP.IM]: 0,
    [BC_OP.ARG]: 0,
    [BC_OP.LN]: 0,
    [BC_OP.LN_CONFIG]: 0,
    [BC_OP.ASIN]: 0,
    [BC_OP.ATAN]: 0,
    [BC_OP.MOBIUS]: 0,
    [BC_OP.POLYNOMIAL]: 0,
    [BC_OP.TAYLOR]: 0,
    [BC_OP.GAMMA]: 0,
    [BC_OP.LOGGAMMA]: 0,
    [BC_OP.BESSEL]: 0,
    [BC_OP.BESSEL_2]: -1,
    [BC_OP.ZETA]: 0,
    [BC_OP.ZETA_AC]: 0,
    [BC_OP.DUP]: 1,
    [BC_OP.SWAP]: 0,
    [BC_OP.LN_BRANCH]: 0,
    [BC_OP.MUL_POW]: -1,
    [BC_OP.BESSEL_SERIES]: -1
});

const OP_STACK_POP = Object.freeze({
    [BC_OP.NOP]: 0,
    [BC_OP.PUSH_Z]: 0,
    [BC_OP.PUSH_C]: 0,
    [BC_OP.PUSH_CONST]: 0,
    [BC_OP.STORE_Z_REG]: 1,
    [BC_OP.PUSH_Z_REG]: 0,
    [BC_OP.ADD]: 2,
    [BC_OP.SUB]: 2,
    [BC_OP.MUL]: 2,
    [BC_OP.DIV]: 2,
    [BC_OP.NEG]: 1,
    [BC_OP.SQ]: 1,
    [BC_OP.RCP]: 1,
    [BC_OP.POW_INT]: 1,
    [BC_OP.POW_COMPLEX]: 2,
    [BC_OP.POW_REAL_PARAM]: 1,
    [BC_OP.SIN]: 1,
    [BC_OP.COS]: 1,
    [BC_OP.TAN]: 1,
    [BC_OP.SEC]: 1,
    [BC_OP.SINH]: 1,
    [BC_OP.COSH]: 1,
    [BC_OP.TANH]: 1,
    [BC_OP.EXP]: 1,
    [BC_OP.EXP_BASE]: 1,
    [BC_OP.SQRT]: 1,
    [BC_OP.CONJ]: 1,
    [BC_OP.ABS]: 1,
    [BC_OP.RE]: 1,
    [BC_OP.IM]: 1,
    [BC_OP.ARG]: 1,
    [BC_OP.LN]: 1,
    [BC_OP.LN_CONFIG]: 1,
    [BC_OP.ASIN]: 1,
    [BC_OP.ATAN]: 1,
    [BC_OP.MOBIUS]: 1,
    [BC_OP.POLYNOMIAL]: 1,
    [BC_OP.TAYLOR]: 1,
    [BC_OP.GAMMA]: 1,
    [BC_OP.LOGGAMMA]: 1,
    [BC_OP.BESSEL]: 1,
    [BC_OP.BESSEL_2]: 2,
    [BC_OP.ZETA]: 1,
    [BC_OP.ZETA_AC]: 1,
    [BC_OP.DUP]: 1,
    [BC_OP.SWAP]: 2,
    [BC_OP.LN_BRANCH]: 1,
    [BC_OP.MUL_POW]: 2,
    [BC_OP.BESSEL_SERIES]: 2
});

function preprocessCustomExpression(raw) {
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

function unwrapGroup(node) {
    let cur = node;
    while (cur && (cur.type === 'ParenthesisNode' || cur.type === 'group')) {
        cur = cur.content || cur.expression;
    }
    return cur;
}

function getCallName(node) {
    if (!node) return null;
    if (node.type === 'FunctionNode') return String(node.fn?.name || '').toLowerCase();
    if (node.type === 'call') return String(node.name || '').toLowerCase();
    return null;
}

function extractRealLiteral(node) {
    const n = unwrapGroup(node);
    if (!n) return null;
    if (n.type === 'ConstantNode') {
        const v = Number(n.value);
        return Number.isFinite(v) ? v : null;
    }
    if (n.type === 'literal') {
        const re = typeof n.value === 'object' ? Number(n.value.re) : Number(n.value);
        const im = typeof n.value === 'object' ? Number(n.value.im) || 0 : 0;
        return im === 0 && Number.isFinite(re) ? re : null;
    }
    if ((n.type === 'unary' || (n.type === 'OperatorNode' && n.isUnary?.())) && n.op === '-') {
        const inner = extractRealLiteral(n.type === 'OperatorNode' ? n.args[0] : n.argument);
        return inner !== null ? -inner : null;
    }
    return null;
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
        const need = OP_STACK_POP[op];
        if (need === undefined) {
            throw new Error(`Invalid GPU bytecode opcode: ${op}.`);
        }
        if (this.stackDepth < need) {
            throw new Error(`GPU bytecode stack underflow emitting opcode ${op}.`);
        }
        this.ops[this.opCount] = op;
        this.args[this.opCount] = arg | 0;
        this.opCount++;
        this.stackDepth += OP_STACK_DELTA[op];
        if (this.stackDepth > this.maxStackDepth) {
            this.maxStackDepth = this.stackDepth;
        }
        if (this.stackDepth > BC_LIMITS.MAX_STACK) {
            throw new Error(`GPU bytecode expression exceeds maximum evaluation stack depth (${BC_LIMITS.MAX_STACK}).`);
        }
        if (HEAVY_OPS.has(op)) this.isHeavy = true;
        if (op === BC_OP.PUSH_C) this.usesC = true;
        if (op === BC_OP.STORE_Z_REG || op === BC_OP.PUSH_Z_REG) this.usesZReg = true;
        if (
            op === BC_OP.LN ||
            op === BC_OP.LN_CONFIG ||
            op === BC_OP.LN_BRANCH ||
            op === BC_OP.POW_COMPLEX ||
            op === BC_OP.POW_REAL_PARAM ||
            op === BC_OP.SQRT ||
            op === BC_OP.ASIN ||
            op === BC_OP.ATAN ||
            op === BC_OP.LOGGAMMA ||
            op === BC_OP.BESSEL ||
            op === BC_OP.BESSEL_2 ||
            op === BC_OP.BESSEL_SERIES
        ) {
            this.usesBranches = true;
        }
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
        if (this.opCount === 0) {
            throw new Error('GPU bytecode program cannot be empty.');
        }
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

function isComplexBaseE(base) {
    if (!base) return true;
    const re = Number(base.re);
    const im = Number(base.im);
    return Math.abs(re - Math.E) < 1e-12 && Math.abs(im) < 1e-14;
}

function hasCustomBranchCut(runtimeState) {
    const branchAngle = Number(runtimeState?.branchCutAngle);
    return Number.isFinite(branchAngle) && Math.abs(branchAngle - Math.PI) > 1e-7;
}

function emitIntegerPowerOps(builder, p) {
    if (p === 1) return;
    if (p === 2) {
        builder.emit(BC_OP.SQ);
        return;
    }
    if (p === -1) {
        builder.emit(BC_OP.RCP);
        return;
    }
    if (p === -2) {
        builder.emit(BC_OP.SQ);
        builder.emit(BC_OP.RCP);
        return;
    }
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

export function emitCoreFunctionOp(
    builder,
    fnKey,
    runtimeState = null,
    { useConfiguredExpLog = true, lowerConfiguredOps = false } = {}
) {
    switch (fnKey) {
        case 'identity':
        case 'none':
            return;
        case 'sin':
            builder.emit(BC_OP.SIN);
            return;
        case 'cos':
            builder.emit(BC_OP.COS);
            return;
        case 'tan':
            builder.emit(BC_OP.TAN);
            return;
        case 'sec':
            builder.emit(BC_OP.SEC);
            return;
        case 'sinh':
            builder.emit(BC_OP.SINH);
            return;
        case 'cosh':
            builder.emit(BC_OP.COSH);
            return;
        case 'tanh':
            builder.emit(BC_OP.TANH);
            return;
        case 'exp': {
            if (!useConfiguredExpLog) {
                builder.emit(BC_OP.EXP);
                return;
            }
            if (!lowerConfiguredOps) {
                builder.emit(BC_OP.EXP_BASE);
                return;
            }
            const expBase = runtimeState?.expBase;
            if (isComplexBaseE(expBase)) {
                builder.emit(BC_OP.EXP);
                return;
            }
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
            return;
        }
        case 'ln':
        case 'log': {
            if (!useConfiguredExpLog) {
                builder.emit(BC_OP.LN);
                return;
            }
            if (!lowerConfiguredOps) {
                builder.emit(BC_OP.LN_CONFIG);
                return;
            }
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
            return;
        }
        case 'sqrt':
            builder.emit(BC_OP.SQRT);
            return;
        case 'conj':
            builder.emit(BC_OP.CONJ);
            return;
        case 'abs':
            builder.emit(BC_OP.ABS);
            return;
        case 're':
            builder.emit(BC_OP.RE);
            return;
        case 'im':
            builder.emit(BC_OP.IM);
            return;
        case 'arg':
            builder.emit(BC_OP.ARG);
            return;
        case 'asin':
            builder.emit(BC_OP.ASIN);
            return;
        case 'atan':
            builder.emit(BC_OP.ATAN);
            return;
        case 'mobius': {
            if (!lowerConfiguredOps) {
                builder.emit(BC_OP.MOBIUS);
                return;
            }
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
            if (bRe !== 0 || bIm !== 0) {
                builder.emitConst(bRe, bIm);
                builder.emit(BC_OP.ADD);
            }
            builder.emit(BC_OP.SWAP);
            builder.emitConst(cRe, cIm);
            builder.emit(BC_OP.MUL);
            if (dRe !== 0 || dIm !== 0) {
                builder.emitConst(dRe, dIm);
                builder.emit(BC_OP.ADD);
            }
            builder.emit(BC_OP.DIV);
            return;
        }
        case 'polynomial':
            builder.emit(BC_OP.POLYNOMIAL);
            return;
        case 'power': {
            if (!lowerConfiguredOps) {
                builder.emit(BC_OP.POW_REAL_PARAM);
                return;
            }
            const p = Number(runtimeState?.fractionalPowerN ?? 1);
            if (!Number.isFinite(p)) {
                throw new Error(`GPU power exponent must be finite (got ${runtimeState?.fractionalPowerN}).`);
            }
            if (Number.isInteger(p) && p >= -BC_LIMITS.MAX_INT_POW && p <= BC_LIMITS.MAX_INT_POW) {
                emitIntegerPowerOps(builder, p);
                return;
            }
            const customBranch = hasCustomBranchCut(runtimeState);
            if (Math.abs(p - 0.5) < 1e-12 && !customBranch) {
                builder.emit(BC_OP.SQRT);
                return;
            }
            builder.emit(customBranch ? BC_OP.LN_BRANCH : BC_OP.LN);
            builder.emitConst(p, 0);
            builder.emit(BC_OP.MUL_POW);
            builder.emit(BC_OP.EXP);
            return;
        }
        case 'gamma':
            builder.emit(BC_OP.GAMMA);
            return;
        case 'loggamma':
            builder.emit(BC_OP.LOGGAMMA);
            return;
        case 'bessel':
            if (lowerConfiguredOps) {
                emitBesselConstOrder(builder, runtimeState?.besselOrder ?? { re: 0, im: 0 });
                return;
            }
            builder.emit(BC_OP.BESSEL);
            return;
        case 'zeta':
            builder.emit(runtimeState?.zetaContinuationEnabled ? BC_OP.ZETA_AC : BC_OP.ZETA);
            return;
        case 'zeta_ac':
            builder.emit(BC_OP.ZETA_AC);
            return;
        default:
            throw new Error(`Unsupported GPU complex function "${fnKey}".`);
    }
}

function estimateStackNeed(node) {
    const n = unwrapGroup(node);
    if (!n || typeof n !== 'object') return 1;
    switch (n.type) {
        case 'ConstantNode':
        case 'literal':
        case 'SymbolNode':
        case 'variable':
            return 1;
        case 'unary':
            return estimateStackNeed(n.argument);
        case 'OperatorNode':
        case 'binary': {
            if (n.type === 'OperatorNode' && n.isUnary?.()) {
                return estimateStackNeed(n.args[0]);
            }
            const l = estimateStackNeed(n.type === 'OperatorNode' ? n.args[0] : n.left);
            const r = estimateStackNeed(n.type === 'OperatorNode' ? n.args[1] : n.right);
            return l === r ? l + 1 : Math.max(l, r);
        }
        case 'FunctionNode':
        case 'call': {
            const args = Array.isArray(n.args) ? n.args : [];
            if (args.length === 0) return 1;
            if (args.length === 1) return estimateStackNeed(args[0]);
            const l = estimateStackNeed(args[0]);
            const r = estimateStackNeed(args[1]);
            return l === r ? l + 1 : Math.max(l, r);
        }
        default:
            return 1;
    }
}

function compileAstNode(node, builder, runtimeState, options) {
    const n = unwrapGroup(node);
    if (!n || typeof n !== 'object') {
        throw new Error('Invalid AST node passed to GPU bytecode compiler.');
    }

    switch (n.type) {
        case 'ConstantNode': {
            builder.emitConst(Number(n.value), 0);
            return;
        }
        case 'literal': {
            const re = typeof n.value === 'object' ? Number(n.value.re) : Number(n.value);
            const im = typeof n.value === 'object' ? Number(n.value.im) || 0 : 0;
            builder.emitConst(re, im);
            return;
        }
        case 'SymbolNode':
        case 'variable': {
            const name = String(n.name || '');
            if (name === 'z') {
                builder.emit(options.zFromReg ? BC_OP.PUSH_Z_REG : BC_OP.PUSH_Z);
                return;
            }
            if (name === 'c') {
                builder.emit(BC_OP.PUSH_C);
                return;
            }
            if (name === 'i') {
                builder.emitConst(0, 1);
                return;
            }
            if (name === 'pi' || name === 'PI') {
                builder.emitConst(Math.PI, 0);
                return;
            }
            if (name === 'e' || name === 'E') {
                builder.emitConst(Math.E, 0);
                return;
            }
            throw new Error(`Unsupported symbol "${name}" in GPU expression.`);
        }
        case 'unary': {
            compileAstNode(n.argument, builder, runtimeState, options);
            if (n.op === '+') return;
            if (n.op === '-') {
                builder.emit(BC_OP.NEG);
                return;
            }
            throw new Error(`Unsupported unary operator "${n.op}" in GPU expression.`);
        }
        case 'OperatorNode':
        case 'binary': {
            if (n.type === 'OperatorNode' && n.isUnary?.()) {
                compileAstNode(n.args[0], builder, runtimeState, options);
                if (n.op === '+') return;
                if (n.op === '-') {
                    builder.emit(BC_OP.NEG);
                    return;
                }
                throw new Error(`Unsupported unary operator "${n.op}" in GPU expression.`);
            }
            const left = unwrapGroup(n.type === 'OperatorNode' ? n.args[0] : n.left);
            const right = unwrapGroup(n.type === 'OperatorNode' ? n.args[1] : n.right);
            if (n.op === '+') {
                if (estimateStackNeed(right) > estimateStackNeed(left)) {
                    compileAstNode(right, builder, runtimeState, options);
                    compileAstNode(left, builder, runtimeState, options);
                } else {
                    compileAstNode(left, builder, runtimeState, options);
                    compileAstNode(right, builder, runtimeState, options);
                }
                builder.emit(BC_OP.ADD);
                return;
            }
            if (n.op === '-') {
                compileAstNode(left, builder, runtimeState, options);
                compileAstNode(right, builder, runtimeState, options);
                builder.emit(BC_OP.SUB);
                return;
            }
            if (n.op === '*') {
                if (estimateStackNeed(right) > estimateStackNeed(left)) {
                    compileAstNode(right, builder, runtimeState, options);
                    compileAstNode(left, builder, runtimeState, options);
                } else {
                    compileAstNode(left, builder, runtimeState, options);
                    compileAstNode(right, builder, runtimeState, options);
                }
                builder.emit(BC_OP.MUL);
                return;
            }
            if (n.op === '/') {
                compileAstNode(left, builder, runtimeState, options);
                compileAstNode(right, builder, runtimeState, options);
                builder.emit(BC_OP.DIV);
                return;
            }
            if (n.op === '^') {
                const isBaseE = (left.type === 'SymbolNode' || left.type === 'variable') && String(left.name) === 'e';
                if (isBaseE) {
                    compileAstNode(right, builder, runtimeState, options);
                    builder.emit(BC_OP.EXP);
                    return;
                }
                const expLit = extractRealLiteral(right);
                compileAstNode(left, builder, runtimeState, options);
                if (expLit !== null && Number.isInteger(expLit) && expLit >= -BC_LIMITS.MAX_INT_POW && expLit <= BC_LIMITS.MAX_INT_POW) {
                    if (expLit === 1) return;
                    if (expLit === 2) {
                        builder.emit(BC_OP.SQ);
                        return;
                    }
                    if (expLit === -1) {
                        builder.emit(BC_OP.RCP);
                        return;
                    }
                    if (expLit === -2) {
                        builder.emit(BC_OP.SQ);
                        builder.emit(BC_OP.RCP);
                        return;
                    }
                    builder.emit(BC_OP.POW_INT, expLit);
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
        case 'FunctionNode':
        case 'call': {
            const fnName = getCallName(n);
            const args = Array.isArray(n.args) ? n.args : [];
            const range = FUNCTION_ARITY[fnName];
            if (!range) {
                throw new Error(`Unknown GPU function "${fnName}".`);
            }
            if (args.length < range[0] || args.length > range[1]) {
                throw new Error(`Function "${fnName}" expects ${range[0]}..${range[1]} argument(s), received ${args.length}.`);
            }
            if (fnName === 'pow') {
                compileAstNode(
                    { type: 'binary', op: '^', left: args[0], right: args[1] },
                    builder,
                    runtimeState,
                    options
                );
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
                // bessel(order, z)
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
            const useConfigured = Boolean(options.useConfiguredExpLog);
            emitCoreFunctionOp(builder, fnName, runtimeState, {
                useConfiguredExpLog: useConfigured,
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
    if (!zExprRaw) {
        throw new Error('Algebraic chaining requires a non-empty z expression.');
    }
    const useCustomZ = zExprRaw !== 'z';
    if (useCustomZ) {
        const zAst = parseExpression(preprocessCustomExpression(zExprRaw));
        compileAstNode(zAst, builder, runtimeState, {
            zFromReg: false,
            useConfiguredExpLog: true,
            lowerConfiguredOps
        });
        builder.emit(BC_OP.STORE_Z_REG);
    }

    const terms = Array.isArray(runtimeState?.algebraicChainingTerms)
        ? runtimeState.algebraicChainingTerms
        : [];
    const nonZeroTerms = terms.filter(t => {
        const re = Number(t?.coeff?.re ?? 1);
        const im = Number(t?.coeff?.im ?? 0);
        if (!Number.isFinite(re) || !Number.isFinite(im)) {
            throw new Error('Algebraic chaining term coefficient must be finite.');
        }
        return re !== 0 || im !== 0;
    });

    if (nonZeroTerms.length === 0) {
        builder.emitConst(0, 0);
        return;
    }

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
            if (!isCoeffOne) {
                builder.emitConst(coeffRe, coeffIm);
            }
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
                            emitCoreFunctionOp(builder, chainedKey, runtimeState, {
                                useConfiguredExpLog: true,
                                lowerConfiguredOps
                            });
                        }
                    }
                    emitCoreFunctionOp(builder, funcKey, runtimeState, {
                        useConfiguredExpLog: true,
                        lowerConfiguredOps
                    });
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
                if (factor?.reciprocal) {
                    builder.emit(BC_OP.RCP);
                }
                if (factor?.log) {
                    emitCoreFunctionOp(builder, 'ln', runtimeState, {
                        useConfiguredExpLog: true,
                        lowerConfiguredOps
                    });
                }
                if (factor?.exp) {
                    emitCoreFunctionOp(builder, 'exp', runtimeState, {
                        useConfiguredExpLog: true,
                        lowerConfiguredOps
                    });
                }

                if (!isCoeffOne || emittedFactors > 0) {
                    builder.emit(BC_OP.MUL);
                }
                emittedFactors++;
            }
            if (emittedFactors === 0) {
                if (isCoeffOne) builder.emitConst(1, 0);
            }
        }

        if (emittedTerms > 0) {
            builder.emit(BC_OP.ADD);
        }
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
// PURE CPU REFERENCE EVALUATOR (for exact unit-test equivalence checks)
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
function cSin(z) { return { re: Math.sin(z.re) * Math.cosh(z.im), im: Math.cos(z.re) * Math.sinh(z.im) }; }
function cCos(z) { return { re: Math.cos(z.re) * Math.cosh(z.im), im: -Math.sin(z.re) * Math.sinh(z.im) }; }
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
    const halfLog = cLn({ re: z.re * 0.5, im: z.im * 0.5 });
    const lg = cLogGamma({ re: nu.re + 1, im: nu.im });
    const nuh = cMul(nu, halfLog);
    let term = cExp({ re: nuh.re - lg.re, im: nuh.im - lg.im });
    let sum = { ...term };
    const step = { re: -(z.re * z.re - z.im * z.im) * 0.25, im: -z.re * z.im * 0.5 };
    for (let k = 0; k < 48; k++) {
        const k1 = k + 1;
        term = cDiv(cMul(term, step), { re: k1 * (k1 + nu.re), im: k1 * nu.im });
        sum = cAdd(sum, term);
        if (Math.hypot(term.re, term.im) <= 1e-14 * Math.max(1, Math.hypot(sum.re, sum.im))) break;
    }
    return { re: sum.re * sign, im: sum.im * sign };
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
            const f1 = { re: s.re + 2 * k + 1, im: s.im };
            const f2 = { re: s.re + 2 * k + 2, im: s.im };
            term = cMul(term, cMul(f1, f2));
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

export function evalBytecodeCPU(program, z, c = z, runtimeState = null, taylorCoeffs = null) {
    const stack = new Array(BC_LIMITS.MAX_STACK);
    let sp = 0;
    let zReg = z;
    const branchAngle = Number.isFinite(Number(runtimeState?.branchCutAngle)) ? Number(runtimeState.branchCutAngle) : Math.PI;
    const expBase = runtimeState?.expBase ?? { re: Math.E, im: 0 };
    const logBase = runtimeState?.logBase ?? { re: Math.E, im: 0 };

    for (let pc = 0; pc < program.opCount; pc++) {
        const op = program.ops[pc];
        const arg = program.args[pc];
        switch (op) {
            case BC_OP.NOP: break;
            case BC_OP.PUSH_Z: stack[sp++] = z; break;
            case BC_OP.PUSH_C: stack[sp++] = c; break;
            case BC_OP.PUSH_CONST: stack[sp++] = { re: program.constRe[arg], im: program.constIm[arg] }; break;
            case BC_OP.STORE_Z_REG: zReg = stack[--sp]; break;
            case BC_OP.PUSH_Z_REG: stack[sp++] = zReg; break;
            case BC_OP.ADD: { const b = stack[--sp]; stack[sp - 1] = cAdd(stack[sp - 1], b); break; }
            case BC_OP.SUB: { const b = stack[--sp]; stack[sp - 1] = cSub(stack[sp - 1], b); break; }
            case BC_OP.MUL: { const b = stack[--sp]; stack[sp - 1] = cMul(stack[sp - 1], b); break; }
            case BC_OP.DIV: { const b = stack[--sp]; stack[sp - 1] = cDiv(stack[sp - 1], b); break; }
            case BC_OP.NEG: { const a = stack[sp - 1]; stack[sp - 1] = { re: -a.re, im: -a.im }; break; }
            case BC_OP.SQ: { const a = stack[sp - 1]; stack[sp - 1] = cMul(a, a); break; }
            case BC_OP.RCP: { stack[sp - 1] = cDiv({ re: 1, im: 0 }, stack[sp - 1]); break; }
            case BC_OP.POW_INT: { stack[sp - 1] = cPowInt(stack[sp - 1], arg); break; }
            case BC_OP.POW_COMPLEX: { const b = stack[--sp]; stack[sp - 1] = cPowComplex(stack[sp - 1], b, branchAngle); break; }
            case BC_OP.POW_REAL_PARAM: {
                const p = Number(runtimeState?.fractionalPowerN ?? 1);
                if (Number.isInteger(p) && p >= -BC_LIMITS.MAX_INT_POW && p <= BC_LIMITS.MAX_INT_POW) {
                    stack[sp - 1] = cPowInt(stack[sp - 1], p);
                } else {
                    stack[sp - 1] = cPowComplex(stack[sp - 1], { re: p, im: 0 }, branchAngle);
                }
                break;
            }
            case BC_OP.SIN: stack[sp - 1] = cSin(stack[sp - 1]); break;
            case BC_OP.COS: stack[sp - 1] = cCos(stack[sp - 1]); break;
            case BC_OP.TAN: stack[sp - 1] = cDiv(cSin(stack[sp - 1]), cCos(stack[sp - 1])); break;
            case BC_OP.SEC: stack[sp - 1] = cDiv({ re: 1, im: 0 }, cCos(stack[sp - 1])); break;
            case BC_OP.SINH: {
                const a = stack[sp - 1];
                stack[sp - 1] = { re: Math.sinh(a.re) * Math.cos(a.im), im: Math.cosh(a.re) * Math.sin(a.im) };
                break;
            }
            case BC_OP.COSH: {
                const a = stack[sp - 1];
                stack[sp - 1] = { re: Math.cosh(a.re) * Math.cos(a.im), im: Math.sinh(a.re) * Math.sin(a.im) };
                break;
            }
            case BC_OP.TANH: {
                const a = stack[sp - 1];
                const sh = { re: Math.sinh(a.re) * Math.cos(a.im), im: Math.cosh(a.re) * Math.sin(a.im) };
                const ch = { re: Math.cosh(a.re) * Math.cos(a.im), im: Math.sinh(a.re) * Math.sin(a.im) };
                stack[sp - 1] = cDiv(sh, ch);
                break;
            }
            case BC_OP.EXP: stack[sp - 1] = cExp(stack[sp - 1]); break;
            case BC_OP.EXP_BASE: {
                const lnB = cLn(expBase);
                stack[sp - 1] = cExp(cMul(stack[sp - 1], lnB));
                break;
            }
            case BC_OP.SQRT: stack[sp - 1] = cSqrt(stack[sp - 1]); break;
            case BC_OP.CONJ: stack[sp - 1] = { re: stack[sp - 1].re, im: -stack[sp - 1].im }; break;
            case BC_OP.ABS: stack[sp - 1] = { re: Math.hypot(stack[sp - 1].re, stack[sp - 1].im), im: 0 }; break;
            case BC_OP.RE: stack[sp - 1] = { re: stack[sp - 1].re, im: 0 }; break;
            case BC_OP.IM: stack[sp - 1] = { re: stack[sp - 1].im, im: 0 }; break;
            case BC_OP.ARG: stack[sp - 1] = { re: Math.atan2(stack[sp - 1].im, stack[sp - 1].re), im: 0 }; break;
            case BC_OP.LN: stack[sp - 1] = cLn(stack[sp - 1]); break;
            case BC_OP.LN_CONFIG: {
                const raw = cLnBranch(stack[sp - 1], branchAngle);
                const lnB = cLn(logBase);
                stack[sp - 1] = cDiv(raw, lnB);
                break;
            }
            case BC_OP.ASIN: {
                const a = stack[sp - 1];
                const sq = { re: 1 - (a.re * a.re - a.im * a.im), im: -2 * a.re * a.im };
                const root = cSqrt(sq);
                const lg = cLn({ re: -a.im + root.re, im: a.re + root.im });
                stack[sp - 1] = { re: lg.im, im: -lg.re };
                break;
            }
            case BC_OP.ATAN: {
                const a = stack[sp - 1];
                const upper = cLn({ re: 1 - a.im, im: a.re });
                const lower = cLn({ re: 1 + a.im, im: -a.re });
                stack[sp - 1] = { re: (upper.im - lower.im) * 0.5, im: -(upper.re - lower.re) * 0.5 };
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
                const a = stack[sp - 1];
                const deg = Math.max(0, Math.min(BC_LIMITS.MAX_POLY_DEGREE, Math.floor(Number(runtimeState?.polynomialN ?? 0))));
                const coeffs = runtimeState?.polynomialCoeffs || [];
                let acc = { re: Number(coeffs[deg]?.re) || 0, im: Number(coeffs[deg]?.im) || 0 };
                for (let k = deg - 1; k >= 0; k--) {
                    acc = cAdd(cMul(acc, a), { re: Number(coeffs[k]?.re) || 0, im: Number(coeffs[k]?.im) || 0 });
                }
                stack[sp - 1] = acc;
                break;
            }
            case BC_OP.TAYLOR: {
                const a = stack[sp - 1];
                const center = runtimeState?.taylorSeriesCenter ?? { re: 0, im: 0 };
                const coeffs = taylorCoeffs || [];
                const order = Math.min(coeffs.length - 1, BC_LIMITS.MAX_TAYLOR_ORDER);
                if (order < 0) {
                    stack[sp - 1] = { re: NaN, im: NaN };
                    break;
                }
                const dz = cSub(a, center);
                let acc = { re: Number(coeffs[order]?.re) || 0, im: Number(coeffs[order]?.im) || 0 };
                for (let k = order - 1; k >= 0; k--) {
                    acc = cAdd(cMul(acc, dz), { re: Number(coeffs[k]?.re) || 0, im: Number(coeffs[k]?.im) || 0 });
                }
                stack[sp - 1] = acc;
                break;
            }
            case BC_OP.GAMMA: stack[sp - 1] = cGamma(stack[sp - 1]); break;
            case BC_OP.LOGGAMMA: stack[sp - 1] = cLogGamma(stack[sp - 1]); break;
            case BC_OP.BESSEL: stack[sp - 1] = cBessel(stack[sp - 1], runtimeState?.besselOrder ?? { re: 0, im: 0 }); break;
            case BC_OP.BESSEL_2: {
                const argZ = stack[--sp];
                const order = stack[sp - 1];
                stack[sp - 1] = cBessel(argZ, order);
                break;
            }
            case BC_OP.LN_BRANCH:
                stack[sp - 1] = cLnBranch(stack[sp - 1], branchAngle);
                break;
            case BC_OP.MUL_POW: {
                const expVal = stack[--sp];
                const lnVal = stack[sp - 1];
                if (!Number.isFinite(lnVal.re) && lnVal.re < 0 && lnVal.im === 0) {
                    if (expVal.re > 0) stack[sp - 1] = { re: -Infinity, im: 0 };
                    else if (expVal.re === 0 && expVal.im === 0) stack[sp - 1] = { re: 0, im: 0 };
                    else stack[sp - 1] = { re: Infinity, im: 0 };
                } else {
                    stack[sp - 1] = cMul(lnVal, expVal);
                }
                break;
            }
            case BC_OP.BESSEL_SERIES: {
                const nu = stack[--sp];
                const argZ = stack[sp - 1];
                let term = { re: 1, im: 0 };
                let sum = { re: 1, im: 0 };
                const step = { re: -(argZ.re * argZ.re - argZ.im * argZ.im) * 0.25, im: -argZ.re * argZ.im * 0.5 };
                for (let k = 0; k < 48; k++) {
                    const k1 = k + 1;
                    term = cDiv(cMul(term, step), { re: k1 * (k1 + nu.re), im: k1 * nu.im });
                    sum = cAdd(sum, term);
                    if (Math.hypot(term.re, term.im) <= 1e-14 * Math.max(1, Math.hypot(sum.re, sum.im))) break;
                }
                stack[sp - 1] = sum;
                break;
            }
            case BC_OP.DUP:
                stack[sp] = stack[sp - 1];
                sp++;
                break;
            case BC_OP.SWAP: {
                const tmp = stack[sp - 1];
                stack[sp - 1] = stack[sp - 2];
                stack[sp - 2] = tmp;
                break;
            }
            case BC_OP.ZETA:
                stack[sp - 1] = stack[sp - 1].re > 1 ? cZetaEm(stack[sp - 1]) : { re: NaN, im: NaN };
                break;
            case BC_OP.ZETA_AC:
                stack[sp - 1] = cZeta(stack[sp - 1]);
                break;
            default:
                throw new Error(`Unknown GPU bytecode opcode ${op} in CPU evaluator.`);
        }
    }
    return stack[0];
}
