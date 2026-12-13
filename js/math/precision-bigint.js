/**
 * Arbitrary-precision binary fixed-point BigInt complex math and deep-zoom projections.
 * Replaces GMP/MPFR WASM (precision.c) with pure JS BigInt arithmetic.
 */

import { LIMITS } from '../constants/numerical.js';
import { requireFiniteNumber, requireIntIn, requirePosNum } from '../utils/numeric-contracts.js';
import { evalFunction as floatEvalFunction, normalizeMapConfig, OPS } from './map-evaluator.js';

const PREC = LIMITS.precision;
const GUARD_BITS = PREC.guardBits;
const PI_CACHE = new Map();
const LN2_CACHE = new Map();
const LN10_CACHE = new Map();

// ---------------------------------------------------------------------------
// BigInt binary fixed-point primitives (value = bigint / 2^P)
// ---------------------------------------------------------------------------

function bitLength(n) {
    if (n === 0n) return 0;
    const v = n < 0n ? -n : n;
    return v.toString(2).length;
}

function bfMul(a, b, P) {
    return (a * b) >> BigInt(P);
}

function bfDiv(a, b, P) {
    if (b === 0n) return null;
    return (a << BigInt(P)) / b;
}

function isqrtBigInt(n) {
    if (n <= 0n) return 0n;
    if (n < 4n) return 1n;
    const bits = bitLength(n);
    let x = 1n << BigInt((bits + 1) >> 1);
    for (;;) {
        const y = (x + n / x) >> 1n;
        if (y >= x) return x;
        x = y;
    }
}

function bfSqrt(a, P) {
    if (a <= 0n) return 0n;
    return isqrtBigInt(a << BigInt(P));
}

function bfFromNumber(x, P) {
    if (!Number.isFinite(x)) return null;
    if (x === 0) return 0n;
    const neg = x < 0;
    const ax = neg ? -x : x;
    const exp = Math.floor(Math.log2(ax));
    const shift = P + exp - 52;
    const mant = BigInt(Math.round(ax * Math.pow(2, 52 - exp)));
    const scaled = shift >= 0 ? (mant << BigInt(shift)) : (mant >> BigInt(-shift));
    return neg ? -scaled : scaled;
}

function bfToNumber(v, P) {
    if (v === null) return NaN;
    if (v === 0n) return 0;
    const neg = v < 0n;
    const av = neg ? -v : v;
    const bl = bitLength(av);
    const shift = bl - 54;
    let num;
    if (shift > 0) {
        const top = Number(av >> BigInt(shift));
        num = top * Math.pow(2, shift - P);
    } else {
        num = Number(av) * Math.pow(2, -P);
    }
    return neg ? -num : num;
}

function bfFromDecimal(str, P) {
    const s = String(str ?? '').trim();
    const m = /^([+-]?)(\d+)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(s);
    if (!m) return null;
    const neg = m[1] === '-';
    const intPart = m[2];
    const fracPart = m[3] || '';
    const expPart = m[4] ? parseInt(m[4], 10) : 0;
    if (!Number.isFinite(expPart)) return null;
    const digits = intPart + fracPart;
    const num = BigInt(digits);
    const decExp = expPart - fracPart.length;
    let res;
    if (decExp >= 0) {
        res = (num * (10n ** BigInt(decExp))) << BigInt(P);
    } else {
        const den = 10n ** BigInt(-decExp);
        res = ((num << BigInt(P)) + (den >> 1n)) / den;
    }
    return neg ? -res : res;
}

function atanRecip(inv, P) {
    // atan(1 / inv) via Taylor series
    const invN = BigInt(inv);
    const invSq = invN * invN;
    let term = (1n << BigInt(P)) / invN;
    let sum = term;
    for (let k = 1; term !== 0n; k++) {
        term /= invSq;
        const delta = term / BigInt(2 * k + 1);
        if (delta === 0n) break;
        if (k & 1) sum -= delta;
        else sum += delta;
    }
    return sum;
}

function getPi(P) {
    let v = PI_CACHE.get(P);
    if (v !== undefined) return v;
    const W = P + 16;
    v = (4n * (4n * atanRecip(5, W) - atanRecip(239, W))) >> 16n;
    PI_CACHE.set(P, v);
    return v;
}

function bfLnRaw(a, P) {
    // ln(a) for positive fixed-point a
    if (a <= 0n) return null;
    const W = P + 16;
    const oneW = 1n << BigInt(W);
    const bl = bitLength(a);
    const k = bl - 1 - P;
    let m = k >= 0 ? (a << 16n) >> BigInt(k) : (a << BigInt(16 - k));
    // Reduce m in [1, 2) toward 1 via sqrt 4 times so |t| < 0.022
    for (let i = 0; i < 4; i++) m = isqrtBigInt(m << BigInt(W));
    const t = ((m - oneW) << BigInt(W)) / (m + oneW);
    const t2 = (t * t) >> BigInt(W);
    let term = t;
    let sum = t;
    for (let n = 1; term !== 0n; n++) {
        term = (term * t2) >> BigInt(W);
        const delta = term / BigInt(2 * n + 1);
        if (delta === 0n) break;
        sum += delta;
    }
    const lnM = sum << 5n; // * 2 * 2^4
    const ln2W = getLn2(W);
    return (lnM + BigInt(k) * ln2W) >> 16n;
}

