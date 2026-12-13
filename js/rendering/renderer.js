import { state, context, zPlaneParams, wPlaneParams, getEffectiveChainCount } from '../store/state.js';
import { runtime } from '../store/runtime.js';
import { COLOR_CRITICAL_POINT_Z, COLOR_CRITICAL_VALUE_W, COLOR_FTA_C_MARKER, COLOR_W_ORIGIN_GLOW } from '../constants/colors.js';
import { getCanvasBackgroundColor, getCanvasTextColor, getCanvasGridColors } from '../frontend/theme.js';
import { ZETA_REFLECTION_POINT_RE } from '../constants/numerical.js';
import { ORIGIN_GLOW_DURATION_MS, PLANAR_CANVAS_SUPERSAMPLE, normalizeOrbitColoringMode } from '../constants/rendering.js';
import { mapToCanvasCoords } from '../utils/canvas-utils.js';
import { resolveActiveMap } from '../math/active-map.js';
import { nativeOptionsForActiveMap } from '../native/map-runtime.js';
import { buildRasterSurfaceMesh, getImageRenderStage } from './draw-image-webgl.js';
import { getActiveMediaRaster, isMediaInputShape } from '../utils/raster-media.js';
import { drawLaplaceWindingVisualization, drawLaplaceTimeDomain } from './draw-laplace-panels.js';
import { getLaplaceFrameData } from '../analysis/laplace-transform.js';
import { ThreeManifoldsRenderer } from './3d-manifolds-renderer.js';
import { queryComputeChannel, cancelComputeChannel } from '../native/compute-scheduler.js';
import { generateCurrentInputShapePointSets, buildInputShapeGeometryConfig, isFoldableInputShape } from './shape-generators.js';
import { drawGraphSelectionOverlay, filterGraphFullGridPointSets } from './transformation-graph.js';
import { hideRiemannSurface, renderRiemannSurface } from './webgl-riemann-surface.js';
import { requireVisibleViewport, requireFiniteNumber, requireInteger, isFiniteComplex } from '../utils/numeric-contracts.js';
import { drawAxes, drawGrid, drawZerosAndPolesMarkers, drawCriticalPointMarker, withSavedContext, drawCircleMarker } from './canvas-primitives.js';
import {
    drawPlanarInputShape, drawPlanarTransformedShape, createPlanarTransformedShapeRenderJob,
    resolvePlanarTransformedFrame, drawResolvedPlanarFrame,
    drawPlanarProbe, drawPlanarTransformedProbe, drawConformalIndicatrices,
    drawStreamlinesOnZPlane, updateAndDrawParticles, drawPlanarInputOverlays, drawZPlaneVectorField
} from './draw-planar.js';
import { requestRedrawAll, requestUiRedraw } from './redraw-scheduler.js';
import { drawNavigationLayer } from '../navigation-plane.js';
import {
    renderPlanarDomainColoring,
    synchronizePlanarDomainVisibility,
    getPresentedDomainPlaneParams,
    setDomainPresentedListener
} from './domain-coloring.js';
import { updateWindingNumberDisplay } from '../analysis/cauchy.js';
import { drawDynamicWPlane, drawDynamicZPlane } from './draw-dynamic-plotting.js';
import { selectStableTissotIndicatrices } from '../analysis/tissot.js';
import { baseExpressionHasBranches } from '../analysis/riemann-surface.js';

const PLANAR_KEYS = [
    'currentInputShape', 'gridDensity', 'gridParameters', 'a0', 'b0', 'circleR', 'themeId',
    'arbitraryShapeMode', 'arbitraryShapeExpression', 'arbitraryShapeTMin', 'arbitraryShapeTMax',
    'arbitraryShapeClosed', 'arbitraryShapePoints', 'branchCutAngle', 'mediaSize', 'mediaOpacity',
    'mediaAspectRatio', 'mediaVersion', 'cauchyIntegralModeEnabled', 'graphViewEnabled',
    'graphFullGridEnabled', 'graphGridFamily', 'graphLayerLockEnabled', 'graphSelectedShape',
    'graphSelectedLineIndex', 'gridColor1', 'gridColor2', 'videoProcessingFps'
];
const DOMAIN_KEYS = ['domainPalette', 'domainBrightness', 'domainContrast', 'domainSaturation', 'domainLightnessCycles'];
const FLOW_KEYS = [
    'vectorFieldScale', 'vectorArrowThickness', 'vectorArrowHeadSize',
    'streamlineStepSize', 'streamlineMaxLength', 'streamlineThickness', 'streamlineSeedDensityFactor'
];

