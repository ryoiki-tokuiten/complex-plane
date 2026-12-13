/**
 * Single shared CPU complex math kernel for the entire application.
 * Zero-allocation scalar API writing into caller-provided 2-element [re, im] buffers.
 */

import { PI, TWO_PI, HALF_PI, LN2, LN_PI, LN_SQRT_2PI, LIMITS } from '../constants/numerical.js';

const EPS_ZERO = LIMITS.eps.zero;
const EPS_TIGHT = LIMITS.eps.tight;
const POLE_SQ = LIMITS.eps.poleSq;
const HYPOT_LOW = LIMITS.eps.hypotLow;
const HYPOT_HIGH = LIMITS.eps.hypotHigh;
const TRIG_CLAMP = LIMITS.eps.trigClamp;
const MAX_SAFE = LIMITS.map.maxSafeInt;
const ZETA_MIN_M = LIMITS.map.zetaMinM;
const ZETA_MAX_M = LIMITS.map.zetaMaxM;

const LANCZOS = new Float64Array([
    0.99999999999980993,
    676.5203681218851,
    -1259.1392167224028,
    771.32342877765313,
    -176.61502916214059,
    12.507343278686905,
    -0.13857109526572012,
    9.9843695780195716e-6,
    1.5056327351493116e-7
]);

const ZETA_EM_COEFFS = new Float64Array([
    1 / 12,
    -1 / 720,
    1 / 30240,
    -1 / 1209600,
    1 / 47900160,
    -691 / 1307674368000,
    1 / 74724249600,
    -3617 / 10670622842880000
]);

const ZETA_LOG_TABLE = new Float64Array(ZETA_MAX_M + 1);
for (let i = 1; i <= ZETA_MAX_M; i++) ZETA_LOG_TABLE[i] = Math.log(i);

export function cHypot(re, im) {
    const ar = re < 0 ? -re : re;
    const ai = im < 0 ? -im : im;
    const scale = ar > ai ? ar : ai;
    if (scale === 0) return 0;
    if (scale < HYPOT_HIGH && scale > HYPOT_LOW) return Math.sqrt(re * re + im * im);
    const sr = re / scale;
    const si = im / scale;
    return scale * Math.sqrt(sr * sr + si * si);
}

export function cLogHypot(re, im) {
    const ar = re < 0 ? -re : re;
    const ai = im < 0 ? -im : im;
    const scale = ar > ai ? ar : ai;
    if (scale === 0) return -Infinity;
    if (scale < HYPOT_HIGH && scale > HYPOT_LOW) return 0.5 * Math.log(re * re + im * im);
    const sr = re / scale;
    const si = im / scale;
    return Math.log(scale) + 0.5 * Math.log(sr * sr + si * si);
}

export function cDiv(aRe, aIm, bRe, bIm, out) {
    const ar = bRe < 0 ? -bRe : bRe;
    const ai = bIm < 0 ? -bIm : bIm;
    if (ar === 0 && ai === 0) { out[0] = NaN; out[1] = NaN; return; }
    if (ar >= ai) {
        const r = bIm / bRe, d = bRe + bIm * r;
        out[0] = (aRe + aIm * r) / d;
        out[1] = (aIm - aRe * r) / d;
    } else {
        const r = bRe / bIm, d = bIm + bRe * r;
        out[0] = (aRe * r + aIm) / d;
        out[1] = (aIm * r - aRe) / d;
    }
}

export function cExp(re, im, out) {
    const mag = Math.exp(re);
    out[0] = mag * Math.cos(im);
    out[1] = mag * Math.sin(im);
}

export function cExpAtBase(re, im, baseRe, baseIm, out) {
    if (baseRe === 0 && baseIm === 0) { out[0] = NaN; out[1] = NaN; return; }
    if (baseIm === 0 && Math.abs(baseRe - Math.E) < EPS_ZERO) { cExp(re, im, out); return; }
    const lbRe = cLogHypot(baseRe, baseIm);
    const lbIm = Math.atan2(baseIm, baseRe);
    cExp(re * lbRe - im * lbIm, re * lbIm + im * lbRe, out);
}

export function cLn(re, im, branchCutAngle, branchCutIsRay, out) {
    let arg = Math.atan2(im, re);
    if (branchCutIsRay) {
        while (arg > branchCutAngle) arg -= TWO_PI;
        while (arg <= branchCutAngle - TWO_PI) arg += TWO_PI;
    }
    if (re === 0 && im === 0) { out[0] = -Infinity; out[1] = 0; return; }
    out[0] = cLogHypot(re, im);
    out[1] = arg;
}

