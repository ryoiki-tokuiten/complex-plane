/**
 * Pure JS numerical analysis engine: preimage Newton-Raphson solver,
 * Durand-Kerner polynomial root finder, Cauchy contour analysis & residues,
 * singularity classification, FFT spectrum, and Laplace transform analysis/surfaces.
 */

import { PI, TWO_PI, LIMITS } from '../constants/numerical.js';
import { LAPLACE_SURFACE_FRAME } from '../constants/surface-rendering.js';
import {
    requireFiniteComplex, requireFiniteNumber, requireFiniteRange, requireIntIn, requirePosNum
} from '../utils/numeric-contracts.js';
import { cDiv } from './complex-core.js';
import { compileMapEvaluator } from './map-evaluator.js';

const _lapA = new Float64Array(2);
const _lapB = new Float64Array(2);

const SIGNAL_TYPES = Object.freeze({
    sine: 0, cosine: 1, square: 2, sawtooth: 3, triangle: 4, am: 5, fm: 6, chirp: 7,
    damped_sine: 8, exponential: 9, gaussian: 10, pulse: 11, harmonics: 12, beat: 13, noise: 14
});

const LAPLACE_FUNCTIONS = Object.freeze({
    step: 0, exponential: 1, sine: 2, cosine: 3, damped_sine: 4, damped_cosine: 5,
    ramp: 6, impulse: 7, exponential_sine: 8, underdamped: 9, critically_damped: 10, overdamped: 11
});

// ---------------------------------------------------------------------------
// Preimages, polynomial roots, Cauchy contours & residues (replaces roots.c)
// ---------------------------------------------------------------------------

function evalTarget(evalPt, re, im, inverseOutput, out) {
    if (!evalPt(re, im, out) || !Number.isFinite(out[0]) || !Number.isFinite(out[1])) return false;
    if (inverseOutput) {
        cDiv(1, 0, out[0], out[1], out);
        return Number.isFinite(out[0]) && Number.isFinite(out[1]);
    }
    return true;
}

export function findNativePreimages(options) {
    const target = requireFiniteComplex(options?.target, 'Native preimage target');
    const [xMin, xMax] = requireFiniteRange(options?.xRange, 'Native preimage x range');
    const [yMin, yMax] = requireFiniteRange(options?.yRange, 'Native preimage y range');
    const density = requireIntIn(options.density, LIMITS.solver.preimageDensityMin, LIMITS.solver.preimageDensityMax, 'Native preimage density');
    const span = Math.max(xMax - xMin, yMax - yMin);
    const tol = requirePosNum(options.tolerance ?? span * 2e-6, 'Native preimage tolerance');
    const dStep = requirePosNum(options.derivativeStep ?? span * 2e-6, 'Native preimage derivative step');
    const merge = requirePosNum(options.mergeDistance ?? Math.max(tol * 12, span / (density * 120)), 'Native preimage merge distance');
    const maxIter = requireIntIn(options.maxIterations, 1, Infinity, 'Native preimage iteration limit');
    const inverseOutput = Boolean(options.inverseOutput);

    const evalPt = compileMapEvaluator(options.map);
    const centerRe = 0.5 * (xMin + xMax);
    const centerIm = 0.5 * (yMin + yMax);
    const roots = [];
    const v0 = new Float64Array(2);
    const vx = new Float64Array(2);
    const vy = new Float64Array(2);

    for (let row = 0; row <= density; row++) {
        for (let col = 0; col <= density; col++) {
            let re = xMin + ((xMax - xMin) * col) / density;
            let im = yMin + ((yMax - yMin) * row) / density;
            for (let iter = 0; iter < maxIter; iter++) {
                if (!evalTarget(evalPt, re, im, inverseOutput, v0)) break;
                const errRe = v0[0] - target.re;
                const errIm = v0[1] - target.im;
                let converged = errRe === 0 && errIm === 0;
                let stepRe = 0, stepIm = 0;
                if (!converged) {
                    if (!evalTarget(evalPt, re + dStep, im, inverseOutput, vx) ||
                        !evalTarget(evalPt, re, im + dStep, inverseOutput, vy)) break;
                    const j00 = (vx[0] - v0[0]) / dStep;
                    const j10 = (vx[1] - v0[1]) / dStep;
                    const j01 = (vy[0] - v0[0]) / dStep;
                    const j11 = (vy[1] - v0[1]) / dStep;
                    const det = j00 * j11 - j01 * j10;
                    const jScale = Math.max(Math.abs(j00), Math.abs(j01), Math.abs(j10), Math.abs(j11));
                    if (!Number.isFinite(det) || !Number.isFinite(jScale) || jScale === 0 ||
                        Math.abs(det) <= LIMITS.eps.detScale * jScale * jScale) break;
                    stepRe = (errRe * j11 - errIm * j01) / det;
                    stepIm = (j00 * errIm - j10 * errRe) / det;
                    converged = Math.hypot(errRe, errIm) <= tol && Math.hypot(stepRe, stepIm) <= dStep;
                }
                if (converged) {
                    let dup = false;
                    for (let k = 0; k < roots.length; k++) {
                        if (Math.hypot(roots[k].re - re, roots[k].im - im) <= merge) { dup = true; break; }
                    }
                    if (!dup && re >= xMin - tol && re <= xMax + tol && im >= yMin - tol && im <= yMax + tol) {
                        roots.push({ re, im });
                    }
                    break;
                }
                re -= stepRe;
                im -= stepIm;
                if (!Number.isFinite(re) || !Number.isFinite(im) ||
                    Math.abs(re - centerRe) > span * 100 || Math.abs(im - centerIm) > span * 100) break;
            }
        }
    }

    roots.sort((a, b) => (a.re !== b.re ? a.re - b.re : a.im - b.im));
    return roots;
}

