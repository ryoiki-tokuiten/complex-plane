import {
    state, context, mutateState, zPlaneParams, wPlaneParams,
    laplaceComPlaneParams, laplaceSpectrumPlaneParams, sliderParamKeys, initializePolynomialCoeffs,
    getEffectiveChainCount
} from '../store/state.js';
import { runtime } from '../store/runtime.js';
import { setupVisualParameters } from '../utils/dom-utils.js';
import { loadUploadedMediaFile, pauseUploadedVideoPlayback, startVideoProcessingLoop, publishVideoPlaybackStatus, isMediaInputShape } from '../utils/raster-media.js';
import {
    hidePlaneContextMenu, openPlaneContextMenu, openThemeModal,
    showDynamicTooltip, hideDynamicTooltip, controlKeyFromId
} from './ui-state.js';
import { updatePlaneViewportRanges, mapCanvasToWorldCoords, setPlaneViewport } from '../utils/canvas-utils.js';
import { requireFiniteComplex, requireFiniteNumber } from '../utils/numeric-contracts.js';
import { requestDomainRedraw as scheduleDomainRedraw, requestUiRedraw } from '../rendering/redraw-scheduler.js';
import { bigFixedToNumber, ensureBigIntCamera, numberToBigFixed } from '../math/unified-camera.js';
import { setLaplaceSurfaceViewport, updateLaplaceEvaluationPoint, updateLaplaceTransform } from '../analysis/laplace-transform.js';
import { ZOOM_IN_FACTOR, ZOOM_OUT_FACTOR, MIN_STATE_ZOOM_LEVEL, MAX_STATE_ZOOM_LEVEL } from '../constants/numerical.js';
import { ORBIT_COLORING_MODES, normalizeOrbitColoringMode } from '../constants/rendering.js';
import { syncGridDensityControls } from './grid-density.js';
import { stopLaplaceAnimation, toggleLaplaceAnimation, resetLaplaceAnimation, showFullLaplaceSpiral } from '../rendering/laplace-animation.js';
import { setNavigationModeEnabled, setNavigationKey, stopNavigationLoop } from '../navigation-plane.js';
import { toggleAnimation } from './animation-controller.js';
import { disposeRealPlotsRenderer, disposeScalarSurface, resizeScalarSurface } from '../rendering/real-plots-renderer.js';
import { applyTheme, loadThemePreferences } from './theme.js';
import { applyFractalPreset, isFractalPresetKey } from '../analysis/fractal-presets.js';
import { initPanelLayoutManager, refreshPanelLayout, resetAllPanelLayouts } from '../ui/panel-layout-manager.js';
import { initScrubbableOutputs } from './scrubbable-outputs.js';
import { clampContourInterval, contourIntervalFromSlider } from './contour-scale.js';
import { resolveActiveMap } from '../math/active-map.js';
import { validateExpression } from '../math/expression/index.js';
import { nativeOptionsForActiveMap } from '../native/map-runtime.js';
import {
    disposeTransformationGraphRenderer, isFullGridPerspectiveSupported, isGraphViewSupported,
    resizeTransformationGraphRenderer, selectGraphInputFromCanvasPoint
} from '../rendering/transformation-graph.js';
import { appendAlgebraicTerm, setBuilderChangeListener } from './components/algebraic-term-editor.jsx';
import {
    BUILDER_FUNCTION_SET, defaultExprForFunction, defaultTermsForFunction,
    expressionToTerms, isCleanFunctionState, termsToExpression
} from '../math/expression/custom-sync.js';
import { isFoldableInputShape } from '../rendering/shape-generators.js';
import { nativeMapOptions, validateNativeAlgebraicExpression } from '../native/complex-engine.js';
import { queryComputeChannel, cancelComputeChannel } from '../native/compute-scheduler.js';
import { getDefaultInputShapeForManifold } from '../rendering/manifold-registry.js';
import { resetManifoldTransformationCycle } from '../rendering/manifold-transformation-animation.js';
import { resetRiemannSurfaceViews } from '../rendering/webgl-riemann-surface.js';
import { findNearestDynamicSample, formatDynamicSampleTooltip } from '../rendering/draw-dynamic-plotting.js';
import { drawFourier3DPipeline } from '../rendering/fourier-3d-pipeline.js';

const { controls = {} } = context;
const uiActions = new Map();
const canvasContexts = { z: null, w: null };
const canvasContextByElement = new WeakMap();
const PASSIVE = Object.freeze({ passive: true });

let transformViewportSnapshot = null;
let nonFractalSavedState = null;
const fractalSavedStates = {};
let lastActiveFractalKey = 'mandelbrot';
let wheelSettleTimer = null;
const modeFunctionCustomStates = {
    complex_functions: new Map(),
    real_plots: new Map()
};
const modeActiveBaseFunction = {
    complex_functions: 'cos',
    real_plots: 'cos'
};

const isStandardBaseFunction = key => BUILDER_FUNCTION_SET.has(key) && key !== 'c' && key !== 'identity';
const activeModeScope = () => (state.realPlotsEnabled ? 'real_plots' : 'complex_functions');

function saveCurrentFunctionCustomState(scope = activeModeScope()) {
    if (state.laplaceModeEnabled || isInFractal()) return;
    const slot = state.selectedBaseFunction || state.currentFunction;
    if (!isStandardBaseFunction(slot)) return;
    modeActiveBaseFunction[scope] = slot;
    const map = modeFunctionCustomStates[scope];
    if (state.algebraicChainingEnabled || state.chainingEnabled) {
        map.set(slot, {
            algebraicChainingEnabled: Boolean(state.algebraicChainingEnabled),
            customFunctionExpr: state.customFunctionExpr,
            algebraicChainingTerms: structuredClone(state.algebraicChainingTerms),
            algebraicChainingZExpr: state.algebraicChainingZExpr || 'z',
            chainingEnabled: Boolean(state.chainingEnabled),
            chainingMode: state.chainingMode === 'zero_seed' ? 'zero_seed' : 'recursion',
            chainCount: state.chainCount,
            chainSeed: structuredClone(state.chainSeed)
        });
    } else {
        map.delete(slot);
    }
}

function loadFunctionSlot(key, scope = activeModeScope()) {
    if (!isStandardBaseFunction(key)) return;
    state.selectedBaseFunction = key;
    modeActiveBaseFunction[scope] = key;
    const saved = modeFunctionCustomStates[scope].get(key);
    if (saved) {
        state.algebraicChainingEnabled = saved.algebraicChainingEnabled;
        state.currentFunction = saved.algebraicChainingEnabled ? 'algebraic_chaining' : key;
        state.customFunctionExpr = saved.customFunctionExpr;
        state.customFunctionError = '';
        state.algebraicChainingTerms = structuredClone(saved.algebraicChainingTerms);
        state.algebraicChainingZExpr = saved.algebraicChainingZExpr || 'z';
        state.chainingEnabled = saved.chainingEnabled;
        state.chainingMode = saved.chainingMode;
        state.chainCount = saved.chainCount;
        state.chainSeed = structuredClone(saved.chainSeed);
        return;
    }
    state.algebraicChainingEnabled = false;
    state.currentFunction = key;
    state.customFunctionExpr = defaultExprForFunction(key);
    state.customFunctionError = '';
    state.algebraicChainingTerms = defaultTermsForFunction(key);
    state.algebraicChainingZExpr = 'z';
    state.chainingEnabled = false;
    state.chainingMode = 'recursion';
    state.chainCount = 1;
    state.chainSeed = { re: 0, im: 0 };
}

function syncFromBuilderMutation() {
    const expr = termsToExpression(state.algebraicChainingTerms, state.algebraicChainingZExpr);
    state.customFunctionExpr = expr;
    state.customFunctionError = '';
    const base = state.selectedBaseFunction;
    if (!isInFractal() && isStandardBaseFunction(base) && isCleanFunctionState(base, state.algebraicChainingTerms, state.algebraicChainingZExpr)) {
        state.algebraicChainingEnabled = false;
        state.currentFunction = base;
    } else {
        state.algebraicChainingEnabled = true;
        state.currentFunction = 'algebraic_chaining';
        if (!isInFractal()) state.currentFunctionPreset = null;
    }
    if (isInFractal()) saveFractalState();
    else saveCurrentFunctionCustomState();
    redrawDomain(true);
}

export function setCustomFunctionMode(mode) {
    state.customFunctionMode = mode === 'builder' ? 'builder' : 'expression';
    requestUiRedraw();
}

