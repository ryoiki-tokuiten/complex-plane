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
import { traceStreamlines, getStreamlineColorByMagnitude } from '../analysis/streamline.js';
import { getActiveMediaRaster, isMediaInputShape } from '../utils/raster-media.js';
import { drawRasterWithWebGL } from './draw-image-webgl.js';
import { generateCurrentInputShapePointSets, generateRadialDiscreteStepPointSets } from './shape-generators.js';
import { hslToRgb, withSavedContext, drawCircleMarker } from './canvas-primitives.js';
import { filterGraphFullGridPointSets } from './transformation-graph.js';
import { baseExpressionHasBranches } from '../analysis/riemann-surface.js';
import {
    buildNativePlanarLines, buildNativePlanarPolyline, buildNativeVectorField,
    evaluateNativePoints, nativeMapOptions, projectNativePrecisePixels,
    projectNativePrecisePixelsToCanvas, projectNativeValuesToPrecise
} from '../native/complex-engine.js';

const EPS = 1e-9;
const STREAMLINE_COLOR_BUCKETS = 32;
const STREAMLINE_MAX_STEPS = 650;
const PROBE_SEGMENTS = 60;
const PARTICLE_REF_FPS = 60;
const LINEAR_ROLES = new Set(['grid-horizontal', 'grid-vertical', 'polar-angular', 'logpolar-angular', 'line-horizontal', 'line-vertical']);
const streamlineProgress = { key: null, nextSeedOffset: 0, redrawScheduled: false };
const transformGridCaches = new WeakMap();

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const nowMs = () => typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
const isFinitePt = pt => !!pt && isFiniteNumber(pt.x) && isFiniteNumber(pt.y);
const hasFastMap = p => !!(p?.origin && p?.scale && isFiniteNumber(p.origin.x) && isFiniteNumber(p.origin.y) && isFiniteNumber(p.scale.x) && isFiniteNumber(p.scale.y));
const isWheelActive = () => runtime.interaction.wheelUntil > 0 && nowMs() < runtime.interaction.wheelUntil;
const isViewportManipulating = () => !!(runtime.interaction.panZ.isPanning || runtime.interaction.panW.isPanning || isWheelActive());
const isInteracting = () => isViewportManipulating() || !!appState.particleAnimationEnabled;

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

function appendPairsToTarget(target, pairs, scaleX = 1, scaleY = 1) {
    let open = false;
    for (let i = 0; i < pairs.length; i += 2) {
        const a = pairs[i], b = pairs[i + 1];
        if (!Number.isFinite(a) || !Number.isFinite(b)) { open = false; continue; }
        const x = a * scaleX, y = b * scaleY;
        if (open) target.lineTo(x, y);
        else { target.moveTo(x, y); open = true; }
    }
    return open;
}

function buildPairPath2D(PathCtor, pairs, scaleX = 1, scaleY = 1) {
    const path = new PathCtor();
    appendPairsToTarget(path, pairs, scaleX, scaleY);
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
    const heavy = appState.chainingEnabled && appState.chainCount > 8;
    return {
        toleranceSq: interacting ? 0.36 : 0.01,
        outputSamples: interacting ? (heavy ? 64 : Math.max(DEFAULT_POINTS_PER_LINE, 256)) : Math.max(DEFAULT_POINTS_PER_LINE, 512)
    };
}

function getGridCache(mappedTransform) {
    const owner = mappedTransform?.renderCacheOwner || mappedTransform;
    let cache = transformGridCaches.get(owner);
    if (!cache) { cache = new Map(); transformGridCaches.set(owner, cache); }
    return cache;
}

const gridSafetyLimit = limit => (limit > 0 && Number.isFinite(limit)) ? 2 ** Math.ceil(Math.log2(limit * 1.25)) : limit;
const gridKey = (s, e, n, p, lim, jump, tol) => `${n}|${s.re}|${s.im}|${e.re}|${e.im}|${p.scale.x}|${p.scale.y}|${lim}|${jump}|${tol}`;

function getPointSetEndpoints(pointSet) {
    const pts = pointSet?.points;
    if (!Array.isArray(pts)) return null;
    let start = null, end = null, count = 0;
    for (const pt of pts) { if (pt) { if (!count) start = pt; end = pt; count++; } }
    return count >= 2 ? { start, end } : null;
}

