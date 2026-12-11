import { state, context, laplaceComPlaneParams, laplaceSpectrumPlaneParams } from '../store/state.js';
import { runtime } from '../store/runtime.js';
import { findZerosAndPoles, findCriticalPoints } from '../analysis/feature-detection.js';
import { updateTaylorSeriesCenterAndRadius } from '../native/map-runtime.js';
import { performCauchyAnalysis } from '../analysis/cauchy.js';
import { drawZPlaneContent, drawWPlaneContent } from './renderer.js';
import { synchronizePlanarDomainVisibility } from './domain-coloring.js';
import { drawLaplaceSpectrum, drawLaplaceComGraph } from './draw-laplace-panels.js';
import { drawFourier3DPipeline, disposeFourier3DPipeline } from './fourier-3d-pipeline.js';
import { applySurfaceCoordinateZoom, disposeScalarSurface, drawRealPlot, drawScalarSurface } from './real-plots-renderer.js';
import {
    buildLaplaceSurfaceGeometry, buildLaplaceSurfaceOverlays, laplaceSurfaceFrame,
    laplaceSurfaceGeometryKey, laplaceSurfaceOverlayKey, scaleLaplaceSurfaceViewport
} from '../analysis/laplace-transform.js';
import { disposeTransformationGraphRenderer, drawTransformationGraph, isGraphViewSupported } from './transformation-graph.js';
import { draw2DContourPlot } from './contour-2d.js';
import { setupVisualParameters } from '../utils/dom-utils.js';
import { requestUiRedraw } from './redraw-scheduler.js';

const { controls } = context;
let surfaceRedrawFrame = null;
const optionalVisibility = new Map();

function drawLaplaceSurface() {
    const surface = state.laplaceSurface;
    if (!surface) return;
    const mode = state.laplaceVizMode || 'magnitude';
    const options = {
        mode, clipHeight: state.laplaceClipHeight, palette: state.surfacePalette,
        showPolesZeros: state.laplaceShowPolesZeros === true,
        showFourierLine: state.laplaceShowFourierLine === true,
        showROC: state.laplaceShowROC === true
    };
    drawScalarSurface(controls.laplace3DContainer, {
        geometryKey: laplaceSurfaceGeometryKey(surface, options),
        buildGeometry: () => buildLaplaceSurfaceGeometry(surface, options),
        frameKey: [surface.revision, mode, ...surface.sigmaRange, ...surface.omegaRange].join('|'),
        frame: laplaceSurfaceFrame(surface, mode),
        overlaysKey: laplaceSurfaceOverlayKey(surface, options),
        overlays: buildLaplaceSurfaceOverlays(surface, options),
        contours: { enabled: state.contoursEnabled, interval: state.contourInterval, thickness: state.contourThickness }
    }, {
        coordinateWheelZoom: event => applySurfaceCoordinateZoom(event, state.laplaceSurface?.viewportZoom ?? 1, (nextZoom, oldZoom) => {
            scaleLaplaceSurfaceViewport(oldZoom / nextZoom, nextZoom);
            requestUiRedraw();
        })
    });
}

function syncOptionalRenderer(key, visible, onHide) {
    if (optionalVisibility.get(key) === visible) return;
    optionalVisibility.set(key, visible);
    if (!visible) onHide?.();
    requestAnimationFrame(() => { setupVisualParameters(false, false); requestUiRedraw(); });
}

export function renderApplicationFrame(timestamp) {
    synchronizePlanarDomainVisibility();
    const graphActive = state.graphViewEnabled && !state.laplaceModeEnabled;
    const zIsPlanar = !(state.manifold3dViewEnabled && state.manifoldTransformationEnabled);
    const now = typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();
    const wheelActive = runtime.interaction.wheelUntil > 0 && now < runtime.interaction.wheelUntil;
    const manipulating = Boolean(
        runtime.interaction.panZ.isPanning || runtime.interaction.panW.isPanning || wheelActive
    );

    if (state.showZerosPoles && !state.navigationModeEnabled && zIsPlanar) {
        if (!manipulating) findZerosAndPoles();
    } else { state.zeros = []; state.poles = []; }

    if (state.showCriticalPoints && !state.navigationModeEnabled && zIsPlanar) {
        if (!manipulating) findCriticalPoints();
    } else { state.criticalPoints = []; state.criticalValues = []; }

    updateTaylorSeriesCenterAndRadius();
    performCauchyAnalysis();

    if (!state.realPlotsEnabled) {
        const zActiveOnly = (runtime.interaction.panZ.isPanning || (wheelActive && runtime.interaction.wheelPlane === 'z'))
            && !runtime.interaction.panW.isPanning;
        const deferWDuringZDomainInteract = zActiveOnly
            && state.domainColoringEnabled
            && !state.navigationModeEnabled
            && !state.dynamicPlotting?.enabled
            && !state.cauchyIntegralModeEnabled;
        if (!state.isWFullScreen) drawZPlaneContent(timestamp);
        if (!state.isZFullScreen && !deferWDuringZDomainInteract) drawWPlaneContent();
        if (state.show2DContourPlot && state.riemannSurfaceEnabled && !deferWDuringZDomainInteract) draw2DContourPlot(controls.contour2DCanvas);
    }

    syncOptionalRenderer('laplace-3d', state.laplaceModeEnabled && !state.laplaceHide3DSurface, () => disposeScalarSurface(controls.laplace3DContainer));
    syncOptionalRenderer('laplace-spectrum', state.laplaceModeEnabled && state.laplaceShowSpectrum);
    syncOptionalRenderer('laplace-com', state.laplaceModeEnabled && state.laplaceShowComGraph);
    syncOptionalRenderer('fourier-3d', state.laplaceModeEnabled && state.laplaceShowFourier3D, disposeFourier3DPipeline);

    if (state.laplaceModeEnabled) {
        if (!state.laplaceHide3DSurface) drawLaplaceSurface();
        if (state.laplaceShowSpectrum && controls.laplaceSpectrumCanvas) {
            const ctx = controls.laplaceSpectrumCanvas.getContext('2d');
            if (ctx) drawLaplaceSpectrum(ctx, state.laplaceSpectrum, laplaceSpectrumPlaneParams);
        }
        if (state.laplaceShowComGraph && controls.laplaceComCanvas) {
            const ctx = controls.laplaceComCanvas.getContext('2d');
            if (ctx) drawLaplaceComGraph(ctx, state.laplaceComSweep, laplaceComPlaneParams);
        }
        if (state.laplaceShowFourier3D) drawFourier3DPipeline();
    }

    syncOptionalRenderer('real-plots', state.realPlotsEnabled);
    if ((state.realPlotsEnabled || (state.laplaceModeEnabled && state.show2DContourPlot)) && !surfaceRedrawFrame) {
        surfaceRedrawFrame = requestAnimationFrame(() => {
            surfaceRedrawFrame = null;
            if (state.show2DContourPlot && state.laplaceModeEnabled) draw2DContourPlot(controls.contour2DCanvas);
            if (state.realPlotsEnabled) {
                drawRealPlot();
                if (state.show2DContourPlot) draw2DContourPlot(controls.contour2DCanvas);
            }
        });
    }

    syncOptionalRenderer('graph', graphActive && !state.realPlotsEnabled && isGraphViewSupported(), disposeTransformationGraphRenderer);
    if (graphActive && !state.realPlotsEnabled) drawTransformationGraph();
}
