import { state as appState, zPlaneParams } from '../store/state.js';
import { runtime } from '../store/runtime.js';
import { requestUiRedraw } from './redraw-scheduler.js';
import {
    COLOR_PROBE_MARKER, COLOR_PROBE_NEIGHBORHOOD, COLOR_CAUCHY_CONTOUR_Z, COLOR_CAUCHY_CONTOUR_W,
    COLOR_PARTICLE, COLOR_FOCI, COLOR_PROBE_CONFORMAL_LINE_W_H, COLOR_PROBE_CONFORMAL_LINE_W_V,
    COLOR_PROBE_CONFORMAL_LINE_Z_H, COLOR_PROBE_CONFORMAL_LINE_Z_V,
    STREAMLINE_COLOR_MIN_MAG, STREAMLINE_COLOR_MAX_MAG
} from '../constants/colors.js';
import { getCanvasTextColor } from '../frontend/theme.js';
import { TWO_PI, DEFAULT_POINTS_PER_LINE, PROBE_CROSSHAIR_SIZE_FACTOR } from '../constants/numerical.js';
import { LINE_WIDTH_NORMAL, PARTICLE_RADIUS } from '../constants/rendering.js';
import { mapToCanvasCoords } from '../utils/canvas-utils.js';
import { requireVisibleViewport, requireFiniteNumber, isFiniteNumber, isFiniteComplex } from '../utils/numeric-contracts.js';
import { getMappedTransformProfile, nativeOptionsForActiveMap } from '../native/map-runtime.js';
import { getStreamlineColorByMagnitude } from '../analysis/streamline.js';
import { getActiveMediaRaster, isMediaInputShape } from '../utils/raster-media.js';
import { drawRasterWithWebGL } from './draw-image-webgl.js';
import { generateCurrentInputShapePointSets, generateRadialDiscreteStepPointSets } from './shape-generators.js';
import { hslToRgb, withSavedContext, drawCircleMarker } from './canvas-primitives.js';
import { filterGraphFullGridPointSets } from './transformation-graph.js';
import { baseExpressionHasBranches } from '../analysis/riemann-surface.js';
import { evaluateNativePoints, nativeMapOptions } from '../native/complex-engine.js';
import { queryComputeChannel } from '../native/compute-scheduler.js';

const EPS = 1e-9;
const STREAMLINE_COLOR_BUCKETS = 32;
const PROBE_SEGMENTS = 60;
const PARTICLE_REF_FPS = 60;
const LINEAR_ROLES = new Set([
    'grid-horizontal', 'grid-vertical', 'grid-diagonal', 'grid-curvilinear-vertical',
    'polar-angular', 'logpolar-angular', 'line-horizontal', 'line-vertical'
]);
const transformGridCaches = new Map();

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const nowMs = () => typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
const isFinitePt = pt => !!pt && isFiniteNumber(pt.x) && isFiniteNumber(pt.y);
const hasFastMap = p => !!(p?.origin && p?.scale && isFiniteNumber(p.origin.x) && isFiniteNumber(p.origin.y) && isFiniteNumber(p.scale.x) && isFiniteNumber(p.scale.y));
const isWheelActive = () => runtime.interaction.wheelUntil > 0 && nowMs() < runtime.interaction.wheelUntil;
const isViewportManipulating = () => !!(runtime.interaction.panZ.isPanning || runtime.interaction.panW.isPanning || isWheelActive());

function getPathCtor(ctx) {
    if (typeof Path2D !== 'function') throw new Error('Planar rendering requires Path2D.');
    if (!ctx || typeof ctx.stroke !== 'function') throw new Error('Planar rendering requires a 2D canvas context.');
    return Path2D;
}

function roundStroke(ctx, color, width) {
    if (color !== undefined) ctx.strokeStyle = color;
    if (width !== undefined) ctx.lineWidth = width;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
}

const toCanvasXY = (re, im, p, fast) => fast ? { x: p.origin.x + re * p.scale.x, y: p.origin.y - im * p.scale.y } : mapToCanvasCoords(re, im, p);

function appendPairsToTarget(target, pairs, scaleX = 1, scaleY = 1, offsetX = 0, offsetY = 0) {
    let open = false;
    for (let i = 0; i < pairs.length; i += 2) {
        const a = pairs[i], b = pairs[i + 1];
        if (!Number.isFinite(a) || !Number.isFinite(b)) { open = false; continue; }
        const x = (a - offsetX) * scaleX, y = (b - offsetY) * scaleY;
        if (open) target.lineTo(x, y);
        else { target.moveTo(x, y); open = true; }
    }
    return open;
}

function buildPairPath2D(PathCtor, pairs, scaleX = 1, scaleY = 1, offsetX = 0, offsetY = 0) {
    const path = new PathCtor();
    appendPairsToTarget(path, pairs, scaleX, scaleY, offsetX, offsetY);
    return path;
}

function strokeComplexArrayOnPlane(ctx, planeParams, points) {
    const fast = hasFastMap(planeParams);
    if (Array.isArray(points) && points.length >= 64 && fast) {
        const path = new (getPathCtor(ctx))();
        let open = false;
        for (const pt of points) {
            if (!isFiniteComplex(pt)) { open = false; continue; }
            const x = planeParams.origin.x + pt.re * planeParams.scale.x;
            const y = planeParams.origin.y - pt.im * planeParams.scale.y;
            if (open) path.lineTo(x, y); else { path.moveTo(x, y); open = true; }
        }
        ctx.stroke(path);
        return;
    }
    let open = false;
    ctx.beginPath();
    for (const pt of points) {
        const cp = isFiniteComplex(pt) ? toCanvasXY(pt.re, pt.im, planeParams, fast) : null;
        if (!isFinitePt(cp)) { if (open) { ctx.stroke(); ctx.beginPath(); open = false; } continue; }
        if (open) ctx.lineTo(cp.x, cp.y); else { ctx.moveTo(cp.x, cp.y); open = true; }
    }
    if (open) ctx.stroke();
}