function getLn2(P) {
    let v = LN2_CACHE.get(P);
    if (v !== undefined) return v;
    const W = P + 16;
    const oneW = 1n << BigInt(W);
    // ln(2) = 2 * atanh(1/3)
    let term = oneW / 3n;
    let sum = term;
    for (let n = 1; term !== 0n; n++) {
        term /= 9n;
        const delta = term / BigInt(2 * n + 1);
        if (delta === 0n) break;
        sum += delta;
    }
    v = (sum << 1n) >> 16n;
    LN2_CACHE.set(P, v);
    return v;
}

function getLn10(P) {
    let v = LN10_CACHE.get(P);
    if (v !== undefined) return v;
    v = bfLnRaw(10n << BigInt(P), P);
    LN10_CACHE.set(P, v);
    return v;
}

function bfExp(x, P) {
    const xNum = bfToNumber(x, P);
    if (!Number.isFinite(xNum) || xNum > 709) return null;
    if (xNum < -745) return 0n;
    const W = P + 16;
    const xW = x << 16n;
    const ln2W = getLn2(W);
    const k = (xW + (xW >= 0n ? (ln2W >> 1n) : -(ln2W >> 1n))) / ln2W;
    let r = xW - k * ln2W;
    const halve = 6;
    r >>= BigInt(halve);
    const oneW = 1n << BigInt(W);
    let term = oneW;
    let sum = oneW;
    for (let n = 1; n < 4096; n++) {
        term = ((term * r) >> BigInt(W)) / BigInt(n);
        if (term === 0n) break;
        sum += term;
    }
    for (let i = 0; i < halve; i++) sum = (sum * sum) >> BigInt(W);
    const shift = Number(k) - 16;
    return shift >= 0 ? (sum << BigInt(shift)) : (sum >> BigInt(-shift));
}

function bfSinCos(x, P) {
    const W = P + 16;
    const piW = getPi(W);
    const twoPiW = piW << 1n;
    const halfPiW = piW >> 1n;
    let r = (x << 16n) % twoPiW;
    if (r > piW) r -= twoPiW;
    else if (r < -piW) r += twoPiW;
    let cosSign = 1n;
    if (r > halfPiW) { r = piW - r; cosSign = -1n; }
    else if (r < -halfPiW) { r = -piW - r; cosSign = -1n; }

    const halve = 5;
    r >>= BigInt(halve);
    const oneW = 1n << BigInt(W);
    const r2 = (r * r) >> BigInt(W);
    let sTerm = r, sSum = r;
    let cTerm = oneW, cSum = oneW;
    for (let n = 1; n < 4096; n++) {
        cTerm = -((cTerm * r2) >> BigInt(W)) / BigInt((2 * n - 1) * (2 * n));
        sTerm = -((sTerm * r2) >> BigInt(W)) / BigInt((2 * n) * (2 * n + 1));
        cSum += cTerm;
        sSum += sTerm;
        if (cTerm === 0n && sTerm === 0n) break;
    }
    for (let i = 0; i < halve; i++) {
        const ns = (2n * sSum * cSum) >> BigInt(W);
        const nc = ((cSum * cSum - sSum * sSum) >> BigInt(W));
        sSum = ns;
        cSum = nc;
    }
    return [sSum >> 16n, (cosSign * cSum) >> 16n];
}

function bfAtan(x, P) {
    const W = P + 16;
    const oneW = 1n << BigInt(W);
    let t = x << 16n;
    let neg = false;
    if (t < 0n) { neg = true; t = -t; }
    let inv = false;
    if (t > oneW) { inv = true; t = (oneW << BigInt(W)) / t; }
    // Halve 4 times via t = t / (1 + sqrt(1 + t^2))
    for (let i = 0; i < 4; i++) {
        const sq = isqrtBigInt((oneW * oneW) + (t * t));
        t = (t << BigInt(W)) / (oneW + sq);
    }
    const t2 = (t * t) >> BigInt(W);
    let term = t;
    let sum = t;
    for (let k = 1; k < 4096; k++) {
        term = -((term * t2) >> BigInt(W));
        const delta = term / BigInt(2 * k + 1);
        if (delta === 0n) break;
        sum += delta;
    }
    sum <<= 4n;
    if (inv) sum = (getPi(W) >> 1n) - sum;
    if (neg) sum = -sum;
    return sum >> 16n;
}

function bfAtan2(y, x, P) {
    if (x === 0n && y === 0n) return 0n;
    const pi = getPi(P);
    if (x > 0n) return bfAtan(bfDiv(y, x, P), P);
    if (x < 0n) {
        const a = bfAtan(bfDiv(y, x, P), P);
        return y >= 0n ? a + pi : a - pi;
    }
    return y > 0n ? (pi >> 1n) : -(pi >> 1n);
}

// ---------------------------------------------------------------------------
// Complex BigInt operations (pair = [reBigInt, imBigInt])
// ---------------------------------------------------------------------------

function pcHypot(re, im, P) {
    return isqrtBigInt(re * re + im * im);
}

function pcMul(ar, ai, br, bi, P) {
    return [(ar * br - ai * bi) >> BigInt(P), (ar * bi + ai * br) >> BigInt(P)];
}

function pcDiv(ar, ai, br, bi, P) {
    const den = (br * br + bi * bi) >> BigInt(P);
    if (den === 0n) {
        // Retry with full unshifted precision in case |b| is tiny
        const fullDen = br * br + bi * bi;
        if (fullDen === 0n) return null;
        return [
            ((ar * br + ai * bi) << BigInt(P)) / fullDen,
            ((ai * br - ar * bi) << BigInt(P)) / fullDen
        ];
    }
    return [
        (ar * br + ai * bi) / den,
        (ai * br - ar * bi) / den
    ];
}