export function findNativePolynomialRoots(coefficients, options) {
    if (!Array.isArray(coefficients) || coefficients.length < 2) return [];
    const maxIter = requireIntIn(options?.maxIterations, 1, Infinity, 'Native polynomial-root iteration limit');
    const tol = requirePosNum(options?.tolerance, 'Native polynomial-root tolerance');

    const coeffs = coefficients.map((c, i) =>
        typeof c === 'number'
            ? { re: requireFiniteNumber(c, `Native polynomial coefficient ${i}`), im: 0 }
            : requireFiniteComplex(c, `Native polynomial coefficient ${i}`)
    );
    let first = 0;
    while (first < coeffs.length && coeffs[first].re === 0 && coeffs[first].im === 0) first++;
    if (first >= coeffs.length - 1) return [];

    const normCount = coeffs.length - first;
    const degree = normCount - 1;
    const normRe = new Float64Array(normCount);
    const normIm = new Float64Array(normCount);
    const lead = coeffs[first];
    const tmp = new Float64Array(2);
    for (let i = 0; i < normCount; i++) {
        cDiv(coeffs[first + i].re, coeffs[first + i].im, lead.re, lead.im, tmp);
        normRe[i] = tmp[0]; normIm[i] = tmp[1];
    }

    let maxCoeff = 0;
    for (let i = 1; i < normCount; i++) maxCoeff = Math.max(maxCoeff, Math.hypot(normRe[i], normIm[i]));
    const radius = Number.isFinite(maxCoeff) ? 1 + maxCoeff : 1;

    const rRe = new Float64Array(degree);
    const rIm = new Float64Array(degree);
    const nRe = new Float64Array(degree);
    const nIm = new Float64Array(degree);
    for (let i = 0; i < degree; i++) {
        const angle = TWO_PI * (i / degree) + 0.1234567;
        rRe[i] = radius * Math.cos(angle);
        rIm[i] = radius * Math.sin(angle);
    }

    for (let iter = 0; iter < maxIter; iter++) {
        let converged = true;
        for (let i = 0; i < degree; i++) {
            const zr = rRe[i], zi = rIm[i];
            let denRe = 1, denIm = 0;
            for (let j = 0; j < degree; j++) {
                if (i === j) continue;
                const dr = zr - rRe[j], di = zi - rIm[j];
                const tr = denRe * dr - denIm * di;
                denIm = denRe * di + denIm * dr;
                denRe = tr;
            }
            const denMag = Math.hypot(denRe, denIm);
            if (!(denMag > 0) || !Number.isFinite(denMag)) {
                const kick = Math.max(1e-7, tol) * (1 + Math.hypot(zr, zi));
                const a = 2.399963229728653 * (i + iter + 1);
                nRe[i] = zr + kick * Math.cos(a);
                nIm[i] = zi + kick * Math.sin(a);
                converged = false;
                continue;
            }
            // High-degree-first Horner
            let pRe = normRe[0], pIm = normIm[0];
            for (let k = 1; k < normCount; k++) {
                const tr = pRe * zr - pIm * zi + normRe[k];
                pIm = pRe * zi + pIm * zr + normIm[k];
                pRe = tr;
            }
            cDiv(pRe, pIm, denRe, denIm, tmp);
            const corrMag = Math.hypot(tmp[0], tmp[1]);
            if (!Number.isFinite(corrMag)) {
                converged = false;
                nRe[i] = zr; nIm[i] = zi;
                continue;
            }
            nRe[i] = zr - tmp[0];
            nIm[i] = zi - tmp[1];
            if (corrMag > tol) converged = false;
        }
        rRe.set(nRe);
        rIm.set(nIm);
        if (converged) break;
    }

    return Array.from({ length: degree }, (_, i) => ({ re: rRe[i], im: rIm[i] }));
}