export function cLnAtBase(re, im, baseRe, baseIm, branchCutAngle, branchCutIsRay, out) {
    if (baseRe === 0 && baseIm === 0) { out[0] = NaN; out[1] = NaN; return; }
    cLn(re, im, branchCutAngle, branchCutIsRay, out);
    if (baseIm === 0 && Math.abs(baseRe - Math.E) < EPS_ZERO) return;
    const dRe = cLogHypot(baseRe, baseIm);
    const dIm = Math.atan2(baseIm, baseRe);
    if (!Number.isFinite(dRe) || !Number.isFinite(dIm) || (dRe === 0 && dIm === 0)) {
        out[0] = NaN; out[1] = NaN; return;
    }
    cDiv(out[0], out[1], dRe, dIm, out);
}

export function cPowInt(re, im, exponent, out) {
    if (exponent === 0) { out[0] = 1; out[1] = 0; return; }
    if (exponent === 1) { out[0] = re; out[1] = im; return; }
    if (exponent === 2) { out[0] = re * re - im * im; out[1] = 2 * re * im; return; }
    if (exponent === 3) {
        const r2 = re * re, i2 = im * im;
        out[0] = re * (r2 - 3 * i2);
        out[1] = im * (3 * r2 - i2);
        return;
    }
    if (exponent === 4) {
        const r2 = re * re, i2 = im * im;
        out[0] = r2 * r2 - 6 * r2 * i2 + i2 * i2;
        out[1] = 4 * re * im * (r2 - i2);
        return;
    }
    if (exponent === -1) { cDiv(1, 0, re, im, out); return; }
    if (exponent === -2) {
        cDiv(1, 0, re, im, out);
        const ir = out[0], ii = out[1];
        out[0] = ir * ir - ii * ii;
        out[1] = 2 * ir * ii;
        return;
    }
    let bRe = re, bIm = im;
    let n = exponent < 0 ? -exponent : exponent;
    if (exponent < 0) { cDiv(1, 0, re, im, out); bRe = out[0]; bIm = out[1]; }
    let rRe = 1, rIm = 0;
    while (n > 0) {
        if (n % 2 === 1) {
            const nr = rRe * bRe - rIm * bIm;
            rIm = rRe * bIm + rIm * bRe;
            rRe = nr;
        }
        n = Math.floor(n / 2);
        if (n > 0) {
            const nb = bRe * bRe - bIm * bIm;
            bIm = 2 * bRe * bIm;
            bRe = nb;
        }
    }
    out[0] = rRe;
    out[1] = rIm;
}

export function cPow(bRe, bIm, eRe, eIm, out) {
    if (bRe === 0 && bIm === 0) {
        if (eRe > 0) { out[0] = 0; out[1] = 0; }
        else if (eRe === 0 && eIm === 0) { out[0] = 1; out[1] = 0; }
        else { out[0] = NaN; out[1] = NaN; }
        return;
    }
    if (eIm === 0) {
        if (Number.isFinite(eRe) && Math.floor(eRe) === eRe && Math.abs(eRe) <= MAX_SAFE) {
            cPowInt(bRe, bIm, eRe, out);
            return;
        }
        if (bIm === 0) {
            if (bRe >= 0) { out[0] = Math.exp(eRe * Math.log(bRe)); out[1] = 0; return; }
            const mag = Math.exp(eRe * Math.log(-bRe));
            const doubled = eRe * 2;
            if (Math.floor(doubled) === doubled && Math.abs(doubled) <= MAX_SAFE) {
                const q = ((doubled % 4) + 4) % 4;
                out[0] = q === 0 ? mag : q === 2 ? -mag : 0;
                out[1] = q === 1 ? mag : q === 3 ? -mag : 0;
                return;
            }
            const angle = eRe * PI;
            out[0] = mag * Math.cos(angle);
            out[1] = mag * Math.sin(angle);
            return;
        }
        cExp(eRe * cLogHypot(bRe, bIm), eRe * Math.atan2(bIm, bRe), out);
        return;
    }
    const logRe = cLogHypot(bRe, bIm);
    const logIm = Math.atan2(bIm, bRe);
    cExp(eRe * logRe - eIm * logIm, eRe * logIm + eIm * logRe, out);
}