function getRenderLimit(planeParams) {
    const vp = requireVisibleViewport(planeParams);
    return Math.max(1, ...vp.currentVisXRange.map(Math.abs), ...vp.currentVisYRange.map(Math.abs)) * 10;
}

function getJumpThresholdSq(planeParams) {
    const vp = requireVisibleViewport(planeParams);
    const sx = vp.currentVisXRange[1] - vp.currentVisXRange[0];
    const sy = vp.currentVisYRange[1] - vp.currentVisYRange[0];
    return (sx * sx + sy * sy) * 4;
}

function planarMapOpts(mappedTransform, map) {
    return nativeMapOptions(appState, {
        functionKey: mappedTransform.functionKey,
        ...mappedTransform.nativeMapOptions,
        stage: map?.stage,
        derivativeOrder: map?.presentation === 'derivative' ? 1 : 0
    });
}

function getTransformGridTuning() {
    const interacting = isViewportManipulating();
    return {
        toleranceSq: interacting ? 0.36 : 0.04,
        outputSamples: interacting ? 96 : 160
    };
}

function getGridCache(signature) {
    const key = String(signature || 'default');
    let cache = transformGridCaches.get(key);
    if (!cache) {
        if (transformGridCaches.size >= 12) transformGridCaches.delete(transformGridCaches.keys().next().value);
        cache = new Map();
        transformGridCaches.set(key, cache);
    }
    return cache;
}

function quantizedVisibleWindow(planeParams) {
    const vp = requireVisibleViewport(planeParams);
    const [x0, x1] = vp.currentVisXRange;
    const [y0, y1] = vp.currentVisYRange;
    const sx = Math.max(EPS, x1 - x0);
    const sy = Math.max(EPS, y1 - y0);
    // Quantize pan tile to 0.5*span and pad by 0.5*span so panning gets instant Path2D cache hits
    // while keeping Float64 anchor near viewport center (zero Float32 Path2D quantization).
    const stepX = sx * 0.5, stepY = sy * 0.5;
    const cx = Math.round(((x0 + x1) * 0.5) / stepX) * stepX;
    const cy = Math.round(((y0 + y1) * 0.5) / stepY) * stepY;
    return {
        visXMin: cx - sx, visXMax: cx + sx,
        visYMin: cy - sy, visYMax: cy + sy,
        anchorRe: cx, anchorIm: cy
    };
}

const gridSafetyLimit = limit => (limit > 0 && Number.isFinite(limit)) ? 2 ** Math.ceil(Math.log2(limit * 1.25)) : limit;
const gridKey = (s, e, n, p, win, tol) => `${n}|${s.re}|${s.im}|${e.re}|${e.im}|${p.scale.x}|${p.scale.y}|${win.visXMin}|${win.visXMax}|${win.visYMin}|${win.visYMax}|${tol}`;

function getPointSetEndpoints(pointSet) {
    const pts = pointSet?.points;
    if (!Array.isArray(pts)) return null;
    let start = null, end = null, count = 0;
    for (const pt of pts) { if (pt) { if (!count) start = pt; end = pt; count++; } }
    return count >= 2 ? { start, end } : null;
}

const polyKey = (ps, zPts, p, win, tol) => {
    const first = zPts[0], mid = zPts[zPts.length >> 1], last = zPts[zPts.length - 1];
    return `poly|${ps?.role || ''}|${zPts.length}|${first?.re}|${first?.im}|${mid?.re}|${mid?.im}|${last?.re}|${last?.im}|${p.scale.x}|${p.scale.y}|${win.visXMin}|${win.visXMax}|${win.visYMin}|${win.visYMax}|${tol}`;
};

function drawCachedEntry(ctx, planeParams, entry, color, lineWidth) {
    if (!entry?.points || !entry.points.length) return;
    roundStroke(ctx, color, lineWidth);
    if (entry.kind === 'dots') {
        ctx.fillStyle = color;
        const r = Math.max(1.5, lineWidth * 0.75);
        for (let k = 0; k < entry.points.length; k += 2) {
            const re = entry.points[k], im = entry.points[k + 1];
            if (!Number.isFinite(re) || !Number.isFinite(im)) continue;
            const cp = mapToCanvasCoords(re, im, planeParams);
            ctx.beginPath(); ctx.arc(cp.x, cp.y, r, 0, TWO_PI); ctx.fill();
        }
        return;
    }
    if (entry.kind === 'canvas') {
        if (entry.isDots) {
            ctx.fillStyle = color;
            const r = Math.max(1.5, lineWidth * 0.75);
            for (let k = 0; k < entry.points.length; k += 2) {
                if (!Number.isFinite(entry.points[k]) || !Number.isFinite(entry.points[k + 1])) continue;
                ctx.beginPath(); ctx.arc(entry.points[k], entry.points[k + 1], r, 0, TWO_PI); ctx.fill();
            }
        } else {
            ctx.beginPath(); if (appendPairsToTarget(ctx, entry.points)) ctx.stroke();
        }
        return;
    }
    const PathCtor = getPathCtor(ctx);
    if (!entry.path || entry.pathCtor !== PathCtor) {
        entry.path = entry.kind === 'anchored'
            ? buildPairPath2D(PathCtor, entry.points)
            : buildPairPath2D(PathCtor, entry.points, planeParams.scale.x, -planeParams.scale.y, entry.anchorRe, entry.anchorIm);
        entry.pathCtor = PathCtor;
    }
    withSavedContext(ctx, () => {
        ctx.translate(
            planeParams.origin.x + entry.anchorRe * planeParams.scale.x,
            planeParams.origin.y - entry.anchorIm * planeParams.scale.y
        );
        ctx.stroke(entry.path);
    });
}