function pcExp(re, im, P) {
    const mag = bfExp(re, P);
    if (mag === null) return null;
    const [s, c] = bfSinCos(im, P);
    return [bfMul(mag, c, P), bfMul(mag, s, P)];
}

function pcLog(re, im, cfg, P) {
    const mag = pcHypot(re, im, P);
    if (mag === 0n) return null;
    const lr = bfLnRaw(mag, P);
    if (lr === null) return null;
    let arg = bfAtan2(im, re, P);
    if (cfg && cfg.branchCutIsRay) {
        const cut = bfFromNumber(cfg.branchCutAngle, P);
        const twoPi = getPi(P) << 1n;
        while (arg > cut) arg -= twoPi;
        while (arg <= cut - twoPi) arg += twoPi;
    }
    return [lr, arg];
}

function pcSqrt(re, im, P) {
    const r = pcHypot(re, im, P);
    if (r === 0n) return [0n, 0n];
    if (re >= 0n) {
        const s = bfSqrt((r + re) >> 1n, P);
        return [s, bfDiv(im, s << 1n, P)];
    }
    const s = bfSqrt((r - re) >> 1n, P);
    const absIm = im < 0n ? -im : im;
    const outRe = bfDiv(absIm, s << 1n, P);
    return [outRe, im < 0n ? -s : s];
}

function pcPowInt(re, im, expInt, P) {
    if (expInt === 0) return [1n << BigInt(P), 0n];
    if (expInt === 1) return [re, im];
    if (expInt === 2) return pcMul(re, im, re, im, P);
    let n = expInt < 0 ? -expInt : expInt;
    let br = re, bi = im;
    let rr = 1n << BigInt(P), ri = 0n;
    while (n > 0) {
        if (n & 1) [rr, ri] = pcMul(rr, ri, br, bi, P);
        n >>= 1;
        if (n) [br, bi] = pcMul(br, bi, br, bi, P);
    }
    if (expInt < 0) return pcDiv(1n << BigInt(P), 0n, rr, ri, P);
    return [rr, ri];
}

function pcPow(br, bi, er, ei, cfg, P) {
    const one = 1n << BigInt(P);
    if (ei === 0n && (er % one) === 0n) {
        const k = Number(er / one);
        if (Number.isSafeInteger(k) && Math.abs(k) <= 1000000) return pcPowInt(br, bi, k, P);
    }
    const l = pcLog(br, bi, cfg, P);
    if (!l) return null;
    const [pr, pi] = pcMul(er, ei, l[0], l[1], P);
    return pcExp(pr, pi, P);
}

function bfSinhCosh(x, P) {
    const ep = bfExp(x, P), em = bfExp(-x, P);
    return ep === null || em === null ? null : [(ep - em) >> 1n, (ep + em) >> 1n];
}

function pcSin(re, im, P) {
    const [s, c] = bfSinCos(re, P), hyp = bfSinhCosh(im, P);
    return hyp ? [bfMul(s, hyp[1], P), bfMul(c, hyp[0], P)] : null;
}

function pcCos(re, im, P) {
    const [s, c] = bfSinCos(re, P), hyp = bfSinhCosh(im, P);
    return hyp ? [bfMul(c, hyp[1], P), -bfMul(s, hyp[0], P)] : null;
}

function pcSinh(re, im, P) {
    const [s, c] = bfSinCos(im, P), hyp = bfSinhCosh(re, P);
    return hyp ? [bfMul(hyp[0], c, P), bfMul(hyp[1], s, P)] : null;
}

function pcCosh(re, im, P) {
    const [s, c] = bfSinCos(im, P), hyp = bfSinhCosh(re, P);
    return hyp ? [bfMul(hyp[1], c, P), bfMul(hyp[0], s, P)] : null;
}

function pcEvalPoly(zr, zi, polyRe, polyIm, count, P) {
    if (!count) return [0n, 0n];
    let r = bfFromNumber(polyRe[count - 1], P);
    let i = bfFromNumber(polyIm[count - 1], P);
    for (let k = count - 2; k >= 0; k--) {
        [r, i] = pcMul(r, i, zr, zi, P);
        r += bfFromNumber(polyRe[k], P);
        i += bfFromNumber(polyIm[k], P);
    }
    return [r, i];
}