export function cPowBranch(bRe, bIm, p, branchCutAngle, branchCutIsRay, out) {
    if (Number.isFinite(p) && Math.floor(p) === p && Math.abs(p) <= MAX_SAFE) {
        cPowInt(bRe, bIm, p, out);
        return;
    }
    if (bRe === 0 && bIm === 0) {
        out[0] = p > 0 ? 0 : NaN;
        out[1] = p > 0 ? 0 : NaN;
        return;
    }
    cLn(bRe, bIm, branchCutAngle, branchCutIsRay, out);
    cExp(p * out[0], p * out[1], out);
}

export function cSqrt(re, im, out) {
    const r = cHypot(re, im);
    if (r === 0) { out[0] = 0; out[1] = 0; return; }
    if (re >= 0) {
        const s = Math.sqrt(0.5 * (r + re));
        out[0] = s;
        out[1] = im / (2 * s);
    } else {
        const mag = Math.sqrt(0.5 * (r - re));
        const neg = im < 0 || Object.is(im, -0);
        out[0] = Math.abs(im) / (2 * mag);
        out[1] = neg ? -mag : mag;
    }
}

export function cSin(re, im, out) {
    out[0] = Math.sin(re) * Math.cosh(im);
    out[1] = Math.cos(re) * Math.sinh(im);
}

export function cCos(re, im, out) {
    out[0] = Math.cos(re) * Math.cosh(im);
    out[1] = -Math.sin(re) * Math.sinh(im);
}

export function cTan(re, im, out) {
    if (Math.abs(im) >= TRIG_CLAMP) {
        out[0] = 0;
        out[1] = im < 0 || Object.is(im, -0) ? -1 : 1;
        return;
    }
    const r2 = 2 * re, i2 = 2 * im;
    const denom = Math.cos(r2) + Math.cosh(i2);
    if (denom === 0) { out[0] = NaN; out[1] = NaN; return; }
    out[0] = Math.sin(r2) / denom;
    out[1] = Math.sinh(i2) / denom;
}

export function cSec(re, im, out) {
    const ay = Math.abs(im);
    if (ay >= TRIG_CLAMP) {
        const mag = 2 * Math.exp(-ay);
        out[0] = mag * Math.cos(re);
        out[1] = (im >= 0 ? mag : -mag) * Math.sin(re);
        return;
    }
    cDiv(1, 0, Math.cos(re) * Math.cosh(im), -Math.sin(re) * Math.sinh(im), out);
}

export function cSinh(re, im, out) {
    out[0] = Math.sinh(re) * Math.cos(im);
    out[1] = Math.cosh(re) * Math.sin(im);
}

export function cCosh(re, im, out) {
    out[0] = Math.cosh(re) * Math.cos(im);
    out[1] = Math.sinh(re) * Math.sin(im);
}

export function cTanh(re, im, out) {
    if (Math.abs(re) >= TRIG_CLAMP) {
        out[0] = re < 0 || Object.is(re, -0) ? -1 : 1;
        out[1] = 0;
        return;
    }
    const r2 = 2 * re, i2 = 2 * im;
    const denom = Math.cosh(r2) + Math.cos(i2);
    if (denom === 0) { out[0] = NaN; out[1] = NaN; return; }
    out[0] = Math.sinh(r2) / denom;
    out[1] = Math.sin(i2) / denom;
}

const _tmpA = new Float64Array(2);
const _tmpB = new Float64Array(2);
const _tmpC = new Float64Array(2);
const _tmpD = new Float64Array(2);

export function cAsin(re, im, out) {
    const flip = im > 0;
    const wr = flip ? -re : re, wi = flip ? -im : im;
    cSqrt(1 - (wr * wr - wi * wi), -2 * wr * wi, _tmpA);
    cLn(-wi + _tmpA[0], wr + _tmpA[1], PI, false, _tmpB);
    out[0] = flip ? -_tmpB[1] : _tmpB[1];
    out[1] = flip ? _tmpB[0] : -_tmpB[0];
}

export function cAtan(re, im, out) {
    cLn(1 - im, re, PI, false, _tmpA);
    cLn(1 + im, -re, PI, false, _tmpB);
    out[0] = (_tmpA[1] - _tmpB[1]) * 0.5;
    out[1] = -(_tmpA[0] - _tmpB[0]) * 0.5;
}

