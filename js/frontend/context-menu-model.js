import { state, context, zPlaneParams } from '../store/state.js';
import { requestDomainRedraw, requestUiRedraw } from '../rendering/redraw-scheduler.js';
import { fitConformalGridOutputViewport } from './view-model.js';
import { pauseUploadedVideoPlayback } from '../utils/raster-media.js';
import { composeCanvasLayers, downloadCanvasImage } from '../utils/dom-utils.js';
import { updatePlaneViewportRanges } from '../utils/canvas-utils.js';
import { bigFixedToNumber, bigFixedToString, numberToBigFixed, stringToBigFixed, syncBigIntCameraFromPlaneParams } from '../rendering/domain-coloring.js';
import { isGraphViewSupported, isFullGridPerspectiveSupported, disposeTransformationGraphRenderer } from '../rendering/transformation-graph.js';
import { syncGridDensityControls } from './grid-density.js';
import { setNavigationModeEnabled } from '../navigation-plane.js';
import { updateDynamicPlotting } from './ui-state.js';
import { getDefaultInputShapeForManifold } from '../rendering/manifold-registry.js';

const COORD_RE = /^\(\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*,\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*\)$/i;
let lastCopiedCoords = '';

const cleanNum = v => (Object.is(v, -0) || !Number.isFinite(v) ? 0 : Number(v.toPrecision(15)));
const attachMeta = (obj, props) => {
    for (const [k, value] of Object.entries(props)) Object.defineProperty(obj, k, { value, enumerable: false });
    return obj;
};

function getCurrentZPlaneCenter(p = zPlaneParams) {
    if (!p) return { re: 0, im: 0, reStr: '0', imStr: '0' };
    syncBigIntCameraFromPlaneParams(p);
    const w = Number.isFinite(p.width) && p.width > 0 ? p.width : 800;
    const h = Number.isFinite(p.height) && p.height > 0 ? p.height : 600;
    const sx = Number.isFinite(p.scale?.x) && p.scale.x > 0 ? p.scale.x : 100;
    const sy = Number.isFinite(p.scale?.y) && p.scale.y > 0 ? p.scale.y : sx;
    const hasBig = typeof p.centerBigX === 'bigint' && typeof p.centerBigY === 'bigint';
    const isDeep = (hasBig && Number.isFinite(p.scaleExp10) && p.scaleExp10 <= -10) || sx >= 1e12 || Math.abs(p.origin?.x || 0) >= 1e14 || Math.abs(p.origin?.y || 0) >= 1e14;

    if (hasBig && isDeep) {
        const digits = Math.max(18, Math.min(80, Math.ceil(-(p.scaleExp10 || -15)) + 6));
        return attachMeta({ re: cleanNum(bigFixedToNumber(p.centerBigX)), im: cleanNum(bigFixedToNumber(p.centerBigY)) }, {
            reStr: bigFixedToString(p.centerBigX, digits), imStr: bigFixedToString(p.centerBigY, digits),
            bigRe: p.centerBigX, bigIm: p.centerBigY
        });
    }
    let re = 0, im = 0;
    if (Number.isFinite(p.origin?.x) && Number.isFinite(p.origin?.y) && Math.abs(p.origin.x) < 1e14 && Math.abs(p.origin.y) < 1e14) {
        re = (w * 0.5 - p.origin.x) / sx; im = (p.origin.y - h * 0.5) / sy;
    } else if (hasBig) {
        re = bigFixedToNumber(p.centerBigX); im = bigFixedToNumber(p.centerBigY);
    } else if (Array.isArray(p.currentVisXRange) && Array.isArray(p.currentVisYRange)) {
        re = (p.currentVisXRange[0] + p.currentVisXRange[1]) * 0.5;
        im = (p.currentVisYRange[0] + p.currentVisYRange[1]) * 0.5;
    }
    const cRe = cleanNum(re), cIm = cleanNum(im);
    return attachMeta({ re: cRe, im: cIm }, { reStr: String(cRe), imStr: String(cIm) });
}

function formatZPlaneCoordinates(re, im) {
    if (typeof re === 'string' && typeof im === 'string') return `(${re}, ${im})`;
    return `(${cleanNum(Number(re))}, ${cleanNum(Number(im))})`;
}

function parseZPlaneCoordinates(text) {
    if (typeof text !== 'string') return null;
    const m = text.trim().match(COORD_RE);
    if (!m) return null;
    const reRaw = m[1].trim(), imRaw = m[2].trim(), re = Number(reRaw), im = Number(imRaw);
    if (!Number.isFinite(re) || !Number.isFinite(im)) return null;
    return attachMeta({ re: Object.is(re, -0) ? 0 : re, im: Object.is(im, -0) ? 0 : im }, {
        reStr: reRaw, imStr: imRaw, bigRe: stringToBigFixed(reRaw), bigIm: stringToBigFixed(imRaw)
    });
}