function pcEvalFunction(fnId, zr, zi, cr, ci, cfg, P) {
    const one = 1n << BigInt(P);
    switch (fnId) {
        case 0: return [cr, ci];
        case 1: return pcCos(zr, zi, P);
        case 2: return pcSin(zr, zi, P);
        case 3: {
            const s = pcSin(zr, zi, P), c = pcCos(zr, zi, P);
            return s && c ? pcDiv(s[0], s[1], c[0], c[1], P) : null;
        }
        case 4: {
            const c = pcCos(zr, zi, P);
            return c ? pcDiv(one, 0n, c[0], c[1], P) : null;
        }
        case 5: {
            if (cfg.expIm === 0 && Math.abs(cfg.expRe - Math.E) < 1e-12) return pcExp(zr, zi, P);
            const lb = pcLog(bfFromNumber(cfg.expRe, P), bfFromNumber(cfg.expIm, P), null, P);
            if (!lb) return null;
            const [pr, pi] = pcMul(zr, zi, lb[0], lb[1], P);
            return pcExp(pr, pi, P);
        }
        case 6: {
            const num = pcLog(zr, zi, cfg, P);
            if (!num) return null;
            if (cfg.logIm === 0 && Math.abs(cfg.logRe - Math.E) < 1e-12) return num;
            const den = pcLog(bfFromNumber(cfg.logRe, P), bfFromNumber(cfg.logIm, P), null, P);
            return den ? pcDiv(num[0], num[1], den[0], den[1], P) : null;
        }
        case 7: return pcSinh(zr, zi, P);
        case 8: {
            const s = pcSinh(zr, zi, P), c = pcCosh(zr, zi, P);
            return s && c ? pcDiv(s[0], s[1], c[0], c[1], P) : null;
        }
        case 9: {
            const [z2r, z2i] = pcMul(zr, zi, zr, zi, P);
            const root = pcSqrt(one - z2r, -z2i, P);
            const l = pcLog(-zi + root[0], zr + root[1], null, P);
            return l ? [l[1], -l[0]] : null;
        }
        case 10: {
            const u = pcLog(one - zi, zr, null, P);
            const l = pcLog(one + zi, -zr, null, P);
            return u && l ? [(u[1] - l[1]) >> 1n, -((u[0] - l[0]) >> 1n)] : null;
        }
        case 14: {
            const p = cfg.fractionalPower;
            if (Number.isInteger(p) && Math.abs(p) <= 1000000) return pcPowInt(zr, zi, p, P);
            if (zr === 0n && zi === 0n) return p > 0 ? [0n, 0n] : null;
            const l = pcLog(zr, zi, cfg, P);
            if (!l) return null;
            const pB = bfFromNumber(p, P);
            return pcExp(bfMul(pB, l[0], P), bfMul(pB, l[1], P), P);
        }
        case 15: {
            const [ar, ai] = pcMul(bfFromNumber(cfg.mARe, P), bfFromNumber(cfg.mAIm, P), zr, zi, P);
            const [cr2, ci2] = pcMul(bfFromNumber(cfg.mCRe, P), bfFromNumber(cfg.mCIm, P), zr, zi, P);
            return pcDiv(ar + bfFromNumber(cfg.mBRe, P), ai + bfFromNumber(cfg.mBIm, P),
                         cr2 + bfFromNumber(cfg.mDRe, P), ci2 + bfFromNumber(cfg.mDIm, P), P);
        }
        case 17: return pcEvalPoly(zr, zi, cfg.polyRe, cfg.polyIm, cfg.polyCount, P);
        case 18: return pcEvalAlgebraic(zr, zi, cr, ci, cfg, P);
        case 19: return [zr, zi];
        default: {
            // Special functions (gamma, loggamma, bessel, zeta): fall back to high-accuracy float64
            // when precision is needed outside elementary/polynomial/Mobius/algebraic kernels.
            const nr = bfToNumber(zr, P), ni = bfToNumber(zi, P);
            const ncr = bfToNumber(cr, P), nci = bfToNumber(ci, P);
            if (!Number.isFinite(nr) || !Number.isFinite(ni)) return null;
            const out = new Float64Array(2);
            // Lazy dynamic import avoided; handled via float64 approximation of special functions
            return pcSpecialFloatFallback(fnId, nr, ni, ncr, nci, cfg, P, out);
        }
    }
}


function pcSpecialFloatFallback(fnId, nr, ni, ncr, nci, cfg, P, out) {
    floatEvalFunction(fnId, nr, ni, ncr, nci, cfg, out);
    if (!Number.isFinite(out[0]) || !Number.isFinite(out[1])) return null;
    const r = bfFromNumber(out[0], P), i = bfFromNumber(out[1], P);
    return r !== null && i !== null ? [r, i] : null;
}

function pcEvalAlgZExpr(ins, zr, zi, cr, ci, cfg, P) {
    if (!ins || !ins.length) return [zr, zi];
    const st = [];
    const one = 1n << BigInt(P);
    for (let i = 0; i < ins.length; i++) {
        const op = ins[i];
        switch (op.opcode) {
            case OPS.constant: st.push([bfFromNumber(op.re, P), bfFromNumber(op.im, P)]); break;
            case OPS.z: st.push([zr, zi]); break;
            case OPS.c: st.push([cr, ci]); break;
            case OPS.negate: { const a = st[st.length - 1]; a[0] = -a[0]; a[1] = -a[1]; break; }
            case OPS.conjugate: { const a = st[st.length - 1]; a[1] = -a[1]; break; }
            case OPS.absolute: { const a = st[st.length - 1]; st[st.length - 1] = [pcHypot(a[0], a[1], P), 0n]; break; }
            case OPS.argument: { const a = st[st.length - 1]; st[st.length - 1] = [bfAtan2(a[1], a[0], P), 0n]; break; }
            case OPS.real: { st[st.length - 1][1] = 0n; break; }
            case OPS.imaginary: { const a = st[st.length - 1]; st[st.length - 1] = [a[1], 0n]; break; }
            case OPS.sqrt: { const a = st[st.length - 1]; st[st.length - 1] = pcSqrt(a[0], a[1], P); break; }
            case OPS.call: {
                const a = st[st.length - 1];
                const v = pcEvalFunction(op.argument, a[0], a[1], cr, ci, cfg, P);
                if (!v) return null;
                st[st.length - 1] = v; break;
            }
            default: {
                const b = st.pop(), a = st[st.length - 1];
                if (!a || !b) return null;
                let v = null;
                if (op.opcode === OPS.add) v = [a[0] + b[0], a[1] + b[1]];
                else if (op.opcode === OPS.subtract) v = [a[0] - b[0], a[1] - b[1]];
                else if (op.opcode === OPS.multiply) v = pcMul(a[0], a[1], b[0], b[1], P);
                else if (op.opcode === OPS.divide) v = pcDiv(a[0], a[1], b[0], b[1], P);
                else if (op.opcode === OPS.power) v = pcPow(a[0], a[1], b[0], b[1], cfg, P);
                if (!v) return null;
                st[st.length - 1] = v; break;
            }
        }
    }
    return st.length === 1 ? st[0] : null;
}

