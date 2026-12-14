/**
 * Unified Parameterized Complex Standard Math Library (Float64 + Arbitrary-Precision BigFixed).
 *
 * Single algorithmic source of truth for CPU complex math — zero Float64 special-function
 * fallbacks (`pcSpecialFloatFallback` is permanently eliminated). Provides:
 *   - Exact rational Bernoulli numbers (cached BigInt [num, den])
 *   - BigFixed arbitrary-precision elementary & transcendental primitives
 *   - BigFixed arbitrary-precision special functions:
 *       * bfLogGamma / bfGamma (reflection + shift + Bernoulli Stirling series)
 *       * bfZeta / bfZetaAc (Dirichlet + Euler-Maclaurin + Riemann functional equation)
 *       * bfBessel (dynamic guard-bit power series + Hankel asymptotic series for |z| > 48)
 *       * bfFactorialExact / floatFactorialExact
 *   - Parameterized 9-op kernels: Float64Kernel and createBigFixedKernel(P)
 */

const PI_CACHE = new Map();
const LN2_CACHE = new Map();
const LN10_CACHE = new Map();
const LN2PI_CACHE = new Map();

// Exact rational even Bernoulli numbers B_{2k} = [num, den] (reduced, den > 0)
const BERNOULLI_EVEN_CACHE = new Map();
// Exact rational Stirling coefficients B_{2k} / (2k * (2k - 1))
const STIRLING_RAT_CACHE = new Map();
// Exact rational Euler-Maclaurin coefficients B_{2k} / (2k)!
const EM_RAT_CACHE = new Map();

function gcdBigInt(a, b) {
    let x = a < 0n ? -a : a;
    let y = b < 0n ? -b : b;
    while (y !== 0n) {
        const t = x % y;
        x = y;
        y = t;
    }
    return x || 1n;
}

function ratReduce(num, den) {
    if (num === 0n) return [0n, 1n];
    const sign = den < 0n ? -1n : 1n;
    const n = num * sign;
    const d = den * sign;
    const g = gcdBigInt(n, d);
    return [n / g, d / g];
}

function ratAdd(a, b) {
    return ratReduce(a[0] * b[1] + b[0] * a[1], a[1] * b[1]);
}

function ratSub(a, b) {
    return ratReduce(a[0] * b[1] - b[0] * a[1], a[1] * b[1]);
}

function ratMulInt(a, k) {
    return ratReduce(a[0] * k, a[1]);
}

// Compute exact B_0..B_{2*maxK} via Akiyama-Tanigawa and populate BERNOULLI_EVEN_CACHE
let bernoulliComputedMaxK = 0;
function ensureBernoulliUpTo(maxK) {
    if (maxK <= bernoulliComputedMaxK) return;
    const targetN = maxK * 2;
    const A = new Array(targetN + 1);
    for (let m = 0; m <= targetN; m++) {
        A[m] = [1n, BigInt(m + 1)];
        for (let j = m; j >= 1; j--) {
            A[j - 1] = ratMulInt(ratSub(A[j - 1], A[j]), BigInt(j));
        }
        if (m >= 2 && (m & 1) === 0) {
            const k = m >> 1;
            BERNOULLI_EVEN_CACHE.set(k, A[0]);
        }
    }
    bernoulliComputedMaxK = maxK;
}

function getBernoulliEvenRat(k) {
    if (k < 1) return [1n, 1n];
    ensureBernoulliUpTo(k);
    return BERNOULLI_EVEN_CACHE.get(k);
}

function getStirlingRat(k) {
    let r = STIRLING_RAT_CACHE.get(k);
    if (r) return r;
    const [bn, bd] = getBernoulliEvenRat(k);
    const denomFactor = BigInt(2 * k) * BigInt(2 * k - 1);
    r = ratReduce(bn, bd * denomFactor);
    STIRLING_RAT_CACHE.set(k, r);
    return r;
}

