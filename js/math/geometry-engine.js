/**
 * Pure JS planar geometry, adaptive curve sampling, input shape generators,
 * streamlines, vector fields, and Tissot indicatrices.
 * Single shared adaptive curve sampler powers 2D planar lines, polylines,
 * 3D manifold curves, and 3D grid folds.
 */

import { parseExpression } from './expression/parser.js';
import { TWO_PI, LIMITS } from '../constants/numerical.js';
import {
    requireBool, requireFiniteComplex, requireFiniteNumber, requireFiniteRange,
    requireIntIn, requirePosNum
} from '../utils/numeric-contracts.js';
import {
    compileMapEvaluator, compileNativeExpressionProgram, evalExpressionAt, normalizeMapConfig
} from './map-evaluator.js';

const { curve: CURVE, solver: SOLVER } = LIMITS;
const CE_STACK_MAX = CURVE.stackMax;

// Reusable module-level recursion buffers (zero per-curve allocation in adaptive sampling)
const _wBuf = new Float64Array(2);
const _aM = new Float64Array(3);
const _mM = new Float64Array(3);
const _bM = new Float64Array(3);
const _sZ0r = new Float64Array(CE_STACK_MAX), _sZ0i = new Float64Array(CE_STACK_MAX);
const _sW0r = new Float64Array(CE_STACK_MAX), _sW0i = new Float64Array(CE_STACK_MAX);
const _sZ1r = new Float64Array(CE_STACK_MAX), _sZ1i = new Float64Array(CE_STACK_MAX);
const _sW1r = new Float64Array(CE_STACK_MAX), _sW1i = new Float64Array(CE_STACK_MAX);
const _sV0 = new Uint8Array(CE_STACK_MAX), _sV1 = new Uint8Array(CE_STACK_MAX);
const _sDep = new Uint32Array(CE_STACK_MAX);

const INPUT_SHAPES = Object.freeze({
    grid_cartesian: 0, grid_polar: 1, grid_logpolar: 2, grid_logcartesian: 3,
    grid_dots: 4, line: 7, circle: 8, ellipse: 9
});

const ROLE_GRID_HORIZONTAL = 1;
const ROLE_GRID_VERTICAL = 2;
const ROLE_GRID_VERTICAL_ZETA = 3;
const ROLE_POLAR_ANGULAR = 4;
const ROLE_POLAR_RADIAL = 5;
const ROLE_LOG_POLAR_ANGULAR = 6;
const ROLE_LOG_POLAR_RADIAL = 7;
const ROLE_GRID_DOTS = 8;
const ROLE_ARBITRARY = 9;
const ROLE_LINE_HORIZONTAL = 10;
const ROLE_LINE_VERTICAL = 11;
const ROLE_SHAPE_CURVE = 12;

// ---------------------------------------------------------------------------
// Single shared adaptive curve sampler (replaces planar.c)
// ---------------------------------------------------------------------------

function outcode(p, re, im) {
    return (re < p.boxX0 ? 1 : re > p.boxX1 ? 2 : 0) |
           (im < p.boxY0 ? 4 : im > p.boxY1 ? 8 : 0);
}

function projectMetric(p, re, im, out) {
    if (p.stereographic) {
        if (Math.max(Math.abs(re), Math.abs(im)) > 1e8) {
            out[0] = 0; out[1] = 1; out[2] = 0; return;
        }
        const r2 = re * re + im * im;
        const inv = 1 / (r2 + 1);
        out[0] = 2 * re * inv;
        out[1] = (r2 - 1) * inv;
        out[2] = 2 * im * inv;
    } else {
        out[0] = (re - p.anchorRe) * p.scaleX;
        out[1] = -(im - p.anchorIm) * p.scaleY;
        out[2] = 0;
    }
}

/**
 * Shared adaptive curve sampler used by 2D planar grids, polylines, 3D folds, and 3D manifolds.
 * Writes interleaved [x0, y0, x1, y1, ...] into outMapped (and optionally outSource)
 * with (NaN, NaN) breaks at discontinuities, poles, and branch cuts.
 */