function pcEvalAlgebraic(inRe, inIm, cRe, cIm, cfg, P) {
    const alg = cfg.algebraic;
    if (!alg || !alg.terms.length) return null;
    let z = alg.zExpr ? pcEvalAlgZExpr(alg.zExpr, inRe, inIm, cRe, cIm, cfg, P) : [inRe, inIm];
    if (!z) return null;
    const one = 1n << BigInt(P);
    let sumRe = 0n, sumIm = 0n;
    for (let ti = 0; ti < alg.terms.length; ti++) {
        const t = alg.terms[ti];
        let vr = bfFromNumber(t.cRe, P), vi = bfFromNumber(t.cIm, P);
        const isOne = t.cRe === 1 && t.cIm === 0;
        for (let fi = 0; fi < t.factors.length; fi++) {
            const f = t.factors[fi];
            let arg = z;
            if (f.chainedId >= 0) {
                arg = pcEvalFunction(f.chainedId, arg[0], arg[1], cRe, cIm, cfg, P);
                if (!arg) return null;
            }
            let fv = pcEvalFunction(f.fnId, arg[0], arg[1], cRe, cIm, cfg, P);
            if (!fv) return null;
            if (f.power !== 1) {
                fv = pcPow(fv[0], fv[1], bfFromNumber(f.power, P), 0n, cfg, P);
                if (!fv) return null;
            }
            if (f.reciprocal) {
                fv = pcDiv(one, 0n, fv[0], fv[1], P);
                if (!fv) return null;
            }
            if (f.log) {
                fv = pcEvalFunction(6, fv[0], fv[1], cRe, cIm, cfg, P);
                if (!fv) return null;
            }
            if (f.exp) {
                fv = pcEvalFunction(5, fv[0], fv[1], cRe, cIm, cfg, P);
                if (!fv) return null;
            }
            if (fi === 0 && isOne) { vr = fv[0]; vi = fv[1]; }
            else [vr, vi] = pcMul(vr, vi, fv[0], fv[1], P);
        }
        sumRe += vr;
        sumIm += vi;
    }
    return [sumRe, sumIm];
}

function pcEvalMapPoint(cfg, zr, zi, P) {
    let curRe = cfg.zeroSeed ? bfFromNumber(cfg.seedRe, P) : zr;
    let curIm = cfg.zeroSeed ? bfFromNumber(cfg.seedIm, P) : zi;
    const count = cfg.chainCount;
    const esc = bfFromNumber(1e8, P);

    if (cfg.taylor) {
        const t = cfg.taylor;
        const cRe = bfFromNumber(t.cRe, P), cIm = bfFromNumber(t.cIm, P);
        for (let i = 0; i < count; i++) {
            const dr = curRe - cRe, di = curIm - cIm;
            if (Number.isFinite(t.radSq)) {
                const d2 = bfToNumber(dr, P) ** 2 + bfToNumber(di, P) ** 2;
                if (d2 > t.radSq * 1.000001) return null;
            }
            const next = pcEvalPoly(dr, di, t.re, t.im, t.count, P);
            if (!next) return null;
            if (next[0] === curRe && next[1] === curIm) break;
            curRe = next[0]; curIm = next[1];
        }
        return [curRe, curIm];
    }

    for (let i = 0; i < count; i++) {
        const next = pcEvalFunction(cfg.fnId, curRe, curIm, zr, zi, cfg, P);
        if (!next) return null;
        if (next[0] === curRe && next[1] === curIm) { curRe = next[0]; curIm = next[1]; break; }
        curRe = next[0]; curIm = next[1];
        if (count > 1) {
            const ar = curRe < 0n ? -curRe : curRe;
            const ai = curIm < 0n ? -curIm : curIm;
            if (ar > esc || ai > esc) return null;
        }
    }
    return [curRe, curIm];
}

function pcEvalMapDerivative(cfg, zr, zi, order, P) {
    if (!order) return pcEvalMapPoint(cfg, zr, zi, P);
    const mult = order > 1 ? 100 : 1;
    const ar = Math.abs(bfToNumber(zr, P)), ai = Math.abs(bfToNumber(zi, P));
    const scale = Math.max(ar, ai);
    let hNum = 1e-6 * mult * (scale > 1 ? scale : 1);
    let h = bfFromNumber(hNum, P);
    let left = pcEvalMapDerivative(cfg, zr - h, zi, order - 1, P);
    let right = pcEvalMapDerivative(cfg, zr + h, zi, order - 1, P);
    if ((!left || !right) && scale > 0 && scale < 1) {
        hNum = 1e-4 * mult * scale;
        h = bfFromNumber(hNum, P);
        left = pcEvalMapDerivative(cfg, zr - h, zi, order - 1, P);
        right = pcEvalMapDerivative(cfg, zr + h, zi, order - 1, P);
    }
    if (!left || !right || h === 0n) return null;
    const twoH = h << 1n;
    return [bfDiv(right[0] - left[0], twoH, P), bfDiv(right[1] - left[1], twoH, P)];
}

