import * as engine from './complex-engine.js';

const TWO_PI = Math.PI * 2;
const isFiniteComplex = v => Boolean(v && Number.isFinite(v.re) && Number.isFinite(v.im));

function buildPlanarFrame(payload) {
    const {
        mapOptions, win, scaleX, scaleY, renderLimit, jumpThresholdSq, toleranceSq,
        maxSegmentSq, maxDepth, hasBranchCuts, branchCutAngle, items
    } = payload;

    const results = new Array(items.length).fill(null);
    const linearItems = [];
    const linearIndices = [];
    for (let i = 0; i < items.length; i++) {
        if (items[i]?.kind === 'linear') {
            linearItems.push(items[i]);
            linearIndices.push(i);
        }
    }
    if (linearItems.length) {
        const geoms = engine.buildNativePlanarLines({
            map: mapOptions,
            lines: linearItems.map(it => ({ start: it.start, end: it.end, sampleCount: it.sampleCount })),
            visXMin: win.visXMin, visXMax: win.visXMax, visYMin: win.visYMin, visYMax: win.visYMax,
            scaleX, scaleY, renderLimit, jumpThresholdSq, toleranceSq, hasBranchCuts, branchCutAngle
        });
        for (let k = 0; k < linearIndices.length; k++) {
            results[linearIndices[k]] = { kind: 'world', points: geoms[k] };
        }
    }

    for (let i = 0; i < items.length; i++) {
        const it = items[i];
        if (!it || it.kind === 'linear') continue;
        if (it.kind === 'polyline') {
            const pts = engine.buildNativePlanarPolyline({
                map: mapOptions, points: it.points,
                visXMin: win.visXMin, visXMax: win.visXMax, visYMin: win.visYMin, visYMax: win.visYMax,
                originX: -win.anchorRe * scaleX, originY: win.anchorIm * scaleY,
                scaleX, scaleY, renderLimit, jumpThresholdSq, toleranceSq, maxSegmentSq,
                maxDepth, hasBranchCuts, branchCutAngle
            });
            results[i] = { kind: 'anchored', points: pts };
        } else if (it.kind === 'dots') {
            const ev = engine.evaluateNativePoints(mapOptions, it.points);
            const packed = new Float64Array(ev.values.length * 2);
            for (let k = 0; k < ev.values.length; k++) {
                packed[k * 2] = ev.valid[k] ? ev.values[k].re : NaN;
                packed[k * 2 + 1] = ev.valid[k] ? ev.values[k].im : NaN;
            }
            results[i] = { kind: 'dots', points: packed };
        } else if (it.kind === 'precise-curve') {
            results[i] = { kind: 'canvas', points: engine.buildNativePreciseCurve(it.options) };
        } else if (it.kind === 'precise-pixels') {
            results[i] = { kind: 'canvas', points: engine.projectNativePrecisePixels(it.options, it.pixels) };
        } else if (it.kind === 'precise-pixels-canvas') {
            results[i] = { kind: 'canvas', points: engine.projectNativePrecisePixelsToCanvas(it.options, it.pixels) };
        } else if (it.kind === 'precise-values') {
            results[i] = { kind: 'canvas', points: engine.projectNativeValuesToPrecise(it.options, it.points) };
        }
    }
    return { isConstant: false, constantValue: null, results };
}

function buildManifoldFrame(payload) {
    const curves = payload.curves?.length
        ? engine.buildNativeManifoldCurves(payload.curveOptions)
        : [];
    const dots = (payload.dotSets || []).map(pts => {
        if (!payload.mapPoints) return pts;
        const ev = engine.evaluateNativePoints(payload.mapOptions, pts);
        return ev.values.filter((v, i) => ev.valid[i] && isFiniteComplex(v));
    });
    return { curves, dots };
}