export function analyzeNativeContour(map, points) {
    if (!Array.isArray(points) || points.length < 2) return null;
    for (let i = 0; i < points.length; i++) requireFiniteComplex(points[i], `Native contour point ${i}`);
    const evalPt = compileMapEvaluator(map);
    const out = new Float64Array(2);

    let intRe = 0, intIm = 0;
    let winding = 0;
    let status = 0;
    let hasPrev = false;
    let pPtRe = 0, pPtIm = 0, pValRe = 0, pValIm = 0;
    let minMag = Infinity, maxMag = 0;

    for (let i = 0; i < points.length; i++) {
        const pt = points[i];
        if (!Number.isFinite(pt.re) || !Number.isFinite(pt.im)) { hasPrev = false; continue; }
        if (!evalPt(pt.re, pt.im, out) || !Number.isFinite(out[0]) || !Number.isFinite(out[1])) {
            return { integral: { re: intRe, im: intIm }, winding, status: status | 1 };
        }
        const vr = out[0], vi = out[1];
        const mag = Math.hypot(vr, vi);
        if (mag < minMag) minMag = mag;
        if (mag > maxMag) maxMag = mag;
        if (hasPrev) {
            const avgRe = (pValRe + vr) * 0.5;
            const avgIm = (pValIm + vi) * 0.5;
            const dRe = pt.re - pPtRe;
            const dIm = pt.im - pPtIm;
            intRe += avgRe * dRe - avgIm * dIm;
            intIm += avgRe * dIm + avgIm * dRe;
            let dAngle = Math.atan2(vi, vr) - Math.atan2(pValIm, pValRe);
            if (dAngle > PI) dAngle -= TWO_PI;
            if (dAngle < -PI) dAngle += TWO_PI;
            winding += dAngle;
        }
        pPtRe = pt.re; pPtIm = pt.im;
        pValRe = vr; pValIm = vi;
        hasPrev = true;
    }

    if (minMag === 0 || (maxMag > 0 && minMag < 1e-9 * maxMag)) status |= 2;
    return { integral: { re: intRe, im: intIm }, winding: winding / TWO_PI, status };
}

export function estimateNativeResidue(map, pole, radius, samples) {
    requireFiniteComplex(pole, 'Native residue pole');
    const r = requirePosNum(radius, 'Native residue radius');
    const n = requireIntIn(samples, 8, Infinity, 'Native residue sample count');
    const evalPt = compileMapEvaluator(map);
    const out = new Float64Array(2);

    let intRe = 0, intIm = 0;
    let pPtRe = 0, pPtIm = 0, pValRe = 0, pValIm = 0;
    for (let i = 0; i <= n; i++) {
        const angle = (i / n) * TWO_PI;
        const ptRe = pole.re + r * Math.cos(angle);
        const ptIm = pole.im + r * Math.sin(angle);
        if (!evalPt(ptRe, ptIm, out) || !Number.isFinite(out[0]) || !Number.isFinite(out[1])) {
            throw new Error('Native residue estimation failed with status -2.');
        }
        const vr = out[0], vi = out[1];
        if (i > 0) {
            const avgRe = (pValRe + vr) * 0.5;
            const avgIm = (pValIm + vi) * 0.5;
            const dRe = ptRe - pPtRe;
            const dIm = ptIm - pPtIm;
            intRe += avgRe * dRe - avgIm * dIm;
            intIm += avgRe * dIm + avgIm * dRe;
        }
        pPtRe = ptRe; pPtIm = ptIm;
        pValRe = vr; pValIm = vi;
    }
    const step = TWO_PI / n;
    const correction = step / Math.sin(step);
    return {
        re: (intIm / TWO_PI) * correction,
        im: (-intRe / TWO_PI) * correction
    };
}

export function generateNativeContourPoints(type, params, stepCount) {
    const count = requireIntIn(stepCount, 1, Infinity, 'Native contour step count');
    const typeId = type === 'circle' ? 1 : type === 'ellipse' ? 2 : 0;
    if (!typeId) throw new Error(`Unsupported native contour type: ${type}.`);
    const cx = requireFiniteNumber(params?.cx, 'Native contour center x');
    const cy = requireFiniteNumber(params?.cy, 'Native contour center y');
    const pA = requirePosNum(typeId === 1 ? params?.r : params?.a, 'Native contour first radius');
    const pB = typeId === 1 ? pA : requirePosNum(params?.b, 'Native contour second radius');
    const step = TWO_PI / count;
    const pts = new Array(count + 1);
    for (let i = 0; i <= count; i++) {
        const angle = i * step;
        pts[i] = { re: cx + pA * Math.cos(angle), im: cy + pB * Math.sin(angle) };
    }
    return pts;
}