function buildPreciseDescriptor(pointSet, planeParams, mappedTransform, map) {
    const outputViewport = planeParams.preciseViewport && { ...planeParams.preciseViewport, width: planeParams.width, height: planeParams.height };
    const mapOptions = mappedTransform ? planarMapOpts(mappedTransform, map) : nativeMapOptions(appState, { functionKey: 'identity', chainingEnabled: false, chainCount: 1 });
    const isDots = pointSet.role === 'grid-dots';
    const interacting = isViewportManipulating();
    const curveOpts = { toleranceSq: interacting ? 1.0 : 0.25, maxDepth: interacting ? 6 : 10 };
    if (pointSet.canvasPoints && zPlaneParams.preciseViewport) {
        const inputViewport = { ...zPlaneParams.preciseViewport, width: zPlaneParams.width, height: zPlaneParams.height };
        if (outputViewport) {
            return isDots
                ? { kind: 'precise-pixels', options: { mapOptions, inputViewport, outputViewport, mapPoints: !!mappedTransform }, pixels: pointSet.canvasPoints, isDots: true }
                : { kind: 'precise-curve', options: { mapOptions, inputViewport, outputViewport, mapPoints: !!mappedTransform, pixels: pointSet.canvasPoints, ...curveOpts }, isDots: false };
        }
        if (mappedTransform) {
            return isDots
                ? { kind: 'precise-pixels-canvas', options: { mapOptions, inputViewport, outputOrigin: planeParams.origin, outputScale: planeParams.scale, mapPoints: true }, pixels: pointSet.canvasPoints, isDots: true }
                : { kind: 'precise-curve', options: { mapOptions, inputViewport, outputOrigin: planeParams.origin, outputScale: planeParams.scale, mapPoints: true, pixels: pointSet.canvasPoints, ...curveOpts }, isDots: false };
        }
        return { kind: 'direct-canvas', points: pointSet.canvasPoints, isDots };
    }
    if (!outputViewport) return null;
    return isDots
        ? { kind: 'precise-values', options: { mapOptions, outputViewport, mapPoints: !!mappedTransform }, points: pointSet.points, isDots: true }
        : { kind: 'precise-curve', options: { mapOptions, outputViewport, mapPoints: !!mappedTransform, points: pointSet.points, ...curveOpts }, isDots: false };
}

export function resolvePlanarTransformedFrame(planeParams, job) {
    const pointSets = job?.pointSets;
    const mappedTransform = job?.transformProfile;
    if (!Array.isArray(pointSets) || !pointSets.length || !mappedTransform) return { ready: true, entries: [], isConstant: false, constantValue: null };
    if (mappedTransform.isConstant) return { ready: true, entries: [], isConstant: true, constantValue: mappedTransform.constantValue };

    const win = quantizedVisibleWindow(planeParams);
    const tuning = getTransformGridTuning();
    const interacting = isViewportManipulating();
    const cache = getGridCache(job.map.signature);
    const entries = new Array(pointSets.length).fill(null);
    const missing = [];
    const missingKeys = [];
    const missingIndices = [];

    for (let i = 0; i < pointSets.length; i++) {
        const ps = pointSets[i];
        if (!ps || !Array.isArray(ps.points) || !ps.points.length) continue;
        if (planeParams.preciseViewport || (ps.canvasPoints && zPlaneParams.preciseViewport)) {
            const desc = buildPreciseDescriptor(ps, planeParams, mappedTransform, job.map);
            if (desc?.kind === 'direct-canvas') {
                entries[i] = { kind: 'canvas', points: desc.points, isDots: desc.isDots };
            } else if (desc) {
                missing.push(desc);
                missingKeys.push(null);
                missingIndices.push(i);
            }
            continue;
        }
        if (ps.role === 'grid-dots') {
            const k = `dots|${ps.points.length}|${ps.points[0]?.re}|${ps.points[0]?.im}|${ps.points[ps.points.length - 1]?.re}|${ps.points[ps.points.length - 1]?.im}`;
            const hit = cache.get(k);
            if (hit) entries[i] = hit;
            else { missing.push({ kind: 'dots', points: ps.points }); missingKeys.push(k); missingIndices.push(i); }
            continue;
        }
        if (ps.isLinear || LINEAR_ROLES.has(ps.role)) {
            const ep = getPointSetEndpoints(ps);
            if (!ep) continue;
            const k = gridKey(ep.start, ep.end, tuning.outputSamples, planeParams, win, tuning.toleranceSq);
            const hit = cache.get(k);
            if (hit) entries[i] = hit;
            else { missing.push({ kind: 'linear', start: ep.start, end: ep.end, sampleCount: tuning.outputSamples }); missingKeys.push(k); missingIndices.push(i); }
            continue;
        }
        const k = polyKey(ps, ps.points, planeParams, win, tuning.toleranceSq);
        const hit = cache.get(k);
        if (hit) entries[i] = hit;
        else { missing.push({ kind: 'polyline', points: ps.points }); missingKeys.push(k); missingIndices.push(i); }
    }

    if (!missing.length) return { ready: true, entries, isConstant: false, constantValue: null };

    const mapOptions = planarMapOpts(mappedTransform, job.map);
    const frameKey = [
        job.map.signature, job.inputShape, pointSets.length,
        win.visXMin, win.visXMax, win.visYMin, win.visYMax,
        planeParams.scale.x, planeParams.scale.y, tuning.toleranceSq,
        planeParams.preciseViewport?.centerRe, planeParams.preciseViewport?.centerIm, planeParams.preciseViewport?.zoomPower,
        zPlaneParams.preciseViewport?.centerRe, zPlaneParams.preciseViewport?.centerIm, zPlaneParams.preciseViewport?.zoomPower,
        missingKeys.map((k, idx) => k ?? `p${idx}`).join(';')
    ].join('|');

    const res = queryComputeChannel('planar-w', frameKey, 'buildPlanarFrame', [{
        mapOptions, win,
        scaleX: planeParams.scale.x, scaleY: planeParams.scale.y,
        renderLimit: gridSafetyLimit(getRenderLimit(planeParams)),
        jumpThresholdSq: getJumpThresholdSq(planeParams),
        toleranceSq: tuning.toleranceSq,
        maxSegmentSq: interacting ? 1024 : 64,
        maxDepth: interacting ? 10 : 18,
        hasBranchCuts: baseExpressionHasBranches(appState),
        branchCutAngle: appState.branchCutAngle,
        items: missing
    }]);

    if (!res.ready || !res.value) return { ready: false, entries: null, isConstant: false, constantValue: null };
    if (res.value.isConstant) return { ready: true, entries: [], isConstant: true, constantValue: res.value.constantValue };

    if (cache.size + missing.length >= 2048) cache.clear();
    for (let k = 0; k < missingIndices.length; k++) {
        const computed = res.value.results[k];
        if (!computed) continue;
        const entry = {
            kind: computed.kind, points: computed.points,
            isDots: Boolean(missing[k]?.isDots),
            anchorRe: win.anchorRe, anchorIm: win.anchorIm,
            path: null, pathCtor: null
        };
        if (missingKeys[k]) cache.set(missingKeys[k], entry);
        entries[missingIndices[k]] = entry;
    }
    return { ready: true, entries, isConstant: false, constantValue: null };
}