export function adaptiveSampleCurve(evalPt, inputPoints, startIdx, inputCount, p, outSource, outMapped, capacity) {
    if (!inputCount || !capacity) return 0;
    const limit = p.budget && p.budget < capacity ? p.budget : capacity;
    let count = 0;
    let open = false;

    const emitPt = (zr, zi, wr, wi) => {
        if (!open && count > 0 && !Number.isNaN(outMapped[(count - 1) * 2])) {
            if (outSource) { outSource[count * 2] = NaN; outSource[count * 2 + 1] = NaN; }
            outMapped[count * 2] = NaN;
            outMapped[count * 2 + 1] = NaN;
            count++;
        }
        if (outSource) { outSource[count * 2] = zr; outSource[count * 2 + 1] = zi; }
        if (p.outputWorld) {
            outMapped[count * 2] = wr;
            outMapped[count * 2 + 1] = wi;
        } else {
            outMapped[count * 2] = p.originX + wr * p.scaleX;
            outMapped[count * 2 + 1] = p.originY - wi * p.scaleY;
        }
        count++;
        open = true;
    };

    const wBuf = _wBuf, aM = _aM, mM = _mM, bM = _bM;
    const sZ0r = _sZ0r, sZ0i = _sZ0i, sW0r = _sW0r, sW0i = _sW0i;
    const sZ1r = _sZ1r, sZ1i = _sZ1i, sW1r = _sW1r, sW1i = _sW1i;
    const sV0 = _sV0, sV1 = _sV1, sDep = _sDep;

    let hasPrev = false;
    let pzr = 0, pzi = 0, pwr = NaN, pwi = NaN, pv = 0;

    for (let i = 0; i < inputCount; i++) {
        const pt = inputPoints[startIdx + i];
        const zr = typeof pt?.re === 'number' ? pt.re : Number(pt?.re);
        const zi = typeof pt?.im === 'number' ? pt.im : Number(pt?.im);
        if (!Number.isFinite(zr) || !Number.isFinite(zi)) { hasPrev = false; open = false; continue; }
        const ok = evalPt(zr, zi, wBuf) && Number.isFinite(wBuf[0]) && Number.isFinite(wBuf[1]);
        const wr = ok ? wBuf[0] : NaN, wi = ok ? wBuf[1] : NaN, v = ok ? 1 : 0;
        if (!hasPrev) { hasPrev = true; pzr = zr; pzi = zi; pwr = wr; pwi = wi; pv = v; continue; }

        let sp = 1, spanSplits = 0;
        sZ0r[0] = pzr; sZ0i[0] = pzi; sW0r[0] = pwr; sW0i[0] = pwi;
        sZ1r[0] = zr; sZ1i[0] = zi; sW1r[0] = wr; sW1i[0] = wi;
        sV0[0] = pv; sV1[0] = v; sDep[0] = 0;
        pzr = zr; pzi = zi; pwr = wr; pwi = wi; pv = v;

        const pushSplit = (z0r, z0i, w0r, w0i, v0, zmr, zmi, wmr, wmi, vm, z1r, z1i, w1r, w1i, v1, depth) => {
            if (depth >= 8) spanSplits++;
            const nd = depth + 1;
            sZ0r[sp] = zmr; sZ0i[sp] = zmi; sW0r[sp] = wmr; sW0i[sp] = wmi;
            sZ1r[sp] = z1r; sZ1i[sp] = z1i; sW1r[sp] = w1r; sW1i[sp] = w1i;
            sV0[sp] = vm; sV1[sp] = v1; sDep[sp] = nd; sp++;
            sZ0r[sp] = z0r; sZ0i[sp] = z0i; sW0r[sp] = w0r; sW0i[sp] = w0i;
            sZ1r[sp] = zmr; sZ1i[sp] = zmi; sW1r[sp] = wmr; sW1i[sp] = wmi;
            sV0[sp] = v0; sV1[sp] = vm; sDep[sp] = nd; sp++;
        };

        while (sp > 0) {
            sp--;
            const z0r = sZ0r[sp], z0i = sZ0i[sp], w0r = sW0r[sp], w0i = sW0i[sp];
            const z1r = sZ1r[sp], z1i = sZ1i[sp], w1r = sW1r[sp], w1i = sW1i[sp];
            const v0 = sV0[sp], v1 = sV1[sp], depth = sDep[sp];
            const canSplit = spanSplits < CURVE.spanSplits && depth < p.maxDepth &&
                count + 8 < limit && sp + 2 <= CE_STACK_MAX;

            const zmr = 0.5 * (z0r + z1r), zmi = 0.5 * (z0i + z1i);
            const okm = evalPt(zmr, zmi, wBuf) && Number.isFinite(wBuf[0]) && Number.isFinite(wBuf[1]);
            const wmr = okm ? wBuf[0] : NaN, wmi = okm ? wBuf[1] : NaN, vm = okm ? 1 : 0;

            if (!v0 || !v1 || !vm) {
                if ((v0 || v1 || vm) && canSplit) pushSplit(z0r, z0i, w0r, w0i, v0, zmr, zmi, wmr, wmi, vm, z1r, z1i, w1r, w1i, v1, depth);
                else open = false;
                continue;
            }

            let cullAll = 0;
            if (p.useBoxCull) {
                const o0 = outcode(p, w0r, w0i), om = outcode(p, wmr, wmi), o1 = outcode(p, w1r, w1i);
                cullAll = o0 & om & o1;
                if (depth >= 1 && cullAll) { open = false; continue; }
                const lim = p.renderLimit;
                if ((o0 | o1) && (Math.abs(w0r) > lim || Math.abs(w0i) > lim || Math.abs(w1r) > lim || Math.abs(w1i) > lim || Math.abs(wmr) > lim || Math.abs(wmi) > lim)) {
                    if (canSplit) pushSplit(z0r, z0i, w0r, w0i, v0, zmr, zmi, wmr, wmi, vm, z1r, z1i, w1r, w1i, v1, depth);
                    else open = false;
                    continue;
                }
            }

            projectMetric(p, w0r, w0i, aM);
            projectMetric(p, wmr, wmi, mM);
            projectMetric(p, w1r, w1i, bM);
            const dx = bM[0] - aM[0], dy = bM[1] - aM[1], dz = bM[2] - aM[2];
            const lenSq = dx * dx + dy * dy + dz * dz;
            const u0 = mM[0] - aM[0], u1 = mM[1] - aM[1], u2 = mM[2] - aM[2];
            const dot = u0 * (bM[0] - mM[0]) + u1 * (bM[1] - mM[1]) + u2 * (bM[2] - mM[2]);
            const mx = mM[0] - 0.5 * (aM[0] + bM[0]), my = mM[1] - 0.5 * (aM[1] + bM[1]), mz = mM[2] - 0.5 * (aM[2] + bM[2]);
            const midSq = mx * mx + my * my + mz * mz;
            const cx = u1 * dz - u2 * dy, cy = u2 * dx - u0 * dz, cz = u0 * dy - u1 * dx;
            const perpSq = lenSq > 1e-18 ? (cx * cx + cy * cy + cz * cz) / lenSq : (u0 * u0 + u1 * u1 + u2 * u2);

            const subpixel = lenSq <= p.minSegmentSq && midSq <= p.minSegmentSq;
            if (!subpixel && !(perpSq <= p.toleranceSq && midSq <= p.toleranceSq * 16 && dot >= 0 && lenSq <= p.maxSegmentSq)) {
                if (canSplit) pushSplit(z0r, z0i, w0r, w0i, v0, zmr, zmi, wmr, wmi, vm, z1r, z1i, w1r, w1i, v1, depth);
                else open = false;
                continue;
            }

            if (count + 4 > limit) { open = false; break; }
            if (cullAll) { open = false; continue; }

            if (!open) emitPt(z0r, z0i, w0r, w0i);
            if (!subpixel) emitPt(zmr, zmi, wmr, wmi);
            emitPt(z1r, z1i, w1r, w1i);
        }
    }
    return count;
}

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