function insidePolygon(pole, poly) {
    let inside = false;
    const count = poly.length;
    for (let i = 0, prev = count - 1; i < count; prev = i, i++) {
        const a = poly[i], b = poly[prev];
        if ((a.im > pole.im) !== (b.im > pole.im)) {
            const denom = (b.im - a.im) !== 0 ? (b.im - a.im) : 1e-30;
            if (pole.re < ((b.re - a.re) * (pole.im - a.im)) / denom + a.re) {
                inside = !inside;
            }
        }
    }
    return inside;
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
    for (let i = 0; i < singularities.length; i++) requireFiniteComplex(singularities[i], `Native contour singularity ${i}`);

    if (typeId === 3) {
        if (!Array.isArray(polygonContours) || !polygonContours.length ||
            polygonContours.some(pts => !Array.isArray(pts) || !pts.length)) {
            throw new Error('Native polygon contour classification requires non-empty contours.');
        }
        polygonContours.forEach((pts, pi) =>
            pts.forEach((pt, idx) => requireFiniteComplex(pt, `Native polygon ${pi} point ${idx}`))
        );
    }

    return singularities.map(pole => {
        if (typeId === 1) {
            if (pA <= 0) return { inside: false, safeForResidue: false };
            const dist = Math.hypot(pole.re - cx, pole.im - cy);
            const inside = dist < pA * (1 - 1e-9);
            const safe = dist < (pA - eps);
            return { inside, safeForResidue: inside && safe };
        }
        if (typeId === 2) {
            if (pA <= 0 || pB <= 0) return { inside: false, safeForResidue: false };
            const dx = (pole.re - cx) / pA;
            const dy = (pole.im - cy) / pB;
            const normSq = dx * dx + dy * dy;
            const inside = normSq < (1 - 1e-9);
            const minAxis = Math.min(pA, pB);
            const safeThresh = 1 - eps / minAxis;
            const safe = normSq < (safeThresh > 0 ? safeThresh * safeThresh : 0);
            return { inside, safeForResidue: inside && safe };
        }
        let inside = false;
        let safe = true;
        for (let p = 0; p < polygonContours.length; p++) {
            const poly = polygonContours[p];
            if (poly.length < 3) continue;
            if (insidePolygon(pole, poly)) inside = !inside;
            for (let i = 0; i < poly.length; i++) {
                const a = poly[i], b = poly[(i + 1) % poly.length];
                const sdx = b.re - a.re, sdy = b.im - a.im;
                const lenSq = sdx * sdx + sdy * sdy;
                let t = 0;
                if (lenSq > 1e-15) {
                    t = ((pole.re - a.re) * sdx + (pole.im - a.im) * sdy) / lenSq;
                    if (t < 0) t = 0; else if (t > 1) t = 1;
                }
                const d = Math.hypot(pole.re - (a.re + t * sdx), pole.im - (a.im + t * sdy));
                if (d <= eps) safe = false;
            }
        }
        return { inside, safeForResidue: inside && safe };
    });
}

// ---------------------------------------------------------------------------
// Fourier signals, FFT spectrum & Laplace winding (replaces transforms.c)
// ---------------------------------------------------------------------------