const createLayerCache = () => ({ key: null, pendingKey: null, viewport: null, canvas: null, ctx: null, renderJob: null, nextPointSet: 0 });
const invalidateCache = c => { if (c) { c.key = null; c.pendingKey = null; c.viewport = null; c.renderJob = null; c.nextPointSet = 0; } };
const isPanning = p => Boolean(p?.isPanning);
const hasValidViewport = p => Boolean(
    p?.origin && p?.scale &&
    Number.isFinite(p.origin.x) && Number.isFinite(p.origin.y) &&
    Number.isFinite(p.scale.x) && Number.isFinite(p.scale.y) &&
    p.scale.x !== 0 && p.scale.y !== 0 && p.width > 0 && p.height > 0
);

const wStaticThreeRenderers = new WeakMap();
const zPlanarInputCache = createLayerCache();
const zFlowCache = createLayerCache();
const wPlanarCache = createLayerCache();
const indicatrixCache = { key: null, value: [] };

function planarCacheKey(isW, params, map) {
    requireVisibleViewport(zPlaneParams, 'Planar cache viewport');
    const dom = Boolean(state.domainColoringEnabled);
    return JSON.stringify([
        isW ? 'w' : 'z',
        map.signature,
        Boolean(state.conformalGridEnabled),
        Boolean(state.zetaContinuationEnabled),
        dom,
        dom ? [...DOMAIN_KEYS.map(k => state[k]), normalizeOrbitColoringMode(state.orbitColoringMode)] : null,
        state.chainingEnabled ? normalizeOrbitColoringMode(state.orbitColoringMode) : null,
        ...PLANAR_KEYS.map(k => state[k]),
        zPlaneParams.currentVisXRange,
        zPlaneParams.currentVisYRange,
        params?.origin?.x, params?.origin?.y,
        params?.scale?.x, params?.scale?.y,
        params?.width, params?.height
    ]);
}

function zFlowCacheKey(map) {
    return JSON.stringify([
        planarCacheKey(false, zPlaneParams, map),
        state.vectorFieldFunction,
        Boolean(state.streamlineFlowEnabled),
        ...FLOW_KEYS.map(k => state[k]),
        state.vectorFieldEnabled && !state.streamlineFlowEnabled ? state.domainBrightness : null
    ]);
}

function compositeLayer(cache, targetCtx, params, exact = true) {
    withSavedContext(targetCtx, () => {
        if (targetCtx.imageSmoothingEnabled !== undefined) targetCtx.imageSmoothingEnabled = true;
        if (targetCtx.imageSmoothingQuality !== undefined) targetCtx.imageSmoothingQuality = 'high';
        if (!exact && cache.viewport && hasValidViewport(params)) {
            const vp = cache.viewport;
            const rx = params.scale.x / vp.scaleX;
            const ry = params.scale.y / vp.scaleY;
            if (Number.isFinite(rx) && Number.isFinite(ry) && rx > 1e-4 && rx < 1e4 && ry > 1e-4 && ry < 1e4) {
                const dx = params.origin.x - vp.originX * rx;
                const dy = params.origin.y - vp.originY * ry;
                targetCtx.drawImage(cache.canvas, 0, 0, cache.canvas.width, cache.canvas.height, dx, dy, vp.width * rx, vp.height * ry);
                return;
            }
        }
        targetCtx.drawImage(cache.canvas, 0, 0, cache.canvas.width, cache.canvas.height, 0, 0, params.width, params.height);
    });
}

function prepareLayer(cache, params, scale, clear) {
    const w = Math.max(1, Math.ceil(params.width * scale)), h = Math.max(1, Math.ceil(params.height * scale));
    const resized = cache.canvas.width !== w || cache.canvas.height !== h;
    if (resized) { cache.canvas.width = w; cache.canvas.height = h; invalidateCache(cache); }
    if (clear) { cache.ctx.setTransform(1, 0, 0, 1, 0, 0); cache.ctx.clearRect(0, 0, w, h); }
    cache.ctx.setTransform(scale, 0, 0, scale, 0, 0);
    return resized;
}