function makePlanarParams(x0, x1, y0, y1, ox, oy, sx, sy, limit, tolSq, maxSegSq, maxDepth, outputWorld, cap) {
    const px = (x1 - x0) * 0.35;
    const py = (y1 - y0) * 0.35;
    const clampedTol = Math.max(tolSq, CURVE.minTolSq);
    return {
        boxX0: x0 - px, boxX1: x1 + px, boxY0: y0 - py, boxY1: y1 + py,
        anchorRe: 0.5 * (x0 + x1), anchorIm: 0.5 * (y0 + y1),
        originX: ox, originY: oy, scaleX: sx, scaleY: sy,
        renderLimit: Math.max(limit, Math.max(
            Math.max(Math.abs(x0 - px), Math.abs(x1 + px)),
            Math.max(Math.abs(y0 - py), Math.abs(y1 + py))
        ) * 8),
        toleranceSq: clampedTol,
        maxSegmentSq: maxSegSq,
        minSegmentSq: Math.max(CURVE.minSegSq, clampedTol),
        maxDepth,
        budget: cap > CURVE.maxBudget ? CURVE.maxBudget : cap,
        outputWorld,
        useBoxCull: true,
        stereographic: false
    };
}

export function buildNativePlanarLines(options) {
    if (!Array.isArray(options.lines) || !options.lines.length) return [];
    requirePlanarOpts(options);
    const evalPt = compileMapEvaluator(options.map);
    const n = options.lines.length;
    const starts = new Array(n);
    const ends = new Array(n);
    const counts = new Uint32Array(n);
    for (let i = 0; i < n; i++) {
        const line = options.lines[i];
        counts[i] = requireIntIn(line.sampleCount, 1, CURVE.totalCap, `Native planar line ${i} sample count`);
        starts[i] = requireFiniteComplex(line.start, `Native planar line ${i} start`);
        ends[i] = requireFiniteComplex(line.end, `Native planar line ${i} end`);
    }
    const outCap = Math.min(CURVE.totalCap, Math.max(CURVE.maxBudget, n * 16384));
    let total = 0;
    const results = new Array(n);
    for (let i = 0; i < n; i++) {
        const rem = outCap - total;
        const fair = Math.floor(rem / (n - i));
        if (fair < 4) { results[i] = new Float64Array(); continue; }
        const sc = counts[i];
        const seeds = sc < 64 ? 64 : sc > 256 ? 256 : sc;
        const seedPts = new Array(seeds + 1);
        const sRe = starts[i].re, sIm = starts[i].im, eRe = ends[i].re, eIm = ends[i].im;
        for (let k = 0; k <= seeds; k++) {
            const t = k / seeds;
            seedPts[k] = k === seeds
                ? { re: eRe, im: eIm }
                : { re: sRe + (eRe - sRe) * t, im: sIm + (eIm - sIm) * t };
        }
        const p = makePlanarParams(
            options.visXMin, options.visXMax, options.visYMin, options.visYMax,
            0, 0, options.scaleX, options.scaleY, options.renderLimit, options.toleranceSq,
            options.toleranceSq >= 0.2 ? 1024 : 144, options.toleranceSq >= 0.2 ? 12 : 18,
            true, fair
        );
        const buf = new Float64Array(Math.min(fair, p.budget) * 2);
        const cnt = adaptiveSampleCurve(evalPt, seedPts, 0, seeds + 1, p, null, buf, buf.length / 2);
        total += cnt;
        results[i] = buf.slice(0, cnt * 2);
    }
    return results;
}