export function drawResolvedPlanarFrame(ctx, planeParams, job, resolved) {
    const ps = job.pointSets;
    const colorOf = s => job.highlightContour && (s.role === 'shape-curve' || s.role === 'shape-arbitrary') ? COLOR_CAUCHY_CONTOUR_W : s.color;
    const widthOf = s => job.highlightContour && (s.role === 'shape-curve' || s.role === 'shape-arbitrary') ? 3.5 : (s.lineWidth || LINE_WIDTH_NORMAL);
    withSavedContext(ctx, () => {
        roundStroke(ctx);
        if (resolved.isConstant) {
            const first = ps.find(c => c && colorOf(c));
            if (first && isFiniteComplex(resolved.constantValue)) {
                drawCircleMarker(ctx, mapToCanvasCoords(resolved.constantValue.re, resolved.constantValue.im, planeParams), 7, colorOf(first), 'rgba(255, 255, 255, 0.8)', 2);
            }
            return;
        }
        for (let i = 0; i < ps.length; i++) {
            const entry = resolved.entries[i];
            if (!entry) continue;
            const color = colorOf(ps[i]), lw = widthOf(ps[i]);
            if (color && lw) drawCachedEntry(ctx, planeParams, entry, color, lw);
        }
    });
    if (appState.currentInputShape === 'line' && (appState.currentFunction === 'cos' || appState.currentFunction === 'sin')) {
        withSavedContext(ctx, () => {
            const f1 = mapToCanvasCoords(1, 0, planeParams), f2 = mapToCanvasCoords(-1, 0, planeParams);
            drawCircleMarker(ctx, f1, 4, COLOR_FOCI);
            drawCircleMarker(ctx, f2, 4, COLOR_FOCI);
            ctx.font = "10px 'SF Pro Text',sans-serif"; ctx.textAlign = 'center'; ctx.fillStyle = getCanvasTextColor();
            ctx.fillText('Foci: ±1', planeParams.origin.x, f1.y + (f1.y < 20 ? 15 : -10));
        });
    }
}

export function drawComplexLineSetOnPlane(ctx, planeParams, points) {
    if (Array.isArray(points)) strokeComplexArrayOnPlane(ctx, planeParams, points);
}

function drawPointSetCollectionOnPlane(ctx, planeParams, pointSets, options = {}) {
    if (!Array.isArray(pointSets) || !pointSets.length) return;
    const colorOf = options.colorResolver || (ps => ps.color);
    const widthOf = options.lineWidthResolver || (ps => ps.lineWidth || LINE_WIDTH_NORMAL);
    const startIndex = clamp(Math.floor(options.startIndex === undefined ? 0 : requireFiniteNumber(options.startIndex, 'Point-set start index')), 0, pointSets.length);
    const endIndex = clamp(Math.floor(options.endIndex === undefined ? pointSets.length : requireFiniteNumber(options.endIndex, 'Point-set end index')), startIndex, pointSets.length);

    withSavedContext(ctx, () => {
        roundStroke(ctx);
        if (options.lineDash && ctx.setLineDash) ctx.setLineDash(options.lineDash);
        if (options.globalAlpha !== undefined) ctx.globalAlpha = options.globalAlpha;

        for (let i = startIndex; i < endIndex; i++) {
            const ps = pointSets[i];
            if (!ps) continue;
            const color = colorOf(ps), lw = widthOf(ps);
            if (!color || !lw) continue;
            ctx.lineWidth = lw;
            if (ps.canvasPoints && zPlaneParams.preciseViewport) {
                if (ps.role === 'grid-dots') {
                    ctx.fillStyle = color;
                    const r = Math.max(1.5, lw * 0.75);
                    for (let k = 0; k < ps.canvasPoints.length; k += 2) {
                        if (!Number.isFinite(ps.canvasPoints[k]) || !Number.isFinite(ps.canvasPoints[k + 1])) continue;
                        ctx.beginPath(); ctx.arc(ps.canvasPoints[k], ps.canvasPoints[k + 1], r, 0, TWO_PI); ctx.fill();
                    }
                } else {
                    ctx.strokeStyle = color;
                    ctx.beginPath(); if (appendPairsToTarget(ctx, ps.canvasPoints)) ctx.stroke();
                }
                continue;
            }
            if (!Array.isArray(ps.points)) continue;
            if (ps.role === 'grid-dots') {
                ctx.fillStyle = color;
                const r = Math.max(1.5, lw * 0.75);
                for (const m of ps.points) {
                    if (!isFiniteComplex(m)) continue;
                    const cp = mapToCanvasCoords(m.re, m.im, planeParams);
                    ctx.beginPath(); ctx.arc(cp.x, cp.y, r, 0, TWO_PI); ctx.fill();
                }
            } else {
                ctx.strokeStyle = color;
                strokeComplexArrayOnPlane(ctx, planeParams, ps.points);
            }
        }
    });
}