export function generateNativeTransformSignal(funcType, frequency, amplitude, timeWindow, sampleCount, randomSeed) {
    const samples = requireIntIn(sampleCount, 1, Infinity, 'Transform sample count');
    const sigType = SIGNAL_TYPES[funcType];
    if (sigType === undefined) throw new Error(`Unsupported transform signal type: ${funcType}.`);
    const freq = requireFiniteNumber(frequency, 'Transform frequency');
    const amp = requireFiniteNumber(amplitude, 'Transform amplitude');
    const win = requirePosNum(timeWindow, 'Transform time window');
    let lcg = requireIntIn(randomSeed, 0, 0xffffffff, 'Transform random seed') >>> 0;

    const dt = win / samples;
    const omega = TWO_PI * freq;
    const out = new Array(samples);

    for (let i = 0; i < samples; i++) {
        const t = i * dt;
        let value = 0;
        switch (sigType) {
            case 0: value = amp * Math.sin(omega * t); break;
            case 1: value = amp * Math.cos(omega * t); break;
            case 2: { const s = Math.sin(omega * t); value = amp * (s > 0 ? 1 : s < 0 ? -1 : 0); break; }
            case 3: {
                const phase = (omega * t / TWO_PI) % 1;
                const norm = phase < 0 ? phase + 1 : phase;
                value = amp * (2 * norm - 1);
                break;
            }
            case 4: {
                const phase = (omega * t / TWO_PI) % 1;
                const norm = phase < 0 ? phase + 1 : phase;
                value = amp * (4 * Math.abs(norm - 0.5) - 1);
                break;
            }
            case 5: value = amp * (1 + 0.5 * Math.sin((omega / 4) * t)) * Math.sin(omega * t); break;
            case 6: value = amp * Math.sin(omega * t + 2 * Math.sin((omega / 5) * t)); break;
            case 7: value = amp * Math.sin(omega * t + 0.5 * (omega * 2) * t * t / win); break;
            case 8: value = amp * Math.exp(-(1.5 / win) * t) * Math.sin(omega * t); break;
            case 9: value = amp * Math.exp(-(2 / win) * t); break;
            case 10: {
                const sigma = win / 8;
                const d = t - win / 2;
                value = amp * Math.exp(-(d * d) / (2 * sigma * sigma));
                break;
            }
            case 11: value = (t >= win * 0.3 && t <= win * 0.7) ? amp : 0; break;
            case 12: {
                let s = 0;
                for (let h = 1; h <= 5; h++) s += (amp / h) * Math.sin(h * omega * t);
                value = s;
                break;
            }
            case 13: value = amp * 0.5 * (Math.sin(omega * t) + Math.sin(omega * 1.1 * t)); break;
            case 14: {
                lcg = (Math.imul(lcg, 1664525) + 1013904223) >>> 0;
                const unit = (lcg & 0x00ffffff) / 0x00ffffff;
                value = amp * (2 * unit - 1);
                break;
            }
        }
        out[i] = { t, value };
    }
    return out;
}

export function computeNativeSpectrum(values) {
    if (!Array.isArray(values) || !values.length) return [];
    const n = values.length;
    let padded = 1;
    while (padded < n) padded <<= 1;

    const re = new Float64Array(padded);
    const im = new Float64Array(padded);
    for (let i = 0; i < n; i++) re[i] = requireFiniteNumber(values[i], `Transform sample ${i}`);

    let rev = 0;
    for (let i = 0; i + 1 < padded; i++) {
        if (i < rev) {
            let t = re[i]; re[i] = re[rev]; re[rev] = t;
            t = im[i]; im[i] = im[rev]; im[rev] = t;
        }
        let bit = padded >>> 1;
        while (bit <= rev) { rev -= bit; bit >>>= 1; }
        rev += bit;
    }

    for (let size = 2; size <= padded; size <<= 1) {
        const half = size >>> 1;
        const angle = -TWO_PI / size;
        const stepRe = Math.cos(angle), stepIm = Math.sin(angle);
        for (let offset = 0; offset < padded; offset += size) {
            let uRe = 1, uIm = 0;
            for (let k = 0; k < half; k++) {
                const iEven = offset + k;
                const iOdd = iEven + half;
                const eRe = re[iEven], eIm = im[iEven];
                const oRe = re[iOdd], oIm = im[iOdd];
                const pRe = uRe * oRe - uIm * oIm;
                const pIm = uRe * oIm + uIm * oRe;
                re[iEven] = eRe + pRe; im[iEven] = eIm + pIm;
                re[iOdd] = eRe - pRe; im[iOdd] = eIm - pIm;
                const nextRe = uRe * stepRe - uIm * stepIm;
                uIm = uRe * stepIm + uIm * stepRe;
                uRe = nextRe;
            }
        }
    }

    const invN = 1 / n;
    const freqScale = n / padded;
    const out = new Array(n);
    for (let k = 0; k < n; k++) {
        const rk = re[k] * invN;
        const ik = im[k] * invN;
        out[k] = {
            k,
            frequency: k * freqScale,
            real: rk,
            imag: ik,
            magnitude: Math.hypot(rk, ik),
            phase: Math.atan2(ik, rk)
        };
    }
    return out;
}