// ---------------------------------------------------------------------------
// Precise viewport setup & projection helpers (matches precision.c)
// ---------------------------------------------------------------------------

function preciseViewportArgs(vp) {
    const width = requireIntIn(vp?.width, 1, Infinity, 'Precise viewport width');
    const height = requireIntIn(vp?.height, 1, Infinity, 'Precise viewport height');
    const precisionBits = requireIntIn(vp?.precisionBits, PREC.minBits, PREC.maxBits, 'Precise viewport precision');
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
    for (let i = 0; i < pixels.length; i++) {
        packed[i * 2] = requireFiniteNumber(pixels[i]?.x, `${label} point ${i} x`);
        packed[i * 2 + 1] = requireFiniteNumber(pixels[i]?.y, `${label} point ${i} y`);
    }
    return packed;
}

function computePow10Neg(zoomPower, P) {
    // 10^(-zoomPower) in fixed-point P
    const zInt = Math.floor(zoomPower);
    const zFrac = zoomPower - zInt;
    let frac = 1n << BigInt(P);
    if (zFrac !== 0) {
        const ln10 = getLn10(P);
        const fBig = bfFromNumber(-zFrac, P);
        frac = bfExp(bfMul(fBig, ln10, P), P);
    }
    if (zInt === 0) return frac;
    if (zInt > 0) {
        const den = 10n ** BigInt(zInt);
        return (frac + (den >> 1n)) / den;
    }
    return frac * (10n ** BigInt(-zInt));
}

function makePreciseViewport(vp, P) {
    const args = preciseViewportArgs(vp);
    const centerRe = bfFromDecimal(vp.centerRe, P);
    const centerIm = bfFromDecimal(vp.centerIm, P);
    if (centerRe === null || centerIm === null) {
        throw new Error('Native precise viewport center must be a valid decimal string.');
    }
    const pow10 = computePow10Neg(args.zoomPower, P);
    const xSpan = pow10 * 7n;
    const ySpan = (xSpan * BigInt(args.height)) / BigInt(args.width);
    return { ...args, centerRe, centerIm, xSpan, ySpan, P };
}

function pixelToCoord(vp, px, py) {
    const P = vp.P;
    const dx = bfFromNumber((px + 0.5) - vp.width * 0.5, P);
    const dy = bfFromNumber(vp.height * 0.5 - (py + 0.5), P);
    const re = vp.centerRe + (bfMul(dx, vp.xSpan, P) / BigInt(vp.width));
    const im = vp.centerIm + (bfMul(dy, vp.ySpan, P) / BigInt(vp.height));
    return [re, im];
}

function projectToViewport(vp, valRe, valIm) {
    const P = vp.P;
    const dx = ((valRe - vp.centerRe) * BigInt(vp.width) << BigInt(P)) / vp.xSpan;
    const dy = ((vp.centerIm - valIm) * BigInt(vp.height) << BigInt(P)) / vp.ySpan;
    return [
        bfToNumber(dx, P) + vp.width * 0.5,
        bfToNumber(dy, P) + vp.height * 0.5
    ];
}

// ---------------------------------------------------------------------------
// Public precise geometry API (exact parity with precision.c)
// ---------------------------------------------------------------------------

export function projectNativePrecisePixels(options, pixels) {
    const inArgs = preciseViewportArgs(options.inputViewport);
    preciseViewportArgs(options.outputViewport);
    const packed = packPixelPairs(pixels, 'Native precise pixel geometry');
    const n = packed.length / 2;
    if (!n) return new Float32Array();
    const P = inArgs.precisionBits + GUARD_BITS;
    const inVp = makePreciseViewport(options.inputViewport, P);
    const outVp = makePreciseViewport(options.outputViewport, P);
    const cfg = options.mapPoints ? normalizeMapConfig(options.mapOptions) : null;
    const res = new Float32Array(packed.length);
    for (let i = 0; i < n; i++) {
        const pt = pixelToCoord(inVp, packed[i * 2], packed[i * 2 + 1]);
        const mapped = cfg ? pcEvalMapDerivative(cfg, pt[0], pt[1], cfg.derivativeOrder, P) : pt;
        if (mapped) {
            const [ox, oy] = projectToViewport(outVp, mapped[0], mapped[1]);
            res[i * 2] = ox;
            res[i * 2 + 1] = oy;
        } else {
            res[i * 2] = NaN;
            res[i * 2 + 1] = NaN;
        }
    }
    return res;
}