export function updateCustomFunctionExpression(raw) {
    state.customFunctionExpr = raw;
    const trimmed = String(raw ?? '').trim();
    const err = validateNativeAlgebraicExpression(trimmed);
    state.customFunctionError = err;
    if (err) {
        requestUiRedraw();
        return;
    }
    const parsed = expressionToTerms(trimmed);
    state.algebraicChainingTerms = parsed.terms;
    state.algebraicChainingZExpr = parsed.zExpr;
    const base = state.selectedBaseFunction;
    if (!isInFractal() && isStandardBaseFunction(base) && isCleanFunctionState(base, parsed.terms, parsed.zExpr)) {
        state.algebraicChainingEnabled = false;
        state.currentFunction = base;
    } else {
        state.algebraicChainingEnabled = true;
        state.currentFunction = 'algebraic_chaining';
        if (!isInFractal()) state.currentFunctionPreset = null;
    }
    if (isInFractal()) saveFractalState();
    else saveCurrentFunctionCustomState();
    redrawDomain(true);
}

export function resetCurrentCustomFunction() {
    const scope = activeModeScope();
    const slot = isStandardBaseFunction(state.selectedBaseFunction) ? state.selectedBaseFunction : 'cos';
    modeFunctionCustomStates[scope].delete(slot);
    loadFunctionSlot(slot, scope);
    state.currentFunctionPreset = null;
    redrawDomain(true);
}

export function selectBaseFunction(key, { keepRealPlots = false } = {}) {
    if (keepRealPlots && isStandardBaseFunction(key)) {
        saveCurrentFunctionCustomState('real_plots');
        loadFunctionSlot(key, 'real_plots');
        state.currentFunctionPreset = null;
        redrawDomain(true);
        return;
    }
    activateFunctionMode(key);
}

const FRACTAL_RESTORE_KEYS = [
    'currentFunction', 'selectedBaseFunction', 'currentFunctionPreset', 'algebraicChainingEnabled', 'customFunctionMode',
    'customFunctionExpr', 'customFunctionError', 'chainingEnabled',
    'chainingMode', 'chainSeed', 'chainCount', 'orbitColoringMode', 'domainColoringEnabled',
    'domainColoringKeyVisible', 'currentInputShape', 'domainPalette', 'polynomialN', 'polynomialCoeffs',
    'algebraicChainingTerms', 'algebraicChainingZExpr', 'realPlotsEnabled', 'realPlotsInputExpr',
    'realPlotsImagExpr', 'realPlotsOutputComponent', 'realPlotsHeightScale', 'realPlotsBrightness',
    'realPlotsContrast', 'realPlotsSaturation', 'realPlotsColorMode'
];

const FUNCTION_KEYS = [
    'cos', 'sin', 'tan', 'sec', 'exp', 'ln', 'sinh', 'tanh', 'asin', 'atan',
    'power', 'mobius', 'zeta', 'gamma', 'loggamma', 'bessel', 'polynomial',
    'mandelbrot', 'newton_fractal', 'tan_sec', 'laplace'
];

const EVENT_PROPS = {
    blur: 'onBlur', change: 'onChange', click: 'onClick', contextmenu: 'onContextMenu',
    input: 'onInput', keydown: 'onKeyDown', keyup: 'onKeyUp', mousedown: 'onMouseDown',
    mouseleave: 'onMouseLeave', mousemove: 'onMouseMove', mouseup: 'onMouseUp',
    pointercancel: 'onPointerCancel', pointerdown: 'onPointerDown', pointermove: 'onPointerMove',
    pointerup: 'onPointerUp', wheel: 'onWheel'
};

const DOMAIN_DIRTY_KEYS = new Set([
    'a0', 'b0', 'circleR', 'mediaSize', 'mediaOpacity', 'mediaAspectRatio', 'mediaVersion',
    'vectorFieldScale', 'zPlaneZoom', 'wPlaneZoom', 'fractionalPowerN', 'manifoldSurfaceOpacity', 'manifoldGridOpacity', 'manifoldSurfaceSize'
]);

const ANIMATION_RANGES = { a0: [-5, 5, 0.05], b0: [-5, 5, 0.05], circleR: [0.1, 10, 0.05], fractionalPowerN: [-5, 5, 0.05] };

const clamp = (v, min, max) => Math.max(min, Math.min(max, v));
const parseInt10 = v => parseInt(v, 10);
const laterFrame = (cb, delay = 0) => requestAnimationFrame(() => setTimeout(cb, delay));
const redrawDomain = (dirty = false) => (dirty ? scheduleDomainRedraw() : requestUiRedraw());

function on(controlKey, eventName, handler) {
    const prop = EVENT_PROPS[eventName];
    if (!prop) throw new Error(`Unsupported Preact UI event: ${eventName}`);
    const cur = uiActions.get(controlKey) || {};
    const prev = cur[prop];
    uiActions.set(controlKey, {
        ...cur,
        [prop]: prev ? e => { prev(e); handler(e, e.currentTarget); } : e => handler(e, e.currentTarget)
    });
}

function setUiProps(controlKey, props) {
    uiActions.set(controlKey, { ...uiActions.get(controlKey), ...props });
}

function bindSlider(controlKey, stateKey, parser = parseFloat, cb = null) {
    on(controlKey, 'input', (e, el) => {
        if (!el) throw new Error('Cannot read a missing UI control.');
        state[stateKey] = requireFiniteNumber(parser(el.value), `Control ${el.id || '(unnamed)'}`);
        if (cb) cb(state[stateKey], el, e);
        else redrawDomain(DOMAIN_DIRTY_KEYS.has(stateKey) || controlKey.startsWith('mobius') || controlKey.startsWith('domain'));
    });
}

function bindCheckbox(controlKey, stateKey, cb = null) {
    on(controlKey, 'change', (e, el) => {
        state[stateKey] = el.checked;
        if (cb) cb(e, el.checked, el);
        else requestUiRedraw();
    });
}

function bindSelect(controlKey, stateKey, cb = null) {
    on(controlKey, 'change', (e, el) => {
        state[stateKey] = el.value;
        if (cb) cb(e, el.value, el);
        else redrawDomain(true);
    });
}

function bindAnimated(key, getVal, update, range = ANIMATION_RANGES[key]) {
    on(controlKeyFromId(`play_${key}_btn`), 'click', () => toggleAnimation({
        id: `${key}_slider`, value: getVal(), min: range[0], max: range[1], step: range[2],
        speedId: `speed_${key}_selector`, update
    }));
}

function bindFullscreen(buttonKey, stateKey, onResize) {
    on(buttonKey, 'click', () => {
        state[stateKey] = !state[stateKey];
        if (typeof onResize === 'function') laterFrame(onResize, state[stateKey] ? 150 : 100);
        requestUiRedraw();
    });
}

function refreshPlanesAfterLayout() {
    requestAnimationFrame(() => { setupVisualParameters(false, false); requestUiRedraw(); });
}

function setActiveCategory(key) {
    state.controlCategory = key === 'laplace' ? 'laplace'
        : isFractalPresetKey(key) ? 'fractals'
        : state.realPlotsEnabled ? 'real_plots'
        : 'complex_functions';
}

function disableRealPlots() {
    if (!state.realPlotsEnabled) return;
    state.realPlotsEnabled = false;
    if (!state.riemannSurfaceEnabled) state.show2DContourPlot = false;
    disposeRealPlotsRenderer();
    refreshPlanesAfterLayout();
}

function disableLaplaceMode() {
    if (!state.laplaceModeEnabled) return;
    stopLaplaceAnimation();
    disposeScalarSurface(controls.laplace3DContainer);
    state.laplaceModeEnabled = false;
    restoreNormalViewports();
}

function disableGraphView() {
    Object.assign(state, {
        graphViewEnabled: false, graphFullGridEnabled: false, graphLayerLockEnabled: false,
        graphFourierEnabled: false, graphTraceEnabled: false, graphSelectedShape: '', isGraphFullScreen: false
    });
    disposeTransformationGraphRenderer();
    refreshPlanesAfterLayout();
}

const captureSnapshot = () => Object.fromEntries(FRACTAL_RESTORE_KEYS.map(k => [k, structuredClone(state[k])]));

function restoreSnapshot(snapshot, nextFn = null) {
    if (!snapshot) return false;
    for (const k of FRACTAL_RESTORE_KEYS) if (snapshot[k] !== undefined) state[k] = structuredClone(snapshot[k]);
    if (nextFn) { state.currentFunction = nextFn; state.currentFunctionPreset = null; }
    if (state.chainingMode !== 'zero_seed') state.chainingMode = 'recursion';
    state.algebraicChainingZExpr ||= 'z';
    return true;
}

const isInFractal = () => Boolean(nonFractalSavedState || isFractalPresetKey(state.currentFunction) || isFractalPresetKey(state.currentFunctionPreset));

function saveFractalState() {
    const key = isFractalPresetKey(state.currentFunctionPreset) ? state.currentFunctionPreset
        : isFractalPresetKey(state.currentFunction) ? state.currentFunction : lastActiveFractalKey;
    if (isFractalPresetKey(key)) { fractalSavedStates[key] = captureSnapshot(); lastActiveFractalKey = key; }
}