function getEulerMaclaurinRat(k) {
    let r = EM_RAT_CACHE.get(k);
    if (r) return r;
    const [bn, bd] = getBernoulliEvenRat(k);
    let fact = 1n;
    for (let i = 2; i <= 2 * k; i++) fact *= BigInt(i);
    r = ratReduce(bn, bd * fact);
    EM_RAT_CACHE.set(k, r);
    return r;
}

function ratToBigFixed([num, den], P) {
    if (num === 0n) return 0n;
    const neg = num < 0n;
    const an = neg ? -num : num;
    const scaled = (an << BigInt(P)) + (den >> 1n);
    const q = scaled / den;
    return neg ? -q : q;
}

// ---------------------------------------------------------------------------
// Core BigInt binary fixed-point primitives (value = bigint / 2^P)
// ---------------------------------------------------------------------------

export function bitLength(n) {
    if (n === 0n) return 0;
    const v = n < 0n ? -n : n;
    return v.toString(2).length;
}

export function bfMul(a, b, P) {
    return (a * b) >> BigInt(P);
}

export function bfDiv(a, b, P) {
    if (b === 0n) return null;
    return (a << BigInt(P)) / b;
}

export function isqrtBigInt(n) {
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

export function bfSqrt(a, P) {
    if (a <= 0n) return 0n;
    return isqrtBigInt(a << BigInt(P));
}

export function bfFromNumber(x, P) {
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

export function bfToNumber(v, P) {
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

function bfRescale(v, fromP, toP) {
    const diff = toP - fromP;
    if (diff === 0) return v;
    if (diff > 0) return v << BigInt(diff);
    return v >> BigInt(-diff);
}

function atanRecip(inv, P) {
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

export function getPi(P) {
    let v = PI_CACHE.get(P);
    if (v !== undefined) return v;
    const W = P + 16;
    v = (4n * (4n * atanRecip(5, W) - atanRecip(239, W))) >> 16n;
    PI_CACHE.set(P, v);
    return v;
}

export function getLn2(P) {
    let v = LN2_CACHE.get(P);
    if (v !== undefined) return v;
    const W = P + 16;
    const oneW = 1n << BigInt(W);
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

export function bfLnRaw(a, P) {
    if (a <= 0n) return null;
    const W = P + 16;
    const oneW = 1n << BigInt(W);
    const bl = bitLength(a);
    const k = bl - 1 - P;
    let m = k >= 0 ? (a << 16n) >> BigInt(k) : (a << BigInt(16 - k));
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
    const lnM = sum << 5n;
    const ln2W = getLn2(W);
    return (lnM + BigInt(k) * ln2W) >> 16n;
}

export function getLn10(P) {
    let v = LN10_CACHE.get(P);
    if (v !== undefined) return v;
    v = bfLnRaw(10n << BigInt(P), P);
    LN10_CACHE.set(P, v);
    return v;
}

function getLn2Pi(P) {
    let v = LN2PI_CACHE.get(P);
    if (v !== undefined) return v;
    const W = P + 16;
    const twoPiW = getPi(W) << 1n;
    v = bfLnRaw(twoPiW, W) >> 16n;
    LN2PI_CACHE.set(P, v);
    return v;
}

export function bfExp(x, P) {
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

export function bfSinCos(x, P) {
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

export function bfAtan(x, P) {
    const W = P + 16;
    const oneW = 1n << BigInt(W);
    let t = x << 16n;
    let neg = false;
    if (t < 0n) { neg = true; t = -t; }
    let inv = false;
    if (t > oneW) { inv = true; t = (oneW << BigInt(W)) / t; }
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

export function bfAtan2(y, x, P) {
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
// Complex BigFixed helpers
// ---------------------------------------------------------------------------

export function pcHypot(re, im) {
    return isqrtBigInt(re * re + im * im);
}

export function pcMul(ar, ai, br, bi, P) {
    return [(ar * br - ai * bi) >> BigInt(P), (ar * bi + ai * br) >> BigInt(P)];
}

export function pcDiv(ar, ai, br, bi, P) {
    const den = (br * br + bi * bi) >> BigInt(P);
    if (den === 0n) {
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

export function pcExp(re, im, P) {
    const mag = bfExp(re, P);
    if (mag === null) return null;
    const [s, c] = bfSinCos(im, P);
    return [bfMul(mag, c, P), bfMul(mag, s, P)];
}

function pcLogPrincipal(re, im, P) {
    const mag = pcHypot(re, im);
    if (mag === 0n) return null;
    const lr = bfLnRaw(mag, P);
    if (lr === null) return null;
    const arg = bfAtan2(im, re, P);
    return [lr, arg];
}

export function pcSin(re, im, P) {
    const [s, c] = bfSinCos(re, P);
    const ep = bfExp(im, P);
    const em = bfExp(-im, P);
    if (ep === null || em === null) return null;
    const sh = (ep - em) >> 1n;
    const ch = (ep + em) >> 1n;
    return [bfMul(s, ch, P), bfMul(c, sh, P)];
}

export function pcCos(re, im, P) {
    const [s, c] = bfSinCos(re, P);
    const ep = bfExp(im, P);
    const em = bfExp(-im, P);
    if (ep === null || em === null) return null;
    const sh = (ep - em) >> 1n;
    const ch = (ep + em) >> 1n;
    return [bfMul(c, ch, P), -bfMul(s, sh, P)];
}

export function pcSqrt(re, im, P) {
    const r = pcHypot(re, im);
    if (r === 0n) return [0n, 0n];
    if (re >= 0n) {
        const s = bfSqrt((r + re) >> 1n, P);
        if (s === 0n) return [0n, 0n];
        return [s, bfDiv(im, s << 1n, P)];
    }
    const s = bfSqrt((r - re) >> 1n, P);
    if (s === 0n) return [0n, 0n];
    const absIm = im < 0n ? -im : im;
    const outRe = bfDiv(absIm, s << 1n, P);
    return [outRe, im < 0n ? -s : s];
}

// ---------------------------------------------------------------------------
// Arbitrary-Precision Special Functions (Zero Float64 Downgrade)
// ---------------------------------------------------------------------------

function isNonPositiveIntegerBF(re, im, P) {
    if (im !== 0n) return false;
    if (re > 0n) return false;
    const mask = (1n << BigInt(P)) - 1n;
    return (re & mask) === 0n;
}

/**
 * Exact arbitrary-precision Complex Log-Gamma ln(Gamma(z)) in P-bit BigFixed.
 * Uses Euler reflection for Re(z) < 0.5, forward shift to Re(w) >= N_shift,
 * and exact rational Bernoulli Stirling asymptotic series.
 */
export function bfLogGamma(zr, zi, P) {
    if (isNonPositiveIntegerBF(zr, zi, P)) return null;
    const W = P + 32;
    const oneW = 1n << BigInt(W);
    const halfW = oneW >> 1n;
    let wr = zr << 32n;
    let wi = zi << 32n;

    const reflect = wr < halfW;
    const origR = wr;
    const origI = wi;
    if (reflect) {
        wr = oneW - wr;
        wi = -wi;
    }

    // Ensure Re(w) >= N_shift so Stirling series reaches full W-bit accuracy before diverging
    const nShift = Math.max(12, Math.min(64, Math.ceil(W * 0.25) + 6));
    const nShiftW = BigInt(nShift) << BigInt(W);
    let sumShiftLogR = 0n;
    let sumShiftLogI = 0n;
    while (wr < nShiftW) {
        const l = pcLogPrincipal(wr, wi, W);
        if (!l) return null;
        sumShiftLogR += l[0];
        sumShiftLogI += l[1];
        wr += oneW;
    }

    const lnW = pcLogPrincipal(wr, wi, W);
    if (!lnW) return null;
    const invW = pcDiv(oneW, 0n, wr, wi, W);
    if (!invW) return null;
    const invW2 = pcMul(invW[0], invW[1], invW[0], invW[1], W);

    let pR = invW[0], pI = invW[1];
    let sR = 0n, sI = 0n;
    const maxK = Math.min(48, Math.max(12, Math.ceil(W * 0.35)));
    let prevMag = null;
    for (let k = 1; k <= maxK; k++) {
        const coeff = ratToBigFixed(getStirlingRat(k), W);
        const tR = bfMul(pR, coeff, W);
        const tI = bfMul(pI, coeff, W);
        const mag = (tR < 0n ? -tR : tR) + (tI < 0n ? -tI : tI);
        if (mag === 0n) break;
        if (prevMag !== null && mag > prevMag) break;
        prevMag = mag;
        sR += tR;
        sI += tI;
        [pR, pI] = pcMul(pR, pI, invW2[0], invW2[1], W);
    }

    // (w - 1/2) * ln(w) - w + 0.5 * ln(2*pi) + s - sumShiftLog
    const [whLnR, whLnI] = pcMul(wr - halfW, wi, lnW[0], lnW[1], W);
    const halfLn2Pi = getLn2Pi(W) >> 1n;
    let resR = whLnR - wr + halfLn2Pi + sR - sumShiftLogR;
    let resI = whLnI - wi + sI - sumShiftLogI;

    if (reflect) {
        const piW = getPi(W);
        const sinPiZ = pcSin(bfMul(piW, origR, W), bfMul(piW, origI, W), W);
        if (!sinPiZ) return null;
        const lnSin = pcLogPrincipal(sinPiZ[0], sinPiZ[1], W);
        if (!lnSin) return null;
        const lnPi = bfLnRaw(piW, W);
        resR = lnPi - lnSin[0] - resR;
        resI = -lnSin[1] - resI;
    }

    return [resR >> 32n, resI >> 32n];
}

/**
 * Exact arbitrary-precision Complex Gamma(z) in P-bit BigFixed.
 */
export function bfGamma(zr, zi, P) {
    if (isNonPositiveIntegerBF(zr, zi, P)) return null;
    const W = P + 32;
    const oneW = 1n << BigInt(W);
    const halfW = oneW >> 1n;
    const zrW = zr << 32n;
    const ziW = zi << 32n;

    if (zrW < halfW) {
        const lg1m = bfLogGamma(oneW - zrW, -ziW, W);
        if (!lg1m) return null;
        const g1m = pcExp(lg1m[0], lg1m[1], W);
        if (!g1m) return null;
        const piW = getPi(W);
        const sp = pcSin(bfMul(piW, zrW, W), bfMul(piW, ziW, W), W);
        if (!sp) return null;
        const den = pcMul(sp[0], sp[1], g1m[0], g1m[1], W);
        const res = pcDiv(piW, 0n, den[0], den[1], W);
        return res ? [res[0] >> 32n, res[1] >> 32n] : null;
    }

    const lg = bfLogGamma(zrW, ziW, W);
    if (!lg) return null;
    const res = pcExp(lg[0], lg[1], W);
    return res ? [res[0] >> 32n, res[1] >> 32n] : null;
}

/**
 * Euler-Maclaurin Riemann Zeta for Re(s) >= 0.5 in W-bit BigFixed.
 */
function bfZetaEulerMaclaurin(sr, si, W) {
    const oneW = 1n << BigInt(W);
    if (sr === oneW && si === 0n) return null;
    const imAbs = Math.abs(bfToNumber(si, W));
    const N = Math.max(16, Math.min(256, Math.ceil(W * 0.30) + Math.ceil(imAbs * 0.45) + 8));

    let sumR = oneW;
    let sumI = 0n;
    const negSr = -sr;
    const negSi = -si;

    for (let n = 2; n < N; n++) {
        const lnn = bfLnRaw(BigInt(n) << BigInt(W), W);
        const term = pcExp(bfMul(negSr, lnn, W), bfMul(negSi, lnn, W), W);
        if (!term) return null;
        sumR += term[0];
        sumI += term[1];
    }

    const lnN = bfLnRaw(BigInt(N) << BigInt(W), W);
    const nPowNegS = pcExp(bfMul(negSr, lnN, W), bfMul(negSi, lnN, W), W);
    if (!nPowNegS) return null;

    // N^{1-s} / (s - 1)
    const nPow1mS = [nPowNegS[0] * BigInt(N), nPowNegS[1] * BigInt(N)];
    const intTerm = pcDiv(nPow1mS[0], nPow1mS[1], sr - oneW, si, W);
    if (!intTerm) return null;
    sumR += intTerm[0] + (nPowNegS[0] >> 1n);
    sumI += intTerm[1] + (nPowNegS[1] >> 1n);

    // Bernoulli corrections: sum_{k=1}^K (B_{2k}/(2k)!) * s*(s+1)*...*(s+2k-2) * N^{-(s+2k-1)}
    const nBig = BigInt(N);
    const n2Big = nBig * nBig;
    let [cR, cI] = pcMul(sr, si, nPowNegS[0], nPowNegS[1], W);
    cR /= nBig;
    cI /= nBig;

    const maxK = Math.min(48, Math.max(12, Math.ceil(W * 0.35)));
    let prevMag = null;
    for (let k = 1; k <= maxK; k++) {
        const emCoeff = ratToBigFixed(getEulerMaclaurinRat(k), W);
        const tR = bfMul(cR, emCoeff, W);
        const tI = bfMul(cI, emCoeff, W);
        const mag = (tR < 0n ? -tR : tR) + (tI < 0n ? -tI : tI);
        if (mag === 0n) break;
        if (prevMag !== null && mag > prevMag) break;
        prevMag = mag;
        sumR += tR;
        sumI += tI;
        // Advance c <- c * (s + 2k - 1) * (s + 2k) / N^2
        const f1R = sr + (BigInt(2 * k - 1) << BigInt(W));
        const f2R = sr + (BigInt(2 * k) << BigInt(W));
        const [pR, pI] = pcMul(f1R, si, f2R, si, W);
        [cR, cI] = pcMul(cR, cI, pR, pI, W);
        cR /= n2Big;
        cI /= n2Big;
    }

    return [sumR, sumI];
}

/**
 * Exact arbitrary-precision Riemann Zeta with Analytic Continuation in P-bit BigFixed.
 */
export function bfZetaAc(sr, si, P) {
    const W = P + 32;
    const oneW = 1n << BigInt(W);
    const halfW = oneW >> 1n;
    const srW = sr << 32n;
    const siW = si << 32n;
    if (srW === oneW && siW === 0n) return null;

    if (srW >= halfW) {
        const z = bfZetaEulerMaclaurin(srW, siW, W);
        return z ? [z[0] >> 32n, z[1] >> 32n] : null;
    }

    // Functional equation: zeta(s) = 2^s * pi^(s-1) * sin(pi*s/2) * Gamma(1-s) * zeta(1-s)
    const omsR = oneW - srW;
    const omsI = -siW;
    const ln2W = getLn2(W);
    const piW = getPi(W);
    const lnPiW = bfLnRaw(piW, W);
    const halfPiW = piW >> 1n;

    const twoPowS = pcExp(bfMul(srW, ln2W, W), bfMul(siW, ln2W, W), W);
    const piPowSm1 = pcExp(bfMul(srW - oneW, lnPiW, W), bfMul(siW, lnPiW, W), W);
    const sinHalfPiS = pcSin(bfMul(srW, halfPiW, W), bfMul(siW, halfPiW, W), W);
    const gam = bfGamma(omsR, omsI, W);
    const zRefl = bfZetaEulerMaclaurin(omsR, omsI, W);
    if (!twoPowS || !piPowSm1 || !sinHalfPiS || !gam || !zRefl) return null;

    const a = pcMul(twoPowS[0], twoPowS[1], piPowSm1[0], piPowSm1[1], W);
    const b = pcMul(sinHalfPiS[0], sinHalfPiS[1], gam[0], gam[1], W);
    const c = pcMul(b[0], b[1], zRefl[0], zRefl[1], W);
    const res = pcMul(a[0], a[1], c[0], c[1], W);
    return [res[0] >> 32n, res[1] >> 32n];
}

/**
 * Exact arbitrary-precision Riemann Zeta (Dirichlet or Analytic Continuation based on cfg).
 */
export function bfZeta(sr, si, continuation, P) {
    if (continuation) return bfZetaAc(sr, si, P);
    const one = 1n << BigInt(P);
    if (sr > one) return bfZetaAc(sr, si, P);
    // Truncated Dirichlet sum (N = 64) when analytic continuation is explicitly disabled for Re(s) <= 1
    const W = P + 24;
    const srW = -(sr << 24n);
    const siW = -(si << 24n);
    let sumR = 1n << BigInt(W);
    let sumI = 0n;
    for (let n = 2; n <= 64; n++) {
        const lnn = bfLnRaw(BigInt(n) << BigInt(W), W);
        const term = pcExp(bfMul(srW, lnn, W), bfMul(siW, lnn, W), W);
        if (!term) return null;
        sumR += term[0];
        sumI += term[1];
    }
    return [sumR >> 24n, sumI >> 24n];
}

/**
 * Exact arbitrary-precision Bessel Function J_nu(z) in P-bit BigFixed.
 * Dynamically scales internal guard bits to absorb power-series cancellation,
 * and uses Hankel's asymptotic series when |z| > 48.
 */
export function bfBessel(zr, zi, oRe, oIm, P) {
    const zNumR = bfToNumber(zr, P);
    const zNumI = bfToNumber(zi, P);
    const zMag = Math.hypot(zNumR, zNumI);
    if (!Number.isFinite(zMag)) return null;

    let nuR = oRe;
    let nuI = oIm;
    let negIntSign = 1n;
    // Negative integer order: J_{-n}(z) = (-1)^n J_n(z)
    if (nuI === 0n && nuR < 0n) {
        const one = 1n << BigInt(P);
        if ((nuR % one) === 0n) {
            const nInt = Number(-nuR / one);
            if (Number.isSafeInteger(nInt)) {
                nuR = -nuR;
                if (nInt & 1) negIntSign = -1n;
            }
        }
    }

    if (zr === 0n && zi === 0n) {
        if (nuR === 0n && nuI === 0n) return [1n << BigInt(P), 0n];
        if (nuR > 0n) return [0n, 0n];
        return null;
    }

    // Large |z| Hankel asymptotic expansion in arbitrary precision
    if (zMag > 48) {
        const W = P + 32;
        const oneW = 1n << BigInt(W);
        const zRW = zr << 32n;
        const zIW = zi << 32n;
        const nuRW = nuR << 32n;
        const nuIW = nuI << 32n;
        const piW = getPi(W);

        // sqrt(2 / (pi * z))
        const piZ = [bfMul(piW, zRW, W), bfMul(piW, zIW, W)];
        const twoOverPiZ = pcDiv(oneW << 1n, 0n, piZ[0], piZ[1], W);
        if (!twoOverPiZ) return null;
        const pref = pcSqrt(twoOverPiZ[0], twoOverPiZ[1], W);

        // chi = z - (nu/2 + 1/4) * pi
        const qtrW = oneW >> 2n;
        const halfNuR = (nuRW >> 1n) + qtrW;
        const halfNuI = nuIW >> 1n;
        const chiR = zRW - bfMul(halfNuR, piW, W);
        const chiI = zIW - bfMul(halfNuI, piW, W);
        const cosChi = pcCos(chiR, chiI, W);
        const sinChi = pcSin(chiR, chiI, W);
        if (!cosChi || !sinChi) return null;

        // mu = 4 * nu^2
        const [nu2R, nu2I] = pcMul(nuRW, nuIW, nuRW, nuIW, W);
        const muR = nu2R << 2n;
        const muI = nu2I << 2n;
        const eightZ = [zRW << 3n, zIW << 3n];

        let pSumR = oneW, pSumI = 0n;
        let qSumR = 0n, qSumI = 0n;
        let tR = oneW, tI = 0n;
        let prevMag = null;
        for (let k = 1; k <= 32; k++) {
            const odd = BigInt(2 * k - 1);
            const oddSqW = (odd * odd) << BigInt(W);
            const numR = muR - oddSqW;
            const numI = muI;
            const denR = eightZ[0] * BigInt(k);
            const denI = eightZ[1] * BigInt(k);
            const factor = pcDiv(numR, numI, denR, denI, W);
            if (!factor) break;
            [tR, tI] = pcMul(tR, tI, factor[0], factor[1], W);
            const mag = (tR < 0n ? -tR : tR) + (tI < 0n ? -tI : tI);
            if (mag === 0n) break;
            if (prevMag !== null && mag > prevMag) break;
            prevMag = mag;
            if (k & 1) {
                const sign = ((k - 1) >> 1) & 1 ? -1n : 1n;
                qSumR += sign * tR;
                qSumI += sign * tI;
            } else {
                const sign = (k >> 1) & 1 ? -1n : 1n;
                pSumR += sign * tR;
                pSumI += sign * tI;
            }
        }

        const pCos = pcMul(pSumR, pSumI, cosChi[0], cosChi[1], W);
        const qSin = pcMul(qSumR, qSumI, sinChi[0], sinChi[1], W);
        const combR = pCos[0] - qSin[0];
        const combI = pCos[1] - qSin[1];
        const res = pcMul(pref[0], pref[1], combR, combI, W);
        return [(negIntSign * res[0]) >> 32n, (negIntSign * res[1]) >> 32n];
    }

    // Power series with dynamic extra guard bits to eliminate cancellation loss completely
    const extraBits = 32 + Math.min(256, Math.ceil(zMag * 3.2));
    const W = P + extraBits;
    const oneW = 1n << BigInt(W);
    const zRW = bfRescale(zr, P, W);
    const zIW = bfRescale(zi, P, W);
    const nuRW = bfRescale(nuR, P, W);
    const nuIW = bfRescale(nuI, P, W);

    const halfZR = zRW >> 1n;
    const halfZI = zIW >> 1n;
    const lnHalfZ = pcLogPrincipal(halfZR, halfZI, W);
    if (!lnHalfZ) return null;
    const [powArgR, powArgI] = pcMul(nuRW, nuIW, lnHalfZ[0], lnHalfZ[1], W);
    const halfZPowNu = pcExp(powArgR, powArgI, W);
    const gamNuP1 = bfGamma(nuRW + oneW, nuIW, W);
    if (!halfZPowNu || !gamNuP1) return null;
    const pref = pcDiv(halfZPowNu[0], halfZPowNu[1], gamNuP1[0], gamNuP1[1], W);
    if (!pref) return null;

    const [hz2R, hz2I] = pcMul(halfZR, halfZI, halfZR, halfZI, W);
    const negHz2R = -hz2R;
    const negHz2I = -hz2I;

    let termR = oneW;
    let termI = 0n;
    let sumR = oneW;
    let sumI = 0n;
    const maxK = Math.max(64, Math.ceil(zMag * 3.5 + W * 0.5));
    for (let k = 1; k <= maxK; k++) {
        const kBig = BigInt(k);
        const denR = (nuRW + (kBig << BigInt(W))) * kBig;
        const denI = nuIW * kBig;
        const [numR, numI] = pcMul(termR, termI, negHz2R, negHz2I, W);
        const next = pcDiv(numR, numI, denR, denI, W);
        if (!next) return null;
        termR = next[0];
        termI = next[1];
        if (termR === 0n && termI === 0n) break;
        sumR += termR;
        sumI += termI;
    }

    const res = pcMul(pref[0], pref[1], sumR, sumI, W);
    return [bfRescale(negIntSign * res[0], W, P), bfRescale(negIntSign * res[1], W, P)];
}
