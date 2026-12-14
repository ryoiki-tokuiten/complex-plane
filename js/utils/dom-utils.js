import { state, context, zPlaneParams, wPlaneParams, wPlaneInitialRanges, zPlaneInitialRanges, laplaceComPlaneParams, laplaceSpectrumPlaneParams } from '../store/state.js';
import { DEFAULT_CANVAS_WIDTH, DEFAULT_CANVAS_HEIGHT } from '../constants/rendering.js';
import { TAYLOR_CENTER_PRESETS } from '../constants/numerical.js';
import { updatePlaneViewportRanges } from './canvas-utils.js';
import { synchronizePreciseViewport } from '../native/precise-viewport.js';
import { bigFixedToNumber, numberToBigFixed } from '../math/unified-camera.js';
import { DOMAIN_TEXTURE_LIMIT } from '../rendering/domain-coloring.js';

const { controls } = context;

export function formatTaylorNumericValue(value) {
    if (!Number.isFinite(value)) return '0';
    return Number((Math.abs(value) < 1e-10 ? 0 : value).toFixed(6)).toString();
}

export function findTaylorCenterPreset(re, im) {
    return TAYLOR_CENTER_PRESETS.find(p => Math.abs(p.re - re) < 1e-9 && Math.abs(p.im - im) < 1e-9) || null;
}

export function setupCanvasReferences() {
    const zCanvas = controls.zPlaneCanvas;
    const wCanvas = controls.wPlaneCanvas;
    const zDomainColorCanvas = controls.zPlaneDomainCanvas;
    if (!zCanvas || !wCanvas || !zDomainColorCanvas) {
        throw new Error('Plane canvases must be mounted before renderer initialization.');
    }
    const zCtx = zCanvas.getContext('2d');
    const wCtx = wCanvas.getContext('2d');
    zCtx.imageSmoothingEnabled = wCtx.imageSmoothingEnabled = true;
    zCtx.imageSmoothingQuality = wCtx.imageSmoothingQuality = 'high';
    Object.assign(context, { zCanvas, wCanvas, zCtx, wCtx, zDomainColorCanvas });
}

function setupCanvasBaseParams(planeParams, canvasElement, isFullscreen = false) {
    const parent = canvasElement.parentElement;
    const hasParent = isFullscreen ? !!parent : !!(parent && parent.clientWidth > 50 && parent.clientHeight > 50);
    // The z overlay and domain-coloring surface must share the full viewport.
    const maxDimension = planeParams === zPlaneParams ? DOMAIN_TEXTURE_LIMIT : 2560;
    const w = Math.min(maxDimension, Math.max(1, Math.round(hasParent ? parent.clientWidth : DEFAULT_CANVAS_WIDTH)));
    const h = Math.min(maxDimension, Math.max(1, Math.round(hasParent ? parent.clientHeight : DEFAULT_CANVAS_HEIGHT)));
    if (canvasElement.width !== w) canvasElement.width = w;
    if (canvasElement.height !== h) canvasElement.height = h;
    planeParams.width = canvasElement.width;
    planeParams.height = canvasElement.height;
}