export function projectNativePrecisePixelsToCanvas(options, pixels) {
    const inArgs = preciseViewportArgs(options.inputViewport);
    const packed = packPixelPairs(pixels, 'Native precise canvas geometry');
    const n = packed.length / 2;
    if (!n) return new Float32Array();
    const ox = requireFiniteNumber(options.outputOrigin?.x, 'Precise canvas origin x');
    const oy = requireFiniteNumber(options.outputOrigin?.y, 'Precise canvas origin y');
    const sx = requireFiniteNumber(options.outputScale?.x, 'Precise canvas scale x');
    const sy = requireFiniteNumber(options.outputScale?.y, 'Precise canvas scale y');
    const P = inArgs.precisionBits + GUARD_BITS;
    const inVp = makePreciseViewport(options.inputViewport, P);
    const cfg = options.mapPoints ? normalizeMapConfig(options.mapOptions) : null;
    const res = new Float32Array(packed.length);
    for (let i = 0; i < n; i++) {
        const pt = pixelToCoord(inVp, packed[i * 2], packed[i * 2 + 1]);
        const mapped = cfg ? pcEvalMapDerivative(cfg, pt[0], pt[1], cfg.derivativeOrder, P) : pt;
        if (mapped) {
            res[i * 2] = ox + bfToNumber(mapped[0], P) * sx;
            res[i * 2 + 1] = oy - bfToNumber(mapped[1], P) * sy;
        } else {
            res[i * 2] = NaN;
            res[i * 2 + 1] = NaN;
        }
    }
    return res;
}

export function projectNativeValuesToPrecise(options, points) {
    if (!Array.isArray(points) || !points.length) return new Float32Array();
    const outArgs = preciseViewportArgs(options.outputViewport);
    const P = outArgs.precisionBits + GUARD_BITS;
    const outVp = makePreciseViewport(options.outputViewport, P);
    const cfg = options.mapPoints ? normalizeMapConfig(options.mapOptions) : null;
    const res = new Float32Array(points.length * 2);
    for (let i = 0; i < points.length; i++) {
        const p = points[i];
        const re = typeof p?.re === 'number' ? p.re : Number(p?.re);
        const im = typeof p?.im === 'number' ? p.im : Number(p?.im);
        if (!Number.isFinite(re) || !Number.isFinite(im)) {
            res[i * 2] = NaN; res[i * 2 + 1] = NaN; continue;
        }
        const pt = [bfFromNumber(re, P), bfFromNumber(im, P)];
        const mapped = cfg ? pcEvalMapDerivative(cfg, pt[0], pt[1], cfg.derivativeOrder, P) : pt;
        if (mapped) {
            const [ox, oy] = projectToViewport(outVp, mapped[0], mapped[1]);
            res[i * 2] = ox; res[i * 2 + 1] = oy;
        } else {
            res[i * 2] = NaN; res[i * 2 + 1] = NaN;
        }
    }
    return res;
}