function restoreNonFractal(nextFn = null) {
    if (!isInFractal()) return false;
    saveFractalState();
    const snap = nonFractalSavedState;
    nonFractalSavedState = null;
    return snap ? restoreSnapshot(snap, nextFn) : false;
}

function snapshotNormalViewports() {
    if (transformViewportSnapshot) return;
    transformViewportSnapshot = {
        z: { x: [...zPlaneParams.currentVisXRange], y: [...zPlaneParams.currentVisYRange] },
        w: { x: [...wPlaneParams.currentVisXRange], y: [...wPlaneParams.currentVisYRange] },
        zZoom: state.zPlaneZoom, wZoom: state.wPlaneZoom
    };
}

function restoreNormalViewports() {
    const snap = transformViewportSnapshot;
    transformViewportSnapshot = null;
    if (!snap) return;
    zPlaneParams.currentVisXRange.splice(0, 2, ...snap.z.x);
    zPlaneParams.currentVisYRange.splice(0, 2, ...snap.z.y);
    wPlaneParams.currentVisXRange.splice(0, 2, ...snap.w.x);
    wPlaneParams.currentVisYRange.splice(0, 2, ...snap.w.y);
    state.zPlaneZoom = snap.zZoom;
    state.wPlaneZoom = snap.wZoom;
}

function fitTransformViewports() {
    const signal = state.laplaceTimeDomainSignal;
    if (!signal?.length) return;
    setupVisualParameters(false, false);
    const timeWindow = Math.max(1, signal.at(-1)?.t || state.laplaceTimeWindow || 5);
    const amp = Math.max(1, ...signal.map(p => Math.abs(p.value)));
    const tPad = Math.max(0.25, timeWindow * 0.06), aPad = Math.max(0.35, amp * 0.24);
    setPlaneViewport(zPlaneParams, [-tPad, timeWindow + tPad], [-amp - aPad, amp + aPad]);

    let radius = amp * 1.35, sumRe = 0, sumIm = 0;
    const dt = signal.length > 1 ? signal[1].t - signal[0].t : 0.01;
    for (const p of signal) {
        const w = Math.exp(-(state.laplaceSigma || 0) * p.t), ang = -(state.laplaceOmega || 1) * p.t;
        const re = p.value * w * Math.cos(ang), im = p.value * w * Math.sin(ang);
        sumRe += re * dt; sumIm += im * dt;
        radius = Math.max(radius, Math.hypot(re, im), Math.hypot(sumRe, sumIm));
    }
    radius = Math.max(1, radius * 1.35);
    setPlaneViewport(wPlaneParams, [-radius, radius], [-radius, radius]);
    state.zPlaneZoom = 1;
    state.wPlaneZoom = 1;
}

function activateFunctionMode(key) {
    const leavingRealPlots = state.realPlotsEnabled;
    if (leavingRealPlots) {
        saveCurrentFunctionCustomState('real_plots');
        disableRealPlots();
        loadFunctionSlot(modeActiveBaseFunction.complex_functions, 'complex_functions');
    }
    if (isFractalPresetKey(key)) {
        const leavingTransform = state.laplaceModeEnabled;
        if (leavingTransform) stopLaplaceAnimation();
        if (!isFractalPresetKey(state.currentFunctionPreset) && !isFractalPresetKey(state.currentFunction)) {
            if (!leavingTransform) saveCurrentFunctionCustomState('complex_functions');
            if (!nonFractalSavedState) nonFractalSavedState = captureSnapshot();
        } else saveFractalState();
        lastActiveFractalKey = key;
        if (fractalSavedStates[key]) {
            restoreSnapshot(fractalSavedStates[key]);
            Object.assign(state, { currentFunction: 'algebraic_chaining', currentFunctionPreset: key, algebraicChainingEnabled: true, chainingEnabled: true });
        } else if (!applyFractalPreset(state, key)) return;
        if (leavingTransform) restoreNormalViewports();
        if (state.chainingMode !== 'zero_seed') state.chainingMode = 'recursion';
        state.algebraicChainingZExpr ||= 'z';
        state.customFunctionExpr = termsToExpression(state.algebraicChainingTerms, state.algebraicChainingZExpr);
        state.customFunctionError = '';
        setActiveCategory(key);
        redrawDomain(true);
        return;
    }

    const restoring = isInFractal();
    if (restoring) restoreNonFractal();

    const enteringLaplace = key === 'laplace';
    const leavingLaplace = state.laplaceModeEnabled && !enteringLaplace;
    if (leavingLaplace) { stopLaplaceAnimation(); disposeScalarSurface(controls.laplace3DContainer); }
    if (enteringLaplace) {
        if (!leavingRealPlots) saveCurrentFunctionCustomState('complex_functions');
        if (isMediaInputShape() && runtime.media.video) pauseUploadedVideoPlayback();
        snapshotNormalViewports();
        disableGraphView();
        disableRealPlots();
        state.riemannSurfaceEnabled = false;
        state.show2DContourPlot = false;
        state.currentFunction = 'laplace';
    } else {
        if (!restoring && !leavingLaplace && !leavingRealPlots) saveCurrentFunctionCustomState('complex_functions');
        state.orbitColoringMode = normalizeOrbitColoringMode(ORBIT_COLORING_MODES.value);
        loadFunctionSlot(key, 'complex_functions');
    }

    state.currentFunctionPreset = null;
    state.laplaceModeEnabled = enteringLaplace;
    if (enteringLaplace && state.navigationModeEnabled) setNavigationModeEnabled(false);
    if (enteringLaplace) { updateLaplaceTransform(); showFullLaplaceSpiral(); fitTransformViewports(); }
    else if (leavingLaplace) restoreNormalViewports();

    setActiveCategory(key);
    redrawDomain(true);
}


function stampSyncedCamera(p) {
    p._lastSyncedOriginX = p.origin.x;
    p._lastSyncedOriginY = p.origin.y;
    p._lastSyncedScaleX = p.scale.x;
    p._lastSyncedWidth = p.width;
    p._lastSyncedHeight = p.height;
}

function canvasPos(ctx, e) {
    const r = ctx.canvas.getBoundingClientRect();
    const w = r.width || ctx.canvas.width || 1, h = r.height || ctx.canvas.height || 1;
    ctx.pos.x = ((e.clientX || 0) - r.left) * (ctx.params?.width ? ctx.params.width / w : 1);
    ctx.pos.y = ((e.clientY || 0) - r.top) * (ctx.params?.height ? ctx.params.height / h : 1);
    return ctx.pos;
}

function getBaseBranchArg(pt, cutAngle) {
    if (!pt || !Number.isFinite(pt.re) || !Number.isFinite(pt.im)) return 0;
    let arg = Math.atan2(pt.im, pt.re);
    if (!['asin', 'atan', 'loggamma'].includes(state.currentFunction) && Number.isFinite(cutAngle)) {
        while (arg > cutAngle) arg -= 2 * Math.PI;
        while (arg <= cutAngle - 2 * Math.PI) arg += 2 * Math.PI;
    }
    return arg;
}

function evalSheetAsync(fnKey, pt, sheet, onDone) {
    const count = getEffectiveChainCount(state);
    const map = nativeMapOptions(state, { functionKey: fnKey, chainingEnabled: state.chainingEnabled, chainCount: count });
    const key = `${JSON.stringify(map)}|${pt.re}|${pt.im}|${sheet}`;
    const res = queryComputeChannel('continuation-sheet', key, 'evaluateNativeSheets', [map, [pt], [sheet]], {
        onReady: val => onDone(val?.valid?.[0] ? val.values[0] : { re: NaN, im: NaN })
    });
    if (res.ready && res.value) onDone(res.value.valid?.[0] ? res.value.values[0] : { re: NaN, im: NaN });
}

function applyCanvasPicker(ctx, pos) {
    const target = state.canvasClickPickerTarget || (state.taylorSeriesCanvasClickCenterEnabled ? 'taylorSeriesCustomCenter' : null);
    if (!target) return false;
    const world = mapCanvasToWorldCoords(pos.x, pos.y, ctx.params);
    state[target] = { re: world.x, im: world.y };
    if (target === 'taylorSeriesCustomCenter') state.taylorSeriesEnabled = true;
    state.taylorSeriesHoverPoint = { canvasX: pos.x, canvasY: pos.y, world, isZ: ctx.isZ };
    ctx.hasDragged = false;
    redrawDomain(true);
    requestUiRedraw();
    return true;
}

function updateProbe(ctx, pos, active = true) {
    if (!ctx.isZ) return;
    if (!active || state.chainingEnabled) {
        if (state.probeActive) state.probeActive = false;
        return;
    }
    const world = mapCanvasToWorldCoords(pos.x, pos.y, ctx.params);
    state.probeZ = { re: world.x, im: world.y };
    state.probeActive = true;
}