function renderThroughCache(cache, targetCtx, params, key, enabled, render, renderUncached = render) {
    if (!targetCtx || !params) return true;
    const scale = isMediaInputShape(state.currentInputShape) ? 1 : PLANAR_CANVAS_SUPERSAMPLE;
    if (enabled && cache?.canvas && cache.key === key) { compositeLayer(cache, targetCtx, params, true); return true; }
    if (!cache || params.width <= 0 || params.height <= 0 || typeof document === 'undefined') return false;
    if (!cache.canvas) {
        cache.canvas = document.createElement('canvas');
        cache.ctx = cache.canvas.getContext('2d');
        if (!cache.ctx) { cache.canvas = null; return false; }
    }
    if (!enabled) {
        invalidateCache(cache);
        prepareLayer(cache, params, scale, true);
        const complete = renderUncached(cache.ctx, key, true) !== false;
        compositeLayer(cache, targetCtx, params, true);
        return complete;
    }
    const resized = prepareLayer(cache, params, scale, false);
    const fresh = resized || cache.pendingKey !== key;
    if (fresh) cache.pendingKey = key;
    const clear = () => prepareLayer(cache, params, scale, true);
    const complete = render(cache.ctx, key, fresh, clear) !== false;
    if (complete) {
        cache.key = key;
        cache.pendingKey = null;
        cache.viewport = hasValidViewport(params)
            ? { originX: params.origin.x, originY: params.origin.y, scaleX: params.scale.x, scaleY: params.scale.y, width: params.width, height: params.height }
            : null;
    }
    compositeLayer(cache, targetCtx, params, complete);
    return complete;
}

function fillBackground(ctx, params) {
    if (!ctx || !params) return;
    ctx.fillStyle = getCanvasBackgroundColor();
    ctx.fillRect(0, 0, params.width, params.height);
}

function drawPreimageMarkers(ctx, params, points, target = false) {
    if (!Array.isArray(points) || !points.length) return;
    withSavedContext(ctx, () => {
        for (const p of points) {
            if (!isFiniteComplex(p)) continue;
            drawCircleMarker(ctx, mapToCanvasCoords(p.re, p.im, params), target ? 6 : 5, target ? '#fb7185' : '#facc15', '#ffffff', 1.5);
        }
    });
}

function drawContinuationValues(ctx, params) {
    const pts = state.continuationValues;
    if (!Array.isArray(pts) || pts.length < 2) return;
    withSavedContext(ctx, () => {
        ctx.strokeStyle = '#22d3ee'; ctx.lineWidth = 3; ctx.beginPath();
        let active = false;
        for (const p of pts) {
            if (!isFiniteComplex(p)) { active = false; continue; }
            const c = mapToCanvasCoords(p.re, p.im, params);
            if (active) ctx.lineTo(c.x, c.y); else { ctx.moveTo(c.x, c.y); active = true; }
        }
        ctx.stroke();
    });
}

function drawCriticalMarkers(ctx, params, points, color) {
    if (!Array.isArray(points)) return;
    for (const p of points) if (isFiniteComplex(p)) drawCriticalPointMarker(ctx, mapToCanvasCoords(p.re, p.im, params), color);
}

function drawZetaUndefinedOverlay(ctx, params) {
    if (state.currentFunction !== 'zeta' || state.zetaContinuationEnabled) return;
    const vp = requireVisibleViewport(params);
    const [xMin, xMax] = vp.currentVisXRange, [yMin, yMax] = vp.currentVisYRange;
    const xMaxRect = Math.min(ZETA_REFLECTION_POINT_RE, xMax);
    if (![xMin, xMax, yMin, yMax].every(Number.isFinite) || xMaxRect <= xMin) return;
    const tl = mapToCanvasCoords(xMin, yMax, params), br = mapToCanvasCoords(xMaxRect, yMin, params);
    withSavedContext(ctx, () => {
        ctx.fillStyle = 'rgba(30,30,60,0.35)';
        ctx.fillRect(tl.x, tl.y, br.x - tl.x, br.y - tl.y);
        if (xMaxRect - xMin > 50 / params.scale.x) {
            ctx.fillStyle = 'rgba(180,180,220,0.6)';
            ctx.font = "italic 11px 'SF Pro Text',sans-serif";
            ctx.textAlign = 'center';
            const tc = mapToCanvasCoords((xMin + xMaxRect) / 2, yMin + 0.2 * (yMax - yMin), params);
            ctx.fillText(`Re(z) ≤ ${ZETA_REFLECTION_POINT_RE.toFixed(1)} (Undefined by Sum)`, tc.x, tc.y);
        }
    });
}