function cLogSinPi(re, im, out) {
    const ay = Math.abs(im);
    const xr = re - 2 * Math.floor(re * 0.5);
    if (ay > 15) {
        let resIm = im > 0 ? (HALF_PI - PI * xr) : (-HALF_PI + PI * xr);
        resIm -= Math.round(resIm / TWO_PI) * TWO_PI;
        out[0] = PI * ay - LN2;
        out[1] = resIm;
        return;
    }
    const px = PI * xr, py = PI * im;
    cLn(Math.sin(px) * Math.cosh(py), Math.cos(px) * Math.sinh(py), PI, false, out);
}

function logGammaPositive(re, im, out) {
    const zmRe = re - 1;
    let sumRe = LANCZOS[0], sumIm = 0;
    for (let k = 1; k < 9; k++) {
        cDiv(LANCZOS[k], 0, zmRe + k, im, _tmpA);
        sumRe += _tmpA[0];
        sumIm += _tmpA[1];
    }
    const tRe = re + 6.5;
    cLn(tRe, im, PI, false, _tmpA);
    cLn(sumRe, sumIm, PI, false, _tmpB);
    const zhmRe = re - 0.5;
    out[0] = LN_SQRT_2PI + (zhmRe * _tmpA[0] - im * _tmpA[1]) - tRe + _tmpB[0];
    out[1] = (zhmRe * _tmpA[1] + im * _tmpA[0]) - im + _tmpB[1];
}

export function cLogGamma(re, im, out) {
    if (re < 0.5) {
        logGammaPositive(1 - re, -im, _tmpC);
        cLogSinPi(re, im, _tmpD);
        out[0] = LN_PI - _tmpD[0] - _tmpC[0];
        out[1] = -_tmpD[1] - _tmpC[1];
        return;
    }
    logGammaPositive(re, im, out);
}

export function cGamma(re, im, out) {
    if (!Number.isFinite(re) || !Number.isFinite(im) || (im === 0 && re <= 0 && Math.floor(re) === re)) {
        out[0] = NaN; out[1] = NaN; return;
    }
    cLogGamma(re, im, out);
    if (im === 0) {
        const mag = Math.exp(out[0]);
        out[0] = Math.cos(out[1]) < 0 ? -mag : mag;
        out[1] = 0;
        return;
    }
    cExp(out[0], out[1], out);
}

function cBesselHankel(zRe, zIm, oRe, oIm, out) {
    const muRe = 4 * (oRe * oRe - oIm * oIm);
    const muIm = 8 * oRe * oIm;
    cDiv(0.125, 0, zRe, zIm, _tmpA);
    const inv8Re = _tmpA[0], inv8Im = _tmpA[1];
    let pRe = 1, pIm = 0, qRe = 0, qIm = 0, tRe = 1, tIm = 0, prevMag = 1;
    for (let k = 1; k <= LIMITS.map.hankelIter; k++) {
        const odd = 2 * k - 1;
        const nRe = muRe - odd * odd;
        const tnRe = tRe * nRe - tIm * muIm;
        const tnIm = tRe * muIm + tIm * nRe;
        const nextRe = (tnRe * inv8Re - tnIm * inv8Im) / k;
        const nextIm = (tnRe * inv8Im + tnIm * inv8Re) / k;
        const mag = cHypot(nextRe, nextIm);
        if (!Number.isFinite(mag) || (k > 2 && mag > prevMag)) break;
        tRe = nextRe; tIm = nextIm; prevMag = mag;
        const sgn = ((k >> 1) & 1) ? -1 : 1;
        if (k & 1) { qRe += sgn * tRe; qIm += sgn * tIm; }
        else { pRe += sgn * tRe; pIm += sgn * tIm; }
        if (mag <= 1e-15) break;
    }
    const omRe = zRe - HALF_PI * oRe - 0.25 * PI;
    const omIm = zIm - HALF_PI * oIm;
    cDiv(2 / PI, 0, zRe, zIm, _tmpA);
    cSqrt(_tmpA[0], _tmpA[1], _tmpA);
    const sRe = _tmpA[0], sIm = _tmpA[1];
    cCos(omRe, omIm, _tmpB);
    cSin(omRe, omIm, _tmpC);
    const dRe = (pRe * _tmpB[0] - pIm * _tmpB[1]) - (qRe * _tmpC[0] - qIm * _tmpC[1]);
    const dIm = (pRe * _tmpB[1] + pIm * _tmpB[0]) - (qRe * _tmpC[1] + qIm * _tmpC[0]);
    out[0] = sRe * dRe - sIm * dIm;
    out[1] = sRe * dIm + sIm * dRe;
}