export function buildNativePlanarPolyline(options) {
    if (!Array.isArray(options.points) || !options.points.length) return new Float64Array();
    const maxDepth = requireIntIn(options.maxDepth, 0, CURVE.maxDepth, 'Native planar-polyline subdivision depth');
    requirePlanarOpts(options);
    requireFiniteNumber(options.originX, 'Native planar-polyline x origin');
    requireFiniteNumber(options.originY, 'Native planar-polyline y origin');
    requirePosNum(options.maxSegmentSq, 'Native planar-polyline segment limit');
    const n = options.points.length;
    const limit = CURVE.totalCap;
    if (n * 2 - 1 > limit) throw new Error('Native planar polyline input exceeds the one-million-point output budget.');
    const evalPt = compileMapEvaluator(options.map);
    const outCap = Math.min(limit, Math.max(16384, n * 16));
    const p = makePlanarParams(
        options.visXMin, options.visXMax, options.visYMin, options.visYMax,
        options.originX, options.originY, options.scaleX, options.scaleY,
        options.renderLimit, options.toleranceSq, options.maxSegmentSq, maxDepth,
        false, outCap
    );
    const buf = new Float64Array(Math.min(outCap, p.budget) * 2);
    const cnt = adaptiveSampleCurve(evalPt, options.points, 0, n, p, null, buf, buf.length / 2);
    return buf.slice(0, cnt * 2);
}

export function buildNativeManifoldCurves(options) {
    if (!Array.isArray(options.curves) || !options.curves.length) return [];
    const boundLimit = requirePosNum(options.boundLimit, 'Native manifold bound limit');
    const tolSq = requirePosNum(options.toleranceSq, 'Native manifold tolerance');
    const maxSegSq = requirePosNum(options.maxSegmentSq, 'Native manifold segment limit');
    requirePosNum(options.jumpThresholdSq, 'Native manifold jump threshold');
    const maxDepth = requireIntIn(options.maxDepth, 0, CURVE.manifoldDepth, 'Native manifold subdivision depth');
    requireBool(options.stereographic, 'Native manifold stereographic');
    requireBool(options.hasBranchCuts, 'Native manifold hasBranchCuts');
    requireFiniteNumber(options.branchCutAngle, 'Native manifold branch-cut angle');

    const evalPt = compileMapEvaluator(options.map);
    const n = options.curves.length;
    const outCap = Math.min(CURVE.manifoldCap, Math.max(8192, n * 2048));
    let total = 0;
    const results = new Array(n);
    const stereo = Boolean(options.stereographic);

    for (let c = 0; c < n; c++) {
        const pts = options.curves[c];
        if (!Array.isArray(pts) || !pts.length) { results[c] = new Float64Array(); continue; }
        const rem = outCap - total;
        const fair = Math.floor(rem / (n - c));
        if (fair < 4) { results[c] = new Float64Array(); continue; }
        const budget = Math.min(fair, CURVE.manifoldBudget);
        const p = {
            boxX0: -boundLimit, boxX1: boundLimit, boxY0: -boundLimit, boxY1: boundLimit,
            anchorRe: 0, anchorIm: 0, originX: 0, originY: 0, scaleX: 1, scaleY: 1,
            renderLimit: stereo ? LIMITS.eps.maxAbs : boundLimit * 2,
            toleranceSq: tolSq, maxSegmentSq: maxSegSq,
            minSegmentSq: stereo ? 1e-6 : 1e-4,
            maxDepth, budget, outputWorld: true,
            useBoxCull: !stereo, stereographic: stereo
        };
        const buf = new Float64Array(budget * 2);
        const cnt = adaptiveSampleCurve(evalPt, pts, 0, pts.length, p, null, buf, budget);
        total += cnt;
        results[c] = buf.slice(0, cnt * 2);
    }
    return results;
}

// ---------------------------------------------------------------------------
// Input shapes & viewport grids (replaces shapes.c)
// ---------------------------------------------------------------------------

function makeSegmentPoints(x0, y0, x1, y1, segments) {
    const pts = new Array(segments + 1);
    const dx = (x1 - x0) / segments;
    const dy = (y1 - y0) / segments;
    for (let i = 0; i < segments; i++) pts[i] = { re: x0 + dx * i, im: y0 + dy * i };
    pts[segments] = { re: x1, im: y1 };
    return pts;
}

function makeCirclePoints(cx, cy, rx, ry, segments) {
    const pts = new Array(segments + 1);
    for (let i = 0; i <= segments; i++) {
        const angle = (TWO_PI * i) / segments;
        pts[i] = { re: cx + rx * Math.cos(angle), im: cy + ry * Math.sin(angle) };
    }
    return pts;
}