function drawTaylorConvergenceOverlay(ctx, params) {
    if (!state.taylorSeriesEnabled || !isFiniteComplex(state.taylorSeriesCenter)) return;
    const r = state.taylorSeriesConvergenceRadius;
    const c = mapToCanvasCoords(state.taylorSeriesCenter.re, state.taylorSeriesCenter.im, params);
    if (Number.isFinite(r) && r > 1e-9) {
        const rc = r * params.scale.x;
        if (rc >= Math.max(params.width, params.height) * 2) return;
        withSavedContext(ctx, () => {
            ctx.fillStyle = state.gridColor2; ctx.strokeStyle = state.gridColor2; ctx.lineWidth = 1;
            ctx.beginPath(); ctx.arc(c.x, c.y, rc, 0, Math.PI * 2);
            ctx.globalAlpha = 0.2; ctx.fill(); ctx.globalAlpha = 0.5; ctx.stroke();
        });
    } else if (r === 0) {
        withSavedContext(ctx, () => {
            ctx.globalAlpha = 0.5;
            drawCircleMarker(ctx, c, 2, state.gridColor2);
        });
    }
}

function drawTaylorPickerReticle(ctx, params, isZ) {
    if ((!state.taylorSeriesCanvasClickCenterEnabled && !state.canvasClickPickerTarget) || !state.taylorSeriesHoverPoint) return;
    if (state.taylorSeriesHoverPoint.isZ !== isZ) return;
    const { world } = state.taylorSeriesHoverPoint;
    const pt = mapToCanvasCoords(world.x, world.y, params);
    if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) return;

    withSavedContext(ctx, () => {
        ctx.beginPath(); ctx.arc(pt.x, pt.y, 24, 0, Math.PI * 2);
        ctx.fillStyle = state.gridColor2; ctx.globalAlpha = 0.2; ctx.fill();
        ctx.lineWidth = 2; ctx.strokeStyle = state.gridColor2; ctx.globalAlpha = 0.95; ctx.stroke();
        ctx.globalAlpha = 1;

        drawCircleMarker(ctx, pt, 3, '#ffffff', state.gridColor2, 1.5);

        ctx.beginPath();
        ctx.moveTo(pt.x - 32, pt.y); ctx.lineTo(pt.x - 10, pt.y);
        ctx.moveTo(pt.x + 10, pt.y); ctx.lineTo(pt.x + 32, pt.y);
        ctx.moveTo(pt.x, pt.y - 32); ctx.lineTo(pt.x, pt.y - 10);
        ctx.moveTo(pt.x, pt.y + 10); ctx.lineTo(pt.x, pt.y + 32);
        ctx.globalAlpha = 0.7; ctx.lineWidth = 1; ctx.stroke();
        ctx.globalAlpha = 1;

        const text = `z₀ = ${Number(world.x).toFixed(2)} ${Number(world.y) < 0 ? '−' : '+'} ${Math.abs(Number(world.y)).toFixed(2)}i`;
        ctx.font = '600 11px system-ui, -apple-system, sans-serif';
        const tw = ctx.measureText(text).width, bx = pt.x + 18, by = pt.y - 18;
        ctx.fillStyle = getCanvasBackgroundColor(); ctx.strokeStyle = 'rgba(168, 85, 247, 0.7)'; ctx.lineWidth = 1;
        ctx.beginPath(); ctx.roundRect(bx - 5, by - 13, tw + 10, 18, 5); ctx.fill(); ctx.stroke();
        ctx.fillStyle = getCanvasTextColor(); ctx.fillText(text, bx, by);
    });
}

function getConformalIndicatrixData(map) {
    requireVisibleViewport(zPlaneParams, 'Conformal-grid viewport');
    const [xRange, yRange] = [zPlaneParams.currentVisXRange, zPlaneParams.currentVisYRange];
    const key = [map.signature, state.gridDensity, ...xRange, ...yRange].join('|');
    if (indicatrixCache.key !== key) {
        const res = queryComputeChannel('tissot', key, 'buildNativeTissot', [{
            map: nativeOptionsForActiveMap(map), xRange, yRange, density: state.gridDensity, segments: 72
        }]);
        if (res.ready && res.value) {
            indicatrixCache.key = key;
            indicatrixCache.value = selectStableTissotIndicatrices(res.value);
        }
    }
    return indicatrixCache.value;
}

