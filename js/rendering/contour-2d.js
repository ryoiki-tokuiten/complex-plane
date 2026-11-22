import { state, context, zPlaneParams } from '../store/state.js';
import { renderRealPlotContour } from './real-plots-renderer.js';
import { buildLaplaceSurfaceGeometry } from '../analysis/laplace-transform.js';
import { drawAxes, drawGrid } from './canvas-primitives.js';
import { getCanvasAxesColor, getCanvasGridColors } from '../frontend/theme.js';
import { getDomainPaletteStops } from '../constants/domain-palettes.js';
import { queryComputeChannel } from '../native/compute-scheduler.js';
import { nativeOptionsForActiveMap } from '../native/map-runtime.js';
import { requireFiniteRange, requireFiniteNumber } from '../utils/numeric-contracts.js';
import { resolveRealPlotContourOptions } from './real-plots-renderer.js';

const MAX_CANVAS_DPR = 2.5;

function requirePositiveParam(value, label, min = 0) {
    const v = requireFiniteNumber(value, label);
    if (v <= min) throw new Error(`${label} must exceed ${min}.`);
    return v;
}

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

function putNativePixels(ctx, width, height, pixels) {
    if (!(pixels instanceof Uint8ClampedArray) || pixels.length !== width * height * 4) {
        throw new Error('Native contour renderer returned an invalid pixel buffer.');
    }
    ctx.putImageData(new ImageData(pixels, width, height), 0, 0);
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
        contourInterval: requirePositiveParam(state.contourInterval, 'Contour interval', 1e-9),
        contourThickness: requirePositiveParam(state.contourThickness, 'Contour thickness', 0)
    };

    if (state.laplaceModeEnabled) {
        const surface = state.laplaceSurface;
        if (!surface) throw new Error('Laplace contour rendering requires surface data.');
        const geometry = buildLaplaceSurfaceGeometry(surface, {
            mode: state.laplaceVizMode, clipHeight: state.laplaceClipHeight, palette: state.surfacePalette
        });
        ctx.clearRect(0, 0, width, height);
        putNativePixels(ctx, width, height, renderRealPlotContour({
            ...contourOpts,
            scalarGrid: { values: geometry.contourValues, colors: geometry.colors, sourceWidth: surface.sigmaSteps + 1, sourceHeight: surface.omegaSteps + 1 }
        }));
        drawPlaneOverlay(ctx, cssWidth, cssHeight, dpr, { x: 'σ', y: 'jω' }, surface.sigmaRange, surface.omegaRange);
        return;
    }

    if (state.riemannSurfaceEnabled) {
        const map = context.riemannSurfaceContourPipeline?.map;
        if (!map) { ctx.clearRect(0, 0, width, height); return; }
        const xRange = requireFiniteRange(zPlaneParams.currentVisXRange, 'Riemann contour x-axis');
        const yRange = requireFiniteRange(zPlaneParams.currentVisYRange, 'Riemann contour y-axis');
        const key = [
            'map', map.signature, width, height, state.riemannSurfaceComponent, state.domainPalette,
            state.domainBrightness, state.domainContrast, state.domainSaturation, state.domainLightnessCycles,
            contourOpts.contoursEnabled, contourOpts.contourInterval, contourOpts.contourThickness,
            ...xRange, ...yRange
        ].join('|');
        const res = queryComputeChannel('contour-2d', key, 'renderNativeMapContour', [{
            ...contourOpts,
            mapOptions: nativeOptionsForActiveMap(map),
            xRange, yRange,
            component: state.riemannSurfaceComponent,
            paletteStops: getDomainPaletteStops(state.domainPalette),
            style: {
                brightness: state.domainBrightness, contrast: state.domainContrast,
                saturation: state.domainSaturation, lightnessCycles: state.domainLightnessCycles
            }
        }]);
        if (!res.ready || !res.value) return;
        ctx.clearRect(0, 0, width, height);
        putNativePixels(ctx, width, height, res.value);
        drawPlaneOverlay(ctx, cssWidth, cssHeight, dpr, { x: 'Re(z)', y: 'Im(z)' });
        return;
    }

    if (state.realPlotsEnabled) {
        const { key, args } = resolveRealPlotContourOptions(contourOpts);
        const res = queryComputeChannel('contour-2d', key, 'renderNativeRealContour', [args]);
        if (!res.ready || !res.value) return;
        ctx.clearRect(0, 0, width, height);
        putNativePixels(ctx, width, height, res.value);
        drawPlaneOverlay(ctx, cssWidth, cssHeight, dpr, { x: 'x', y: 'y' });
        return;
    }

    throw new Error('2D contour rendering requires an active Laplace, Riemann, or real-plot mode.');
}