export function drawStreamlinesOnZPlane(ctx, planeParams, state, map, options = null) {
    const vp = requireVisibleViewport(planeParams);
    const [xMin, xMax] = vp.currentVisXRange, [yMin, yMax] = vp.currentVisYRange;
    const progressKey = options?.cacheKey || [
        map.signature, state.vectorFieldFunction,
        requireFiniteNumber(state.streamlineStepSize, 'Streamline step size'),
        requireFiniteNumber(state.streamlineMaxLength, 'Streamline maximum length'),
        requireFiniteNumber(state.streamlineSeedDensityFactor, 'Streamline seed-density factor'),
        xMin, xMax, yMin, yMax, planeParams.width, planeParams.height
    ].join('|');

    const rows = Math.max(2, Math.floor(Math.min(40, requireFiniteNumber(state.gridDensity * state.streamlineSeedDensityFactor, 'Streamline seed density'))));
    const seeds = [];
    for (let r = 0; r <= rows; r++) {
        const y = yMin + (r / rows) * (yMax - yMin);
        for (let c = 0; c <= rows; c++) seeds.push({ x: xMin + (c / rows) * (xMax - xMin), y });
    }
    const viewSpan = Math.max(xMax - xMin, yMax - yMin);
    const res = queryComputeChannel('z-flow', `stream|${progressKey}`, 'traceNativeStreamlines', [{
        map: nativeOptionsForActiveMap(map),
        seeds, xRange: [xMin, xMax], yRange: [yMin, yMax],
        stepSize: state.streamlineStepSize * viewSpan * 0.1,
        maxSteps: state.streamlineMaxLength,
        inverse: state.vectorFieldFunction === '1/f(z)'
    }]);
    if (!res.ready || !res.value) return false;

    options?.onReadyClear?.();
    const { points, offsets } = res.value;
    if (!points?.length || !offsets?.length) return true;

    const magRange = Math.max(EPS, STREAMLINE_COLOR_MAX_MAG - STREAMLINE_COLOR_MIN_MAG);
    const invMagRange = STREAMLINE_COLOR_BUCKETS / magRange;
    const fast = hasFastMap(planeParams);
    const ox = fast ? planeParams.origin.x : 0, oy = fast ? planeParams.origin.y : 0;
    const sx = fast ? planeParams.scale.x : 0, sy = fast ? planeParams.scale.y : 0;
    const PathCtor = getPathCtor(ctx);
    const paths = new Array(STREAMLINE_COLOR_BUCKETS + 1);
    const seedCount = offsets.length - 1;

    for (let s = 0; s < seedCount; s++) {
        const start = offsets[s], end = offsets[s + 1];
        if (end - start < 2) continue;
        let prevIdx = start * 3;
        let ax, ay;
        if (fast) {
            ax = ox + points[prevIdx] * sx;
            ay = oy - points[prevIdx + 1] * sy;
        } else {
            const p0 = mapToCanvasCoords(points[prevIdx], points[prevIdx + 1], planeParams);
            ax = p0.x; ay = p0.y;
        }
        let openBucket = -1;
        for (let k = start + 1; k < end; k++) {
            const idx = k * 3;
            let bx, by;
            if (fast) {
                bx = ox + points[idx] * sx;
                by = oy - points[idx + 1] * sy;
            } else {
                const p1 = mapToCanvasCoords(points[idx], points[idx + 1], planeParams);
                bx = p1.x; by = p1.y;
            }
            if (Number.isFinite(ax) && Number.isFinite(ay) && Number.isFinite(bx) && Number.isFinite(by)) {
                let b = Math.round((points[prevIdx + 2] - STREAMLINE_COLOR_MIN_MAG) * invMagRange);
                if (b < 0) b = 0; else if (b > STREAMLINE_COLOR_BUCKETS) b = STREAMLINE_COLOR_BUCKETS;
                let path = paths[b];
                if (!path) path = paths[b] = new PathCtor();
                if (b !== openBucket) {
                    path.moveTo(ax, ay);
                    openBucket = b;
                }
                path.lineTo(bx, by);
            } else {
                openBucket = -1;
            }
            ax = bx; ay = by; prevIdx = idx;
        }
    }
    withSavedContext(ctx, () => {
        roundStroke(ctx, undefined, state.streamlineThickness);
        for (let idx = 0; idx <= STREAMLINE_COLOR_BUCKETS; idx++) {
            const path = paths[idx];
            if (!path) continue;
            ctx.strokeStyle = getStreamlineColorByMagnitude(STREAMLINE_COLOR_MIN_MAG + (idx / STREAMLINE_COLOR_BUCKETS) * magRange);
            ctx.stroke(path);
        }
    });
    return true;
}

export function drawPlanarInputShape(ctx, planeParams) {
    const shape = appState.currentInputShape;
    if (isMediaInputShape(shape)) return drawRasterWithWebGL(ctx, planeParams, false, null, getActiveMediaRaster());
    const generated = generateCurrentInputShapePointSets(planeParams, { currentFunction: appState.currentFunction, zetaContinuationEnabled: appState.zetaContinuationEnabled });
    const pointSets = appState.graphViewEnabled && appState.graphFullGridEnabled ? filterGraphFullGridPointSets(generated) : generated;
    const highlight = appState.cauchyIntegralModeEnabled && (shape === 'circle' || shape === 'arbitrary');
    drawPointSetCollectionOnPlane(ctx, planeParams, pointSets, {
        colorResolver: ps => highlight && (ps.role === 'shape-curve' || ps.role === 'shape-arbitrary') ? COLOR_CAUCHY_CONTOUR_Z : ps.color,
        lineWidthResolver: ps => highlight && (ps.role === 'shape-curve' || ps.role === 'shape-arbitrary') ? 3.5 : (ps.lineWidth || LINE_WIDTH_NORMAL)
    });
}

const particleStepState = { gen: 0, lastAppliedGen: -1 };