function setupPrimaryPlaneParameters(planeParams, initialRanges, zoom, updateFromSlider) {
    const hasBigCenter = typeof planeParams.centerBigX === 'bigint' && typeof planeParams.centerBigY === 'bigint';
    const worldCenterX = hasBigCenter ? bigFixedToNumber(planeParams.centerBigX) : (planeParams.currentVisXRange[0] + planeParams.currentVisXRange[1]) / 2;
    const worldCenterY = hasBigCenter ? bigFixedToNumber(planeParams.centerBigY) : (planeParams.currentVisYRange[0] + planeParams.currentVisYRange[1]) / 2;
    const initialXSpan = initialRanges.x[1] - initialRanges.x[0];
    const initialYSpan = initialRanges.y[1] - initialRanges.y[0];
    if (initialXSpan <= 0 || initialYSpan <= 0) return;

    const baseScale = Math.min(planeParams.width / initialXSpan, planeParams.height / initialYSpan);
    if (updateFromSlider) {
        if (typeof planeParams.centerBigX !== 'bigint') planeParams.centerBigX = numberToBigFixed(worldCenterX);
        if (typeof planeParams.centerBigY !== 'bigint') planeParams.centerBigY = numberToBigFixed(worldCenterY);
        const minDim = Math.max(1, Math.min(planeParams.width || 1, planeParams.height || 1));
        const totalLog10 = Math.max(-300, Math.log10((0.5 * minDim) / baseScale) - Math.log10(Math.max(1e-300, Number(zoom) || 1)));
        planeParams.scaleExp10 = Math.floor(totalLog10);
        planeParams.scaleMant = Math.pow(10, totalLog10 - planeParams.scaleExp10);
    }

    const scale = Math.min(1e300, Math.max(1e-300, baseScale * (zoom || 1)));
    planeParams.scale.x = planeParams.scale.y = scale;
    planeParams.origin.x = Math.min(1e304, Math.max(-1e304, planeParams.width * 0.5 - worldCenterX * scale));
    planeParams.origin.y = Math.min(1e304, Math.max(-1e304, planeParams.height * 0.5 + worldCenterY * scale));
    if (typeof planeParams.centerBigX === 'bigint' && typeof planeParams.centerBigY === 'bigint') {
        planeParams._lastSyncedOriginX = planeParams.origin.x;
        planeParams._lastSyncedOriginY = planeParams.origin.y;
        planeParams._lastSyncedScaleX = planeParams.scale.x;
        planeParams._lastSyncedWidth = planeParams.width;
        planeParams._lastSyncedHeight = planeParams.height;
    }

    const isPrecise = updateFromSlider ? synchronizePreciseViewport(planeParams, zoom) : !!planeParams.preciseViewport;
    if (!isPrecise) updatePlaneViewportRanges(planeParams);
}

function setupAuxiliaryPlaneParameters(planeParams, canvasElement, isFullscreen, originAtBottom) {
    setupCanvasBaseParams(planeParams, canvasElement, isFullscreen);
    const xSpan = planeParams.currentVisXRange[1] - planeParams.currentVisXRange[0];
    const ySpan = planeParams.currentVisYRange[1] - planeParams.currentVisYRange[0];
    if (xSpan <= 0 || ySpan <= 0) return;
    planeParams.scale.x = planeParams.width / xSpan;
    planeParams.scale.y = planeParams.height / ySpan;
    planeParams.origin.x = -planeParams.currentVisXRange[0] * planeParams.scale.x;
    planeParams.origin.y = originAtBottom ? planeParams.height - 20 : planeParams.height * 0.5;
    updatePlaneViewportRanges(planeParams);
}

export function setupVisualParameters(updateZFromSlider = true, updateWFromSlider = true) {
    setupCanvasBaseParams(zPlaneParams, context.zCanvas, state.isZFullScreen);
    setupCanvasBaseParams(wPlaneParams, context.wCanvas, state.isWFullScreen);
    setupPrimaryPlaneParameters(zPlaneParams, zPlaneInitialRanges, state.zPlaneZoom, updateZFromSlider);
    setupPrimaryPlaneParameters(wPlaneParams, wPlaneInitialRanges, state.wPlaneZoom, updateWFromSlider);
    if (controls.laplaceComCanvas) setupAuxiliaryPlaneParameters(laplaceComPlaneParams, controls.laplaceComCanvas, state.isLaplaceComFullScreen, false);
    if (controls.laplaceSpectrumCanvas) setupAuxiliaryPlaneParameters(laplaceSpectrumPlaneParams, controls.laplaceSpectrumCanvas, state.isLaplaceSpectrumFullScreen, true);
}

export function composeCanvasLayers(layers) {
    const target = layers[layers.length - 1] || layers[0];
    const image = document.createElement('canvas');
    image.width = target.width;
    image.height = target.height;
    const ctx = image.getContext('2d');
    for (const layer of layers) if (layer) ctx.drawImage(layer, 0, 0, image.width, image.height);
    return image;
}

export function downloadCanvasImage(canvas, filename = 'complex-plane.png') {
    if (!canvas) return;
    const link = document.createElement('a');
    link.download = filename;
    link.href = canvas.toDataURL('image/png');
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
}