export function buildNativeLaplaceWinding(signal, sigma, omega, progress = 1) {
    if (!Array.isArray(signal) || signal.length < 2) throw new Error('Native Laplace winding requires at least two signal samples.');
    const n = signal.length;
    const s = requireFiniteNumber(sigma, 'Laplace sigma');
    const w = requireFiniteNumber(omega, 'Laplace omega');
    const prog = requireFiniteNumber(progress, 'Laplace animation progress');
    if (prog < 0 || prog > 1) throw new Error('Laplace animation progress must be between zero and one.');

    const ts = new Float64Array(n);
    const vs = new Float64Array(n);
    let maxAmplitude = 0;
    for (let i = 0; i < n; i++) {
        ts[i] = requireFiniteNumber(signal[i]?.t, `Laplace sample ${i} time`);
        vs[i] = requireFiniteNumber(signal[i]?.value, `Laplace sample ${i} value`);
        if (i > 0 && ts[i] <= ts[i - 1]) throw new Error('Native Laplace winding failed with status -4.');
        maxAmplitude = Math.max(maxAmplitude, Math.abs(vs[i]));
    }

    const cutoff = ts[0] + (ts[n - 1] - ts[0]) * prog;
    const weighted = new Float64Array(n);
    const envelope = new Float64Array(n);
    const points = [];
    let sumRe = 0, sumIm = 0;
    let maxRadius = maxAmplitude * 1.35;
    let prevRe = 0, prevIm = 0;

    for (let i = 0; i < n; i++) {
        const damping = Math.exp(-s * ts[i]);
        const wVal = vs[i] * damping;
        if (!Number.isFinite(damping) || !Number.isFinite(wVal)) {
            throw new Error('Native Laplace winding failed with status -5.');
        }
        weighted[i] = wVal;
        envelope[i] = maxAmplitude * damping;
        if (ts[i] > cutoff) continue;
        const angle = -w * ts[i];
        const real = wVal * Math.cos(angle);
        const imag = wVal * Math.sin(angle);
        if (!Number.isFinite(real) || !Number.isFinite(imag)) {
            throw new Error('Native Laplace winding failed with status -6.');
        }
        if (points.length > 0) {
            const dt = ts[i] - ts[i - 1];
            sumRe += 0.5 * (prevRe + real) * dt;
            sumIm += 0.5 * (prevIm + imag) * dt;
        }
        points.push({ t: ts[i], real, imag });
        prevRe = real; prevIm = imag;
        maxRadius = Math.max(maxRadius, Math.hypot(real, imag), Math.hypot(sumRe, sumIm));
    }

    return {
        points, weighted, envelope,
        integral: { real: sumRe, imag: sumIm },
        maxRadius, maxAmplitude,
        sigma: s, omega: w, animTime: prog
    };
}

// ---------------------------------------------------------------------------
// Analytical Laplace analysis & 3D surface (replaces laplace.c)
// ---------------------------------------------------------------------------

function laplaceFnId(name) {
    const id = LAPLACE_FUNCTIONS[name];
    if (id === undefined) throw new Error(`Unsupported native Laplace function: ${name}`);
    return id;
}

function laplaceRecip(re, im, out) {
    if (re === 0 && im === 0) { out[0] = Infinity; out[1] = NaN; return; }
    cDiv(1, 0, re, im, out);
}

function laplaceClosed(fnId, sigma, omegaS, frequency, damping, amplitude, out) {
    const omega = TWO_PI * frequency;
    out[0] = 0; out[1] = 0;
    if (fnId === 0) {
        laplaceRecip(sigma, omegaS, out);
    } else if (fnId === 1) {
        laplaceRecip(sigma + damping, omegaS, out);
    } else if (fnId === 2 || fnId === 4 || fnId === 8 || fnId === 9) {
        let shift = 0, num = omega;
        if (fnId === 4) shift = damping;
        else if (fnId === 8) shift = -damping * 0.3;
        else if (fnId === 9) { shift = 0.3 * omega; num = omega * Math.sqrt(1 - 0.09); }
        const sr = sigma + shift;
        cDiv(num, 0, sr * sr - omegaS * omegaS + num * num, 2 * sr * omegaS, out);
    } else if (fnId === 3 || fnId === 5) {
        const sr = sigma + (fnId === 5 ? damping : 0);
        cDiv(sr, omegaS, sr * sr - omegaS * omegaS + omega * omega, 2 * sr * omegaS, out);
    } else if (fnId === 6) {
        laplaceRecip(sigma * sigma - omegaS * omegaS, 2 * sigma * omegaS, out);
    } else if (fnId === 7) {
        out[0] = 1; out[1] = 0;
    } else if (fnId === 10) {
        const sr = sigma + omega;
        cDiv(sigma + 2 * omega, omegaS, sr * sr - omegaS * omegaS, 2 * sr * omegaS, out);
    } else if (fnId === 11) {
        const root = Math.sqrt(1.5 * 1.5 - 1);
        const p1 = (-1.5 + root) * omega;
        const p2 = (-1.5 - root) * omega;
        laplaceRecip(sigma - p1, omegaS, _lapA);
        laplaceRecip(sigma - p2, omegaS, _lapB);
        out[0] = 0.5 * (_lapA[0] + _lapB[0]);
        out[1] = 0.5 * (_lapA[1] + _lapB[1]);
    }
    out[0] *= amplitude;
    out[1] *= amplitude;
}