function centerZPlaneOnCoordinates(re, im, p = zPlaneParams, big = null) {
    if (!p || !Number.isFinite(re) || !Number.isFinite(im)) return false;
    const w = Number.isFinite(p.width) && p.width > 0 ? p.width : 800;
    const h = Number.isFinite(p.height) && p.height > 0 ? p.height : 600;
    const sx = Number.isFinite(p.scale?.x) && p.scale.x > 0 ? p.scale.x : 100;
    const sy = Number.isFinite(p.scale?.y) && p.scale.y > 0 ? p.scale.y : sx;
    p.origin.x = Math.max(-1e304, Math.min(1e304, w * 0.5 - re * sx));
    p.origin.y = Math.max(-1e304, Math.min(1e304, h * 0.5 + im * sy));
    updatePlaneViewportRanges(p);
    p.centerBigX = typeof big?.bigRe === 'bigint' ? big.bigRe : numberToBigFixed(re);
    p.centerBigY = typeof big?.bigIm === 'bigint' ? big.bigIm : numberToBigFixed(im);
    if (p.preciseViewport) { p.preciseViewport.centerRe = big?.reStr ?? String(re); p.preciseViewport.centerIm = big?.imStr ?? String(im); }
    p._lastSyncedOriginX = p.origin.x; p._lastSyncedOriginY = p.origin.y; p._lastSyncedScaleX = sx; p._lastSyncedWidth = w; p._lastSyncedHeight = h;
    requestDomainRedraw(true); requestUiRedraw();
    return true;
}

function copyCurrentZPlaneCoordinates(p = zPlaneParams) {
    const c = getCurrentZPlaneCenter(p);
    const text = c.reStr && c.imStr ? formatZPlaneCoordinates(c.reStr, c.imStr) : formatZPlaneCoordinates(c.re, c.im);
    lastCopiedCoords = text;
    navigator?.clipboard?.writeText?.(text).catch(() => {});
    return text;
}

async function pasteZPlaneCoordinates(rawText, p = zPlaneParams) {
    let text = rawText;
    if (typeof text !== 'string') {
        try { text = await navigator?.clipboard?.readText?.(); } catch { text = lastCopiedCoords; }
        if (typeof text !== 'string') text = lastCopiedCoords;
    }
    const parsed = parseZPlaneCoordinates(text);
    if (!parsed) return null;
    centerZPlaneOnCoordinates(parsed.re, parsed.im, p, parsed);
    return parsed;
}

const panelSubmenu = panel => [{ type: 'custom', panel }];
const checkItem = (id, label, checked, onClick, extra = {}) => ({ id, label, type: 'checkbox', checked: Boolean(checked), onClick, ...extra });

function toggleGraphView() {
    if (!isGraphViewSupported(state.currentInputShape)) return;
    const next = !state.graphViewEnabled && !state.laplaceModeEnabled;
    Object.assign(state, {
        graphViewEnabled: next, graphFullGridEnabled: false, graphLayerLockEnabled: false,
        graphFourierEnabled: false, graphTraceEnabled: false, graphSelectedShape: ''
    });
    if (next) state.realPlotsEnabled = false;
    else disposeTransformationGraphRenderer();
    window.dispatchEvent(new Event('resize'));
}

function toggleFullGrid() {
    if (!state.graphViewEnabled || !isFullGridPerspectiveSupported(state.currentInputShape)) return;
    state.graphFullGridEnabled = !state.graphFullGridEnabled;
    state.graphSelectedShape = '';
    if (state.graphFullGridEnabled) state.graphGridFamily = 'primary';
    else state.graphLayerLockEnabled = false;
    requestUiRedraw();
}

function toggleLockLayer() {
    if (!state.graphViewEnabled || !state.graphFullGridEnabled) return;
    state.graphLayerLockEnabled = !state.graphLayerLockEnabled;
    if (state.graphLayerLockEnabled) { state.graphTraceEnabled = false; state.graphFourierEnabled = false; }
    state.graphSelectedShape = '';
    state.graphSelectionRevision = (state.graphSelectionRevision || 0) + 1;
    requestUiRedraw();
}