function drawZPlane2DOverlay(zCtx, zDom, activeZParams, map, timestamp) {
    const flowActive = state.vectorFieldEnabled || state.streamlineFlowEnabled;
    if (!zCtx || !activeZParams) {
        if (state.navigationModeEnabled) { invalidateCache(zFlowCache); invalidateCache(zPlanarInputCache); drawNavigationLayer(zCtx, activeZParams); }
        else if (flowActive) { invalidateCache(zPlanarInputCache); zFlowCacheKey(map); }
        else { invalidateCache(zFlowCache); planarCacheKey(false, activeZParams, map); }
        if (state.conformalGridEnabled) getConformalIndicatrixData(map);
        if (!state.particleAnimationEnabled || state.navigationModeEnabled) runtime.particlesLastUpdateTime = null;
        return;
    }

    if (zDom && !zDom.hidden) {
        if (zDom.style) zDom.style.background = getCanvasBackgroundColor();
        withSavedContext(zCtx, () => { zCtx.setTransform(1, 0, 0, 1, 0, 0); zCtx.clearRect(0, 0, activeZParams.width, activeZParams.height); });
    } else fillBackground(zCtx, activeZParams);

    drawAxes(zCtx, activeZParams, 'Re(z)', 'Im(z)');
    drawZetaUndefinedOverlay(zCtx, activeZParams);
    if (!state.domainColoringEnabled && !state.navigationModeEnabled && !flowActive && state.currentInputShape !== 'empty_grid') {
        drawGrid(zCtx, activeZParams, { targetCount: state.gridDensity, ...getCanvasGridColors() });
    }

    if (state.navigationModeEnabled) {
        invalidateCache(zFlowCache); invalidateCache(zPlanarInputCache);
        drawNavigationLayer(zCtx, activeZParams);
    } else if (flowActive) {
        invalidateCache(zPlanarInputCache);
        const cacheEnabled = !(state.manifold3dViewEnabled && state.manifoldTransformationEnabled);
        renderThroughCache(zFlowCache, zCtx, activeZParams, zFlowCacheKey(map), cacheEnabled, (ctx, key, _fresh, clear) =>
            state.streamlineFlowEnabled
                ? drawStreamlinesOnZPlane(ctx, activeZParams, state, map, { cacheKey: key, onReadyClear: clear })
                : drawZPlaneVectorField(ctx, activeZParams, map, { onReadyClear: clear })
        );
    } else {
        cancelComputeChannel('z-flow');
        invalidateCache(zFlowCache);
        if (state.currentInputShape !== 'empty_grid') {
            const cacheEnabled = !state.navigationModeEnabled && !state.vectorFieldEnabled && !(state.manifold3dViewEnabled && state.manifoldTransformationEnabled) && !(isMediaInputShape() && runtime.media.video) && !isPanning(runtime.interaction.panZ);
            renderThroughCache(zPlanarInputCache, zCtx, activeZParams, planarCacheKey(false, activeZParams, map), cacheEnabled, (ctx, _k, _f, clear) => { clear?.(); drawPlanarInputShape(ctx, activeZParams); return true; });
        }
        if (state.radialDiscreteStepsEnabled || baseExpressionHasBranches(state)) drawPlanarInputOverlays(zCtx, activeZParams);
    }

    if (state.dynamicPlotting?.enabled) drawDynamicZPlane(zCtx, activeZParams);
    if (!state.navigationModeEnabled) {
        if (state.showZerosPoles) drawZerosAndPolesMarkers(zCtx, activeZParams);
        if (state.showCriticalPoints && state.criticalPoints?.length) drawCriticalMarkers(zCtx, activeZParams, state.criticalPoints, COLOR_CRITICAL_POINT_Z);
    }
    if (state.graphViewEnabled) drawGraphSelectionOverlay(zCtx, activeZParams);
    if (state.conformalGridEnabled) drawConformalIndicatrices(zCtx, activeZParams, getConformalIndicatrixData(map), 'source');
    if (state.taylorSeriesEnabled && !state.navigationModeEnabled) drawTaylorConvergenceOverlay(zCtx, activeZParams);
    if (state.probeActive && !state.chainingEnabled && !state.navigationModeEnabled && !isPanning(runtime.interaction.panZ)) drawPlanarProbe(zCtx, activeZParams);
    if (state.preimageExplorerEnabled && state.preimageRoots.length) drawPreimageMarkers(zCtx, activeZParams, state.preimageRoots);
    if (state.taylorSeriesCanvasClickCenterEnabled || state.canvasClickPickerTarget) drawTaylorPickerReticle(zCtx, activeZParams, true);

    if (!state.particleAnimationEnabled || state.navigationModeEnabled) runtime.particlesLastUpdateTime = null;
    else updateAndDrawParticles(zCtx, activeZParams, state, map, timestamp);
}

