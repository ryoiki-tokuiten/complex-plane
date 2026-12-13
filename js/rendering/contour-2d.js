import { state, context, zPlaneParams } from '../store/state.js';
import { renderRealPlotContour, resolveRealPlotContourOptions } from './real-plots-renderer.js';
import { buildLaplaceSurfaceGeometry } from '../analysis/laplace-transform.js';
import { drawAxes, drawGrid } from './canvas-primitives.js';
import { getCanvasAxesColor, getCanvasGridColors } from '../frontend/theme.js';
import { getDomainPaletteStops } from '../constants/domain-palettes.js';
import { queryComputeChannel } from '../native/compute-scheduler.js';
import { nativeOptionsForActiveMap } from '../native/map-runtime.js';
import { requireFiniteRange, requireFiniteNumber, requirePosNum } from '../utils/numeric-contracts.js';
import { renderScalarGridContourWebGL, renderMapContourWebGL } from './contour-webgl.js';

const MAX_CANVAS_DPR = 2.5;
const retained = { canvas: null, ctx: null, mode: null, xRange: null, yRange: null };

function resizeContourCanvas(canvas) {
    const rect = canvas.getBoundingClientRect();
    const cssWidth = Math.floor(requireFiniteNumber(rect.width, 'Contour canvas width'));
    const cssHeight = Math.floor(requireFiniteNumber(rect.height, 'Contour canvas height'));
    const rawDpr = requireFiniteNumber(window.devicePixelRatio, 'Device pixel ratio');
    if (cssWidth < 1 || cssHeight < 1 || rawDpr <= 0) {
        throw new Error('Contour rendering requires a visible canvas and a positive device pixel ratio.');
    }
    const dpr = Math.min(Math.max(rawDpr, 1), MAX_CANVAS_DPR);
    const width = Math.round(cssWidth * dpr), height = Math.round(cssHeight * dpr);
    if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height; }
    return { cssWidth, cssHeight, width, height, dpr };
}

function putAndRetainPixels(ctx, width, height, pixels, mode, xRange, yRange) {
    if (!(pixels instanceof Uint8ClampedArray) || pixels.length !== width * height * 4) {
        throw new Error('Native contour renderer returned an invalid pixel buffer.');
    }
    const img = new ImageData(pixels, width, height);
    ctx.clearRect(0, 0, width, height);
    ctx.putImageData(img, 0, 0);
    if (typeof document !== 'undefined') {
        if (!retained.canvas) {
            retained.canvas = document.createElement('canvas');
            retained.ctx = retained.canvas.getContext('2d');
        }
        if (retained.ctx) {
            if (retained.canvas.width !== width || retained.canvas.height !== height) {
                retained.canvas.width = width;
                retained.canvas.height = height;
            }
            retained.ctx.putImageData(img, 0, 0);
            retained.mode = mode;
            retained.xRange = [xRange[0], xRange[1]];
            retained.yRange = [yRange[0], yRange[1]];
        }
    }
}

function blitRetainedContour(ctx, width, height, mode, xRange, yRange) {
    ctx.clearRect(0, 0, width, height);
    if (!retained.canvas || retained.mode !== mode || !retained.xRange || !retained.yRange) return;
    const curXSpan = xRange[1] - xRange[0], curYSpan = yRange[1] - yRange[0];
    const oldXSpan = retained.xRange[1] - retained.xRange[0], oldYSpan = retained.yRange[1] - retained.yRange[0];
    if (!(curXSpan > 0 && curYSpan > 0 && oldXSpan > 0 && oldYSpan > 0)) return;
    const dx = ((retained.xRange[0] - xRange[0]) / curXSpan) * width;
    const dw = (oldXSpan / curXSpan) * width;
    const dy = ((yRange[1] - retained.yRange[1]) / curYSpan) * height;
    const dh = (oldYSpan / curYSpan) * height;
    if (!Number.isFinite(dx) || !Number.isFinite(dy) || !Number.isFinite(dw) || !Number.isFinite(dh)) return;
    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(retained.canvas, 0, 0, retained.canvas.width, retained.canvas.height, dx, dy, dw, dh);
    ctx.restore();
}

function drawPlaneOverlay(ctx, cssWidth, cssHeight, dpr, labels, reqX, reqY) {
    const xRange = requireFiniteRange(reqX ?? zPlaneParams.currentVisXRange, '2D contour x-axis');
    const yRange = requireFiniteRange(reqY ?? zPlaneParams.currentVisYRange, '2D contour y-axis');
    const xSpan = xRange[1] - xRange[0], ySpan = yRange[1] - yRange[0];
    const params = {
        width: cssWidth, height: cssHeight,
        origin: { x: (-xRange[0] * cssWidth) / xSpan, y: (yRange[1] * cssHeight) / ySpan },
        scale: { x: cssWidth / xSpan, y: cssHeight / ySpan },
        currentVisXRange: xRange, currentVisYRange: yRange
    };
    ctx.save();
    ctx.scale(dpr, dpr);
    const gridColors = getCanvasGridColors();
    drawGrid(ctx, params, { targetCount: 12, minorColor: gridColors.minorColor, majorColor: gridColors.majorColor });
    drawAxes(ctx, params, {
        xLabel: labels.x, yLabel: labels.y, ticks: true, tickLabels: true,
        originDot: true, color: getCanvasAxesColor(), lineWidth: 1
    });
    ctx.restore();
}