function laplaceSignal(fnId, t, dt, omega, damping, amplitude) {
    switch (fnId) {
        case 0: return amplitude;
        case 1: return amplitude * Math.exp(-damping * t);
        case 2: return amplitude * Math.sin(omega * t);
        case 3: return amplitude * Math.cos(omega * t);
        case 4: return amplitude * Math.exp(-damping * t) * Math.sin(omega * t);
        case 5: return amplitude * Math.exp(-damping * t) * Math.cos(omega * t);
        case 6: return amplitude * t;
        case 7: return t < dt * 0.5 ? amplitude / dt : 0;
        case 8: return amplitude * Math.exp(damping * 0.3 * t) * Math.sin(omega * t);
        case 9: return amplitude * Math.exp(-0.3 * omega * t) * Math.sin(omega * Math.sqrt(0.91) * t);
        case 10: return amplitude * (1 + omega * t) * Math.exp(-omega * t);
        case 11: {
            const root = Math.sqrt(1.25);
            return amplitude * 0.5 * (Math.exp((-1.5 + root) * omega * t) + Math.exp((-1.5 - root) * omega * t));
        }
        default: return NaN;
    }
}

export function buildNativeLaplaceAnalysis(options) {
    const n = requireIntIn(options.sampleCount, 1, Infinity, 'Laplace sample count');
    const freq = requireFiniteNumber(options.frequency, 'Laplace frequency');
    const damp = requireFiniteNumber(options.damping, 'Laplace damping');
    const amp = requireFiniteNumber(options.amplitude, 'Laplace amplitude');
    const win = requirePosNum(options.timeWindow, 'Laplace time window');
    const fnId = laplaceFnId(options.functionKey);

    const dt = win / n;
    const omega = TWO_PI * freq;
    const samples = Array.from({ length: n }, (_, i) => {
        const t = i * dt;
        return { t, value: laplaceSignal(fnId, t, dt, omega, damp, amp) };
    });

    const poles = [];
    const zeros = [];
    if (fnId === 0) {
        poles.push({ sigma: 0, omega: 0, order: 1 });
    } else if (fnId === 1) {
        poles.push({ sigma: -damp, omega: 0, order: 1 });
    } else if (fnId === 2 || fnId === 3) {
        poles.push({ sigma: 0, omega, order: 1 }, { sigma: 0, omega: -omega, order: 1 });
        if (fnId === 3) zeros.push({ sigma: 0, omega: 0 });
    } else if (fnId === 4 || fnId === 5) {
        poles.push({ sigma: -damp, omega, order: 1 }, { sigma: -damp, omega: -omega, order: 1 });
        if (fnId === 5) zeros.push({ sigma: -damp, omega: 0 });
    } else if (fnId === 6) {
        poles.push({ sigma: 0, omega: 0, order: 2 });
    } else if (fnId === 8) {
        poles.push({ sigma: damp * 0.3, omega, order: 1 }, { sigma: damp * 0.3, omega: -omega, order: 1 });
    } else if (fnId === 9) {
        const damped = omega * Math.sqrt(0.91);
        poles.push({ sigma: -0.3 * omega, omega: damped, order: 1 }, { sigma: -0.3 * omega, omega: -damped, order: 1 });
    } else if (fnId === 10) {
        poles.push({ sigma: -omega, omega: 0, order: 2 });
        zeros.push({ sigma: -2 * omega, omega: 0 });
    } else if (fnId === 11) {
        const root = Math.sqrt(1.25);
        poles.push({ sigma: (-1.5 + root) * omega, omega: 0, order: 1 }, { sigma: (-1.5 - root) * omega, omega: 0, order: 1 });
        zeros.push({ sigma: -1.5 * omega, omega: 0 });
    }

    let rocBoundary = NaN;
    if (poles.length) {
        rocBoundary = poles[0].sigma;
        for (let i = 1; i < poles.length; i++) if (poles[i].sigma > rocBoundary) rocBoundary = poles[i].sigma;
    }

    return { samples, poles, zeros, rocBoundary };
}