export function buildNativePreciseCurve(options) {
    const hasIn = !!options.inputViewport;
    const hasOut = !!options.outputViewport;
    const inArgs = hasIn ? preciseViewportArgs(options.inputViewport) : null;
    const outArgs = hasOut ? preciseViewportArgs(options.outputViewport) : null;
    const packedPx = hasIn ? packPixelPairs(options.pixels || [], 'Native precise curve pixels') : null;
    const n = hasIn ? packedPx.length / 2 : (options.points?.length || 0);
    if (n < 2) return new Float32Array();
    const precBits = inArgs?.precisionBits || outArgs?.precisionBits || PREC.minBits;
    const P = precBits + GUARD_BITS;
    const tolSq = Math.max(requirePosNum(options.toleranceSq ?? 0.25, 'Precise curve tolerance'), 0.04);
    const maxDepth = requireIntIn(options.maxDepth ?? 10, 0, PREC.curveMaxDepth, 'Precise curve max depth');
    const outCap = Math.min(PREC.curveOutCap, Math.max(2048, n * 16));
    const inVp = hasIn ? makePreciseViewport(options.inputViewport, P) : null;
    const outVp = hasOut ? makePreciseViewport(options.outputViewport, P) : null;
    const cfg = options.mapPoints ? normalizeMapConfig(options.mapOptions) : null;
    const originX = options.outputOrigin?.x || 0;
    const originY = options.outputOrigin?.y || 0;
    const scaleX = options.outputScale?.x || 1;
    const scaleY = options.outputScale?.y || 1;

    const minSq = Math.max(0.25, tolSq);
    const maxSq = 1024;
    const boxW = hasOut ? outArgs.width : 4096;
    const boxH = hasOut ? outArgs.height : 4096;
    const pad = 0.5 * Math.max(boxW, boxH);
    const outcode = (x, y) => (x < -pad ? 1 : x > boxW + pad ? 2 : 0) | (y < -pad ? 4 : y > boxH + pad ? 8 : 0);

    const evalPt = (u, v) => {
        if (!Number.isFinite(u) || !Number.isFinite(v)) return [NaN, NaN, false];
        const pt = hasIn ? pixelToCoord(inVp, u, v) : [bfFromNumber(u, P), bfFromNumber(v, P)];
        const mapped = cfg ? pcEvalMapDerivative(cfg, pt[0], pt[1], cfg.derivativeOrder, P) : pt;
        if (!mapped) return [NaN, NaN, false];
        let ox, oy;
        if (hasOut) [ox, oy] = projectToViewport(outVp, mapped[0], mapped[1]);
        else {
            ox = originX + bfToNumber(mapped[0], P) * scaleX;
            oy = originY - bfToNumber(mapped[1], P) * scaleY;
        }
        const ok = Number.isFinite(ox) && Number.isFinite(oy) && Math.abs(ox) < 1e7 && Math.abs(oy) < 1e7;
        return ok ? [ox, oy, true] : [NaN, NaN, false];
    };

    const out = new Float32Array(outCap * 2);
    let count = 0;
    let open = false, hasPrev = false;
    let pu = 0, pv = 0, px = NaN, py = NaN, pok = false;
    const emit = (x, y) => {
        if (!open && count && !Number.isNaN(out[(count - 1) * 2])) {
            out[count * 2] = NaN; out[count * 2 + 1] = NaN; count++;
        }
        out[count * 2] = x; out[count * 2 + 1] = y; count++;
        open = true;
    };

    const stack = [];
    for (let i = 0; i < n; i++) {
        const u = hasIn ? packedPx[i * 2] : Number(options.points[i]?.re);
        const v = hasIn ? packedPx[i * 2 + 1] : Number(options.points[i]?.im);
        if (!Number.isFinite(u) || !Number.isFinite(v)) { hasPrev = false; open = false; continue; }
        const [ox, oy, ok] = evalPt(u, v);
        if (!hasPrev) { hasPrev = true; pu = u; pv = v; px = ox; py = oy; pok = ok; continue; }

        let spanSplits = 0;
        stack.length = 0;
        stack.push({ u0: pu, v0: pv, x0: px, y0: py, u1: u, v1: v, x1: ox, y1: oy, ok0: pok, ok1: ok, depth: 0 });
        pu = u; pv = v; px = ox; py = oy; pok = ok;

        const pushSplit = (f, um, vm, mx, my, okm) => {
            spanSplits++;
            const depth = f.depth + 1;
            stack.push(
                { u0: um, v0: vm, x0: mx, y0: my, u1: f.u1, v1: f.v1, x1: f.x1, y1: f.y1, ok0: okm, ok1: f.ok1, depth },
                { u0: f.u0, v0: f.v0, x0: f.x0, y0: f.y0, u1: um, v1: vm, x1: mx, y1: my, ok0: f.ok0, ok1: okm, depth }
            );
        };

        while (stack.length) {
            const f = stack.pop();
            const canSplit = spanSplits < 256 && f.depth < maxDepth && count + 8 < outCap && stack.length + 2 <= 48;
            const um = 0.5 * (f.u0 + f.u1), vm = 0.5 * (f.v0 + f.v1);
            const [mx, my, okm] = evalPt(um, vm);
            if (!f.ok0 || !f.ok1 || !okm) {
                if ((f.ok0 || f.ok1 || okm) && canSplit) pushSplit(f, um, vm, mx, my, okm);
                else open = false;
                continue;
            }
            const cullAll = hasOut ? (outcode(f.x0, f.y0) & outcode(mx, my) & outcode(f.x1, f.y1)) : 0;
            if (f.depth >= 1 && cullAll) { open = false; continue; }

            const dx = f.x1 - f.x0, dy = f.y1 - f.y0, lenSq = dx * dx + dy * dy;
            const ux = mx - f.x0, uy = my - f.y0, vx = f.x1 - mx, vy = f.y1 - my;
            const dot = ux * vx + uy * vy;
            const dmx = mx - 0.5 * (f.x0 + f.x1), dmy = my - 0.5 * (f.y0 + f.y1);
            const midSq = dmx * dmx + dmy * dmy;
            const cross = ux * dy - uy * dx;
            const perpSq = lenSq > 1e-18 ? (cross * cross) / lenSq : (ux * ux + uy * uy);
            const sub = lenSq <= minSq && midSq <= minSq;
            if (!sub && !(perpSq <= tolSq && midSq <= tolSq * 16 && dot >= 0 && lenSq <= maxSq)) {
                if (canSplit) pushSplit(f, um, vm, mx, my, okm);
                else open = false;
                continue;
            }
            if (cullAll || count + 4 > outCap) { open = false; continue; }
            if (!open) emit(f.x0, f.y0);
            if (!sub) emit(mx, my);
            emit(f.x1, f.y1);
        }
    }
    return out.subarray(0, count * 2);
}

/**
 * Create a precise image-mesh sampler returning normalized device coords [-1, 1] x [-1, 1].
 */
export function createPreciseImageSampler(mapOptions, sourceCenter, sourceWidth, sourceHeight, preciseViewport) {
    const args = preciseViewportArgs(preciseViewport);
    const P = args.precisionBits + GUARD_BITS;
    const vp = makePreciseViewport(preciseViewport, P);
    const cfg = normalizeMapConfig(mapOptions);
    const cRe = bfFromNumber(sourceCenter.re, P);
    const cIm = bfFromNumber(sourceCenter.im, P);
    const swHalf = bfFromNumber(sourceWidth * 0.5, P);
    const shHalf = bfFromNumber(sourceHeight * 0.5, P);

    return (u, v, out) => {
        if (!Number.isFinite(u) || !Number.isFinite(v)) return false;
        const zRe = cRe + bfMul(bfFromNumber(u * 2 - 1, P), swHalf, P);
        const zIm = cIm - bfMul(bfFromNumber(v * 2 - 1, P), shHalf, P);
        const mapped = pcEvalMapDerivative(cfg, zRe, zIm, cfg.derivativeOrder, P);
        if (!mapped) return false;
        const nx = bfToNumber(((mapped[0] - vp.centerRe) << BigInt(P + 1)) / vp.xSpan, P);
        const ny = bfToNumber(((mapped[1] - vp.centerIm) << BigInt(P + 1)) / vp.ySpan, P);
        if (!Number.isFinite(nx) || !Number.isFinite(ny)) return false;
        out[0] = nx;
        out[1] = ny;
        return true;
    };
}