export function cBessel(zRe, zIm, oRe, oIm, branchCutAngle, branchCutIsRay, out) {
    let sign = 1, nuRe = oRe, nuIm = oIm;
    if (Math.abs(nuIm) < EPS_TIGHT && Math.floor(nuRe) === nuRe && nuRe < 0) {
        sign = Math.abs(nuRe) % 2 !== 0 ? -1 : 1;
        nuRe = -nuRe;
        nuIm = 0;
    }
    if (zRe === 0 && zIm === 0) {
        if (nuRe === 0 && nuIm === 0) { out[0] = sign; out[1] = 0; }
        else if (nuRe > 0) { out[0] = 0; out[1] = 0; }
        else { out[0] = NaN; out[1] = NaN; }
        return;
    }
    if (cHypot(zRe, zIm) >= 18 + 0.35 * (nuRe * nuRe + nuIm * nuIm)) {
        if (zRe < 0) {
            cLn(zRe, zIm, branchCutAngle, branchCutIsRay, _tmpA);
            cLn(-zRe, -zIm, PI, false, _tmpB);
            const lRe = _tmpA[0] - _tmpB[0], lIm = _tmpA[1] - _tmpB[1];
            cExp(nuRe * lRe - nuIm * lIm, nuRe * lIm + nuIm * lRe, _tmpD);
            const phRe = _tmpD[0], phIm = _tmpD[1];
            cBesselHankel(-zRe, -zIm, nuRe, nuIm, _tmpD);
            out[0] = sign * (phRe * _tmpD[0] - phIm * _tmpD[1]);
            out[1] = sign * (phRe * _tmpD[1] + phIm * _tmpD[0]);
            return;
        }
        cBesselHankel(zRe, zIm, nuRe, nuIm, out);
        out[0] *= sign;
        out[1] *= sign;
        return;
    }
    cLn(zRe * 0.5, zIm * 0.5, branchCutAngle, branchCutIsRay, _tmpA);
    const hlRe = _tmpA[0], hlIm = _tmpA[1];
    cLogGamma(nuRe + 1, nuIm, _tmpB);
    cExp((nuRe * hlRe - nuIm * hlIm) - _tmpB[0], (nuRe * hlIm + nuIm * hlRe) - _tmpB[1], _tmpA);
    let tRe = _tmpA[0], tIm = _tmpA[1], sumRe = tRe, sumIm = tIm;
    let maxTerm = cHypot(tRe, tIm);
    const stepRe = -(zRe * zRe - zIm * zIm) * 0.25;
    const stepIm = -zRe * zIm * 0.5;
    let converged = false;
    for (let k = 0; k < LIMITS.map.besselSeriesIter; k++) {
        const kp = k + 1;
        cDiv(tRe * stepRe - tIm * stepIm, tRe * stepIm + tIm * stepRe, kp * (kp + nuRe), kp * nuIm, _tmpA);
        tRe = _tmpA[0]; tIm = _tmpA[1];
        sumRe += tRe; sumIm += tIm;
        if (!Number.isFinite(sumRe) || !Number.isFinite(sumIm)) { out[0] = NaN; out[1] = NaN; return; }
        const tm = cHypot(tRe, tIm);
        if (tm > maxTerm) maxTerm = tm;
        const sm = cHypot(sumRe, sumIm);
        if (tm <= EPS_TIGHT * (sm > 1 ? sm : 1)) { converged = true; break; }
    }
    const sm = cHypot(sumRe, sumIm);
    if (!converged || maxTerm > 1e12 * (sm > 1 ? sm : 1)) { out[0] = NaN; out[1] = NaN; return; }
    out[0] = sign * sumRe;
    out[1] = sign * sumIm;
}