export function buildNativeLaplaceSurface(spec, options) {
    const sSteps = requireIntIn(spec.sigmaSteps, 1, Infinity, 'Laplace sigma steps');
    const wSteps = requireIntIn(spec.omegaSteps, 1, Infinity, 'Laplace omega steps');
    const [sMin, sMax] = requireFiniteRange(spec.sigmaRange, 'Laplace sigma range');
    const [wMin, wMax] = requireFiniteRange(spec.omegaRange, 'Laplace omega range');
    const freq = requireFiniteNumber(spec.frequency, 'Laplace frequency');
    const damp = requireFiniteNumber(spec.damping, 'Laplace damping');
    const amp = requireFiniteNumber(spec.amplitude, 'Laplace amplitude');
    const clip = requirePosNum(options.clipHeight, 'Laplace clip height');
    const mode = ({ magnitude: 0, phase: 1, combined: 2 })[options.mode];
    if (mode === undefined) throw new Error(`Unsupported Laplace surface mode: ${options.mode}.`);
    const fnId = laplaceFnId(spec.functionKey);

    const cols = sSteps + 1;
    const rows = wSteps + 1;
    const vCount = cols * rows;
    const positions = new Float32Array(vCount * 3);
    const normals = new Float32Array(vCount * 3);
    const magnitudeValues = new Float32Array(vCount);
    const phaseValues = new Float32Array(vCount);
    const indices = new Uint32Array(sSteps * wSteps * 6);

    const sStep = (sMax - sMin) / sSteps;
    const wStep = (wMax - wMin) / wSteps;
    const logClip = Math.log1p(clip);
    const sMid = 0.5 * (sMin + sMax), sSpan = sMax - sMin;
    const wMid = 0.5 * (wMin + wMax), wSpan = wMax - wMin;
    const val = new Float64Array(2);

    for (let row = 0; row < rows; row++) {
        const wS = wMin + row * wStep;
        for (let col = 0; col < cols; col++) {
            const sig = sMin + col * sStep;
            const idx = row * cols + col;
            const off = idx * 3;
            laplaceClosed(fnId, sig, wS, freq, damp, amp, val);
            const finite = Number.isFinite(val[0]) && Number.isFinite(val[1]);
            const rawMag = finite ? Math.hypot(val[0], val[1]) : clip;
            const mag = Math.min(Math.max(0, Number.isFinite(rawMag) ? rawMag : clip), clip);
            const magRatio = Math.log1p(mag) / logClip;
            const phase = finite ? Math.atan2(val[1], val[0]) : 0;
            magnitudeValues[idx] = mag;
            phaseValues[idx] = phase;
            positions[off] = ((sig - sMid) / sSpan) * LAPLACE_SURFACE_FRAME.width;
            positions[off + 1] = mode === 1
                ? Math.max(-1, Math.min(1, phase / PI)) * (LAPLACE_SURFACE_FRAME.height * 0.5)
                : magRatio * LAPLACE_SURFACE_FRAME.height;
            positions[off + 2] = ((wS - wMid) / wSpan) * LAPLACE_SURFACE_FRAME.depth;
        }
    }

    for (let row = 0; row < rows; row++) {
        const down = row ? row - 1 : row;
        const up = row < wSteps ? row + 1 : row;
        for (let col = 0; col < cols; col++) {
            const left = col ? col - 1 : col;
            const right = col < sSteps ? col + 1 : col;
            const idx = row * cols + col;
            const dx = positions[(row * cols + right) * 3 + 1] - positions[(row * cols + left) * 3 + 1];
            const dz = positions[(up * cols + col) * 3 + 1] - positions[(down * cols + col) * 3 + 1];
            const sx = positions[(row * cols + right) * 3] - positions[(row * cols + left) * 3];
            const sz = positions[(up * cols + col) * 3 + 2] - positions[(down * cols + col) * 3 + 2];
            const nx = sx !== 0 ? -dx / sx : 0;
            const nz = sz !== 0 ? -dz / sz : 0;
            const inv = 1 / Math.sqrt(nx * nx + nz * nz + 1);
            normals[idx * 3] = nx * inv;
            normals[idx * 3 + 1] = inv;
            normals[idx * 3 + 2] = nz * inv;
        }
    }

    let cursor = 0;
    for (let row = 0; row < wSteps; row++) {
        for (let col = 0; col < sSteps; col++) {
            const a = row * cols + col;
            const b = a + 1;
            const c = a + cols;
            const d = c + 1;
            indices[cursor++] = a; indices[cursor++] = c; indices[cursor++] = b;
            indices[cursor++] = b; indices[cursor++] = c; indices[cursor++] = d;
        }
    }

    return {
        positions, normals, magnitudeValues, phaseValues, indices,
        minSigma: sMin, maxSigma: sMax, minOmega: wMin, maxOmega: wMax
    };
}