export function draw2DContourPlot(canvas) {
    if (!canvas) throw new Error('2D contour rendering requires a canvas.');
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('2D contour rendering requires a canvas 2D context.');

    const { cssWidth, cssHeight, width, height, dpr } = resizeContourCanvas(canvas);
    const contourOpts = {
        width, height,
        contoursEnabled: state.contoursEnabled,
        contourInterval: requirePosNum(state.contourInterval, 'Contour interval'),
        contourThickness: requirePosNum(state.contourThickness, 'Contour thickness')
    };

    if (state.laplaceModeEnabled) {
        const surface = state.laplaceSurface;
        if (!surface) throw new Error('Laplace contour rendering requires surface data.');
        const geometry = buildLaplaceSurfaceGeometry(surface, {
            mode: state.laplaceVizMode, clipHeight: state.laplaceClipHeight, palette: state.surfacePalette
        });
        const scalarGrid = {
            values: geometry.contourValues, colors: geometry.colors,
            sourceWidth: surface.sigmaSteps + 1, sourceHeight: surface.omegaSteps + 1
        };
        if (!renderScalarGridContourWebGL(ctx, width, height, scalarGrid, contourOpts)) {
            putAndRetainPixels(ctx, width, height, renderRealPlotContour({ ...contourOpts, scalarGrid }), 'laplace', surface.sigmaRange, surface.omegaRange);
        }
        drawPlaneOverlay(ctx, cssWidth, cssHeight, dpr, { x: 'σ', y: 'jω' }, surface.sigmaRange, surface.omegaRange);
        return;
    }

    if (state.riemannSurfaceEnabled) {
        const map = context.riemannSurfaceContourPipeline?.map;
        if (!map) { ctx.clearRect(0, 0, width, height); return; }
        const xRange = requireFiniteRange(zPlaneParams.currentVisXRange, 'Riemann contour x-axis');
        const yRange = requireFiniteRange(zPlaneParams.currentVisYRange, 'Riemann contour y-axis');
        const mapOptions = nativeOptionsForActiveMap(map);
        const style = {
            brightness: state.domainBrightness, contrast: state.domainContrast,
            saturation: state.domainSaturation, lightnessCycles: state.domainLightnessCycles
        };
        if (renderMapContourWebGL(ctx, width, height, {
            ...contourOpts, mapOptions, xRange, yRange,
            component: state.riemannSurfaceComponent, paletteId: state.domainPalette, style
        })) {
            drawPlaneOverlay(ctx, cssWidth, cssHeight, dpr, { x: 'Re(z)', y: 'Im(z)' }, xRange, yRange);
            return;
        }
        const key = [
            'map', map.signature, width, height, state.riemannSurfaceComponent, state.domainPalette,
            state.domainBrightness, state.domainContrast, state.domainSaturation, state.domainLightnessCycles,
            contourOpts.contoursEnabled, contourOpts.contourInterval, contourOpts.contourThickness,
            ...xRange, ...yRange
        ].join('|');
        const res = queryComputeChannel('contour-2d', key, 'renderNativeMapContour', [{
            ...contourOpts, mapOptions, xRange, yRange,
            component: state.riemannSurfaceComponent, paletteStops: getDomainPaletteStops(state.domainPalette), style
        }]);
        if (res.ready && res.value) putAndRetainPixels(ctx, width, height, res.value, 'riemann', xRange, yRange);
        else blitRetainedContour(ctx, width, height, 'riemann', xRange, yRange);
        drawPlaneOverlay(ctx, cssWidth, cssHeight, dpr, { x: 'Re(z)', y: 'Im(z)' }, xRange, yRange);
        return;
    }

    if (state.realPlotsEnabled) {
        const xRange = requireFiniteRange(zPlaneParams.currentVisXRange, 'Real contour x-axis');
        const yRange = requireFiniteRange(zPlaneParams.currentVisYRange, 'Real contour y-axis');
        const { key, args } = resolveRealPlotContourOptions(contourOpts);
        const res = queryComputeChannel('contour-2d', key, 'renderNativeRealContour', [args]);
        if (res.ready && res.value) putAndRetainPixels(ctx, width, height, res.value, 'real', xRange, yRange);
        else blitRetainedContour(ctx, width, height, 'real', xRange, yRange);
        drawPlaneOverlay(ctx, cssWidth, cssHeight, dpr, { x: 'x', y: 'y' }, xRange, yRange);
        return;
    }

    throw new Error('2D contour rendering requires an active Laplace, Riemann, or real-plot mode.');
}