function getVectorFieldSubmenu() {
    const toggle = (key, mutex) => () => {
        state[key] = !state[key];
        if (state[key] && mutex) state[mutex] = false;
        requestDomainRedraw(true); requestUiRedraw();
    };
    return [
        checkItem('vector_field_sub_item', 'Vector Field', state.vectorFieldEnabled, toggle('vectorFieldEnabled', 'streamlineFlowEnabled'), { keepOpenOnClick: true }),
        checkItem('streamlines_sub_item', 'Streamlines', state.streamlineFlowEnabled, toggle('streamlineFlowEnabled', 'vectorFieldEnabled'), { keepOpenOnClick: true }),
        checkItem('particle_motion_sub_item', 'Particle Motion', state.particleAnimationEnabled, () => {
            state.particleAnimationEnabled = !state.particleAnimationEnabled;
            if (state.particleAnimationEnabled && !state.vectorFieldEnabled && !state.streamlineFlowEnabled) state.vectorFieldEnabled = true;
            requestDomainRedraw(true); requestUiRedraw();
        }, { keepOpenOnClick: true })
    ];
}

const toggleDeriv = () => { state.mapPresentation = state.mapPresentation === 'derivative' ? 'function' : 'derivative'; requestDomainRedraw(); };
const toggleTaylor = () => { state.taylorSeriesEnabled = !state.taylorSeriesEnabled; requestDomainRedraw(true); };

export function getZPlaneMenuItems() {
    if (state.laplaceModeEnabled) return null;
    const clearToEmpty = () => {
        if (state.currentInputShape === 'media' && state.videoIsPlaying) pauseUploadedVideoPlayback();
        state.currentInputShape = 'empty_grid';
    };
    const items = [
        {
            id: 'download_image_z', label: 'Download Image', icon: 'download', type: 'action',
            onClick: () => {
                const domain = context.zDomainColorCanvas;
                downloadCanvasImage(domain && !domain.hidden ? composeCanvasLayers([domain, context.zCanvas]) : context.zCanvas, 'z-plane.png');
            }
        },
        { type: 'divider' },
        checkItem('domain_coloring_z', 'Domain Coloring', state.domainColoringEnabled, () => {
            state.domainColoringEnabled = !state.domainColoringEnabled;
            if (state.domainColoringEnabled) {
                if (state.manifold3dViewEnabled) Object.assign(state, { manifold3dViewEnabled: false, manifoldTransformationEnabled: false });
                if (state.currentInputShape !== 'empty_grid') clearToEmpty();
            }
            requestDomainRedraw(true); requestUiRedraw();
        }, { children: panelSubmenu('domain') }),
        {
            id: 'analysis_z', label: 'Analysis', type: 'menuitem',
            children: [
                checkItem('show_zeros_poles', 'Show zeroes & poles', state.showZerosPoles, () => { state.showZerosPoles = !state.showZerosPoles; requestUiRedraw(); }),
                checkItem('show_critical_points', 'Show critical points', state.showCriticalPoints, () => { state.showCriticalPoints = !state.showCriticalPoints; requestUiRedraw(); }),
                checkItem('cauchy_integral', 'Cauchy Integral', state.cauchyIntegralModeEnabled, () => { state.cauchyIntegralModeEnabled = !state.cauchyIntegralModeEnabled; requestUiRedraw(); }),
                checkItem('conformal_grid', 'Conformal Grid', state.conformalGridEnabled, () => {
                    state.conformalGridEnabled = !state.conformalGridEnabled;
                    if (state.conformalGridEnabled) { clearToEmpty(); fitConformalGridOutputViewport(); }
                    requestUiRedraw();
                }),
                { type: 'divider' },
                { id: 'copy_current_coordinates_z', label: 'Copy current co-ordinates', type: 'action', onClick: () => copyCurrentZPlaneCoordinates() },
                { id: 'paste_coordinates_z', label: 'Paste co-ordinates', type: 'action', onClick: () => { void pasteZPlaneCoordinates(); } }
            ]
        }
    ];
    if (state.domainColoringEnabled) {
        items.push(
            checkItem('show_derivative_z', 'Show derivative', state.mapPresentation === 'derivative', toggleDeriv),
            checkItem('taylor_series_z', 'Taylor Series', state.taylorSeriesEnabled, toggleTaylor, { children: panelSubmenu('taylor') })
        );
    }
    const anyFlow = state.vectorFieldEnabled || state.streamlineFlowEnabled || state.particleAnimationEnabled;
    items.push(
        checkItem('vector_field_z', 'Vector Field', anyFlow, () => {
            Object.assign(state, anyFlow
                ? { vectorFieldEnabled: false, streamlineFlowEnabled: false, particleAnimationEnabled: false }
                : { vectorFieldEnabled: true, streamlineFlowEnabled: false });
            requestDomainRedraw(true); requestUiRedraw();
        }, { getSubmenu: getVectorFieldSubmenu }),
        checkItem('take_radial_steps', 'Take radial steps', state.radialDiscreteStepsEnabled, () => { state.radialDiscreteStepsEnabled = !state.radialDiscreteStepsEnabled; requestDomainRedraw(); }),
        checkItem('dynamic_plotting_z', 'Dynamic Plotting', state.dynamicPlotting?.enabled, () => {
            const next = !state.dynamicPlotting?.enabled;
            updateDynamicPlotting(d => { d.enabled = next; if (!next) d.playback.playing = false; }, { preservePreset: true });
        })
    );
    return items;
}