function winding(values, valid, start, count) {
    for (let i = 0; i < count; i++) if (!valid[start + i]) return null;
    let prev = Math.atan2(values[start + count - 1].im, values[start + count - 1].re), total = 0;
    for (let i = 0; i < count; i++) {
        const v = values[start + i];
        if (v.re === 0 && v.im === 0) return null;
        const angle = Math.atan2(v.im, v.re);
        let d = angle - prev;
        if (d > Math.PI) d -= TWO_PI; else if (d < -Math.PI) d += TWO_PI;
        total += d; prev = angle;
    }
    const turns = total / TWO_PI, integer = Math.round(turns);
    return Math.abs(turns - integer) <= 0.08 ? integer : null;
}

function uniquePoints(points, dist) {
    const out = [];
    for (const p of points) if (!out.some(o => Math.hypot(o.re - p.re, o.im - p.im) <= dist)) out.push(p);
    return out;
}

function certifyCandidates(map, candidates, allCandidates, sign, span) {
    if (!candidates.length) return [];
    const samples = 48, points = [];
    const radii = candidates.map(c => {
        let r = span / 300;
        for (const o of allCandidates) {
            const d = Math.hypot(c.re - o.re, c.im - o.im);
            if (d > 0) r = Math.min(r, d / 3);
        }
        return Math.max(span * 1e-7, r);
    });
    candidates.forEach((c, i) => {
        for (const scale of [1, 0.5]) {
            for (let s = 0; s < samples; s++) {
                const a = (s / samples) * TWO_PI;
                points.push({ re: c.re + radii[i] * scale * Math.cos(a), im: c.im + radii[i] * scale * Math.sin(a) });
            }
        }
    });
    const ev = engine.evaluateNativePoints(map, points);
    return candidates.flatMap((c, i) => {
        const off = i * samples * 2;
        const outer = winding(ev.values, ev.valid, off, samples);
        const inner = winding(ev.values, ev.valid, off + samples, samples);
        return outer !== null && outer === inner && Math.sign(outer) === sign
            ? [{ ...c, order: Math.abs(outer), analysisRadius: radii[i] * 0.5 }]
            : [];
    });
}

const inRange = (p, xr, yr, pad) => p.re >= xr[0] - pad && p.re <= xr[1] + pad && p.im >= yr[0] - pad && p.im <= yr[1] + pad;

function computeCriticalPointsTask({ map, dMap, xRange, yRange, density, span, merge }) {
    const raw = engine.findNativePreimages({ map: dMap, target: { re: 0, im: 0 }, xRange, yRange, density, maxIterations: 30 });
    const certified = certifyCandidates(dMap, raw, raw, 1, span);
    const criticalPoints = uniquePoints(certified.filter(p => inRange(p, xRange, yRange, merge)), merge)
        .map(({ analysisRadius: _, ...p }) => p);
    const ev = engine.evaluateNativePoints(map, criticalPoints);
    const criticalValues = ev.values.map((v, i) => (ev.valid[i] ? v : { re: NaN, im: NaN }));
    return { criticalPoints, criticalValues };
}

function computeZerosAndPolesTask({ map, baseMap, planZeros, planPoles, xRange, yRange, density, candDist, span, merge, addTrivialZetaZeros, certZeroPoly }) {
    const search = (inverseOutput, m = map) => engine.findNativePreimages({
        map: m, target: { re: 0, im: 0 }, xRange, yRange, density, maxIterations: 30, inverseOutput
    });
    let zeroCands = planZeros ?? search(false);
    if (certZeroPoly) zeroCands = uniquePoints(zeroCands, candDist);
    let poleCands = planPoles ?? search(true);
    if (baseMap) poleCands = uniquePoints([...search(true, baseMap), ...poleCands], candDist);

    const all = [...zeroCands, ...poleCands];
    let zeros = (planZeros === null || certZeroPoly) ? certifyCandidates(map, zeroCands, all, 1, span) : zeroCands;
    const poles = planPoles === null ? certifyCandidates(map, poleCands, all, -1, span) : poleCands;

    if (addTrivialZetaZeros && yRange[0] - merge <= 0 && yRange[1] + merge >= 0) {
        const startEven = Math.min(-2, 2 * Math.floor(xRange[1] / 2));
        const endEven = Math.max(Math.ceil(xRange[0]), startEven - 4096);
        for (let r = startEven; r >= endEven; r -= 2) {
            zeros = zeros.filter(p => Math.hypot(p.re - r, p.im) > candDist);
            zeros.push({ re: r, im: 0, order: 1 });
        }
    }
    return {
        zeros: uniquePoints(zeros.filter(p => inRange(p, xRange, yRange, merge)), merge)
            .map(({ analysisRadius: _, ...p }) => ({ ...p, type: 'zero', order: p.order ?? 1, residue: null })),
        poles: uniquePoints(poles.filter(p => inRange(p, xRange, yRange, merge)), merge).map(p => {
            const residue = p.residue ?? engine.estimateNativeResidue(map, p, p.analysisRadius, 160);
            const { analysisRadius: _, ...rest } = p;
            return { ...rest, type: 'pole', order: p.order ?? 1, residue };
        })
    };
}