function extractArbitraryStrokes(points, closeArbitrary) {
    const lines = [];
    const n = points.length;
    let start = 0;
    while (start < n) {
        while (start < n && !(Number.isFinite(points[start]?.re) && Number.isFinite(points[start]?.im))) start++;
        let end = start;
        while (end < n && Number.isFinite(points[end]?.re) && Number.isFinite(points[end]?.im)) end++;
        if (end - start >= 2) {
            const stroke = [];
            for (let i = start; i < end; i++) stroke.push({ re: points[i].re, im: points[i].im });
            if (closeArbitrary && end - start > 2) {
                const first = points[start], last = points[end - 1];
                if (Math.hypot(last.re - first.re, last.im - first.im) > CURVE.shapeEps) {
                    stroke.push({ re: first.re, im: first.im });
                }
            }
            lines.push({ role: ROLE_ARBITRARY, points: stroke });
        }
        start = end + 1;
    }
    return lines;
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

    // Validate mapOptions upfront (preserves exact validation contract)
    const cfg = normalizeMapConfig(mapOptions);

    const xMin = Number(config.xRange?.[0]);
    const xMax = Number(config.xRange?.[1]);
    const yMin = Number(config.yRange?.[0]);
    const yMax = Number(config.yRange?.[1]);
    const centerRe = Number(config.a0);
    const centerIm = Number(config.b0);
    const circleR = Number(config.circleR);
    const ellipseA = Number(config.ellipseA);
    const ellipseB = Number(config.ellipseB);
    const zetaBlocked = config.currentFunction === 'zeta' && !config.zetaContinuationEnabled;
    const closeArbitrary = Boolean(config.arbitraryShapeClosed);

    const lines = [];
    if (shape === 0) {
        const samples = Math.max(2, Math.floor(curvePoints / 2));
        for (let i = 0; i <= density; i++) {
            const y = yMin + ((yMax - yMin) * i) / density;
            lines.push({ role: ROLE_GRID_HORIZONTAL, points: makeSegmentPoints(xMin, y, xMax, y, samples) });
        }
        for (let i = 0; i <= density; i++) {
            const x = xMin + ((xMax - xMin) * i) / density;
            const role = zetaBlocked && x <= 1 ? ROLE_GRID_VERTICAL_ZETA : ROLE_GRID_VERTICAL;
            lines.push({ role, points: makeSegmentPoints(x, yMin, x, yMax, samples) });
        }
    } else if (shape === 1 || shape === 2) {
        const maxR = Math.max(CURVE.shapeMinR, Math.max(Math.abs(xMin), Math.abs(xMax)), Math.max(Math.abs(yMin), Math.abs(yMax)));
        const angularCount = Math.max(4, density);
        const minLog = Math.log(CURVE.shapeLogMinR);
        const maxLog = Math.log(maxR);
        for (let l = 0; l < angularCount; l++) {
            const angle = (TWO_PI * l) / angularCount;
            const ca = Math.cos(angle), sa = Math.sin(angle);
            if (shape === 1) {
                lines.push({ role: ROLE_POLAR_ANGULAR, points: makeSegmentPoints(0, 0, maxR * ca, maxR * sa, curvePoints) });
            } else {
                const ratio = Math.exp((maxLog - minLog) / curvePoints);
                let radius = Math.exp(minLog);
                const pts = new Array(curvePoints + 1);
                for (let k = 0; k <= curvePoints; k++) {
                    pts[k] = { re: radius * ca, im: radius * sa };
                    radius *= ratio;
                }
                lines.push({ role: ROLE_LOG_POLAR_ANGULAR, points: pts });
            }
        }
        const circleCount = shape === 1 ? density : density + 1;
        const ratio = Math.exp((maxLog - minLog) / density);
        let logR = Math.exp(minLog);
        for (let i = 0; i < circleCount; i++) {
            const r = shape === 1 ? (maxR * (i + 1)) / density : logR;
            lines.push({
                role: shape === 1 ? ROLE_POLAR_RADIAL : ROLE_LOG_POLAR_RADIAL,
                points: makeCirclePoints(0, 0, r, r, curvePoints)
            });
            logR *= ratio;
        }
    } else if (shape === 3) {
        const samples = Math.max(2, Math.floor(curvePoints / 2));
        const xLim = Math.max(Math.abs(xMin), Math.abs(xMax), CURVE.shapeLogMinR * 2);
        const yLim = Math.max(Math.abs(yMin), Math.abs(yMax), CURVE.shapeLogMinR * 2);
        const logMin = Math.log(CURVE.shapeLogMinR);
        for (let i = 0; i <= density; i++) {
            const phase = i / density;
            const y = Math.exp(logMin + (Math.log(yLim) - logMin) * phase);
            lines.push({ role: ROLE_GRID_HORIZONTAL, points: makeSegmentPoints(xMin, y, xMax, y, samples) });
            lines.push({ role: ROLE_GRID_HORIZONTAL, points: makeSegmentPoints(xMin, -y, xMax, -y, samples) });
        }
        for (let i = 0; i <= density; i++) {
            const phase = i / density;
            const x = Math.exp(logMin + (Math.log(xLim) - logMin) * phase);
            lines.push({ role: zetaBlocked && x <= 1 ? ROLE_GRID_VERTICAL_ZETA : ROLE_GRID_VERTICAL, points: makeSegmentPoints(x, yMin, x, yMax, samples) });
            lines.push({ role: zetaBlocked && -x <= 1 ? ROLE_GRID_VERTICAL_ZETA : ROLE_GRID_VERTICAL, points: makeSegmentPoints(-x, yMin, -x, yMax, samples) });
        }
    } else if (shape === 4) {
        const pts = [];
        for (let row = 0; row <= density; row++) {
            const im = yMin + ((yMax - yMin) * row) / density;
            for (let col = 0; col <= density; col++) {
                pts.push({ re: xMin + ((xMax - xMin) * col) / density, im });
            }
        }
        lines.push({ role: ROLE_GRID_DOTS, points: pts });
    } else if (shape === 7) {
        lines.push({ role: ROLE_LINE_HORIZONTAL, points: makeSegmentPoints(xMin, centerIm, xMax, centerIm, curvePoints) });
        lines.push({ role: ROLE_LINE_VERTICAL, points: makeSegmentPoints(centerRe, yMin, centerRe, yMax, curvePoints) });
    } else if (shape === 8 || shape === 9) {
        lines.push({
            role: ROLE_SHAPE_CURVE,
            points: makeCirclePoints(centerRe, centerIm, shape === 8 ? circleR : ellipseA, shape === 8 ? circleR : ellipseB, curvePoints)
        });
    } else if (shape === 6) {
        return extractArbitraryStrokes(drawPoints, closeArbitrary);
    } else if (shape === 5) {
        const tMin = Number(config.arbitraryShapeTMin);
        const tMax = Number(config.arbitraryShapeTMax);
        const count = Math.max(32, curvePoints, density * 16);
        const evaluated = new Array(count + 1);
        const varsRe = new Float64Array(1);
        const varsIm = new Float64Array(1);
        const out = new Float64Array(2);
        for (let i = 0; i <= count; i++) {
            varsRe[0] = tMin + ((tMax - tMin) * i) / count;
            varsIm[0] = 0;
            const err = evalExpressionAt(cfg, exprProg.instructions, varsRe, varsIm, 1, 0, out);
            evaluated[i] = err === 0 ? { re: out[0], im: out[1] } : { re: NaN, im: NaN };
        }
        return extractArbitraryStrokes(evaluated, closeArbitrary);
    }
    return lines;
}