function drawCachedGridGeometry(ctx, planeParams, entry, color) {
    if (!entry?.points) return;
    roundStroke(ctx, color);
    const PathCtor = getPathCtor(ctx);
    if (typeof ctx.translate !== 'function') throw new Error('Transformed-grid rendering requires cached geometry and canvas transforms.');
    if (!entry.path || entry.pathCtor !== PathCtor) {
        entry.path = buildPairPath2D(PathCtor, entry.points, planeParams.scale.x, -planeParams.scale.y);
        entry.pathCtor = PathCtor;
    }
    withSavedContext(ctx, () => {
        ctx.translate(planeParams.origin.x, planeParams.origin.y);
        ctx.stroke(entry.path);
    });
}

function prepareNativeLinearGeometries(planeParams, mappedTransform, pointSets, startIndex, endIndex, map) {
    const renderLimit = gridSafetyLimit(getRenderLimit(planeParams));
    const jumpThresholdSq = getJumpThresholdSq(planeParams);
    const tuning = getTransformGridTuning();
    const cache = getGridCache(mappedTransform);
    const missing = [];
    const entries = new Map();
    for (let i = startIndex; i < endIndex; i++) {
        const ps = pointSets[i];
        if (!ps || !LINEAR_ROLES.has(ps.role) || !Array.isArray(ps.points)) continue;
        const ep = getPointSetEndpoints(ps);
        if (!ep) continue;
        const key = gridKey(ep.start, ep.end, tuning.outputSamples, planeParams, renderLimit, jumpThresholdSq, tuning.toleranceSq);
        const existing = cache.get(key);
        if (existing) entries.set(i, existing);
        else missing.push({ ...ep, sampleCount: tuning.outputSamples, key, index: i });
    }
    if (missing.length) {
        const geoms = buildNativePlanarLines({
            map: planarMapOpts(mappedTransform, map),
            lines: missing, scaleX: planeParams.scale.x, scaleY: planeParams.scale.y,
            renderLimit, jumpThresholdSq, toleranceSq: tuning.toleranceSq,
            hasBranchCuts: baseExpressionHasBranches(appState) || appState.currentFunction === 'power',
            branchCutAngle: appState.branchCutAngle
        });
        if (cache.size + geoms.length >= 2048) cache.clear();
        geoms.forEach((pts, idx) => {
            const entry = { points: pts, path: null, pathCtor: null };
            cache.set(missing[idx].key, entry);
            entries.set(missing[idx].index, entry);
        });
    }
    return entries;
}

function preciseMappedGeometry(pointSet, planeParams, mappedTransform, map) {
    const outputViewport = planeParams.preciseViewport && { ...planeParams.preciseViewport, width: planeParams.width, height: planeParams.height };
    const mapOptions = mappedTransform ? planarMapOpts(mappedTransform, map) : nativeMapOptions(appState, { functionKey: 'identity', chainingEnabled: false, chainCount: 1 });
    if (pointSet.canvasPoints && zPlaneParams.preciseViewport) {
        const inputViewport = { ...zPlaneParams.preciseViewport, width: zPlaneParams.width, height: zPlaneParams.height };
        if (outputViewport) return projectNativePrecisePixels({ mapOptions, inputViewport, outputViewport, mapPoints: !!mappedTransform }, pointSet.canvasPoints);
        if (mappedTransform) return projectNativePrecisePixelsToCanvas({ mapOptions, inputViewport, outputOrigin: planeParams.origin, outputScale: planeParams.scale, mapPoints: true }, pointSet.canvasPoints);
        return pointSet.canvasPoints;
    }
    return outputViewport ? projectNativeValuesToPrecise({ mapOptions, outputViewport, mapPoints: !!mappedTransform }, pointSet.points) : null;
}

export function drawComplexLineSetOnPlane(ctx, planeParams, points) {
    if (Array.isArray(points)) strokeComplexArrayOnPlane(ctx, planeParams, points);
}