setDomainPresentedListener(timestamp => {
    if (state.laplaceModeEnabled || state.manifoldTransformationEnabled || state.isWFullScreen) return;
    const zCtx = context.zCtx, zDom = context.zDomainColorCanvas;
    if (!zCtx || !zPlaneParams || !state.domainColoringEnabled || !zDom || zDom.hidden) return;
    const activeZParams = getPresentedDomainPlaneParams(zPlaneParams);
    drawZPlane2DOverlay(zCtx, zDom, activeZParams, resolveActiveMap(), timestamp);
});

export function drawZPlaneContent(timestamp) {
    const zCtx = context.zCtx, zDom = context.zDomainColorCanvas;
    synchronizePlanarDomainVisibility();
    if (state.laplaceModeEnabled) {
        if (zCtx && zPlaneParams) drawLaplaceTimeDomain(zCtx, state.laplaceTimeDomainSignal, zPlaneParams, getLaplaceFrameData(state.laplaceTimeDomainSignal));
        return;
    }
    const map = resolveActiveMap();
    if (state.manifoldTransformationEnabled) return;
    const domainActive = Boolean(state.domainColoringEnabled && zDom && !zDom.hidden);
    if (domainActive) renderPlanarDomainColoring(zDom, zPlaneParams, timestamp);
    const activeZParams = domainActive ? getPresentedDomainPlaneParams(zPlaneParams) : zPlaneParams;
    drawZPlane2DOverlay(zCtx, zDom, activeZParams, map, timestamp);
}

function prepareThreeWRenderer(container, params) {
    if (!container) throw new Error('Three-dimensional W-plane rendering requires its container.');
    if (container.style && params?.width && params?.height) {
        container.style.width = `${params.width}px`;
        container.style.height = `${params.height}px`;
    }
    let renderer = wStaticThreeRenderers.get(container);
    if (!renderer) {
        renderer = new ThreeManifoldsRenderer(container, 'w', { foldMode: isMediaInputShape(state.currentInputShape) ? 'raster' : 'grid' });
        wStaticThreeRenderers.set(container, renderer);
    }
    renderer.onFoldTargetSelected = target => {
        state.preimageTarget = target;
        const map = resolveActiveMap();
        const key = `${map.signature}|${target.re}|${target.im}|${zPlaneParams.currentVisXRange.join(',')}|${zPlaneParams.currentVisYRange.join(',')}`;
        const res = queryComputeChannel('preimages', key, 'findNativePreimages', [{
            density: 18, maxIterations: 28, map: nativeOptionsForActiveMap(map), target,
            xRange: zPlaneParams.currentVisXRange, yRange: zPlaneParams.currentVisYRange
        }], {
            onReady: roots => {
                state.preimageRoots = roots;
                state.preimageStatus = `${roots.length} preimage${roots.length === 1 ? '' : 's'}`;
                requestUiRedraw();
            }
        });
        if (res.ready && res.value) {
            state.preimageRoots = res.value;
            state.preimageStatus = `${res.value.length} preimage${res.value.length === 1 ? '' : 's'}`;
            requestUiRedraw();
        } else {
            state.preimageStatus = 'Computing…';
        }
    };
    return renderer;
}