export function generateNativeViewportGridPixels(config) {
    const shape = config.currentInputShape === 'grid_cartesian' ? 0 : config.currentInputShape === 'grid_dots' ? 4 : -1;
    if (shape < 0) throw new Error(`Unsupported native viewport-grid shape: ${config.currentInputShape}.`);
    const density = requireIntIn(config.gridDensity, 1, Infinity, 'Native viewport-grid density');
    const curvePoints = requireIntIn(config.curvePoints, 2, Infinity, 'Native viewport-grid curve points');
    const w = requireIntIn(config.preciseViewport?.width, 1, Infinity, 'Native viewport-grid width');
    const h = requireIntIn(config.preciseViewport?.height, 1, Infinity, 'Native viewport-grid height');

    if (shape === 0) {
        const samples = Math.max(2, Math.floor(curvePoints / 2));
        const lines = [];
        for (let i = 0; i <= density; i++) {
            const y = (h * i) / density;
            const buf = new Float32Array((samples + 1) * 2);
            for (let k = 0; k <= samples; k++) {
                buf[k * 2] = (w * k) / samples;
                buf[k * 2 + 1] = y;
            }
            lines.push({ role: ROLE_GRID_HORIZONTAL, canvasPoints: buf });
        }
        for (let i = 0; i <= density; i++) {
            const x = (w * i) / density;
            const buf = new Float32Array((samples + 1) * 2);
            for (let k = 0; k <= samples; k++) {
                buf[k * 2] = x;
                buf[k * 2 + 1] = (h * k) / samples;
            }
            lines.push({ role: ROLE_GRID_VERTICAL, canvasPoints: buf });
        }
        return lines;
    }

    const buf = new Float32Array((density + 1) * (density + 1) * 2);
    let idx = 0;
    for (let row = 0; row <= density; row++) {
        const py = (h * row) / density;
        for (let col = 0; col <= density; col++) {
            buf[idx++] = (w * col) / density;
            buf[idx++] = py;
        }
    }
    return [{ role: ROLE_GRID_DOTS, canvasPoints: buf }];
}

export function generateNativeRadialSteps(mapOptions, domain, stepCount, curvePoints) {
    const steps = requireIntIn(stepCount, 0, Infinity, 'Native radial-step count');
    if (steps < 2) return [];
    const cp = requireIntIn(curvePoints, 24, Infinity, 'Native radial curve points');
    const [dMin, dMax] = requireFiniteRange([domain?.min, domain?.max], 'Native radial domain');
    const evalPt = compileMapEvaluator(mapOptions);
    const isZeta = evalPt.config.fnId === 16;
    const out = new Float64Array(2);
    const delta = dMax - dMin;
    const rings = [];
    for (let i = 0; i < steps; i++) {
        const x = dMin + (delta * i) / (steps - 1);
        if (isZeta && Math.abs(x - 1) < CURVE.shapeEps) continue;
        if (!evalPt(x, 0, out) || !Number.isFinite(out[0]) || !Number.isFinite(out[1])) continue;
        const radius = Math.hypot(out[0], out[1]);
        if (!(radius > 0)) continue;
        rings.push(makeCirclePoints(0, 0, radius, radius, cp));
    }
    return rings;
}