function computeCauchyIntegralTask({ map, pointSets, maxSteps }) {
    let integral = { re: 0, im: 0 };
    for (const initialPoints of pointSets) {
        let points = initialPoints, prev = null, found = null;
        while (points.length <= maxSteps) {
            const analysis = engine.analyzeNativeContour(map, points);
            if (analysis.status & 1) { found = null; break; }
            const tolRe = 5e-4 * Math.max(1, Math.abs(analysis.integral.re));
            const tolIm = 5e-4 * Math.max(1, Math.abs(analysis.integral.im));
            if (prev && Math.abs(analysis.integral.re - prev.re) <= tolRe && Math.abs(analysis.integral.im - prev.im) <= tolIm) {
                found = analysis.integral;
                break;
            }
            prev = analysis.integral;
            points = points.flatMap((p, i) => i === points.length - 1 ? [p] : [p, { re: (p.re + points[i + 1].re) / 2, im: (p.im + points[i + 1].im) / 2 }]);
        }
        if (!found) return { integral: null };
        integral = { re: integral.re + found.re, im: integral.im + found.im };
    }
    return { integral };
}

function scaleSigned(value, scale, halfExtent) {
    return (value / Math.max(1e-10, scale)) * halfExtent;
}

function normCompScale(samples, comp) {
    const vals = samples.filter(s => isFiniteComplex(s.output)).map(s => Math.abs(s.output[comp])).sort((a, b) => a - b);
    if (!vals.length || vals[vals.length - 1] <= 1e-10) return 1;
    const maxV = vals[vals.length - 1];
    const robust = Math.max(1e-10, (vals[Math.floor((vals.length - 1) * 0.9)] || maxV) * 1.2);
    return maxV <= robust * 1.35 ? maxV : robust;
}