export function cZetaEM(sRe, sIm, out) {
    const dr = sRe - 1;
    if (dr * dr + sIm * sIm < POLE_SQ) { out[0] = Infinity; out[1] = NaN; return; }
    let M = Math.ceil(1.25 * Math.abs(sIm) + 12);
    if (M < ZETA_MIN_M) M = ZETA_MIN_M;
    else if (M > ZETA_MAX_M) M = ZETA_MAX_M;

    let sumRe = 0, sumIm = 0;
    for (let n = 1; n < M; n++) {
        const ln = ZETA_LOG_TABLE[n];
        const mag = Math.exp(-sRe * ln), ang = -sIm * ln;
        sumRe += mag * Math.cos(ang);
        sumIm += mag * Math.sin(ang);
    }

    const lnM = ZETA_LOG_TABLE[M];
    const magM = Math.exp(-sRe * lnM), angM = -sIm * lnM;
    const mNegRe = magM * Math.cos(angM), mNegIm = magM * Math.sin(angM);

    cDiv(mNegRe * M, mNegIm * M, dr, sIm, _tmpA);
    sumRe += _tmpA[0] + 0.5 * mNegRe;
    sumIm += _tmpA[1] + 0.5 * mNegIm;

    const invM = 1 / M, invM2 = invM * invM;
    let tRe = (sRe * mNegRe - sIm * mNegIm) * invM;
    let tIm = (sRe * mNegIm + sIm * mNegRe) * invM;
    for (let k = 0; k < 8; k++) {
        const c = ZETA_EM_COEFFS[k];
        sumRe += c * tRe;
        sumIm += c * tIm;
        if (k < 7) {
            const sr1 = sRe + 2 * k + 1, sr2 = sRe + 2 * k + 2;
            const pRe = sr1 * sr2 - sIm * sIm, pIm = (sr1 + sr2) * sIm;
            const ntRe = (tRe * pRe - tIm * pIm) * invM2;
            tIm = (tRe * pIm + tIm * pRe) * invM2;
            tRe = ntRe;
        }
    }
    out[0] = sumRe;
    out[1] = sumIm;
}

export function cZetaAc(sRe, sIm, out) {
    if (!Number.isFinite(sRe) || !Number.isFinite(sIm)) { out[0] = NaN; out[1] = NaN; return; }
    if (sRe >= 0.5) { cZetaEM(sRe, sIm, out); return; }
    if (sRe === 0 && sIm === 0) { out[0] = -0.5; out[1] = 0; return; }
    if (sIm === 0 && sRe < 0 && sRe === 2 * Math.round(sRe * 0.5)) { out[0] = 0; out[1] = 0; return; }
    const omRe = 1 - sRe, omIm = -sIm;
    cZetaEM(omRe, omIm, _tmpD);
    const zrRe = _tmpD[0], zrIm = _tmpD[1];
    cLogGamma(omRe, omIm, _tmpD);
    const lgRe = _tmpD[0], lgIm = _tmpD[1];
    cLogSinPi(0.5 * sRe, 0.5 * sIm, _tmpD);
    cExp(sRe * LN2 + (sRe - 1) * LN_PI + lgRe + _tmpD[0], sIm * LN2 + sIm * LN_PI + lgIm + _tmpD[1], _tmpD);
    const pfRe = _tmpD[0], pfIm = _tmpD[1];
    if (!Number.isFinite(pfRe) || !Number.isFinite(pfIm)) { out[0] = NaN; out[1] = NaN; return; }
    out[0] = pfRe * zrRe - pfIm * zrIm;
    out[1] = pfRe * zrIm + pfIm * zrRe;
}

export function cZeta(sRe, sIm, continuation, out) {
    if (!continuation && sRe <= 1) { out[0] = NaN; out[1] = NaN; return; }
    cZetaAc(sRe, sIm, out);
}

export function cEvalPoly(zRe, zIm, polyRe, polyIm, count, out) {
    if (!count) { out[0] = 0; out[1] = 0; return; }
    let r = polyRe[count - 1], i = polyIm[count - 1];
    for (let k = count - 2; k >= 0; k--) {
        const nr = r * zRe - i * zIm + polyRe[k];
        i = r * zIm + i * zRe + polyIm[k];
        r = nr;
    }
    out[0] = r;
    out[1] = i;
}

export function isPrimeInt(value) {
    if (value < 2) return false;
    if (value === 2 || value === 3) return true;
    if (value % 2 === 0 || value % 3 === 0) return false;
    for (let d = 5, step = 2; d * d <= value; d += step, step = 6 - step) {
        if (value % d === 0) return false;
    }
    return true;
}