export function updateAndDrawParticles(ctx, planeParams, state, map, timestamp = null) {
    if (!state.particleAnimationEnabled) {
        runtime.particles.length = 0;
        runtime.particlesLastUpdateTime = null;
        return;
    }
    const vp = requireVisibleViewport(planeParams);
    const [minX, maxX] = vp.currentVisXRange, [minY, maxY] = vp.currentVisYRange;
    const spanX = maxX - minX, spanY = maxY - minY;
    const target = Math.max(0, Math.floor(requireFiniteNumber(state.particleDensity, 'Particle density')));
    const particles = runtime.particles;
    while (particles.length < target) particles.push({ x: minX + Math.random() * spanX, y: minY + Math.random() * spanY, lifetime: 0 });
    particles.length = target;

    const now = isFiniteNumber(timestamp) ? timestamp : nowMs();
    const prev = runtime.particlesLastUpdateTime;
    runtime.particlesLastUpdateTime = now;
    const dt = isFiniteNumber(prev) && now >= prev ? clamp((now - prev) / 1000, 0, 0.05) : 0;
    const viewSpan = Math.max(spanX, spanY);
    const dist = requireFiniteNumber(state.particleSpeed, 'Particle speed') * viewSpan * 0.1 * PARTICLE_REF_FPS * dt;
    const maxLife = Math.max(0, requireFiniteNumber(state.particleMaxLifetime, 'Particle maximum lifetime')) / PARTICLE_REF_FPS;
    const fast = hasFastMap(planeParams);

    if (dist > 0 && particles.length) {
        const key = `pt|${particleStepState.gen}|${map.signature}|${state.vectorFieldFunction}`;
        const res = queryComputeChannel('particles', key, 'traceNativeStreamlines', [{
            map: nativeOptionsForActiveMap(map),
            seeds: particles.map(p => ({ x: p.x, y: p.y })),
            xRange: [minX, maxX], yRange: [minY, maxY],
            stepSize: dist, maxSteps: 2,
            inverse: state.vectorFieldFunction === '1/f(z)'
        }], { onReady: null });
        if (res.ready && res.value && particleStepState.lastAppliedGen !== particleStepState.gen) {
            particleStepState.lastAppliedGen = particleStepState.gen;
            particleStepState.gen++;
            const { points, offsets } = res.value;
            particles.forEach((p, i) => {
                p.lifetime = requireFiniteNumber(p.lifetime, 'Particle lifetime') + dt;
                const start = offsets[i], count = offsets[i + 1] - start;
                const alive = count >= 2;
                if (alive) {
                    const p1 = (start + 1) * 3;
                    p.x = points[p1];
                    p.y = points[p1 + 1];
                }
                if (!alive || p.lifetime > maxLife || p.x < minX || p.x > maxX || p.y < minY || p.y > maxY || !Number.isFinite(p.x) || !Number.isFinite(p.y)) {
                    p.x = minX + Math.random() * spanX; p.y = minY + Math.random() * spanY; p.lifetime = 0;
                }
            });
        }
    }

    withSavedContext(ctx, () => {
        ctx.fillStyle = COLOR_PARTICLE;
        ctx.beginPath();
        for (const p of particles) {
            const cp = toCanvasXY(p.x, p.y, planeParams, fast);
            if (cp.x >= 0 && cp.x <= planeParams.width && cp.y >= 0 && cp.y <= planeParams.height) {
                ctx.moveTo(cp.x + PARTICLE_RADIUS, cp.y);
                ctx.arc(cp.x, cp.y, PARTICLE_RADIUS, 0, TWO_PI);
            }
        }
        ctx.fill();
    });
}

function drawProbeSegment(ctx, planeParams, a, b, color) {
    if (!isFiniteComplex(a) || !isFiniteComplex(b)) return;
    const ca = mapToCanvasCoords(a.re, a.im, planeParams), cb = mapToCanvasCoords(b.re, b.im, planeParams);
    const w = requireFiniteNumber(planeParams.width, 'Planar viewport width'), h = requireFiniteNumber(planeParams.height, 'Planar viewport height');
    const m = Math.max(w, h) * 2;
    const near = p => isFinitePt(p) && p.x > -m && p.x < w + m && p.y > -m && p.y < h + m;
    if (!near(ca) || !near(cb)) return;
    ctx.strokeStyle = color;
    ctx.beginPath(); ctx.moveTo(ca.x, ca.y); ctx.lineTo(cb.x, cb.y); ctx.stroke();
}

const probeCrosshair = (c, r) => [
    { re: c.re - r, im: c.im }, { re: c.re + r, im: c.im },
    { re: c.re, im: c.im - r }, { re: c.re, im: c.im + r }
];

const probeNeighborhoodCircle = (c, r) => Array.from({ length: PROBE_SEGMENTS + 1 }, (_, i) => {
    const a = (i / PROBE_SEGMENTS) * TWO_PI;
    return { re: c.re + r * Math.cos(a), im: c.im + r * Math.sin(a) };
});

export function drawPlanarProbe(ctx, planeParams) {
    if (!isFiniteComplex(appState.probeZ)) return;
    withSavedContext(ctx, () => {
        drawCircleMarker(ctx, mapToCanvasCoords(appState.probeZ.re, appState.probeZ.im, planeParams), 5, COLOR_PROBE_MARKER);
        roundStroke(ctx, COLOR_PROBE_NEIGHBORHOOD, 1.5);
        strokeComplexArrayOnPlane(ctx, planeParams, probeNeighborhoodCircle(appState.probeZ, appState.probeNeighborhoodSize));
        roundStroke(ctx, undefined, 2);
        const [h0, h1, v0, v1] = probeCrosshair(appState.probeZ, appState.probeNeighborhoodSize / PROBE_CROSSHAIR_SIZE_FACTOR);
        drawProbeSegment(ctx, planeParams, h0, h1, COLOR_PROBE_CONFORMAL_LINE_Z_H);
        drawProbeSegment(ctx, planeParams, v0, v1, COLOR_PROBE_CONFORMAL_LINE_Z_V);
    });
}