function adaptiveGraphSamples(inputSamples, mapOptions, { inputHalf, outputHalf, depthHalf, maxDepth = 7 }, sharedScales = null) {
    if (!inputSamples.length) return { samples: [], reScale: 1, imScale: 1 };
    const ev = engine.evaluateNativePoints(mapOptions, inputSamples);
    const seeds = inputSamples.map((input, i) => ({
        input: { re: input.re, im: input.im },
        output: ev.valid[i] ? ev.values[i] : { re: NaN, im: NaN },
        t: inputSamples.length <= 1 ? 0 : i / (inputSamples.length - 1)
    }));
    const reScale = sharedScales?.reScale ?? normCompScale(seeds, 're');
    const imScale = sharedScales?.imScale ?? normCompScale(seeds, 'im');
    if (seeds.length < 2 || maxDepth <= 0) return { samples: seeds, reScale, imScale };

    const clipY = outputHalf * 1.15, clipZ = depthHalf * 1.15;
    const proj = s => !isFiniteComplex(s.output) ? null : [
        -inputHalf + (2 * inputHalf) * s.t,
        scaleSigned(s.output.re, reScale, outputHalf),
        scaleSigned(s.output.im, imScale, depthHalf)
    ];

    const out = [];
    const tolSq = 0.0009, maxSegSq = 0.36;
    let open = false;
    const pushBreak = (input, t) => {
        if (open) { out.push({ input: { ...input }, output: { re: NaN, im: NaN }, t }); open = false; }
    };

    for (let i = 1; i < seeds.length; i++) {
        const stack = [{ a: seeds[i - 1], b: seeds[i], depth: 0 }];
        let spanSplits = 0;
        while (stack.length) {
            const { a, b, depth } = stack.pop();
            const pa = proj(a), pb = proj(b);
            const canSplit = depth < maxDepth && out.length < 4096 && spanSplits < 256;
            const zm = { re: (a.input.re + b.input.re) * 0.5, im: (a.input.im + b.input.im) * 0.5 };
            const me = engine.evaluateNativePoints(mapOptions, [zm]);
            const m = { input: zm, output: me.valid[0] ? me.values[0] : { re: NaN, im: NaN }, t: (a.t + b.t) * 0.5 };
            const pm = proj(m);
            if (!pa || !pb || !pm) {
                if ((pa || pb || pm) && canSplit) {
                    spanSplits++;
                    stack.push({ a: m, b, depth: depth + 1 }, { a, b: m, depth: depth + 1 });
                } else pushBreak(zm, m.t);
                continue;
            }
            const yOffSame = (pa[1] > clipY && pb[1] > clipY && pm[1] > clipY) || (pa[1] < -clipY && pb[1] < -clipY && pm[1] < -clipY);
            const zOffSame = (pa[2] > clipZ && pb[2] > clipZ && pm[2] > clipZ) || (pa[2] < -clipZ && pb[2] < -clipZ && pm[2] < -clipZ);
            if (yOffSame && zOffSame) {
                if (!open) { out.push(a); open = true; }
                out.push(b);
                continue;
            }
            const dx = pb[0] - pa[0], dy = yOffSame ? 0 : pb[1] - pa[1], dz = zOffSame ? 0 : pb[2] - pa[2];
            const lenSq = dx * dx + dy * dy + dz * dz;
            const u0 = pm[0] - pa[0], u1 = yOffSame ? 0 : pm[1] - pa[1], u2 = zOffSame ? 0 : pm[2] - pa[2];
            const v0 = pb[0] - pm[0], v1 = yOffSame ? 0 : pb[1] - pm[1], v2 = zOffSame ? 0 : pb[2] - pm[2];
            const dot = u0 * v0 + u1 * v1 + u2 * v2;
            const mx = pm[0] - 0.5 * (pa[0] + pb[0]), my = yOffSame ? 0 : pm[1] - 0.5 * (pa[1] + pb[1]), mz = zOffSame ? 0 : pm[2] - 0.5 * (pa[2] + pb[2]);
            const midSq = mx * mx + my * my + mz * mz;
            const cx = u1 * dz - u2 * dy, cy = u2 * dx - u0 * dz, cz = u0 * dy - u1 * dx;
            const perpSq = lenSq > 1e-18 ? (cx * cx + cy * cy + cz * cz) / lenSq : (u0 * u0 + u1 * u1 + u2 * u2);
            const sub = lenSq <= tolSq && midSq <= tolSq;
            const smooth = sub || (perpSq <= tolSq && midSq <= tolSq * 16 && dot >= 0 && lenSq <= maxSegSq);
            if (!smooth) {
                if (canSplit) {
                    spanSplits++;
                    stack.push({ a: m, b, depth: depth + 1 }, { a, b: m, depth: depth + 1 });
                } else pushBreak(zm, m.t);
                continue;
            }
            if (!open) { out.push(a); open = true; }
            if (!sub) out.push(m);
            out.push(b);
        }
    }
    return { samples: out, reScale, imScale };
}

function computeGraphCurvesTask({ mapOptions, curves, anchors, dims }) {
    let sharedScales = null;
    const results = curves.map((pts, i) => {
        const res = adaptiveGraphSamples(pts, mapOptions, dims, i > 0 ? sharedScales : null);
        if (i === 0 && dims?.lockScaleToFirst) sharedScales = { reScale: res.reScale, imScale: res.imScale };
        return res.samples;
    });
    const anchorOutputs = anchors?.length ? engine.evaluateNativePoints(mapOptions, anchors) : null;
    return {
        curves: results,
        anchorOutputs: anchorOutputs
            ? anchorOutputs.values.map((v, i) => (anchorOutputs.valid[i] ? v : { re: NaN, im: NaN }))
            : []
    };
}