// ---------------------------------------------------------------------------
// Streamlines & Vector Fields (replaces vector_field.c)
// ---------------------------------------------------------------------------

function normalizeVector(re, im, inverse, out) {
    if (!Number.isFinite(re) || !Number.isFinite(im)) return false;
    let mag = Math.hypot(re, im);
    if (!Number.isFinite(mag) || !(mag > 0)) return false;
    if (inverse) {
        const invMag = 1 / mag;
        if (!Number.isFinite(invMag) || !(invMag > 0)) return false;
        out[0] = (re / mag) * invMag;
        out[1] = -(im / mag) * invMag;
        out[2] = invMag;
    } else {
        out[0] = re;
        out[1] = im;
        out[2] = mag;
    }
    return Number.isFinite(out[0]) && Number.isFinite(out[1]) && Number.isFinite(out[2]) && out[2] > 0;
}

export function traceNativeStreamlines(options) {
    if (!Array.isArray(options.seeds)) throw new Error('Native streamline seeds must be an array.');
    const maxSteps = requireIntIn(options.maxSteps, 1, SOLVER.streamlineMaxSteps, 'Native streamline step limit');
    const seedCount = options.seeds.length;
    if (!seedCount) return { points: new Float64Array(0), offsets: new Uint32Array(1) };
    const seeds = options.seeds.map((s, i) => requireFiniteComplex({ re: s?.x ?? s?.re, im: s?.y ?? s?.im }, `Native streamline seed ${i}`));
    const [xMin, xMax] = requireFiniteRange(options.xRange, 'Native streamline x range');
    const [yMin, yMax] = requireFiniteRange(options.yRange, 'Native streamline y range');
    const stepSize = requirePosNum(options.stepSize, 'Native streamline step size');
    const inverse = requireBool(options.inverse, 'Native streamline inverse');

    const evalPt = compileMapEvaluator(options.map);
    const val = new Float64Array(2);
    const v1 = new Float64Array(3);
    const v2 = new Float64Array(3);

    const offsets = new Uint32Array(seedCount + 1);
    let cap = Math.max(64, Math.min(seedCount * Math.min(maxSteps, 64), 65536));
    let buf = new Float64Array(cap * 3);
    let count = 0;

    const halfStep = stepSize * 0.5;
    const loopSq = (stepSize * 0.75) * (stepSize * 0.75);
    const minMoveSq = (stepSize * 1e-6) * (stepSize * 1e-6);

    for (let s = 0; s < seedCount; s++) {
        offsets[s] = count;
        const sx0 = seeds[s].re, sy0 = seeds[s].im;
        let x = sx0, y = sy0;
        for (let step = 0; step < maxSteps; step++) {
            if (!Number.isFinite(x) || !Number.isFinite(y) || x < xMin || x > xMax || y < yMin || y > yMax) break;
            if (!evalPt(x, y, val) || !normalizeVector(val[0], val[1], inverse, v1)) break;
            if (count >= cap) {
                cap *= 2;
                const next = new Float64Array(cap * 3);
                next.set(buf);
                buf = next;
            }
            const o = count * 3;
            buf[o] = x;
            buf[o + 1] = y;
            buf[o + 2] = v1[2];
            count++;

            if (step > 6) {
                const dx0 = x - sx0, dy0 = y - sy0;
                if (dx0 * dx0 + dy0 * dy0 < loopSq) break;
            }
            const k1Mag = v1[2];
            const midX = x + (v1[0] / k1Mag) * halfStep;
            const midY = y + (v1[1] / k1Mag) * halfStep;
            if (!evalPt(midX, midY, val) || !normalizeVector(val[0], val[1], inverse, v2)) break;
            const dx = (v2[0] / v2[2]) * stepSize;
            const dy = (v2[1] / v2[2]) * stepSize;
            if (dx * dx + dy * dy < minMoveSq) break;
            x += dx;
            y += dy;
        }
    }
    offsets[seedCount] = count;
    return { points: buf.slice(0, count * 3), offsets };
}

export function buildNativeVectorField(options) {
    const density = requireIntIn(options.density, 1, SOLVER.vectorDensityMax, 'Native vector-field density');
    const [xMin, xMax] = requireFiniteRange(options.xRange, 'Native vector-field x range');
    const [yMin, yMax] = requireFiniteRange(options.yRange, 'Native vector-field y range');
    const inverse = requireBool(options.inverse, 'Native vector-field inverse');

    const evalPt = compileMapEvaluator(options.map);
    const dx = (xMax - xMin) / density;
    const dy = (yMax - yMin) / density;
    const val = new Float64Array(2);
    const vec = new Float64Array(3);
    const buf = new Float64Array((density + 1) * (density + 1) * 5);
    let cursor = 0;

    for (let col = 0; col <= density; col++) {
        const x = xMin + col * dx;
        for (let row = 0; row <= density; row++) {
            const y = yMin + row * dy;
            if (evalPt(x, y, val) && normalizeVector(val[0], val[1], inverse, vec)) {
                buf[cursor++] = x;
                buf[cursor++] = y;
                buf[cursor++] = vec[0];
                buf[cursor++] = vec[1];
                buf[cursor++] = vec[2];
            }
        }
    }
    return buf.slice(0, cursor);
}