export function getWPlaneMenuItems() {
    if (state.laplaceModeEnabled) return null;
    const graphOk = isGraphViewSupported(state.currentInputShape);
    const fullGridOk = isFullGridPerspectiveSupported(state.currentInputShape);
    return [
        { id: 'download_image_w', label: 'Download Image', icon: 'download', type: 'action', onClick: () => downloadCanvasImage(context.wCanvas, 'w-plane.png') },
        { type: 'divider' },
        checkItem('show_derivative_w', 'Show Derivative', state.mapPresentation === 'derivative', toggleDeriv),
        checkItem('taylor_series_w', 'Taylor Series', state.taylorSeriesEnabled, toggleTaylor, { children: panelSubmenu('taylor') }),
        checkItem('inverse_preimage_explorer_w', 'Inverse / Preimage Explorer', state.preimageExplorerEnabled, () => {
            state.preimageExplorerEnabled = !state.preimageExplorerEnabled;
            if (!state.preimageExplorerEnabled) Object.assign(state, { preimageTarget: null, preimageRoots: [], preimageStatus: '' });
            requestUiRedraw();
        }),
        checkItem('show_folds_3d', 'Show folds in 3d', state.foldSurface3dEnabled, () => {
            state.foldSurface3dEnabled = !state.foldSurface3dEnabled;
            if (state.foldSurface3dEnabled) Object.assign(state, { riemannSurfaceEnabled: false, manifold3dViewEnabled: false, manifoldTransformationEnabled: false });
            syncGridDensityControls({ applyFoldDefault: state.foldSurface3dEnabled });
            requestDomainRedraw();
        }),
        checkItem('manifold_3d_w', '3D Manifolds', state.manifold3dViewEnabled, () => {
            state.manifold3dViewEnabled = !state.manifold3dViewEnabled;
            if (state.manifold3dViewEnabled) {
                Object.assign(state, {
                    domainColoringEnabled: false, foldSurface3dEnabled: false, manifoldTransformationEnabled: false,
                    manifoldTransformationProgressW: 1.0, currentInputShape: getDefaultInputShapeForManifold(state.selectedManifold)
                });
                if (state.riemannSurfaceEnabled) Object.assign(state, { riemannSurfaceEnabled: false, show2DContourPlot: false });
            } else state.manifoldTransformationEnabled = false;
            requestDomainRedraw(true); requestUiRedraw();
        }, { children: panelSubmenu('manifold') }),
        checkItem('riemann_surface_w', 'Riemann Surface', state.riemannSurfaceEnabled, () => {
            state.riemannSurfaceEnabled = !state.riemannSurfaceEnabled;
            if (state.riemannSurfaceEnabled) {
                Object.assign(state, { foldSurface3dEnabled: false, realPlotsEnabled: false, manifold3dViewEnabled: false, manifoldTransformationEnabled: false });
                if (state.navigationModeEnabled) setNavigationModeEnabled(false);
            } else state.show2DContourPlot = false;
            requestDomainRedraw(true); requestUiRedraw();
        }, { children: panelSubmenu('riemann') }),
        checkItem('view_graph', 'View Graph', state.graphViewEnabled, toggleGraphView, {
            disabled: !graphOk,
            children: [
                checkItem('enable_graph_view_sub', 'View Graph', state.graphViewEnabled, toggleGraphView, { disabled: !graphOk }),
                checkItem('view_full_grid_sub', 'Full Grid Perspective', state.graphFullGridEnabled, () => { if (!state.graphViewEnabled) toggleGraphView(); if (state.graphViewEnabled) toggleFullGrid(); }, { disabled: !fullGridOk }),
                checkItem('lock_layer_sub', 'Lock Layer', state.graphLayerLockEnabled, () => {
                    if (!state.graphLayerLockEnabled) {
                        if (!state.graphViewEnabled) toggleGraphView();
                        if (state.graphViewEnabled && !state.graphFullGridEnabled) toggleFullGrid();
                    }
                    if (state.graphLayerLockEnabled || state.graphFullGridEnabled) toggleLockLayer();
                }, { disabled: !fullGridOk })
            ]
        })
    ];
}