export function drawPlanarInputOverlays(ctx, planeParams) {
    if (appState.radialDiscreteStepsEnabled) {
        const sets = generateRadialDiscreteStepPointSets(appState.currentFunction, appState.radialDiscreteStepsCount)
            .filter(ps => {
                const pt = Array.isArray(ps?.points) && ps.points.find(Boolean);
                return pt && Math.abs(pt.re * planeParams.scale.x) >= 0.5;
            });
        drawPointSetCollectionOnPlane(ctx, planeParams, sets, { lineDash: [4, 4] });
    }
    const drawOverlayPath = (points, color, dash = []) => {
        if (!Array.isArray(points) || points.length < 2) return;
        withSavedContext(ctx, () => {
            ctx.strokeStyle = color; ctx.lineWidth = 3; ctx.setLineDash?.(dash);
            strokeComplexArrayOnPlane(ctx, planeParams, points);
        });
    };
    const vp = requireVisibleViewport(planeParams);
    const len = Math.max(...vp.currentVisXRange.map(Math.abs), ...vp.currentVisYRange.map(Math.abs)) * 2;
    const fn = appState.currentFunction;
    if (fn === 'asin') {
        drawOverlayPath([{ re: 1, im: 0 }, { re: len, im: 0 }], '#fb7185', [7, 5]);
        drawOverlayPath([{ re: -1, im: 0 }, { re: -len, im: 0 }], '#fb7185', [7, 5]);
    } else if (fn === 'atan') {
        drawOverlayPath([{ re: 0, im: 1 }, { re: 0, im: len }], '#fb7185', [7, 5]);
        drawOverlayPath([{ re: 0, im: -1 }, { re: 0, im: -len }], '#fb7185', [7, 5]);
    } else if (fn === 'loggamma') {
        drawOverlayPath([{ re: 0, im: 0 }, { re: -len, im: 0 }], '#fb7185', [7, 5]);
    } else if (Number.isFinite(appState.branchCutAngle)) {
        drawOverlayPath([{ re: 0, im: 0 }, { re: len * Math.cos(appState.branchCutAngle), im: len * Math.sin(appState.branchCutAngle) }], '#fb7185', [7, 5]);
    }
    drawOverlayPath(appState.continuationPath, '#22d3ee');
}

export function createPlanarTransformedShapeRenderJob(map) {
    if (typeof map?.evaluate !== 'function') throw new Error('Planar render jobs require an active native map.');
    const inputShape = appState.currentInputShape;
    let pointSets = isMediaInputShape(inputShape) ? null : generateCurrentInputShapePointSets(zPlaneParams, {
        currentFunction: appState.currentFunction, zetaContinuationEnabled: appState.zetaContinuationEnabled
    });
    if (pointSets && appState.graphViewEnabled) {
        pointSets = appState.graphFullGridEnabled
            ? filterGraphFullGridPointSets(pointSets)
            : pointSets.filter((_, idx) => appState.graphSelectedShape !== inputShape || idx === appState.graphSelectedLineIndex);
    }
    return {
        inputShape, pointSets, transformFunc: map.evaluate, map,
        transformProfile: pointSets ? getMappedTransformProfile(appState.currentFunction, map.evaluate) : null,
        highlightContour: appState.cauchyIntegralModeEnabled && (inputShape === 'circle' || inputShape === 'arbitrary')
    };
}

export function drawPlanarTransformedShape(ctx, planeParams, map, options = {}) {
    if (typeof map?.evaluate !== 'function') throw new Error('Transformed planar rendering requires an active native map.');
    const job = options.renderJob || createPlanarTransformedShapeRenderJob(map);
    let rendered = true;
    if (options.includeGeometry !== false && isMediaInputShape(job.inputShape)) {
        rendered = drawRasterWithWebGL(ctx, planeParams, true, map, getActiveMediaRaster());
    }
    if (options.includeOverlays !== false && appState.currentInputShape === 'line' && (appState.currentFunction === 'cos' || appState.currentFunction === 'sin')) {
        withSavedContext(ctx, () => {
            const f1 = mapToCanvasCoords(1, 0, planeParams), f2 = mapToCanvasCoords(-1, 0, planeParams);
            drawCircleMarker(ctx, f1, 4, COLOR_FOCI);
            drawCircleMarker(ctx, f2, 4, COLOR_FOCI);
            ctx.font = "10px 'SF Pro Text',sans-serif"; ctx.textAlign = 'center'; ctx.fillStyle = getCanvasTextColor();
            ctx.fillText('Foci: ±1', planeParams.origin.x, f1.y + (f1.y < 20 ? 15 : -10));
        });
    }
    return rendered;
}

const probeTransformCache = { key: null, values: null, valid: null };

export function drawPlanarTransformedProbe(ctx, planeParams, map) {
    if (!isFiniteComplex(appState.probeZ)) return;
    const probeKey = `${map.signature}|${appState.probeZ.re}|${appState.probeZ.im}|${appState.probeNeighborhoodSize}`;
    if (probeTransformCache.key !== probeKey) {
        const nb = probeNeighborhoodCircle(appState.probeZ, appState.probeNeighborhoodSize);
        const cross = probeCrosshair(appState.probeZ, appState.probeNeighborhoodSize / PROBE_CROSSHAIR_SIZE_FACTOR);
        const ev = evaluateNativePoints(nativeOptionsForActiveMap(map), [appState.probeZ, ...nb, ...cross]);
        probeTransformCache.key = probeKey;
        probeTransformCache.values = ev.values;
        probeTransformCache.valid = ev.valid;
    }
    const mapped = probeTransformCache.values;
    const valid = probeTransformCache.valid;
    if (!mapped || !valid) return;
    const nbLen = PROBE_SEGMENTS + 1;
    withSavedContext(ctx, () => {
        const limit = getRenderLimit(planeParams);
        if (valid[0] && isFiniteComplex(mapped[0])) drawCircleMarker(ctx, mapToCanvasCoords(mapped[0].re, mapped[0].im, planeParams), 5, COLOR_PROBE_MARKER);

        roundStroke(ctx, COLOR_PROBE_NEIGHBORHOOD, 1.5);
        const fast = hasFastMap(planeParams);
        let open = false, broken = false;
        ctx.beginPath();
        for (let i = 1; i <= nbLen; i++) {
            const w = mapped[i];
            if (!valid[i] || !isFiniteComplex(w) || Math.abs(w.re) > limit || Math.abs(w.im) > limit) {
                if (open) { ctx.stroke(); ctx.beginPath(); open = false; }
                broken = true;
                continue;
            }
            const cp = toCanvasXY(w.re, w.im, planeParams, fast);
            if (!isFinitePt(cp)) { if (open) { ctx.stroke(); ctx.beginPath(); open = false; } broken = true; continue; }
            if (open) ctx.lineTo(cp.x, cp.y); else { ctx.moveTo(cp.x, cp.y); open = true; }
        }
        if (open) { if (!broken) ctx.closePath(); ctx.stroke(); }

        const off = 1 + nbLen;
        roundStroke(ctx, undefined, 2);
        if (valid[off] && valid[off + 1]) drawProbeSegment(ctx, planeParams, mapped[off], mapped[off + 1], COLOR_PROBE_CONFORMAL_LINE_W_H);
        if (valid[off + 2] && valid[off + 3]) drawProbeSegment(ctx, planeParams, mapped[off + 2], mapped[off + 3], COLOR_PROBE_CONFORMAL_LINE_W_V);
    });
}