// ---------------------------------------------------------------------------
// Tissot indicatrices (replaces tissot.c)
// ---------------------------------------------------------------------------

function buildTissotArrow(start, end, radius) {
    const dx = end.re - start.re;
    const dy = end.im - start.im;
    const length = Math.hypot(dx, dy);
    if (!(length > 0) || !Number.isFinite(length)) return [];
    const headLen = Math.min(length * 0.38, radius * 1.2);
    const ux = dx / length;
    const uy = dy / length;
    const bx = end.re - ux * headLen;
    const by = end.im - uy * headLen;
    const wing = headLen * 0.58;
    return [
        { re: bx - uy * wing, im: by + ux * wing },
        { re: end.re, im: end.im },
        { re: bx + uy * wing, im: by - ux * wing }
    ];
}

export function buildNativeTissot(options) {
    const density = requireIntIn(options.density, 1, Infinity, 'Native Tissot density');
    const segments = requireIntIn(options.segments, 3, Infinity, 'Native Tissot segment count');
    const [xMin, xMax] = requireFiniteRange(options.xRange, 'Native Tissot x range');
    const [yMin, yMax] = requireFiniteRange(options.yRange, 'Native Tissot y range');

    const evalPt = compileMapEvaluator(options.map);
    const cols = Math.max(4, Math.min(10, Math.round(density * 0.48)));
    const spanX = xMax - xMin;
    const spanY = yMax - yMin;
    const radius = Math.min(Math.abs(spanX), Math.abs(spanY)) / (cols * 8);

    const v0 = new Float64Array(2);
    const xl = new Float64Array(2), xr = new Float64Array(2);
    const yl = new Float64Array(2), yr = new Float64Array(2);
    const out = [];

    for (let row = 1; row < cols; row++) {
        const im = yMin + (row / cols) * spanY;
        for (let col = 1; col < cols; col++) {
            const re = xMin + (col / cols) * spanX;
            if (!evalPt(re, im, v0)) continue;
            const scale = Math.max(Math.abs(re), Math.abs(im));
            const h = Math.min(radius * 1e-2, 1e-6 * Math.max(radius, scale));
            if (!(h > 0) || !Number.isFinite(h)) continue;
            if (!evalPt(re - h, im, xl) || !evalPt(re + h, im, xr) ||
                !evalPt(re, im - h, yl) || !evalPt(re, im + h, yr)) continue;
            const dfDxRe = ((xr[0] - xl[0]) * 0.5) / h;
            const dfDxIm = ((xr[1] - xl[1]) * 0.5) / h;
            const dfDyRe = ((yr[0] - yl[0]) * 0.5) / h;
            const dfDyIm = ((yr[1] - yl[1]) * 0.5) / h;
            if (!Number.isFinite(dfDxRe) || !Number.isFinite(dfDxIm) ||
                !Number.isFinite(dfDyRe) || !Number.isFinite(dfDyIm)) continue;

            const sourceCenter = { re, im };
            const mappedCenter = { re: v0[0], im: v0[1] };
            const derivMag = Math.max(Math.hypot(dfDxRe, dfDxIm), Math.hypot(dfDyRe, dfDyIm));
            const outputRadius = derivMag * radius;
            const sourceCircle = new Array(segments + 1);
            const mappedCircle = new Array(segments + 1);
            for (let i = 0; i <= segments; i++) {
                const angle = (i / segments) * TWO_PI;
                const ox = radius * Math.cos(angle);
                const oy = radius * Math.sin(angle);
                sourceCircle[i] = { re: re + ox, im: im + oy };
                mappedCircle[i] = {
                    re: mappedCenter.re + dfDxRe * ox + dfDyRe * oy,
                    im: mappedCenter.im + dfDxIm * ox + dfDyIm * oy
                };
            }
            const sourceSpoke = [sourceCenter, { re: re + radius, im }];
            const mappedSpoke = [mappedCenter, { re: mappedCenter.re + dfDxRe * radius, im: mappedCenter.im + dfDxIm * radius }];
            out.push({
                sourceCenter, mappedCenter,
                inputRadius: radius, outputRadius,
                sourceCircle, mappedCircle,
                sourceSpoke, mappedSpoke,
                sourceArrowhead: buildTissotArrow(sourceSpoke[0], sourceSpoke[1], radius),
                mappedArrowhead: buildTissotArrow(mappedSpoke[0], mappedSpoke[1], outputRadius),
                isCritical: derivMag <= 1e-8
            });
        }
    }
    return out;
}