function panPlane(ctx, pos) {
    if (Math.hypot(pos.x - ctx.clickStart.x, pos.y - ctx.clickStart.y) > 3) ctx.hasDragged = true;
    const dx = pos.x - ctx.pan.panStart.x, dy = pos.y - ctx.pan.panStart.y;
    if (typeof ctx.pan.panStartCenterBigX !== 'bigint' || typeof ctx.pan.panStartCenterBigY !== 'bigint'
        || !Number.isFinite(ctx.params.scaleMant) || !Number.isFinite(ctx.params.scaleExp10)) {
        ensureBigIntCamera(ctx.params);
        ctx.pan.panStartCenterBigX = ctx.params.centerBigX;
        ctx.pan.panStartCenterBigY = ctx.params.centerBigY;
    }
    const minDim = Math.max(1, Math.min(ctx.params.width || 1, ctx.params.height || 1));
    ctx.params.centerBigX = ctx.pan.panStartCenterBigX - numberToBigFixed((dx / minDim) * 2.0 * ctx.params.scaleMant, ctx.params.scaleExp10);
    ctx.params.centerBigY = ctx.pan.panStartCenterBigY + numberToBigFixed((dy / minDim) * 2.0 * ctx.params.scaleMant, ctx.params.scaleExp10);
    ctx.params.origin.x = clamp(ctx.pan.panStartOrigin.x + dx, -1e304, 1e304);
    ctx.params.origin.y = clamp(ctx.pan.panStartOrigin.y + dy, -1e304, 1e304);
    updatePlaneViewportRanges(ctx.params);
    stampSyncedCamera(ctx.params);
    redrawDomain(true);
}

function zoomPlaneAt(ctx, pos, factor) {
    const zoomKey = ctx.isZ ? 'zPlaneZoom' : 'wPlaneZoom';
    const oldZoom = requireFiniteNumber(state[zoomKey], `${ctx.planeType}-plane zoom`);
    if (oldZoom < MIN_STATE_ZOOM_LEVEL || oldZoom > MAX_STATE_ZOOM_LEVEL) throw new Error(`${ctx.planeType}-plane zoom is outside the supported range.`);
    ensureBigIntCamera(ctx.params);
    const nextZoom = clamp(oldZoom * factor, MIN_STATE_ZOOM_LEVEL, MAX_STATE_ZOOM_LEVEL);
    const applied = nextZoom / oldZoom;
    state[zoomKey] = nextZoom;

    const w = Math.max(1, ctx.params.width || 1), h = Math.max(1, ctx.params.height || 1), minDim = Math.min(w, h);
    const zf = 1 / applied;
    const offset = (1.0 - zf) * 2.0 * ctx.params.scaleMant;
    ctx.params.centerBigX += numberToBigFixed(((pos.x - 0.5 * w) / minDim) * offset, ctx.params.scaleExp10);
    ctx.params.centerBigY += numberToBigFixed(((0.5 * h - pos.y) / minDim) * offset, ctx.params.scaleExp10);
    let mant = ctx.params.scaleMant * zf, exp = ctx.params.scaleExp10;
    while (mant >= 10.0) { mant /= 10.0; exp += 1; }
    while (mant < 1.0 && mant > 0) { mant *= 10.0; exp -= 1; }
    ctx.params.scaleMant = mant;
    ctx.params.scaleExp10 = exp;

    const worldCenterX = bigFixedToNumber(ctx.params.centerBigX);
    const worldCenterY = bigFixedToNumber(ctx.params.centerBigY);
    const scaleDenom = mant * Math.pow(10, exp);
    const nextScale = scaleDenom > 0 ? clamp((0.5 * minDim) / scaleDenom, 1e-300, 1e300) : 1e300;
    ctx.params.scale.x = nextScale;
    ctx.params.scale.y = nextScale;
    ctx.params.origin.x = clamp(0.5 * w - worldCenterX * nextScale, -1e304, 1e304);
    ctx.params.origin.y = clamp(0.5 * h + worldCenterY * nextScale, -1e304, 1e304);
    updatePlaneViewportRanges(ctx.params);
    stampSyncedCamera(ctx.params);
    redrawDomain(true);
}