function renderFoldSurface(threeContainer, params, map) {
    const three = prepareThreeWRenderer(threeContainer, params);
    const isMedia = isMediaInputShape(state.currentInputShape);
    three.setFoldMode(isMedia ? 'raster' : 'grid');
    const outX = params.currentVisXRange, outY = params.currentVisYRange;
    if (isMedia) {
        const raster = getActiveMediaRaster();
        if (!raster) throw new Error('Raster fold rendering requires a decoded raster source.');
        const key = [getImageRenderStage(map), map.signature, raster.token, raster.center.re, raster.center.im, raster.size.width, raster.size.height, state.foldSurfaceHeightScale, ...outX, ...outY].join('|');
        if (three.rasterSurfaceKey !== key) {
            const surface = buildRasterSurfaceMesh(params, map, raster);
            if (surface) { three.rasterSurfaceKey = key; three.setRasterSurface(surface, raster.source, raster.opacity, state.foldSurfaceHeightScale); }
        } else {
            three.setRasterSurface(three.rasterSurfaceData, raster.source, raster.opacity, state.foldSurfaceHeightScale);
        }
    } else {
        const cfg = buildInputShapeGeometryConfig(zPlaneParams, { currentFunction: state.currentFunction, zetaContinuationEnabled: state.zetaContinuationEnabled, gridDensity: state.gridDensity, curvePoints: 250 });
        const key = [map.signature, JSON.stringify(cfg), state.gridColor1, state.gridColor2, state.graphViewEnabled, state.graphFullGridEnabled, state.graphGridFamily, state.graphLayerLockEnabled, state.graphSelectedShape, state.graphSelectedLineIndex, state.foldSurfaceHeightScale, ...outX, ...outY].join('|');
        if (three.gridFoldSurfaceKey !== key) {
            const gen = generateCurrentInputShapePointSets(zPlaneParams, cfg);
            const pts = state.graphViewEnabled && state.graphFullGridEnabled ? filterGraphFullGridPointSets(gen) : gen;
            const res = queryComputeChannel('fold-3d', key, 'buildNativeGridFold', [
                { mapOptions: nativeOptionsForActiveMap(map), sourceXRange: cfg.xRange, outputXRange: outX, outputYRange: outY, heightScale: state.foldSurfaceHeightScale },
                pts
            ]);
            if (res.ready && res.value) {
                three.gridFoldSurfaceKey = key;
                three.setGridFoldSurface(res.value, state.foldSurfaceHeightScale);
            }
        } else {
            three.setGridFoldSurface(three.gridFoldSurfaceData, state.foldSurfaceHeightScale);
        }
    }
    three.setFoldPreimageMarkers(state.preimageRoots, state.preimageTarget, map);
    three.render();
}