export function drawConformalIndicatrices(ctx, planeParams, indicatrices, view) {
    if (!Array.isArray(indicatrices) || !indicatrices.length) return;
    const isSrc = view === 'source';
    const [cKey, sKey, aKey] = isSrc ? ['sourceCircle', 'sourceSpoke', 'sourceArrowhead'] : ['mappedCircle', 'mappedSpoke', 'mappedArrowhead'];
    withSavedContext(ctx, () => {
        for (const ind of indicatrices) {
            roundStroke(ctx, ind.color, 1.25);
            drawComplexLineSetOnPlane(ctx, planeParams, ind[cKey]);
            roundStroke(ctx, ind.color, 1.65);
            drawComplexLineSetOnPlane(ctx, planeParams, ind[sKey]);
            drawComplexLineSetOnPlane(ctx, planeParams, ind[aKey]);
        }
        if (!isSrc) {
            roundStroke(ctx, 'rgba(255, 121, 161, 0.98)', 1.6);
            for (const ind of indicatrices) {
                if (!ind.isCritical || !isFiniteComplex(ind.mappedCenter)) continue;
                const p = mapToCanvasCoords(ind.mappedCenter.re, ind.mappedCenter.im, planeParams);
                if (!isFinitePt(p)) continue;
                ctx.beginPath();
                ctx.moveTo(p.x - 4, p.y - 4); ctx.lineTo(p.x + 4, p.y + 4);
                ctx.moveTo(p.x - 4, p.y + 4); ctx.lineTo(p.x + 4, p.y - 4);
                ctx.stroke();
            }
        }
    });
}

export function drawZPlaneVectorField(ctx, planeParams, map, options = null) {
    const vp = requireVisibleViewport(planeParams);
    const density = clamp(Math.floor(requireFiniteNumber(appState.gridDensity, 'Vector-field density') * 0.75), 5, 25);
    const arrowScale = requireFiniteNumber(appState.vectorFieldScale, 'Vector-field arrow scale');
    const thickness = requireFiniteNumber(appState.vectorArrowThickness, 'Vector-field arrow thickness');
    const headSize = requireFiniteNumber(appState.vectorArrowHeadSize, 'Vector-field arrow-head size');
    const brightness = requireFiniteNumber(appState.domainBrightness, 'Vector-field brightness');
    const cell = Math.min(planeParams.width / density, planeParams.height / density);
    const len = cell * 0.38 * arrowScale, head = cell * headSize * 0.04;
    const fast = hasFastMap(planeParams);
    const vfKey = `vf|${map.signature}|${appState.vectorFieldFunction}|${density}|${vp.currentVisXRange.join(',')}|${vp.currentVisYRange.join(',')}`;
    const res = queryComputeChannel('z-flow', vfKey, 'buildNativeVectorField', [{
        map: nativeOptionsForActiveMap(map), xRange: vp.currentVisXRange, yRange: vp.currentVisYRange,
        density, inverse: appState.vectorFieldFunction === '1/f(z)'
    }]);
    if (!res.ready || !res.value) return false;
    options?.onReadyClear?.();
    const vectors = res.value;
    withSavedContext(ctx, () => {
        roundStroke(ctx, undefined, thickness);
        for (let i = 0; i < vectors.length; i += 5) {
            const vx = vectors[i], vy = vectors[i + 1], vre = vectors[i + 2], vim = vectors[i + 3], mag = vectors[i + 4];
            if (!(mag > 0) || !Number.isFinite(mag)) continue;
            const dx = vre / mag, dy = -vim / mag;
            let hue = (Math.atan2(vim, vre) / TWO_PI) % 1;
            if (hue < 0) hue += 1;
            const rgb = hslToRgb(hue, 0.85, clamp(0.35 + Math.log(1 + mag) * 0.08 * brightness, 0.2, 0.85));
            const color = `rgb(${rgb.r}, ${rgb.g}, ${rgb.b})`;
            const o = toCanvasXY(vx, vy, planeParams, fast);
            const tipX = o.x + dx * len, tipY = o.y + dy * len;
            const bx = tipX - dx * head * 2.5, by = tipY - dy * head * 2.5;
            ctx.strokeStyle = color; ctx.fillStyle = color; ctx.lineWidth = thickness;
            ctx.beginPath(); ctx.moveTo(o.x, o.y); ctx.lineTo(tipX, tipY); ctx.stroke();
            ctx.beginPath();
            ctx.moveTo(tipX, tipY);
            ctx.lineTo(bx - dy * head, by + dx * head);
            ctx.lineTo(bx + dy * head, by - dx * head);
            ctx.closePath(); ctx.fill();
        }
    });
    return true;
}