function smoothZoomPlane(planeType, factor, steps = 10) {
    const ctx = planeType === 'w' ? canvasContexts.w : canvasContexts.z;
    if (!ctx?.canvas || !ctx?.params) return;
    const pos = { x: ctx.canvas.width * 0.5, y: ctx.canvas.height * 0.5 };
    const step = Math.pow(factor, 1 / steps);
    let rem = steps;
    const frame = () => {
        if (rem-- <= 0) return;
        zoomPlaneAt(ctx, pos, step);
        if (planeType === 'real_plots') requestUiRedraw();
        if (rem > 0) requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
}

function updateCanvasTooltip(ctx, event) {
    const world = mapCanvasToWorldCoords(ctx.pos.x, ctx.pos.y, ctx.params);
    const pt = { re: world.x, im: world.y };
    const span = ctx.params.currentVisXRange[1] - ctx.params.currentVisXRange[0];
    const tol = span / ctx.params.width * 5;
    const near = list => list.find(p => Math.abs(p.re - pt.re) < tol && Math.abs(p.im - pt.im) < tol);
    const sample = findNearestDynamicSample(pt, ctx.planeType, { worldSpan: span, pixelWidth: ctx.params.width, tolerance: tol * 2 });
    let content = sample ? formatDynamicSampleTooltip(sample) : null;
    if (!content && ctx.isZ && state.showZerosPoles) {
        const pole = near(state.poles);
        if (pole) {
            content = `<b>Singularity</b><br>z = ${pole.re.toFixed(3)} + ${pole.im.toFixed(3)}i<br>Type: ${pole.type}`;
            if (pole.type === 'pole' && pole.order) content += `<br>Order: ${pole.order}`;
            if (Number.isFinite(pole.residue?.re) && Number.isFinite(pole.residue?.im)) content += `<br>Residue: ${pole.residue.re.toFixed(3)} + ${pole.residue.im.toFixed(3)}i`;
        }
        const zero = !content && near(state.zeros);
        if (zero) content = `<b>Zero</b><br>z = ${zero.re.toFixed(3)} + ${zero.im.toFixed(3)}i`;
    }
    if (!content && ctx.isZ && state.showCriticalPoints) {
        const crit = near(state.criticalPoints);
        if (crit) content = `<b>Critical Point</b><br>z = ${crit.re.toFixed(3)} + ${crit.im.toFixed(3)}i`;
    }
    if (content) showDynamicTooltip(content, event.pageX, event.pageY);
    else hideDynamicTooltip();
}

function finishStroke(ctx) {
    if (ctx.drawingBranch) {
        ctx.drawingBranch = null; state.branchDrawMode = null; ctx.hasDragged = true;
        ctx.canvas.style.cursor = 'crosshair'; requestUiRedraw(); return true;
    }
    if (ctx.drawingArbitraryShape) {
        ctx.drawingArbitraryShape = false; ctx.hasDragged = true;
        ctx.canvas.style.cursor = 'crosshair'; requestUiRedraw(); return true;
    }
    return false;
}

function onCanvasUp(ctx, event) {
    if (finishStroke(ctx) || event.button !== 0 || !ctx.pan.isPanning) return;
    ctx.pan.isPanning = false;
    ctx.canvas.style.cursor = 'crosshair';
    if (!ctx.isZ) return;
    if (state.navigationModeEnabled) { updateProbe(ctx, null, false); requestUiRedraw(); return; }
    const pos = canvasPos(ctx, event);
    updateProbe(ctx, pos, pos.x >= 0 && pos.x <= ctx.canvas.width && pos.y >= 0 && pos.y <= ctx.canvas.height);
    redrawDomain(true);
}

function createViewportProps({ getViewport, setViewport, scaleZoom, onRedraw }) {
    let drag = null;
    const end = e => { drag = null; if (e?.currentTarget?.hasPointerCapture?.(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId); };
    return {
        onPointerDown(e) {
            if (e.button !== 0) return;
            const { xRange, yRange } = getViewport();
            drag = { x: e.clientX, y: e.clientY, xRange: [...xRange], yRange: [...yRange] };
            e.currentTarget.setPointerCapture(e.pointerId);
        },
        onPointerMove(e) {
            if (!drag) return;
            const r = e.currentTarget.getBoundingClientRect();
            const sx = -(e.clientX - drag.x) * (drag.xRange[1] - drag.xRange[0]) / Math.max(1, r.width);
            const sy = (e.clientY - drag.y) * (drag.yRange[1] - drag.yRange[0]) / Math.max(1, r.height);
            setViewport([drag.xRange[0] + sx, drag.xRange[1] + sx], [drag.yRange[0] + sy, drag.yRange[1] + sy], getViewport().zoom);
            onRedraw();
        },
        onPointerUp: end, onPointerCancel: end,
        onWheel(e) {
            e.preventDefault();
            const cur = getViewport(), r = e.currentTarget.getBoundingClientRect();
            const w = Math.max(1, r.width), h = Math.max(1, r.height);
            const px = clamp(e.clientX - r.left, 0, w), py = clamp(e.clientY - r.top, 0, h);
            const xSpan = cur.xRange[1] - cur.xRange[0], ySpan = cur.yRange[1] - cur.yRange[0];
            const ax = cur.xRange[0] + px / w * xSpan, ay = cur.yRange[1] - py / h * ySpan;
            const { factor, zoom = cur.zoom } = scaleZoom(cur, e.deltaY);
            const nx = xSpan * factor, ny = ySpan * factor;
            const xMin = ax - px / w * nx, yMax = ay + py / h * ny;
            setViewport([xMin, xMin + nx], [yMax - ny, yMax], zoom);
            onRedraw();
        }
    };
}

const applyPlaneRanges = (p, xRange, yRange) => {
    p.currentVisXRange = xRange; p.currentVisYRange = yRange;
    p.scale.x = p.width / (xRange[1] - xRange[0]); p.scale.y = p.height / (yRange[1] - yRange[0]);
    p.origin.x = -xRange[0] * p.scale.x; p.origin.y = yRange[1] * p.scale.y;
};

function refreshCanvasLayout() {
    refreshPanelLayout(); hidePlaneContextMenu();
    setupVisualParameters(false, false); redrawDomain(true); requestUiRedraw();
}

function handlePlaneFullscreen(planeType) {
    const key = planeType === 'z' ? 'isZFullScreen' : 'isWFullScreen';
    const next = !state[key];
    state[key] = next;
    setupVisualParameters(false, false);
    laterFrame(() => window.dispatchEvent(new Event('resize')), next ? 100 : 50);
    redrawDomain(true);
}

export function selectInputShape(value) {
    state.currentInputShape = value;
    if (value === 'navigate') setNavigationModeEnabled(true);
    else if (state.navigationModeEnabled) setNavigationModeEnabled(false);
    if (!isMediaInputShape(value) && state.videoIsPlaying) pauseUploadedVideoPlayback();
    else if (isMediaInputShape(value) && runtime.media.video && state.videoIsPlaying) startVideoProcessingLoop();
    if (state.graphFullGridEnabled && !isFullGridPerspectiveSupported(value)) {
        state.graphFullGridEnabled = false; state.graphLayerLockEnabled = false;
    }
    if (state.graphViewEnabled && !isGraphViewSupported(value)) {
        state.graphViewEnabled = false; state.graphFourierEnabled = false; disposeTransformationGraphRenderer();
    }
    if (canvasContexts.z) canvasContexts.z.drawingArbitraryShape = false;
    syncGridDensityControls({ applyFoldDefault: state.foldSurface3dEnabled && isFoldableInputShape(value) });
    redrawDomain(true);
}

export function createFrontendActions() {
    sliderParamKeys.forEach(k => { bindSlider(`${k}Slider`, k); bindAnimated(k, () => state[k], v => { state[k] = v; }); });
    for (const p of ['A', 'B', 'C', 'D']) {
        for (const part of ['re', 'im']) {
            const sk = `mobius${p}`, pk = part === 're' ? 'Re' : 'Im';
            on(`mobius${p}${pk}Slider`, 'input', (_e, el) => {
                state[sk] = { ...requireFiniteComplex(state[sk], `State ${sk}`), [part]: requireFiniteNumber(parseFloat(el.value), el.id) };
                redrawDomain(true);
            });
            bindAnimated(`mobius${p}_${part}`, () => requireFiniteComplex(state[sk], `State ${sk}`)[part],
                v => { state[sk] = { ...requireFiniteComplex(state[sk], `State ${sk}`), [part]: v }; }, [-5, 5, 0.1]);
        }
    }

    setBuilderChangeListener(syncFromBuilderMutation);

    on('toggleComplexFunctionsBtn', 'click', () => {
        const wasRealPlots = state.realPlotsEnabled;
        if (wasRealPlots) {
            saveCurrentFunctionCustomState('real_plots');
            disableRealPlots();
        }
        disableLaplaceMode();
        if (isInFractal()) {
            restoreNonFractal();
            state.controlCategory = 'complex_functions';
            redrawDomain(true);
            return;
        }
        const fn = modeActiveBaseFunction.complex_functions || 'cos';
        if (wasRealPlots) {
            loadFunctionSlot(fn, 'complex_functions');
            state.currentFunctionPreset = null;
            state.controlCategory = 'complex_functions';
            redrawDomain(true);
            return;
        }
        if (state.currentFunction === 'algebraic_chaining' && state.algebraicChainingEnabled) {
            state.controlCategory = 'complex_functions';
            redrawDomain(true);
            return;
        }
        activateFunctionMode(fn);
        state.controlCategory = 'complex_functions';
    });
    on('toggleFractalsBtn', 'click', () => {
        if (state.realPlotsEnabled) {
            saveCurrentFunctionCustomState('real_plots');
            disableRealPlots();
            loadFunctionSlot(modeActiveBaseFunction.complex_functions, 'complex_functions');
        } else if (!state.laplaceModeEnabled && !isInFractal()) {
            saveCurrentFunctionCustomState('complex_functions');
        }
        disableLaplaceMode();
        const fKey = isFractalPresetKey(state.currentFunctionPreset) ? state.currentFunctionPreset
            : isFractalPresetKey(state.currentFunction) ? state.currentFunction : (lastActiveFractalKey || 'mandelbrot');
        activateFunctionMode(fKey);
        state.controlCategory = 'fractals';
    });
    on('selectRealPlotsBtn', 'click', () => {
        if (state.realPlotsEnabled) return;
        if (!state.laplaceModeEnabled && !isInFractal()) saveCurrentFunctionCustomState('complex_functions');
        disableLaplaceMode(); disableGraphView();
        state.riemannSurfaceEnabled = false; state.show2DContourPlot = false;
        if (isInFractal()) restoreNonFractal();
        state.realPlotsEnabled = true;
        loadFunctionSlot(modeActiveBaseFunction.real_plots || 'cos', 'real_plots');
        state.currentFunctionPreset = null;
        state.controlCategory = 'real_plots';
        refreshPlanesAfterLayout();
        redrawDomain(true);
    });
    FUNCTION_KEYS.forEach(k => on(controlKeyFromId(`select_${k}_btn`), 'click', () => activateFunctionMode(k)));

    on('addAlgebraicTermBtn', 'click', appendAlgebraicTerm);
    const syncAlgZ = (_e, el) => {
        const val = String(el?.value ?? '').trim() || 'z';
        if (validateNativeAlgebraicExpression(val)) return;
        if (state.algebraicChainingZExpr !== val) {
            state.algebraicChainingZExpr = val;
            syncFromBuilderMutation();
        }
    };
    on('algebraicChainingZInput', 'input', syncAlgZ);
    on('algebraicChainingZInput', 'change', syncAlgZ);
    bindSlider('chainCountSlider', 'chainCount', parseInt10, () => { saveCurrentFunctionCustomState(); redrawDomain(true); });
    on('enableChainingCb', 'change', e => {
        state.chainingEnabled = e.target.checked;
        if (e.target.checked) state.probeActive = false;
        if (!isInFractal()) state.currentFunctionPreset = null;
        saveCurrentFunctionCustomState();
        redrawDomain(true);
    });
    on('chainModeSelector', 'change', e => {
        state.chainingMode = e.target.value === 'zero_seed' ? 'zero_seed' : 'recursion';
        if (!isInFractal()) state.currentFunctionPreset = null;
        saveCurrentFunctionCustomState();
        requestUiRedraw();
    });

    on('mediaUploadInput', 'change', e => { const f = e.target.files?.[0]; if (f) loadUploadedMediaFile(f); });
    bindSlider('mediaSizeSlider', 'mediaSize', parseFloat, () => redrawDomain(true));
    bindSlider('mediaOpacitySlider', 'mediaOpacity', parseFloat, () => redrawDomain(true));
    bindSlider('videoFpsSlider', 'videoProcessingFps', parseInt10, () => {
        publishVideoPlaybackStatus();
        if (state.videoIsPlaying && isMediaInputShape()) startVideoProcessingLoop();
        requestUiRedraw();
    });
    bindSlider('polynomialNSlider', 'polynomialN', parseInt10, v => { initializePolynomialCoeffs(v, true); redrawDomain(true); });

    bindCheckbox('showDomainColoringKeyCb', 'domainColoringKeyVisible');
    bindCheckbox('domainShowModulusCb', 'domainShowModulus', (_e, c) => { state.domainLightnessCycles = c ? 1.0 : 0.0; redrawDomain(true); });
    bindCheckbox('domainShowPhaseCb', 'domainShowPhase', () => redrawDomain(true));
    on('domainResScaleSelect', 'change', e => { const v = parseFloat(e.target.value); if (Number.isFinite(v) && v > 0) { state.domainResScale = v; redrawDomain(true); } });
    on('orbitColoringModeSelect', 'change', e => { state.orbitColoringMode = normalizeOrbitColoringMode(e.target.value); state.currentFunctionPreset = null; redrawDomain(true); });
    ['domainBrightness', 'domainContrast', 'domainSaturation'].forEach(k => bindSlider(`${k}Slider`, k, parseFloat, () => redrawDomain(true)));
    bindSlider('domainLightnessCyclesSlider', 'domainLightnessCycles', parseFloat, v => { state.domainShowModulus = v > 0.0001; redrawDomain(true); });

    for (const [id, plane, f] of [['zoom_in_z_btn', 'z', 1.35], ['zoom_out_z_btn', 'z', 1 / 1.35], ['zoom_in_w_btn', 'w', 1.35], ['zoom_out_w_btn', 'w', 1 / 1.35], ['zoom_in_real_plots_btn', 'real_plots', 1.35], ['zoom_out_real_plots_btn', 'real_plots', 1 / 1.35]]) {
        on(controlKeyFromId(id), 'click', e => { e.preventDefault(); e.stopPropagation(); smoothZoomPlane(plane, f); });
    }
    bindSelect('manifoldShapeSelector', 'selectedManifold', () => {
        if (!isMediaInputShape()) {
            const prevShape = state.currentInputShape;
            const nextShape = getDefaultInputShapeForManifold(state.selectedManifold);
            state.currentInputShape = nextShape;
            if (nextShape === 'grid_dots') {
                syncGridDensityControls();
            } else if (prevShape === 'grid_dots' && state.gridDensity > 50) {
                state.gridDensity = 15;
            }
        }
        if (state.manifold3dViewEnabled && state.manifoldTransformationEnabled) {
            resetManifoldTransformationCycle({ startProgress: 0, playing: true });
        }
        redrawDomain(true);
    });
    bindCheckbox('enableManifoldTransformationCb', 'manifoldTransformationEnabled', () => {
        if (state.manifoldTransformationEnabled) {
            state.domainColoringEnabled = false; state.foldSurface3dEnabled = false;
            state.manifold3dViewEnabled = true; state.riemannSurfaceEnabled = false; state.show2DContourPlot = false;
            if (!isMediaInputShape()) {
                const prevShape = state.currentInputShape;
                const nextShape = getDefaultInputShapeForManifold(state.selectedManifold);
                state.currentInputShape = nextShape;
                if (nextShape === 'grid_dots') {
                    syncGridDensityControls();
                } else if (prevShape === 'grid_dots' && state.gridDensity > 50) {
                    state.gridDensity = 15;
                }
            }
            resetManifoldTransformationCycle({ startProgress: 0, playing: true });
        } else {
            Object.assign(state, {
                manifoldTransformationPlayingZ: false,
                manifoldTransformationPlayingW: false,
                manifoldTransformationProgressZ: 1,
                manifoldTransformationProgressW: 1
            });
        }
        redrawDomain(true);
    });
    on('riemannSurfaceResetViewBtn', 'click', resetRiemannSurfaceViews);

    document.addEventListener('keydown', e => setNavigationKey(e, true));
    document.addEventListener('keyup', e => setNavigationKey(e, false));
    window.addEventListener('blur', () => { runtime.navigation.keys = {}; stopNavigationLoop(); });

    bindSlider('particleDensitySlider', 'particleDensity', parseInt10, () => { requestUiRedraw(); });
    on('pickTaylorCenterCanvasBtn', 'click', e => {
        e.stopPropagation();
        state.taylorSeriesCanvasClickCenterEnabled = !state.taylorSeriesCanvasClickCenterEnabled;
        if (!state.taylorSeriesCanvasClickCenterEnabled) state.taylorSeriesHoverPoint = null;
        else hidePlaneContextMenu();
        requestUiRedraw();
    });
    bindCheckbox('enableZetaContinuationCb', 'zetaContinuationEnabled', () => redrawDomain(true));
    bindCheckbox('enableZetaContinuationRealPlotsCb', 'zetaContinuationEnabled', () => redrawDomain(true));

    [
        ['gridDensitySlider', 'gridDensity', parseInt10], ['riemannSurfaceResolutionSlider', 'riemannSurfaceResolution', parseInt10],
        ['neighborhoodSizeSlider', 'probeNeighborhoodSize'], ['manifoldSurfaceOpacitySlider', 'manifoldSurfaceOpacity'],
        ['manifoldGridOpacitySlider', 'manifoldGridOpacity'], ['manifoldSurfaceSizeSlider', 'manifoldSurfaceSize'], ['riemannSurfaceSheetsSlider', 'riemannSurfaceSheets', parseInt10],
        ['riemannSurfaceBranchCenterSlider', 'riemannSurfaceBranchCenter', parseInt10],
        ['riemannSurfaceHeightScaleSlider', 'riemannSurfaceHeightScale'], ['gridSurface3DHeightScaleSlider', 'foldSurfaceHeightScale'],
        ['riemannSurfaceHeightClipSlider', 'riemannSurfaceHeightClip'], ['vectorFieldScaleSlider', 'vectorFieldScale'],
        ['vectorArrowThicknessSlider', 'vectorArrowThickness'], ['vectorArrowHeadSizeSlider', 'vectorArrowHeadSize'],
        ['streamlineStepSizeSlider', 'streamlineStepSize'], ['streamlineMaxLengthSlider', 'streamlineMaxLength', parseInt10],
        ['streamlineThicknessSlider', 'streamlineThickness'], ['streamlineSeedDensityFactorSlider', 'streamlineSeedDensityFactor'],
        ['taylorSeriesOrderSlider', 'taylorSeriesOrder', parseInt10], ['radialDiscreteStepsCountSlider', 'radialDiscreteStepsCount', parseInt10],
        ['particleSpeedSlider', 'particleSpeed'], ['particleMaxLifetimeSlider', 'particleMaxLifetime', parseInt10]
    ].forEach(([k, sk, p = parseFloat]) => bindSlider(k, sk, p));
    [['riemannSurfaceWireframeCb', 'riemannSurfaceWireframe'], ['arbitraryShapeClosedCb', 'arbitraryShapeClosed']].forEach(([k, sk]) => bindCheckbox(k, sk));
    [['laplaceComComponentSelector', 'laplaceComComponent'], ['riemannSurfaceComponentSelector', 'riemannSurfaceComponent']].forEach(([k, sk]) => bindSelect(k, sk));

    bindSelect('laplaceFunctionSelector', 'laplaceFunction', () => { updateLaplaceTransform(); requestUiRedraw(); });
    ['laplaceFrequency', 'laplaceDamping', 'laplaceAmplitude', 'laplaceTimeWindow', 'laplaceSamples'].forEach(k =>
        bindSlider(`${k}Slider`, k, k === 'laplaceSamples' ? parseInt10 : parseFloat, () => { if (state.laplaceModeEnabled) updateLaplaceTransform(); requestUiRedraw(); }));
    [['laplaceSigmaSlider', 'laplaceSigma'], ['laplaceOmegaSlider', 'laplaceOmega'], ['laplaceWindingFrequencySlider', 'laplaceOmega']].forEach(([ck, sk]) =>
        bindSlider(ck, sk, parseFloat, () => { if (state.laplaceModeEnabled) updateLaplaceEvaluationPoint(); requestUiRedraw(); }));
    on('laplaceFourierSliceBtn', 'click', () => { state.laplaceSigma = 0; if (state.laplaceModeEnabled) updateLaplaceEvaluationPoint(); requestUiRedraw(); });
    bindSelect('laplaceVizModeSelector', 'laplaceVizMode', requestUiRedraw);
    bindSlider('laplaceClipHeightSlider', 'laplaceClipHeight', parseFloat, requestUiRedraw);
    bindSlider('laplaceFourier3DCountSlider', 'fourier3DParallelGraphs', parseInt10, requestUiRedraw);
    [
        ['laplaceShowRocCb', 'laplaceShowROC'], ['laplaceShowPolesZerosCb', 'laplaceShowPolesZeros'],
        ['laplaceShowFourierLineCb', 'laplaceShowFourierLine'], ['laplaceHideIntegralEvaluationCb', 'laplaceHideIntegralEvaluation'],
        ['laplaceHide3DSurfaceCb', 'laplaceHide3DSurface'], ['laplaceShowSpectrumCb', 'laplaceShowSpectrum'],
        ['laplaceAnimationLoopCb', 'laplaceAnimationLoop']
    ].forEach(([ck, sk]) => bindCheckbox(ck, sk));
    bindSlider('laplaceAnimationSpeedSlider', 'laplaceAnimationSpeed', parseFloat, () => {});
    bindSlider('laplaceAnimationTimeSlider', 'laplaceAnimationTime', parseFloat, () => { stopLaplaceAnimation(); requestUiRedraw(); });
    [['laplacePlayPauseBtn', toggleLaplaceAnimation], ['laplaceResetBtn', resetLaplaceAnimation], ['laplaceShowFullBtn', showFullLaplaceSpiral]]
        .forEach(([ck, fn]) => on(ck, 'click', () => fn()));

    on('arbitraryShapeParametricModeBtn', 'click', () => { state.arbitraryShapeMode = 'parametric'; requestUiRedraw(); });
    on('arbitraryShapeDrawModeBtn', 'click', () => { state.arbitraryShapeMode = 'draw'; requestUiRedraw(); });
    [['arbitraryShapeTMinInput', 'arbitraryShapeTMin'], ['arbitraryShapeTMaxInput', 'arbitraryShapeTMax']].forEach(([k, sk]) =>
        on(k, 'input', (_e, el) => { const v = Number(el.value); if (Number.isFinite(v)) state[sk] = v; requestUiRedraw(); }));
    on('arbitraryShapeExpressionInput', 'input', (_e, el) => { state.arbitraryShapeExpression = el.value; requestUiRedraw(); });
    on('clearArbitraryShapeBtn', 'click', () => { state.arbitraryShapePoints = []; requestUiRedraw(); });
    const resetCont = () => Object.assign(state, { continuationPath: [], continuationValues: [], continuationSheet: 0, continuationValue: null, continuationAngle: null, riemannSurfaceBranchCenter: 0 });
    on('branchCutAngleSlider', 'input', (_e, el) => { state.branchCutAngle = Number(el.value); resetCont(); requestUiRedraw(); });
    on('drawContinuationPathBtn', 'click', () => { state.branchDrawMode = state.branchDrawMode === 'path' ? null : 'path'; requestUiRedraw(); });
    on('resetContinuationBtn', 'click', () => { state.branchDrawMode = null; resetCont(); requestUiRedraw(); });

    bindSelect('graphGridFamilySelector', 'graphGridFamily', () => { state.graphSelectedShape = ''; requestUiRedraw(); });
    bindCheckbox('enableGraphFourierCb', 'graphFourierEnabled', (_e, onFlag) => { state.graphFourierEnabled = Boolean(state.graphViewEnabled && !state.laplaceModeEnabled && onFlag); requestUiRedraw(); });
    bindCheckbox('enableGraphTraceCb', 'graphTraceEnabled', requestUiRedraw);
    bindFullscreen('toggleFullscreenGraphBtn', 'isGraphFullScreen', () => { resizeTransformationGraphRenderer(); requestUiRedraw(); });

    bindSelect('realPlotsOutputComponent', 'realPlotsOutputComponent', requestUiRedraw);
    bindSelect('realPlotsColorMode', 'realPlotsColorMode', requestUiRedraw);
    ['Brightness', 'Contrast', 'Saturation', 'HeightScale'].forEach(n => bindSlider(`realPlots${n}Slider`, `realPlots${n}`));

    ['realPlots', 'riemannSurface', 'laplace'].forEach(p => {
        bindCheckbox(`${p}ContoursCb`, 'contoursEnabled', requestUiRedraw);
        on(`${p}ContourIntervalSlider`, 'input', (_e, el) => {
            if (el.dataset.exactValue) {
                const exact = parseFloat(el.dataset.exactValue);
                delete el.dataset.exactValue;
                if (Number.isFinite(exact) && exact > 0) state.contourInterval = clampContourInterval(exact);
            } else {
                state.contourInterval = contourIntervalFromSlider(parseFloat(el.value));
            }
            requestUiRedraw();
        });
        bindSlider(`${p}ContourThicknessSlider`, 'contourThickness', parseFloat, requestUiRedraw);
        on(`${p}Show2DContourBtn`, 'click', () => { state.show2DContourPlot = !state.show2DContourPlot; requestUiRedraw(); });
    });

    const resizeVisuals = () => { setupVisualParameters(false, false); requestUiRedraw(); };
    on('toggleFullscreenZBtn', 'click', () => handlePlaneFullscreen('z'));
    on('toggleFullscreenWBtn', 'click', () => handlePlaneFullscreen('w'));
    bindFullscreen('toggleFullscreenLaplace3DBtn', 'isLaplace3DFullScreen', () => resizeScalarSurface(controls.laplace3DContainer));
    bindFullscreen('toggleFullscreenLaplaceComBtn', 'isLaplaceComFullScreen', resizeVisuals);
    bindFullscreen('toggleFullscreenLaplaceSpectrumBtn', 'isLaplaceSpectrumFullScreen', resizeVisuals);
    bindFullscreen('toggleFullscreenFourier3DBtn', 'isFourier3DFullScreen', drawFourier3DPipeline);
    bindFullscreen('toggleFullscreenRealPlotsBtn', 'isRealPlotsFullScreen', resizeVisuals);
    bindFullscreen('toggleFullscreenContour2DBtn', 'isContour2DFullScreen', resizeVisuals);
    document.addEventListener('keydown', e => {
        if (e.key !== 'Escape') return;
        if (state.isZFullScreen) handlePlaneFullscreen('z');
        if (state.isWFullScreen) handlePlaneFullscreen('w');
        Object.assign(state, { isLaplace3DFullScreen: false, isLaplaceComFullScreen: false, isLaplaceSpectrumFullScreen: false, isFourier3DFullScreen: false, isGraphFullScreen: false });
        requestAnimationFrame(refreshCanvasLayout);
    });

    const toggleTop = () => { state.topControlsCollapsed = !state.topControlsCollapsed; requestAnimationFrame(refreshCanvasLayout); };
    on('toggleTopControlsBtn', 'click', toggleTop);
    on('toggleTopControlsCollapsedBtn', 'click', toggleTop);

    loadThemePreferences();
    applyTheme(state.themeId, { preserveGridColors: true });
    on('themeSelectorBtn', 'click', openThemeModal);
    on('resetWorkspaceLayoutBtn', 'click', resetAllPanelLayouts);
    on('viewPaletteCircleBtn', 'click', () => { state.domainPaletteGuideVisible = true; });
    on('viewRealPlotsPaletteCircleBtn', 'click', () => { state.surfacePaletteGuideVisible = true; });

    for (const planeType of ['z', 'w']) {
        const isZ = planeType === 'z';
        const ctx = {
            planeType, isZ, canvas: isZ ? context.zCanvas : context.wCanvas,
            params: isZ ? zPlaneParams : wPlaneParams, pan: isZ ? runtime.interaction.panZ : runtime.interaction.panW,
            pos: { x: 0, y: 0 }, clickStart: { x: 0, y: 0 }, hasDragged: false
        };
        if (ctx.canvas) canvasContextByElement.set(ctx.canvas, ctx);
        canvasContexts[planeType] = ctx;
        if (!ctx.canvas) continue;

        const key = isZ ? 'zPlaneCanvas' : 'wPlaneCanvas';
        on(key, 'mousemove', e => {
            const c = canvasContextByElement.get(e.currentTarget || e.target);
            if (!c) return;
            const pos = canvasPos(c, e);
            if (c.isZ && c.drawingBranch) {
                const world = mapCanvasToWorldCoords(pos.x, pos.y, c.params);
                const pts = state.continuationPath, last = pts[pts.length - 1];
                if (!last || Math.hypot(world.x - last.re, world.y - last.im) > 2 / Math.max(Math.abs(c.params.scale.x), Math.abs(c.params.scale.y), 1)) {
                    const curr = { re: world.x, im: world.y };
                    state.continuationPath = [...pts, curr];
                    c.hasDragged = true;
                    let dTheta = Math.atan2(curr.im, curr.re) - Math.atan2(last.im, last.re);
                    while (dTheta > Math.PI) dTheta -= 2 * Math.PI;
                    while (dTheta <= -Math.PI) dTheta += 2 * Math.PI;
                    const nextAng = (state.continuationAngle ?? getBaseBranchArg(last, state.branchCutAngle)) + dTheta;
                    state.continuationAngle = nextAng;
                    const sheet = Math.round((nextAng - getBaseBranchArg(curr, state.branchCutAngle)) / (2 * Math.PI));
                    Object.assign(state, { continuationSheet: sheet, riemannSurfaceBranchCenter: sheet });
                    evalSheetAsync(state.currentFunction, curr, sheet, val => {
                        Object.assign(state, { continuationValue: val, continuationValues: [...state.continuationValues, val] });
                        requestUiRedraw();
                    });
                    requestUiRedraw();
                }
            } else if (c.isZ && c.drawingArbitraryShape) {
                const world = mapCanvasToWorldCoords(pos.x, pos.y, c.params);
                const pts = state.arbitraryShapePoints, last = pts[pts.length - 1];
                if (!last || Math.hypot(world.x - last.re, world.y - last.im) > 2 / Math.max(Math.abs(c.params.scale.x), Math.abs(c.params.scale.y), 1)) {
                    state.arbitraryShapePoints = [...pts, { re: world.x, im: world.y }];
                    c.hasDragged = true; requestUiRedraw();
                }
            } else if (c.pan.isPanning) {
                panPlane(c, pos);
                return;
            } else if (c.isZ && state.navigationModeEnabled) {
                state.probeActive = false;
            } else {
                if (c.isZ && !runtime.interaction.panZ.isPanning && !runtime.interaction.panW.isPanning) { updateProbe(c, pos, true); requestUiRedraw(); }
                if (state.taylorSeriesCanvasClickCenterEnabled || state.canvasClickPickerTarget) {
                    state.taylorSeriesHoverPoint = { canvasX: pos.x, canvasY: pos.y, world: mapCanvasToWorldCoords(pos.x, pos.y, c.params), isZ: c.isZ };
                    requestUiRedraw();
                }
            }
            updateCanvasTooltip(c, e);
        });
        on(key, 'mousedown', e => {
            const c = canvasContextByElement.get(e.currentTarget || e.target);
            if (!c || e.button !== 0) return;
            const pos = canvasPos(c, e);
            if (applyCanvasPicker(c, pos)) return;
            if (c.isZ && state.branchDrawMode === 'path') {
                const world = mapCanvasToWorldCoords(pos.x, pos.y, c.params);
                const p0 = { re: world.x, im: world.y };
                c.hasDragged = false; c.drawingBranch = 'path';
                Object.assign(state, { continuationPath: [p0], continuationSheet: 0, continuationAngle: getBaseBranchArg(p0, state.branchCutAngle), continuationValue: null, continuationValues: [] });
                evalSheetAsync(state.currentFunction, p0, 0, val => {
                    Object.assign(state, { continuationValue: val, continuationValues: [val] });
                    requestUiRedraw();
                });
                requestUiRedraw();
                return;
            }
            if (c.isZ && state.currentInputShape === 'arbitrary' && state.arbitraryShapeMode === 'draw') {
                const world = mapCanvasToWorldCoords(pos.x, pos.y, c.params);
                c.hasDragged = false; c.drawingArbitraryShape = true; c.canvas.style.cursor = 'crosshair';
                state.arbitraryShapePoints = state.arbitraryShapePoints.length ? [...state.arbitraryShapePoints, null, { re: world.x, im: world.y }] : [{ re: world.x, im: world.y }];
                requestUiRedraw();
                return;
            }
            ensureBigIntCamera(c.params);
            hideDynamicTooltip();
            c.pan.isPanning = true; c.pan.panStart.x = pos.x; c.pan.panStart.y = pos.y;
            c.clickStart.x = pos.x; c.clickStart.y = pos.y; c.hasDragged = false;
            c.pan.panStartOrigin.x = c.params.origin.x; c.pan.panStartOrigin.y = c.params.origin.y;
            c.pan.panStartCenterBigX = c.params.centerBigX; c.pan.panStartCenterBigY = c.params.centerBigY;
            c.canvas.style.cursor = 'grabbing';
            updateProbe(c, pos, false);
            requestUiRedraw();
        });
        on(key, 'mouseup', e => { const c = canvasContextByElement.get(e.currentTarget || e.target); if (c) onCanvasUp(c, e); });
        on(key, 'mouseleave', e => {
            const c = canvasContextByElement.get(e.currentTarget || e.target);
            if (!c) return;
            if (!finishStroke(c)) {
                const dirty = c.pan.isPanning;
                if (dirty) { c.pan.isPanning = false; c.canvas.style.cursor = 'crosshair'; }
                updateProbe(c, null, false);
                if (state.taylorSeriesCanvasClickCenterEnabled || state.canvasClickPickerTarget) state.taylorSeriesHoverPoint = null;
                redrawDomain(dirty);
            }
            hideDynamicTooltip();
        });
        on(key, 'wheel', e => {
            const c = canvasContextByElement.get(e.currentTarget || e.target);
            if (!c) return;
            e.preventDefault();
            runtime.interaction.wheelUntil = (typeof performance?.now === 'function' ? performance.now() : Date.now()) + 140;
            runtime.interaction.wheelPlane = c.isZ ? 'z' : 'w';
            if (wheelSettleTimer !== null) clearTimeout(wheelSettleTimer);
            wheelSettleTimer = setTimeout(() => {
                wheelSettleTimer = null;
                runtime.interaction.wheelUntil = 0;
                runtime.interaction.wheelPlane = null;
                requestUiRedraw();
            }, 150);
            zoomPlaneAt(c, canvasPos(c, e), e.deltaY < 0 ? ZOOM_IN_FACTOR : ZOOM_OUT_FACTOR);
        });
        on(key, 'click', e => {
            const c = canvasContextByElement.get(e.currentTarget || e.target);
            if (!c) return;
            if (c.hasDragged) { c.hasDragged = false; return; }
            const pos = canvasPos(c, e);
            if (applyCanvasPicker(c, pos)) return;
            if (!c.isZ && state.preimageExplorerEnabled) {
                const world = mapCanvasToWorldCoords(pos.x, pos.y, c.params);
                state.preimageTarget = { re: world.x, im: world.y };
                const active = resolveActiveMap();
                const key = `${active.signature}|${world.x}|${world.y}|${zPlaneParams.currentVisXRange.join(',')}|${zPlaneParams.currentVisYRange.join(',')}`;
                const res = queryComputeChannel('preimages', key, 'findNativePreimages', [{
                    density: 18, maxIterations: 28, map: nativeOptionsForActiveMap(active),
                    target: state.preimageTarget, xRange: zPlaneParams.currentVisXRange, yRange: zPlaneParams.currentVisYRange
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
                } else {
                    state.preimageStatus = 'Computing…';
                }
                requestUiRedraw();
                return;
            }
            if (c.isZ && state.graphViewEnabled && selectGraphInputFromCanvasPoint(pos.x, pos.y, c.params)) requestUiRedraw();
        });
        on(isZ ? 'zPlaneCanvasWrapper' : 'wPlaneCanvasWrapper', 'contextmenu', e => {
            if (e.target.closest?.('canvas')) openPlaneContextMenu(e, planeType);
        });
    }

    window.addEventListener('mouseup', e => Object.values(canvasContexts).forEach(c => c && onCanvasUp(c, e)), PASSIVE);
    for (const [key, params] of [['laplaceComCanvas', laplaceComPlaneParams], ['laplaceSpectrumCanvas', laplaceSpectrumPlaneParams]]) {
        if (params) setUiProps(key, createViewportProps({
            getViewport: () => ({ xRange: params.currentVisXRange, yRange: params.currentVisYRange }),
            setViewport: (xr, yr) => applyPlaneRanges(params, xr, yr),
            scaleZoom: (_c, dy) => ({ factor: dy < 0 ? 0.85 : 1.15 }),
            onRedraw: requestUiRedraw
        }));
    }
    ['z_plane_shape_controls_overlay', 'grid_shape_controls_overlay', 'radial_discrete_steps_options_div'].forEach(id =>
        ['mousedown', 'mousemove', 'mouseup', 'wheel', 'click', 'pointerdown'].forEach(ev => on(controlKeyFromId(id), ev, e => e.stopPropagation())));

    setUiProps('contour2DCanvas', createViewportProps({
        getViewport: () => state.laplaceModeEnabled
            ? { xRange: state.laplaceSurface.sigmaRange, yRange: state.laplaceSurface.omegaRange, zoom: state.laplaceSurface.viewportZoom ?? 1 }
            : { xRange: zPlaneParams.currentVisXRange, yRange: zPlaneParams.currentVisYRange, zoom: state.zPlaneZoom },
        setViewport(xr, yr, zoom) {
            if (state.laplaceModeEnabled) return setLaplaceSurfaceViewport(xr, yr, zoom);
            state.zPlaneZoom = zoom;
            applyPlaneRanges(zPlaneParams, xr, yr);
        },
        scaleZoom(cur, dy) {
            const old = requireFiniteNumber(cur.zoom, 'Contour zoom');
            const zoom = clamp(old * (dy < 0 ? ZOOM_IN_FACTOR : ZOOM_OUT_FACTOR), MIN_STATE_ZOOM_LEVEL, MAX_STATE_ZOOM_LEVEL);
            return { factor: old / zoom, zoom };
        },
        onRedraw: () => redrawDomain(true)
    }));

    window.addEventListener('resize', refreshCanvasLayout, PASSIVE);
    initPanelLayoutManager();
    initScrubbableOutputs();
    return uiActions;
}