export function drawWPlaneContent(options = {}) {
    context.riemannSurfaceContourPipeline = null;
    const canvas = context.wCanvas, ctx = context.wCtx, params = wPlaneParams;
    const threeContainer = context.controls.wPlaneThreeContainer;
    if (!canvas || !ctx || !params) throw new Error('W-plane rendering requires initialized canvas, context, and viewport.');

    const stopThree = () => wStaticThreeRenderers.get(threeContainer)?.stopAnimationLoop();

    if (state.laplaceModeEnabled) {
            hideRiemannSurface(canvas);
            stopThree();
            drawLaplaceWindingVisualization(ctx, state.laplaceTimeDomainSignal, params, getLaplaceFrameData(state.laplaceTimeDomainSignal), { showIntegralEvaluation: !state.laplaceHideIntegralEvaluation });
            return;
        }

        const requested = requireInteger(state.chainCount, 'W-plane chain count');
        if (requested < 1 || requested > 3000) throw new Error('W-plane chain count must be from one through 3000.');
        const effectiveCount = getEffectiveChainCount(state);
        const map = resolveActiveMap(state.chainingEnabled ? effectiveCount - 1 : 0);

        if (state.riemannSurfaceEnabled) {
            stopThree();
            if (params.preciseViewport) {
                hideRiemannSurface(canvas);
                fillBackground(ctx, params);
                withSavedContext(ctx, () => {
                    ctx.fillStyle = getCanvasTextColor(); ctx.font = '13px sans-serif'; ctx.textAlign = 'center';
                    ctx.fillText('Riemann surface is unavailable beyond GPU precision.', params.width * 0.5, 28);
                });
                return;
            }
            if (options.renderRiemannSurface !== false) {
                const stage = state.chainingEnabled ? effectiveCount : 1;
                context.riemannSurfaceContourPipeline = { stage, map };
                renderRiemannSurface(canvas, { stage, map });
                canvas.classList?.toggle('hidden', true);
            }
            return;
        }

        hideRiemannSurface(canvas);
        if (state.manifoldTransformationEnabled || state.manifold3dViewEnabled) { stopThree(); return; }
        if (state.foldSurface3dEnabled && (isMediaInputShape(state.currentInputShape) || isFoldableInputShape(state.currentInputShape))) {
            renderFoldSurface(threeContainer, params, map);
            return;
        }

        stopThree();
        fillBackground(ctx, params);
        drawAxes(ctx, params, 'Re(w)', 'Im(w)');

        if (state.currentFunction === 'polynomial' && state.currentInputShape === 'circle' && isFiniteComplex(state.polynomialCoeffs?.[0])) {
            const c = mapToCanvasCoords(state.polynomialCoeffs[0].re, state.polynomialCoeffs[0].im, params);
            withSavedContext(ctx, () => {
                drawCircleMarker(ctx, c, 5, COLOR_FTA_C_MARKER);
                ctx.fillStyle = getCanvasTextColor(); ctx.font = "10px 'SF Pro Text', sans-serif"; ctx.textAlign = 'center';
                ctx.fillText('P(0)', c.x, c.y - 10);
            });
        }

        const glowStart = requireFiniteNumber(runtime.rendering.wOriginGlowTime, 'W-origin glow timestamp');
        if (glowStart > 0) {
            const elapsed = Date.now() - glowStart;
            if (elapsed >= ORIGIN_GLOW_DURATION_MS) runtime.rendering.wOriginGlowTime = 0;
            else {
                const alpha = 1 - elapsed / ORIGIN_GLOW_DURATION_MS;
                withSavedContext(ctx, () => drawCircleMarker(ctx, mapToCanvasCoords(0, 0, params), 8 + (1 - alpha) * 12, COLOR_W_ORIGIN_GLOW.replace('0.7', (alpha * 0.7).toFixed(2))));
            }
        }

        if (!state.navigationModeEnabled && state.currentInputShape !== 'empty_grid') {
            drawGrid(ctx, params, { targetCount: state.gridDensity, ...getCanvasGridColors() });
        }

        const cacheEnabled = !state.manifold3dViewEnabled && !state.navigationModeEnabled && !(isMediaInputShape() && runtime.media.video);
        if (state.navigationModeEnabled) {
            invalidateCache(wPlanarCache);
            drawNavigationLayer(ctx, params, map);
        } else if (state.currentInputShape !== 'empty_grid') {
            if (!Number.isInteger(map.stage)) throw new Error('W-plane transformed rendering requires a resolved native map stage.');
            const drawWFrame = (cCtx, _key, _fresh, clear) => {
                const job = createPlanarTransformedShapeRenderJob(map);
                if (isMediaInputShape(job.inputShape)) {
                    clear?.();
                    return drawPlanarTransformedShape(cCtx, params, map, { renderJob: job, index: map.stage });
                }
                const resolved = resolvePlanarTransformedFrame(params, job);
                if (!resolved.ready) return false;
                clear?.();
                drawResolvedPlanarFrame(cCtx, params, job, resolved);
                return true;
            };
            renderThroughCache(wPlanarCache, ctx, params, planarCacheKey(true, params, map), cacheEnabled, drawWFrame, drawWFrame);
        } else {
            cancelComputeChannel('planar-w');
        }

        if (state.dynamicPlotting?.enabled) drawDynamicWPlane(ctx, params, map.evaluate, map.stage);
        if (state.preimageExplorerEnabled && state.preimageTarget) {
            drawPreimageMarkers(ctx, params, [state.preimageTarget], true);
            if (state.preimageStatus) { ctx.fillStyle = '#ffffff'; ctx.font = '12px sans-serif'; ctx.fillText(state.preimageStatus, 12, 20); }
        }
        if (state.continuationValues.length > 1) drawContinuationValues(ctx, params);
        if (state.showCriticalPoints && !state.navigationModeEnabled && state.criticalValues?.length) drawCriticalMarkers(ctx, params, state.criticalValues, COLOR_CRITICAL_VALUE_W);
        if (state.probeActive && !state.chainingEnabled && !state.navigationModeEnabled) drawPlanarTransformedProbe(ctx, params, map);
        if (state.conformalGridEnabled) drawConformalIndicatrices(ctx, params, getConformalIndicatrixData(map), 'mapped');
        if (state.taylorSeriesCanvasClickCenterEnabled || state.canvasClickPickerTarget) drawTaylorPickerReticle(ctx, params, false);
        updateWindingNumberDisplay();
}