function evaluateProbeInfoTask({ mapOptions, derivOptions, point }) {
    const valRes = engine.evaluateNativePoints(mapOptions, [point]);
    const value = valRes.valid[0] ? valRes.values[0] : { re: NaN, im: NaN };
    let derivative = { re: NaN, im: NaN };
    if (isFiniteComplex(value)) {
        const dRes = engine.evaluateNativePoints(derivOptions, [point]);
        derivative = dRes.valid[0] ? dRes.values[0] : { re: NaN, im: NaN };
    }
    return { value, derivative };
}

function computeNavFrameTask({
    mapOptions, position, trail, win, scaleX, scaleY, renderLimit,
    jumpThresholdSq, toleranceSq, maxSegmentSq, maxDepth, hasBranchCuts, branchCutAngle
}) {
    const posRes = engine.evaluateNativePoints(mapOptions, [position]);
    const mappedPosition = posRes.valid[0] ? posRes.values[0] : { re: NaN, im: NaN };
    let mappedTrail = null;
    if (Array.isArray(trail) && trail.length >= 2 && win) {
        mappedTrail = engine.buildNativePlanarPolyline({
            map: mapOptions, points: trail,
            visXMin: win.visXMin, visXMax: win.visXMax, visYMin: win.visYMin, visYMax: win.visYMax,
            originX: -win.anchorRe * scaleX, originY: win.anchorIm * scaleY,
            scaleX, scaleY, renderLimit, jumpThresholdSq, toleranceSq, maxSegmentSq,
            maxDepth, hasBranchCuts, branchCutAngle
        });
    }
    return { mappedPosition, mappedTrail, anchorRe: win?.anchorRe ?? 0, anchorIm: win?.anchorIm ?? 0 };
}

function buildRasterManifoldTask({ mapOptions, xMin, yMin, width, height, res, edgeSegs }) {
    const stride = res + 1;
    const gridInputs = [];
    for (let j = 0; j <= res; j++) {
        const y = yMin + (j / res) * height;
        for (let i = 0; i <= res; i++) gridInputs.push({ re: xMin + (i / res) * width, im: y });
    }
    const edges = [
        Array.from({ length: edgeSegs + 1 }, (_, k) => ({ re: xMin + (k / edgeSegs) * width, im: yMin })),
        Array.from({ length: edgeSegs + 1 }, (_, k) => ({ re: xMin + width, im: yMin + (k / edgeSegs) * height })),
        Array.from({ length: edgeSegs + 1 }, (_, k) => ({ re: xMin + width - (k / edgeSegs) * width, im: yMin + height })),
        Array.from({ length: edgeSegs + 1 }, (_, k) => ({ re: xMin, im: yMin + height - (k / edgeSegs) * height }))
    ];
    const gridEv = engine.evaluateNativePoints(mapOptions, gridInputs);
    const edgeEv = edges.map(pts => engine.evaluateNativePoints(mapOptions, pts));
    return {
        gridValues: gridEv.values,
        gridValid: gridEv.valid,
        edgeValues: edgeEv.map(e => e.values),
        edgeValid: edgeEv.map(e => e.valid),
        stride
    };
}

export const WORKER_TASKS = Object.freeze({
    buildPlanarFrame,
    buildManifoldFrame,
    computeCriticalPointsTask,
    computeZerosAndPolesTask,
    computeCauchyIntegralTask,
    computeGraphCurvesTask,
    evaluateProbeInfoTask,
    computeNavFrameTask,
    buildRasterManifoldTask
});

export function runNativeTask(method, args) {
    const fn = WORKER_TASKS[method] || engine[method];
    if (typeof fn !== 'function') throw new Error(`Unknown native compute task: ${method}`);
    return fn(...args);
}