export function drawPlanarTransformedLine(ctx, planeParams, mappedTransform, zPts, col, map = null) {
    if (!Array.isArray(zPts) || !zPts.length || !mappedTransform || !hasFastMap(planeParams)) return;
    const interacting = isViewportManipulating();
    const heavy = appState.chainingEnabled && appState.chainCount > 8;
    const geometry = buildNativePlanarPolyline({
        map: planarMapOpts(mappedTransform, map), points: zPts,
        originX: planeParams.origin.x, originY: planeParams.origin.y,
        scaleX: planeParams.scale.x, scaleY: planeParams.scale.y,
        renderLimit: getRenderLimit(planeParams), jumpThresholdSq: getJumpThresholdSq(planeParams),
        toleranceSq: interacting ? 1 : 0.001, maxSegmentSq: interacting ? 1296 : 16,
        maxDepth: ((interacting && heavy) || (appState.chainingEnabled && appState.chainCount > 25)) ? 0 : (interacting ? 4 : 16),
        hasBranchCuts: baseExpressionHasBranches(appState) || appState.currentFunction === 'power',
        branchCutAngle: appState.branchCutAngle
    });
    roundStroke(ctx, col);
    ctx.stroke(buildPairPath2D(getPathCtor(ctx), geometry));
}

export function drawPointSetCollectionOnPlane(ctx, planeParams, pointSets, options = {}) {
    if (!Array.isArray(pointSets) || !pointSets.length) return;
    const colorOf = options.colorResolver || (ps => ps.color);
    const widthOf = options.lineWidthResolver || (ps => ps.lineWidth || LINE_WIDTH_NORMAL);
    const prepare = options.preparePointSet || (ps => ps);
    const mappedTransform = options.transformProfile || (options.transformFunc ? getMappedTransformProfile(appState.currentFunction, options.transformFunc) : null);
    const startIndex = clamp(Math.floor(options.startIndex === undefined ? 0 : requireFiniteNumber(options.startIndex, 'Point-set start index')), 0, pointSets.length);
    const endIndex = clamp(Math.floor(options.endIndex === undefined ? pointSets.length : requireFiniteNumber(options.endIndex, 'Point-set end index')), startIndex, pointSets.length);
    const linearEntries = mappedTransform && !mappedTransform.isConstant
        ? prepareNativeLinearGeometries(planeParams, mappedTransform, pointSets, startIndex, endIndex, options.map)
        : null;

    withSavedContext(ctx, () => {
        roundStroke(ctx);
        if (options.lineDash && ctx.setLineDash) ctx.setLineDash(options.lineDash);
        if (options.globalAlpha !== undefined) ctx.globalAlpha = options.globalAlpha;

        if (mappedTransform?.isConstant) {
            const first = pointSets.find(c => c && colorOf(c));
            if (!first) throw new Error('Constant-map rendering requires a visible point-set color.');
            const w = mappedTransform.constantValue;
            if (isFiniteComplex(w)) drawCircleMarker(ctx, mapToCanvasCoords(w.re, w.im, planeParams), 7, colorOf(first), 'rgba(255, 255, 255, 0.8)', 2);
            return;
        }

        for (let i = startIndex; i < endIndex; i++) {
            const src = pointSets[i];
            const precise = src && (planeParams.preciseViewport || (mappedTransform && src.canvasPoints && zPlaneParams.preciseViewport))
                ? preciseMappedGeometry(src, planeParams, mappedTransform, options.map) : null;
            if (precise) {
                const color = colorOf(src), lw = widthOf(src);
                if (!color || !lw) continue;
                ctx.lineWidth = lw; ctx.strokeStyle = color;
                if (src.role === 'grid-dots') {
                    ctx.fillStyle = color;
                    const r = Math.max(1.5, lw * 0.75);
                    for (let k = 0; k < precise.length; k += 2) {
                        if (!Number.isFinite(precise[k]) || !Number.isFinite(precise[k + 1])) continue;
                        ctx.beginPath(); ctx.arc(precise[k], precise[k + 1], r, 0, TWO_PI); ctx.fill();
                    }
                } else {
                    ctx.beginPath(); if (appendPairsToTarget(ctx, precise)) ctx.stroke();
                }
                continue;
            }
            if (linearEntries?.has(i)) {
                const color = colorOf(src), lw = widthOf(src);
                if (color && lw) { ctx.lineWidth = lw; drawCachedGridGeometry(ctx, planeParams, linearEntries.get(i), color); }
                continue;
            }

            const ps = prepare(src, options.transformFunc, planeParams);
            if (!ps || !Array.isArray(ps.points)) continue;
            const color = colorOf(ps), lw = widthOf(ps);
            if (!color || !lw) continue;
            ctx.lineWidth = lw;

            if (ps.role === 'grid-dots') {
                ctx.fillStyle = color;
                const r = Math.max(1.5, lw * 0.75);
                const pts = mappedTransform ? evaluateNativePoints(nativeOptionsForActiveMap(options.map), ps.points).values : ps.points;
                for (const m of pts) {
                    if (!isFiniteComplex(m)) continue;
                    const cp = mapToCanvasCoords(m.re, m.im, planeParams);
                    ctx.beginPath(); ctx.arc(cp.x, cp.y, r, 0, TWO_PI); ctx.fill();
                }
            } else if (mappedTransform) {
                drawPlanarTransformedLine(ctx, planeParams, mappedTransform, ps.points, color, options.map);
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
        state.currentFunction, state.vectorFieldFunction,
        requireFiniteNumber(state.streamlineStepSize, 'Streamline step size'),
        requireFiniteNumber(state.streamlineMaxLength, 'Streamline maximum length'),
        requireFiniteNumber(state.streamlineSeedDensityFactor, 'Streamline seed-density factor'),
        xMin, xMax, yMin, yMax, planeParams.width, planeParams.height
    ].join('|');
    if (options?.fresh || streamlineProgress.key !== progressKey) {
        streamlineProgress.key = progressKey;
        streamlineProgress.nextSeedOffset = 0;
    }

    let completed = true;
    withSavedContext(ctx, () => {
        roundStroke(ctx, undefined, state.streamlineThickness);
        const rows = Math.max(2, Math.floor(Math.min(40, requireFiniteNumber(state.gridDensity * state.streamlineSeedDensityFactor, 'Streamline seed density'))));
        const seeds = [];
        for (let r = 0; r <= rows; r++) {
            const y = yMin + (r / rows) * (yMax - yMin);
            for (let c = 0; c <= rows; c++) seeds.push(xMin + (c / rows) * (xMax - xMin), y);
        }

        const startOff = Math.min(streamlineProgress.nextSeedOffset, Math.max(0, seeds.length - (seeds.length % 2)));
        const maxSteps = Math.min(STREAMLINE_MAX_STEPS, state.streamlineMaxLength);
        const pathBudget = Math.max(1, Math.floor((isInteracting() ? 3500 : 12000) / Math.max(1, maxSteps)));
        const endOff = Math.min(seeds.length, startOff + pathBudget * 2);
        const batch = [];
        for (let o = startOff; o < endOff; o += 2) batch.push({ x: seeds[o], y: seeds[o + 1] });

        const magRange = Math.max(EPS, STREAMLINE_COLOR_MAX_MAG - STREAMLINE_COLOR_MIN_MAG);
        const buckets = Array.from({ length: STREAMLINE_COLOR_BUCKETS + 1 }, () => []);
        for (const path of traceStreamlines(batch, nativeOptionsForActiveMap(map), planeParams, state, { maxSteps })) {
            if (!Array.isArray(path) || path.length < 2) continue;
            for (let k = 0; k < path.length - 1; k++) {
                const a = mapToCanvasCoords(path[k].x, path[k].y, planeParams);
                const b = mapToCanvasCoords(path[k + 1].x, path[k + 1].y, planeParams);
                if (isFinitePt(a) && isFinitePt(b)) {
                    buckets[Math.round(clamp((path[k].magnitude - STREAMLINE_COLOR_MIN_MAG) / magRange, 0, 1) * STREAMLINE_COLOR_BUCKETS)].push(a.x, a.y, b.x, b.y);
                }
            }
        }
        streamlineProgress.nextSeedOffset = endOff;
        if (endOff < seeds.length) completed = false;

        buckets.forEach((segs, idx) => {
            if (!segs.length) return;
            ctx.strokeStyle = getStreamlineColorByMagnitude(STREAMLINE_COLOR_MIN_MAG + (idx / STREAMLINE_COLOR_BUCKETS) * magRange);
            ctx.beginPath();
            for (let i = 0; i < segs.length; i += 4) { ctx.moveTo(segs[i], segs[i + 1]); ctx.lineTo(segs[i + 2], segs[i + 3]); }
            ctx.stroke();
        });
    });

    if (!completed && !streamlineProgress.redrawScheduled) {
        streamlineProgress.redrawScheduled = true;
        const req = () => { streamlineProgress.redrawScheduled = false; requestUiRedraw(); };
        typeof setTimeout === 'function' ? setTimeout(req, 0) : req();
    }
    return completed;
}

export function drawPlanarInputShape(ctx, planeParams) {
    const shape = appState.currentInputShape;
    if (isMediaInputShape(shape)) return drawRasterWithWebGL(ctx, planeParams, false, null, getActiveMediaRaster());
    const generated = generateCurrentInputShapePointSets(planeParams, { currentFunction: appState.currentFunction, zetaContinuationEnabled: appState.zetaContinuationEnabled });
    const pointSets = appState.graphFullGridEnabled ? filterGraphFullGridPointSets(generated) : generated;
    const highlight = appState.cauchyIntegralModeEnabled && (shape === 'circle' || shape === 'arbitrary');
    drawPointSetCollectionOnPlane(ctx, planeParams, pointSets, {
        colorResolver: ps => highlight && (ps.role === 'shape-curve' || ps.role === 'shape-arbitrary') ? COLOR_CAUCHY_CONTOUR_Z : ps.color,
        lineWidthResolver: ps => highlight && (ps.role === 'shape-curve' || ps.role === 'shape-arbitrary') ? 3.5 : (ps.lineWidth || LINE_WIDTH_NORMAL)
    });
}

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
    const paths = dist > 0 ? traceStreamlines(
        particles.map(p => ({ x: p.x, y: p.y })), nativeOptionsForActiveMap(map), planeParams,
        { ...state, streamlineStepSize: dist / viewSpan / 0.1, streamlineMaxLength: 2 }, { maxSteps: 2 }
    ) : particles.map(() => []);

    withSavedContext(ctx, () => {
        ctx.fillStyle = COLOR_PARTICLE;
        ctx.beginPath();
        particles.forEach((p, i) => {
            p.lifetime = requireFiniteNumber(p.lifetime, 'Particle lifetime') + dt;
            const alive = paths[i].length >= 2;
            if (alive) { p.x = paths[i][1].x; p.y = paths[i][1].y; }
            if (!alive || p.lifetime > maxLife || p.x < minX || p.x > maxX || p.y < minY || p.y > maxY || !Number.isFinite(p.x) || !Number.isFinite(p.y)) {
                p.x = minX + Math.random() * spanX; p.y = minY + Math.random() * spanY; p.lifetime = 0;
            }
            const cp = toCanvasXY(p.x, p.y, planeParams, fast);
            if (cp.x >= 0 && cp.x <= planeParams.width && cp.y >= 0 && cp.y <= planeParams.height) {
                ctx.moveTo(cp.x + PARTICLE_RADIUS, cp.y);
                ctx.arc(cp.x, cp.y, PARTICLE_RADIUS, 0, TWO_PI);
            }
        });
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
    if (options.includeGeometry !== false) {
        if (isMediaInputShape(job.inputShape)) {
            rendered = drawRasterWithWebGL(ctx, planeParams, true, map, getActiveMediaRaster());
        } else {
            const ps = job.pointSets;
            const startIndex = clamp(Math.floor(options.startIndex === undefined ? 0 : requireFiniteNumber(options.startIndex, 'Transformed-shape start index')), 0, ps.length);
            const endIndex = clamp(Math.floor(options.endIndex === undefined ? ps.length : requireFiniteNumber(options.endIndex, 'Transformed-shape end index')), startIndex, ps.length);
            drawPointSetCollectionOnPlane(ctx, planeParams, ps, {
                transformFunc: job.transformFunc, transformProfile: job.transformProfile, map, startIndex, endIndex,
                colorResolver: s => job.highlightContour && (s.role === 'shape-curve' || s.role === 'shape-arbitrary') ? COLOR_CAUCHY_CONTOUR_W : s.color,
                lineWidthResolver: s => job.highlightContour && (s.role === 'shape-curve' || s.role === 'shape-arbitrary') ? 3.5 : (s.lineWidth || LINE_WIDTH_NORMAL)
            });
        }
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

export function drawPlanarTransformedProbe(ctx, planeParams, map) {
    withSavedContext(ctx, () => {
        const limit = getRenderLimit(planeParams);
        const nb = probeNeighborhoodCircle(appState.probeZ, appState.probeNeighborhoodSize);
        const cross = probeCrosshair(appState.probeZ, appState.probeNeighborhoodSize / PROBE_CROSSHAIR_SIZE_FACTOR);
        const mapped = evaluateNativePoints(nativeOptionsForActiveMap(map), [appState.probeZ, ...nb, ...cross]).values;
        if (isFiniteComplex(mapped[0])) drawCircleMarker(ctx, mapToCanvasCoords(mapped[0].re, mapped[0].im, planeParams), 5, COLOR_PROBE_MARKER);

        roundStroke(ctx, COLOR_PROBE_NEIGHBORHOOD, 1.5);
        const fast = hasFastMap(planeParams);
        let open = false, broken = false;
        ctx.beginPath();
        for (let i = 1; i <= nb.length; i++) {
            const w = mapped[i];
            if (!isFiniteComplex(w) || Math.abs(w.re) > limit || Math.abs(w.im) > limit) {
                if (open) { ctx.stroke(); ctx.beginPath(); open = false; }
                broken = true;
                continue;
            }
            const cp = toCanvasXY(w.re, w.im, planeParams, fast);
            if (!isFinitePt(cp)) { if (open) { ctx.stroke(); ctx.beginPath(); open = false; } broken = true; continue; }
            if (open) ctx.lineTo(cp.x, cp.y); else { ctx.moveTo(cp.x, cp.y); open = true; }
        }
        if (open) { if (!broken) ctx.closePath(); ctx.stroke(); }

        const off = 1 + nb.length;
        roundStroke(ctx, undefined, 2);
        drawProbeSegment(ctx, planeParams, mapped[off], mapped[off + 1], COLOR_PROBE_CONFORMAL_LINE_W_H);
        drawProbeSegment(ctx, planeParams, mapped[off + 2], mapped[off + 3], COLOR_PROBE_CONFORMAL_LINE_W_V);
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

export function drawZPlaneVectorField(ctx, planeParams, map) {
    const vp = requireVisibleViewport(planeParams);
    const density = clamp(Math.floor(requireFiniteNumber(appState.gridDensity, 'Vector-field density') * 0.75), 5, 25);
    const arrowScale = requireFiniteNumber(appState.vectorFieldScale, 'Vector-field arrow scale');
    const thickness = requireFiniteNumber(appState.vectorArrowThickness, 'Vector-field arrow thickness');
    const headSize = requireFiniteNumber(appState.vectorArrowHeadSize, 'Vector-field arrow-head size');
    const brightness = requireFiniteNumber(appState.domainBrightness, 'Vector-field brightness');
    const cell = Math.min(planeParams.width / density, planeParams.height / density);
    const len = cell * 0.38 * arrowScale, head = cell * headSize * 0.04;
    const fast = hasFastMap(planeParams);
    const vectors = buildNativeVectorField({
        map: nativeOptionsForActiveMap(map), xRange: vp.currentVisXRange, yRange: vp.currentVisYRange,
        density, inverse: appState.vectorFieldFunction === '1/f(z)'
    });

    withSavedContext(ctx, () => {
        roundStroke(ctx, undefined, thickness);
        for (const v of vectors) {
            const mag = Math.hypot(v.re, v.im);
            if (!(mag > 0) || !Number.isFinite(mag)) continue;
            const dx = v.re / mag, dy = -v.im / mag;
            let hue = (Math.atan2(v.im, v.re) / TWO_PI) % 1;
            if (hue < 0) hue += 1;
            const rgb = hslToRgb(hue, 0.85, clamp(0.35 + Math.log(1 + mag) * 0.08 * brightness, 0.2, 0.85));
            const color = `rgb(${rgb.r}, ${rgb.g}, ${rgb.b})`;
            const o = toCanvasXY(v.x, v.y, planeParams, fast);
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
}
