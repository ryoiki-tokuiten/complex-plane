import { h } from 'preact';
import { state, sliderParamKeys, zPlaneParams, wPlaneParams, wPlaneInitialRanges, getEffectiveChainCount } from '../store/state.js';
import { runtime } from '../store/runtime.js';
import { resolveActiveMap } from '../math/active-map.js';
import { DEFAULT_TAYLOR_SERIES_CENTER, CRITICAL_POINT_EPSILON, MIN_STATE_ZOOM_LEVEL, MAX_STATE_ZOOM_LEVEL } from '../constants/numerical.js';
import { ORBIT_COLORING_MODE_LABELS, normalizeOrbitColoringMode } from '../constants/rendering.js';
import { findTaylorCenterPreset, formatTaylorNumericValue } from '../utils/dom-utils.js';
import { baseExpressionHasBranches } from '../analysis/riemann-surface.js';
import { domainPalettes } from '../constants/domain-palettes.js';
import { getDynamicFunctionFormulaHtml } from '../analysis/dynamic-plotting.js';
import { collectExpressionDependencies, parseExpression, validateExpression, createExpressionMathML } from '../math/expression/index.js';
import { isFoldableInputShape } from '../rendering/shape-generators.js';
import { CUSTOM_GRID_INPUT_SHAPE_SET } from '../constants/grid-shapes.js';
import { getManifold } from '../rendering/manifold-registry.js';
import { requireFiniteComplex, requireFiniteNumber, isFiniteComplex } from '../utils/numeric-contracts.js';
import { generateTissotIndicatrices, selectStableTissotIndicatrices, getTissotViewportBounds } from '../analysis/tissot.js';
import { nativeOptionsForActiveMap } from '../native/map-runtime.js';
import { evaluateNativePoints } from '../native/complex-engine.js';
import { setPlaneViewport } from '../utils/canvas-utils.js';
import { controlKeyFromId } from './ui-state.js';
import { animations } from './animation-controller.js';
import { getCauchyDisplay, getWindingDisplay } from '../analysis/cauchy.js';
import { isGraphViewSupported } from '../rendering/transformation-graph.js';
import { formatContourInterval, formatContourThickness, sliderFromContourInterval } from './contour-scale.js';

const EPS = 1e-9;
const modelProps = new Map();

const patchProps = (key, patch) => modelProps.set(key, { ...modelProps.get(key), ...patch });
const patchClass = (key, name, enabled) => patchProps(key, { $classes: { ...modelProps.get(key)?.$classes, [name]: Boolean(enabled) } });
const setHidden = (key, hidden = true) => key && patchClass(key, 'hidden', hidden);
const setActive = (key, active = true) => key && patchClass(key, 'active', active);
const setText = (key, val) => { if (val !== undefined && val !== null) patchProps(key, { children: String(val) }); };
const setHtml = (key, html) => patchProps(key, { dangerouslySetInnerHTML: { __html: String(html) }, children: null });
const setChecked = (key, checked) => patchProps(key, { checked: Boolean(checked) });
const setValue = (key, val) => { if (key && val !== undefined && val !== null) patchProps(key, { value: val }); };
const setFixed = (key, val, digits) => {
    const n = Number(val);
    if (!Number.isNaN(n)) setText(key, n.toFixed(digits));
};

export function fitConformalGridOutputViewport() {
    const indicatrices = selectStableTissotIndicatrices(generateTissotIndicatrices(
        nativeOptionsForActiveMap(resolveActiveMap()),
        zPlaneParams.currentVisXRange, zPlaneParams.currentVisYRange, state.gridDensity, 72
    ));
    const bounds = getTissotViewportBounds(indicatrices);
    if (!bounds) return;
    setPlaneViewport(wPlaneParams, bounds.xRange, bounds.yRange);
    const span = Math.max(bounds.xRange[1] - bounds.xRange[0], bounds.yRange[1] - bounds.yRange[0]);
    const initialSpan = Math.max(wPlaneInitialRanges.x[1] - wPlaneInitialRanges.x[0], wPlaneInitialRanges.y[1] - wPlaneInitialRanges.y[0]);
    state.wPlaneZoom = Math.min(Math.max(initialSpan / span, MIN_STATE_ZOOM_LEVEL), MAX_STATE_ZOOM_LEVEL);
}

const CENTER_LABELS = {
    line: ['Fixed Re(z) (<code>a<sub>0</sub></code>):', 'Fixed Im(z) (<code>b<sub>0</sub></code>):'],
    media: ['Media Center Re (<code>a<sub>0</sub></code>):', 'Media Center Im (<code>b<sub>0</sub></code>):'],
    default: ['Center Re(z<sub>0</sub>) (<code>a<sub>0</sub></code>):', 'Center Im(z<sub>0</sub>) (<code>b<sub>0</sub></code>):']
};

const INPUT_SHAPE_TITLES = {
    line: 'Lines', circle: 'Circle', grid_cartesian: 'Cartesian grid', grid_polar: 'Polar grid',
    grid_logpolar: 'Log-polar grid', grid_logcartesian: 'Log-Cartesian grid', grid_dots: 'Dots',
    grid_rectilinear: 'Rectilinear grid', grid_nonorthogonal: 'Non-orthogonal grid',
    grid_triangular: 'Triangular grid', grid_curvilinear: 'Curvilinear grid', grid_spiral: 'Spiral grid',
    grid_irregular: 'Irregular grid', arbitrary: 'Arbitrary curve', media: 'Media',
    navigate: 'Navigation', empty_grid: 'Empty'
};

// [baseLabel, argHtml(z), formulaHtml, compositionTemplate]
const FUNCTION_LABELS = {
    sin: ['sin', 'sin(z)'], cos: ['cos', 'cos(z)'], tan: ['tan', 'tan(z)'], sec: ['sec', 'sec(z)'],
    exp: ['exp', 'e<sup>z</sup>', 'e<sup>z</sup>', 'e<sup>(·)</sup>'],
    ln: ['ln', 'ln(z)', 'ln(z)', 'ln(·)'],
    sinh: ['sinh', 'sinh(z)'], tanh: ['tanh', 'tanh(z)'],
    asin: ['asin', 'asin(z)'], atan: ['atan', 'atan(z)'],
    gamma: ['Γ', 'Γ(z)'], loggamma: ['log Γ', 'log Γ(z)'], bessel: ['Jν', 'J<sub>ν</sub>(z)'],
    mobius: ['Möbius', 'Möbius(z)', '(az+b)/(cz+d)', 'Möbius(·)'],
    zeta: ['ζ', 'ζ(z)', 'ζ(z)', 'ζ(·)']
};

const STANDARD_FUNCTIONS = [
    'cos', 'sin', 'tan', 'sec', 'exp', 'ln', 'sinh', 'tanh', 'asin', 'atan',
    'power', 'mobius', 'zeta', 'gamma', 'loggamma', 'bessel', 'polynomial'
];

// [displayKey, stateKey, digits, companionKey]
const NORMAL_VALUE_BINDINGS = [
    ['chainCountValueDisplay', 'chainCount', null, 'chainCountSlider'],
    ['gridDensityValueDisplay', 'gridDensity'],
    ['riemannSurfaceResolutionValueDisplay', 'riemannSurfaceResolution', null, 'riemannSurfaceResolutionSlider'],
    ['neighborhoodSizeValueDisplay', 'probeNeighborhoodSize', 2],
    ['vectorFieldScaleValueDisplay', 'vectorFieldScale', 2, 'vectorFieldScaleSlider'],
    ['vectorArrowThicknessValueDisplay', 'vectorArrowThickness', 1, 'vectorArrowThicknessSlider'],
    ['vectorArrowHeadSizeValueDisplay', 'vectorArrowHeadSize', 1, 'vectorArrowHeadSizeSlider'],
    ['domainBrightnessValueDisplay', 'domainBrightness', 2, 'domainBrightnessSlider'],
    ['domainContrastValueDisplay', 'domainContrast', 2, 'domainContrastSlider'],
    ['domainSaturationValueDisplay', 'domainSaturation', 2, 'domainSaturationSlider'],
    ['domainLightnessCyclesValueDisplay', 'domainLightnessCycles', 2, 'domainLightnessCyclesSlider'],
    ['mediaSizeValueDisplay', 'mediaSize', 1, 'mediaSizeSlider'],
    ['mediaOpacityValueDisplay', 'mediaOpacity', 2, 'mediaOpacitySlider'],
    ['videoFpsValueDisplay', 'videoProcessingFps', null, 'videoFpsSlider'],
    ['radialDiscreteStepsCountValueDisplay', 'radialDiscreteStepsCount', null, 'radialDiscreteStepsCountSlider'],
    ['taylorSeriesOrderValueDisplay', 'taylorSeriesOrder', null, 'taylorSeriesOrderSlider']
];

const FLOW_VALUE_BINDINGS = [
    ['streamlineStepSizeValueDisplay', 'streamlineStepSize', 3, 'streamlineStepSizeSlider'],
    ['streamlineMaxLengthValueDisplay', 'streamlineMaxLength', null, 'streamlineMaxLengthSlider'],
    ['streamlineThicknessValueDisplay', 'streamlineThickness', 1, 'streamlineThicknessSlider'],
    ['streamlineSeedDensityFactorValueDisplay', 'streamlineSeedDensityFactor', 2, 'streamlineSeedDensityFactorSlider'],
    ['particleDensityValueDisplay', 'particleDensity', null, 'particleDensitySlider'],
    ['particleSpeedValueDisplay', 'particleSpeed', 3, 'particleSpeedSlider'],
    ['particleMaxLifetimeValueDisplay', 'particleMaxLifetime', null, 'particleMaxLifetimeSlider']
];

const SURFACE_VALUE_BINDINGS = [
    ['manifoldSurfaceOpacityValueDisplay', 'manifoldSurfaceOpacity', 2, 'manifoldSurfaceOpacitySlider'],
    ['manifoldGridOpacityValueDisplay', 'manifoldGridOpacity', 2, 'manifoldGridOpacitySlider'],
    ['manifoldSurfaceSizeValueDisplay', 'manifoldSurfaceSize', 2, 'manifoldSurfaceSizeSlider'],
    ['riemannSurfaceSheetsValueDisplay', 'riemannSurfaceSheets', null, 'riemannSurfaceSheetsSlider'],
    ['riemannSurfaceBranchCenterValueDisplay', 'riemannSurfaceBranchCenter', null, 'riemannSurfaceBranchCenterSlider'],
    ['riemannSurfaceHeightScaleValueDisplay', 'riemannSurfaceHeightScale', 2, 'riemannSurfaceHeightScaleSlider'],
    ['gridSurface3DHeightScaleValueDisplay', 'foldSurfaceHeightScale', 2, 'gridSurface3DHeightScaleSlider'],
    ['riemannSurfaceHeightClipValueDisplay', 'riemannSurfaceHeightClip', 1, 'riemannSurfaceHeightClipSlider'],
    ['laplaceFrequencyValueDisplay', 'laplaceFrequency', 1, 'laplaceFrequencySlider'],
    ['laplaceDampingValueDisplay', 'laplaceDamping', 1, 'laplaceDampingSlider'],
    ['laplaceAmplitudeValueDisplay', 'laplaceAmplitude', 1, 'laplaceAmplitudeSlider'],
    ['laplaceTimeWindowValueDisplay', 'laplaceTimeWindow', 1, 'laplaceTimeWindowSlider'],
    ['laplaceSamplesValueDisplay', 'laplaceSamples', null, 'laplaceSamplesSlider'],
    ['laplaceSigmaValueDisplay', 'laplaceSigma', 1, 'laplaceSigmaSlider'],
    ['laplaceOmegaValueDisplay', 'laplaceOmega', 1, 'laplaceOmegaSlider'],
    ['laplaceWindingFrequencyValueDisplay', 'laplaceOmega', 1, 'laplaceWindingFrequencySlider'],
    ['laplaceAnimationSpeedDisplay', 'laplaceAnimationSpeed', 1, 'laplaceAnimationSpeedSlider'],
    ['laplaceClipHeightValueDisplay', 'laplaceClipHeight', 0, 'laplaceClipHeightSlider'],
    ['laplaceFourier3DCountValueDisplay', 'fourier3DParallelGraphs', null, 'laplaceFourier3DCountSlider']
];

const MATH_NS = 'display="block" xmlns="http://www.w3.org/1998/Math/MathML"';
const mathBlock = inner => `<math ${MATH_NS}><mrow>${inner}</mrow></math>`;
const EQUATION_CARDS = {
    gamma: () => [
        'Γ(z) Evaluation Formula', 'Lanczos Approximation',
        mathBlock('<mi mathvariant="normal">Γ</mi><mo stretchy="false">(</mo><mi>z</mi><mo stretchy="false">)</mo><mo>=</mo><msqrt><mrow><mn>2</mn><mi>π</mi></mrow></msqrt><msup><mrow><mo stretchy="false">(</mo><mi>z</mi><mo>+</mo><mi>g</mi><mo>−</mo><mfrac><mn>1</mn><mn>2</mn></mfrac><mo stretchy="false">)</mo></mrow><mrow><mi>z</mi><mo>−</mo><mfrac><mn>1</mn><mn>2</mn></mfrac></mrow></msup><msup><mi>e</mi><mrow><mo>−</mo><mo stretchy="false">(</mo><mi>z</mi><mo>+</mo><mi>g</mi><mo>−</mo><mfrac><mn>1</mn><mn>2</mn></mfrac><mo stretchy="false">)</mo></mrow></msup><mrow><mo>[</mo><mrow><msub><mi>c</mi><mn>0</mn></msub><mo>+</mo><munderover><mo>∑</mo><mrow><mi>k</mi><mo>=</mo><mn>1</mn></mrow><mi>N</mi></munderover><mfrac><msub><mi>c</mi><mi>k</mi></msub><mrow><mi>z</mi><mo>−</mo><mn>1</mn><mo>+</mo><mi>k</mi></mrow></mfrac></mrow><mo>]</mo></mrow>') +
        mathBlock('<mi mathvariant="normal">Γ</mi><mo stretchy="false">(</mo><mi>z</mi><mo stretchy="false">)</mo><mo>=</mo><mfrac><mi>π</mi><mrow><mi>sin</mi><mo stretchy="false">(</mo><mi>π</mi><mi>z</mi><mo stretchy="false">)</mo><mspace width="0.16em"/><mi mathvariant="normal">Γ</mi><mo stretchy="false">(</mo><mn>1</mn><mo>−</mo><mi>z</mi><mo stretchy="false">)</mo></mrow></mfrac><mspace width="1em"/><mtext class="math-condition">(for Re(z) &lt; 0.5)</mtext>'),
        'Lanczos series (g = 6.5, N = 8) with Euler reflection for left half-plane.'
    ],
    loggamma: () => [
        'log Γ(z) Evaluation Formula', 'Analytic Continuation',
        mathBlock('<mi>log</mi><mi mathvariant="normal">Γ</mi><mo stretchy="false">(</mo><mi>z</mi><mo stretchy="false">)</mo><mo>=</mo><mfrac><mn>1</mn><mn>2</mn></mfrac><mi>ln</mi><mo stretchy="false">(</mo><mn>2</mn><mi>π</mi><mo stretchy="false">)</mo><mo>+</mo><mrow><mo stretchy="false">(</mo><mi>z</mi><mo>−</mo><mfrac><mn>1</mn><mn>2</mn></mfrac><mo stretchy="false">)</mo></mrow><mi>ln</mi><mrow><mo stretchy="false">(</mo><mi>z</mi><mo>+</mo><mi>g</mi><mo>−</mo><mfrac><mn>1</mn><mn>2</mn></mfrac><mo stretchy="false">)</mo></mrow><mo>−</mo><mrow><mo stretchy="false">(</mo><mi>z</mi><mo>+</mo><mi>g</mi><mo>−</mo><mfrac><mn>1</mn><mn>2</mn></mfrac><mo stretchy="false">)</mo></mrow><mo>+</mo><mi>ln</mi><mrow><mo>[</mo><mrow><msub><mi>c</mi><mn>0</mn></msub><mo>+</mo><munderover><mo>∑</mo><mrow><mi>k</mi><mo>=</mo><mn>1</mn></mrow><mi>N</mi></munderover><mfrac><msub><mi>c</mi><mi>k</mi></msub><mrow><mi>z</mi><mo>−</mo><mn>1</mn><mo>+</mo><mi>k</mi></mrow></mfrac></mrow><mo>]</mo></mrow>') +
        mathBlock('<mi>log</mi><mi mathvariant="normal">Γ</mi><mo stretchy="false">(</mo><mi>z</mi><mo stretchy="false">)</mo><mo>=</mo><mi>ln</mi><mo stretchy="false">(</mo><mi>π</mi><mo stretchy="false">)</mo><mo>−</mo><mi>ln</mi><mrow><mo stretchy="false">(</mo><mi>sin</mi><mo stretchy="false">(</mo><mi>π</mi><mi>z</mi><mo stretchy="false">)</mo><mo stretchy="false">)</mo></mrow><mo>−</mo><mi>log</mi><mi mathvariant="normal">Γ</mi><mo stretchy="false">(</mo><mn>1</mn><mo>−</mo><mi>z</mi><mo stretchy="false">)</mo><mspace width="1em"/><mtext class="math-condition">(for Re(z) &lt; 0.5)</mtext>'),
        'Direct Log-Gamma evaluation with unwrapped phase continuation.'
    ],
    zeta: () => state.zetaContinuationEnabled
        ? [
            'ζ(z) Analytic Continuation', 'Dirichlet η(s) & Functional Eq',
            mathBlock('<mi>ζ</mi><mo stretchy="false">(</mo><mi>s</mi><mo stretchy="false">)</mo><mo>=</mo><mfrac><mrow><mi>η</mi><mo stretchy="false">(</mo><mi>s</mi><mo stretchy="false">)</mo></mrow><mrow><mn>1</mn><mo>−</mo><msup><mn>2</mn><mrow><mn>1</mn><mo>−</mo><mi>s</mi></mrow></msup></mrow></mfrac><mo>=</mo><mfrac><mn>1</mn><mrow><mn>1</mn><mo>−</mo><msup><mn>2</mn><mrow><mn>1</mn><mo>−</mo><mi>s</mi></mrow></msup></mrow></mfrac><munderover><mo>∑</mo><mrow><mi>n</mi><mo>=</mo><mn>1</mn></mrow><mi>N</mi></munderover><mfrac><msup><mrow><mo stretchy="false">(</mo><mo>−</mo><mn>1</mn><mo stretchy="false">)</mo></mrow><mrow><mi>n</mi><mo>−</mo><mn>1</mn></mrow></msup><msup><mi>n</mi><mi>s</mi></msup></mfrac><mspace width="1em"/><mtext class="math-condition">(s ≠ 1)</mtext>') +
            mathBlock('<mi>ζ</mi><mo stretchy="false">(</mo><mi>s</mi><mo stretchy="false">)</mo><mo>=</mo><msup><mn>2</mn><mi>s</mi></msup><msup><mi>π</mi><mrow><mi>s</mi><mo>−</mo><mn>1</mn></mrow></msup><mi>sin</mi><mrow><mo stretchy="false">(</mo><mfrac><mrow><mi>π</mi><mi>s</mi></mrow><mn>2</mn></mfrac><mo stretchy="false">)</mo></mrow><mi mathvariant="normal">Γ</mi><mo stretchy="false">(</mo><mn>1</mn><mo>−</mo><mi>s</mi><mo stretchy="false">)</mo><mi>ζ</mi><mo stretchy="false">(</mo><mn>1</mn><mo>−</mo><mi>s</mi><mo stretchy="false">)</mo><mspace width="1em"/><mtext class="math-condition">(Re(s) &lt; 0)</mtext>'),
            'Analytic continuation via alternating Dirichlet Eta series and Riemann functional reflection.'
        ]
        : [
            'ζ(z) Dirichlet Series', 'Re(s) > 1 Only',
            mathBlock('<mi>ζ</mi><mo stretchy="false">(</mo><mi>s</mi><mo stretchy="false">)</mo><mo>=</mo><munderover><mo>∑</mo><mrow><mi>n</mi><mo>=</mo><mn>1</mn></mrow><mi>∞</mi></munderover><mfrac><mn>1</mn><msup><mi>n</mi><mi>s</mi></msup></mfrac><mo>=</mo><mfrac><mn>1</mn><mrow><mn>1</mn><mo>−</mo><msup><mn>2</mn><mrow><mn>1</mn><mo>−</mo><mi>s</mi></mrow></msup></mrow></mfrac><munderover><mo>∑</mo><mrow><mi>n</mi><mo>=</mo><mn>1</mn></mrow><mi>N</mi></munderover><mfrac><msup><mrow><mo stretchy="false">(</mo><mo>−</mo><mn>1</mn><mo stretchy="false">)</mo></mrow><mrow><mi>n</mi><mo>−</mo><mn>1</mn></mrow></msup><msup><mi>n</mi><mi>s</mi></msup></mfrac><mspace width="1em"/><mtext class="math-condition">(Re(s) &gt; 1)</mtext>'),
            'Standard Dirichlet series. Non-convergent for Re(s) ≤ 1.'
        ],
    bessel: () => [
        'J_ν(z) Bessel Series', 'Order ν Power Series',
        mathBlock('<msub><mi>J</mi><mi>ν</mi></msub><mo stretchy="false">(</mo><mi>z</mi><mo stretchy="false">)</mo><mo>=</mo><msup><mrow><mo stretchy="false">(</mo><mfrac><mi>z</mi><mn>2</mn></mfrac><mo stretchy="false">)</mo></mrow><mi>ν</mi></msup><munderover><mo>∑</mo><mrow><mi>k</mi><mo>=</mo><mn>0</mn></mrow><mi>∞</mi></munderover><mfrac><msup><mrow><mo stretchy="false">(</mo><mo>−</mo><mn>1</mn><mo stretchy="false">)</mo></mrow><mi>k</mi></msup><mrow><mi>k</mi><mo>!</mo><mspace width="0.16em"/><mi mathvariant="normal">Γ</mi><mo stretchy="false">(</mo><mi>ν</mi><mo>+</mo><mi>k</mi><mo>+</mo><mn>1</mn><mo stretchy="false">)</mo></mrow></mfrac><msup><mrow><mo stretchy="false">(</mo><mfrac><mi>z</mi><mn>2</mn></mfrac><mo stretchy="false">)</mo></mrow><mrow><mn>2</mn><mi>k</mi></mrow></msup>') +
        mathBlock('<msub><mi>J</mi><mrow><mo>−</mo><mi>n</mi></mrow></msub><mo stretchy="false">(</mo><mi>z</mi><mo stretchy="false">)</mo><mo>=</mo><msup><mrow><mo stretchy="false">(</mo><mo>−</mo><mn>1</mn><mo stretchy="false">)</mo></mrow><mi>n</mi></msup><msub><mi>J</mi><mi>n</mi></msub><mo stretchy="false">(</mo><mi>z</mi><mo stretchy="false">)</mo><mspace width="1em"/><mtext class="math-condition">(for integer n)</mtext>'),
        'Frobenius power series expansion of the Bessel function of the first kind.'
    ]
};

function syncBindings(bindings) {
    for (const [display, key, digits, companion] of bindings) {
        const val = state[key];
        if (val === undefined || val === null) continue;
        if (digits !== undefined && digits !== null) setFixed(display, val, digits);
        else setText(display, val);
        if (companion) setValue(companion, val);
    }
}

const escapeHtml = s => String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const powerExponent = () => Number(((typeof state.fractionalPowerN === 'number' ? state.fractionalPowerN : 0.5) || 0.5).toFixed(2));
const chainingTitleHtml = (n, mode) => mode === 'zero_seed' ? `z<sub>${n + 1}</sub> = f(z<sub>${n}</sub>, c)` : `w = f<sup>(${n + 1})</sup>(z)`;

function collectActiveFunctionKeys() {
    const keys = new Set([state.currentFunction]);
    if (state.algebraicChainingEnabled) {
        for (const term of state.algebraicChainingTerms) {
            for (const f of term.factors) {
                if (f?.func) keys.add(f.func);
                if (f?.chainedFunc) keys.add(f.chainedFunc);
            }
        }
        const zExpr = String(state.algebraicChainingZExpr || '').trim();
        if (zExpr && zExpr !== 'z') {
            try {
                for (const fn of collectExpressionDependencies(parseExpression(zExpr)).functions) {
                    keys.add(fn === 'log' ? 'ln' : fn);
                }
            } catch { /* ignore transient invalid expressions */ }
        }
    }
    return keys;
}

function setFormulaPreview(key, source, options = {}) {
    try {
        const trimmed = String(source).trim();
        validateExpression(trimmed, options);
        setHtml(key, createExpressionMathML(trimmed, options).outerHTML);
        patchClass(key, 'dynamic-math-error', false);
    } catch (error) {
        setText(key, error?.message || String(error));
        patchClass(key, 'dynamic-math-error', true);
    }
}

function syncFunctionEquationCard() {
    const builder = !state.algebraicChainingEnabled && !state.laplaceModeEnabled && EQUATION_CARDS[state.currentFunction];
    if (!builder) {
        setHidden('functionEquationContainer', true);
        setText('functionEquationContainer', '');
        return;
    }
    const [title, badge, mathHtml, subtext] = builder();
    setHidden('functionEquationContainer', false);
    setHtml('functionEquationContainer',
        `<div class="function-equation-card"><div class="function-equation-header"><span class="function-equation-title">${title}</span><span class="function-equation-badge">${badge}</span></div><div class="function-equation-content">${mathHtml}</div><div class="function-equation-subtext">${subtext}</div></div>`
    );
}

function syncComplexParameterControls() {
    if (state.laplaceModeEnabled) return;
    setHidden('chainingParams', false);
    setHidden('chainingControlsContainer', !state.chainingEnabled);
    setChecked('enableChainingCb', state.chainingEnabled);
    setChecked('enableAlgebraicChainingCb', state.algebraicChainingEnabled);
    setHidden('algebraicChainingControlsContainer', false);
    setHidden('chainSeedControl', !state.chainingEnabled || state.chainingMode !== 'zero_seed');

    const shape = state.currentInputShape;
    const active = collectActiveFunctionKeys();
    const isCircle = shape === 'circle', isMedia = shape === 'media', isArbitrary = shape === 'arbitrary';
    const showCommon = shape === 'line' || isCircle;
    const hasExp = active.has('exp') || state.algebraicChainingTerms.some(t => t.factors.some(f => f?.exp));
    const hasLog = active.has('ln') || state.algebraicChainingTerms.some(t => t.factors.some(f => f?.log));

    [
        ['zPlaneShapeControlsOverlay', !showCommon], ['commonParamsSliders', !showCommon],
        ['shapeParamsSliders', !isCircle], ['mobiusParamsSliders', !active.has('mobius')],
        ['polynomialParamsSliders', !active.has('polynomial')], ['fractionalPowerParamsSliders', !active.has('power')],
        ['expBaseSpecificControls', !hasExp], ['logBaseSpecificControls', !hasLog],
        ['besselOrderSpecificControls', !active.has('bessel')], ['mediaUploadControls', !isMedia],
        ['arbitraryShapeControls', !isArbitrary]
    ].forEach(([k, h]) => setHidden(k, h));
    if (isCircle) setHidden('circleRSliderGroup', false);

    const hasBranches = baseExpressionHasBranches(state) || state.currentFunction === 'power';
    const fixedCut = ['asin', 'atan', 'loggamma'].includes(state.currentFunction);
    setHidden('branchToolsControls', !hasBranches);
    setHidden('branchCutAngleGroup', !hasBranches || fixedCut);
    setValue('branchCutAngleSlider', state.branchCutAngle);
    setText('branchCutAngleValueDisplay', Math.abs(state.branchCutAngle - Math.PI) < 1e-6 ? 'π' : `${(state.branchCutAngle / Math.PI).toFixed(2)}π`);
    setHidden('drawContinuationPathBtn', !hasBranches);
    setActive('drawContinuationPathBtn', state.branchDrawMode === 'path');
    setText('drawContinuationPathBtn', state.branchDrawMode === 'path' ? 'Drawing Path…' : 'Continue Along Path');
    setHidden('resetContinuationBtn', !(Array.isArray(state.continuationPath) && state.continuationPath.length > 1));

    void state.mediaVersion;
    setHidden('mediaVideoControls', !isMedia || !runtime.media.video);

    setValue('arbitraryShapeExpressionInput', state.arbitraryShapeExpression);
    setFormulaPreview('arbitraryShapeExpressionMath', state.arbitraryShapeExpression, { allowedVariables: ['t'] });
    setActive('arbitraryShapeParametricModeBtn', state.arbitraryShapeMode === 'parametric');
    setActive('arbitraryShapeDrawModeBtn', state.arbitraryShapeMode === 'draw');
    setValue('arbitraryShapeTMinInput', state.arbitraryShapeTMin);
    setValue('arbitraryShapeTMaxInput', state.arbitraryShapeTMax);
    setChecked('arbitraryShapeClosedCb', state.arbitraryShapeClosed);
    setHidden('parametricArbitraryShapeControls', !isArbitrary || state.arbitraryShapeMode !== 'parametric');
    setHidden('drawnArbitraryShapeControls', !isArbitrary || state.arbitraryShapeMode !== 'draw');
    const drawnCount = state.arbitraryShapePoints.reduce((n, p) => n + (Number.isFinite(p?.re) && Number.isFinite(p?.im) ? 1 : 0), 0);
    setText('arbitraryShapeDrawStatus', drawnCount > 1
        ? `${drawnCount} sampled points. Drag again to append another stroke.`
        : 'Drag anywhere on the z-plane. New strokes are appended.');

    const foldActive = Boolean(state.foldSurface3dEnabled && (isFoldableInputShape(shape) || isMedia));
    setHidden('wPlaneFoldsOverlay', !foldActive);
    setHidden('wPlaneThreeContainer', !foldActive);
    setValue('algebraicChainingZInput', state.algebraicChainingZExpr);
    setFormulaPreview('algebraicChainingZMath', state.algebraicChainingZExpr, { allowedVariables: ['z', 'c'] });

    if (showCommon || isMedia) {
        const [a0Label, b0Label] = CENTER_LABELS[shape] ?? CENTER_LABELS.default;
        setHtml('a0LabelDesc', a0Label);
        setHtml('b0LabelDesc', b0Label);
    }

    for (const key of sliderParamKeys) {
        const value = state[key];
        if (typeof value !== 'number' || Number.isNaN(value)) continue;
        setValue(`${key}Slider`, value);
        setText(`${key}ValueDisplay`, value.toFixed(2));
    }
    if (active.has('mobius')) {
        for (const p of ['A', 'B', 'C', 'D']) {
            const v = state[`mobius${p}`];
            if (!v) continue;
            setValue(`mobius${p}ReSlider`, v.re);
            setValue(`mobius${p}ImSlider`, v.im);
            setFixed(`mobius${p}ReValueDisplay`, v.re, 1);
            setFixed(`mobius${p}ImValueDisplay`, v.im, 1);
        }
    }
    if (active.has('polynomial')) {
        setValue('polynomialNSlider', state.polynomialN);
        setText('polynomialNValueDisplay', state.polynomialN);
    }
    if (active.has('power')) setFixed('fractionalPowerNValueDisplay', state.fractionalPowerN ?? 0.5, 2);
}

function syncContourControls(prefix) {
    setChecked(`${prefix}ContoursCb`, state.contoursEnabled);
    setValue(`${prefix}ContourIntervalSlider`, sliderFromContourInterval(state.contourInterval));
    setText(`${prefix}ContourIntervalValueDisplay`, formatContourInterval(state.contourInterval));
    setValue(`${prefix}ContourThicknessSlider`, state.contourThickness);
    setText(`${prefix}ContourThicknessValueDisplay`, formatContourThickness(state.contourThickness));
    setHidden(`${prefix}ContoursDetails`, !state.contoursEnabled);
}

function syncRiemannAndTransformDisplays() {
    const transformHub = state.laplaceModeEnabled || state.graphFourierEnabled;
    const graphSource = state.graphFourierEnabled && !state.laplaceModeEnabled;
    [
        ['coreApplicationControls', state.laplaceModeEnabled || state.realPlotsEnabled],
        ['laplaceSpecificControls', !transformHub],
        ['realPlotsControlsContainer', !state.realPlotsEnabled],
        ['algebraicChainingParams', state.laplaceModeEnabled],
        ['laplace3DControlsSection', graphSource || state.laplaceHide3DSurface],
        ['laplaceAnimationSection', graphSource],
        ['laplace3DColumn', !state.laplaceModeEnabled || state.laplaceHide3DSurface],
        ['laplaceSpectrumColumn', !state.laplaceModeEnabled || !state.laplaceShowSpectrum],
        ['laplaceComColumn', !state.laplaceModeEnabled || !state.laplaceShowComGraph],
        ['fourier3DColumn', !state.laplaceModeEnabled || !state.laplaceShowFourier3D]
    ].forEach(([k, h]) => setHidden(k, h));

    patchProps('laplaceCurrentGraphOption', { hidden: !graphSource });
    patchProps('laplaceFunctionSelector', {
        disabled: graphSource,
        value: graphSource ? 'current_graph' : state.laplaceFunction,
        'data-tooltip': graphSource ? 'The current graph supplies the signal for the σ = 0 Laplace slice' : 'Select the time-domain signal type'
    });
    setText('laplaceSignalSectionTitle', graphSource ? 'Graph signal' : 'Signal');
    setText('laplaceFunctionLabel', graphSource ? 'Source' : 'Waveform');
    setText('laplaceFrequencyLabel', 'Frequency');
    [
        ['laplaceHideIntegralEvaluationCb', 'laplaceHideIntegralEvaluation'], ['laplaceHide3DSurfaceCb', 'laplaceHide3DSurface'],
        ['laplaceShowSpectrumCb', 'laplaceShowSpectrum'], ['laplaceShowComCb', 'laplaceShowComGraph'],
        ['laplaceShowFourier3DCb', 'laplaceShowFourier3D'], ['laplaceSyncWindingVectorCb', 'laplaceSyncWindingVector'],
        ['laplaceShowBarriersCb', 'laplaceShowBarriers']
    ].forEach(([k, sk]) => setChecked(k, state[sk]));
    setValue('laplaceComComponentSelector', state.laplaceComComponent);
    syncContourControls('laplace');
    syncBindings(SURFACE_VALUE_BINDINGS);
    setText('laplaceAnimationTimeValueDisplay', Math.round(state.laplaceAnimationTime * 100));
    setValue('laplaceAnimationTimeSlider', state.laplaceAnimationTime);
}

function formatProbeNumber(v) {
    if (v === 0) return '0';
    if (typeof v !== 'number' || Number.isNaN(v)) return 'NaN';
    if (!Number.isFinite(v)) return String(v);
    const a = Math.abs(v);
    return a >= 0.001 && a < 1e6 ? v.toFixed(3) : v.toExponential(3);
}

const formatProbeComplex = (re, im) => `${formatProbeNumber(re)} ${im >= 0 ? '+' : '-'} ${formatProbeNumber(Math.abs(im))}i`;

const probeInfoCache = { key: null, value: null, derivative: null };

function updateProbeInfo() {
    const canRender = state.probeActive
        && !state.chainingEnabled
        && !(state.manifold3dViewEnabled && state.manifoldTransformationEnabled)
        && !state.navigationModeEnabled && !state.laplaceModeEnabled
        && !runtime.interaction.panZ?.isPanning && !runtime.interaction.panW?.isPanning
        && isFiniteComplex(state.probeZ);
    if (!canRender) {
        setHidden('zPlaneProbeInfo', true);
        setHidden('wPlaneProbeInfo', true);
        return;
    }
    const activeMap = resolveActiveMap();
    const probeKey = `${activeMap.signature}|${state.probeZ.re}|${state.probeZ.im}`;
    if (probeInfoCache.key !== probeKey) {
        const mapOptions = nativeOptionsForActiveMap(activeMap);
        const valRes = evaluateNativePoints(mapOptions, [state.probeZ]);
        const value = valRes.valid[0] ? valRes.values[0] : { re: NaN, im: NaN };
        let derivative = { re: NaN, im: NaN };
        if (isFiniteComplex(value)) {
            const derivOptions = { ...mapOptions, derivativeOrder: (mapOptions.derivativeOrder || 0) + 1 };
            const dRes = evaluateNativePoints(derivOptions, [state.probeZ]);
            derivative = dRes.valid[0] ? dRes.values[0] : { re: NaN, im: NaN };
        }
        probeInfoCache.key = probeKey;
        probeInfoCache.value = value;
        probeInfoCache.derivative = derivative;
    }
    setHtml('zPlaneProbeInfo', `z = ${formatProbeComplex(state.probeZ.re, state.probeZ.im)}`);
    setHidden('zPlaneProbeInfo', false);
    const { value: pW, derivative: deriv } = probeInfoCache;
    let wHtml;
    if (!isFiniteComplex(pW)) {
        wHtml = [
            '<strong class="probe-output-error">Output unavailable at this point</strong>',
            'The map reaches a pole or diverges to ∞, so no finite <em>w</em> can be plotted.',
            'Choose another input point or reduce the output-chain depth.',
            'Conformality: unavailable for a non-finite output.'
        ].join('<br>');
    } else {
        const dLabel = activeMap.presentation === 'derivative' ? "f''(z)" : "f'(z)";
        let dHtml;
        if (!isFiniteComplex(deriv)) {
            dHtml = `${dLabel} calculation failed.<br>Conformality: Unknown<br>`;
        } else {
            const magSq = deriv.re * deriv.re + deriv.im * deriv.im;
            const conformal = magSq > CRITICAL_POINT_EPSILON * CRITICAL_POINT_EPSILON;
            const argR = Math.atan2(deriv.im, deriv.re);
            dHtml = [
                `${dLabel} ≈ ${formatProbeComplex(deriv.re, deriv.im)}`,
                conformal ? 'Conformal at z' : `Not conformal (${dLabel} ≈ 0)`,
                `|${dLabel}| ≈ ${formatProbeNumber(Math.sqrt(magSq))} (mag.)`,
                `arg(${dLabel}) ≈ ${argR.toFixed(3)}rad (${(argR * 180 / Math.PI).toFixed(2)}°) (rot.)`
            ].join('<br>');
        }
        wHtml = `w = ${formatProbeComplex(pW.re, pW.im)}<br>${dHtml}`;
    }
    setHtml('wPlaneProbeInfo', wHtml);
    setHidden('wPlaneProbeInfo', false);
}

const fmtNum = v => Number(requireFiniteNumber(v, 'Formula number').toFixed(2));

function formatComplexCoeff(c) {
    const coeff = requireFiniteComplex(c, 'Formula coefficient');
    if (Math.abs(coeff.im) < EPS) {
        if (Math.abs(coeff.re - 1) < EPS) return '';
        if (Math.abs(coeff.re + 1) < EPS) return '-';
        return `${fmtNum(coeff.re)}`;
    }
    const reStr = Math.abs(coeff.re) < EPS ? '' : `${fmtNum(coeff.re)}`;
    const imVal = Math.abs(coeff.im);
    const imStr = Math.abs(imVal - 1) < EPS ? 'i' : `${fmtNum(imVal)}i`;
    if (!reStr) return coeff.im >= 0 ? imStr : `-${imStr}`;
    return `(${reStr}${coeff.im >= 0 ? '+' : '-'}${imStr})`;
}

function formatFuncForFormula(funcKey, factor = null) {
    if (!funcKey || funcKey === 'none') return '';
    const zExpr = state.algebraicChainingZExpr && state.algebraicChainingZExpr !== 'z'
        ? escapeHtml(state.algebraicChainingZExpr) : 'z';
    const argHtml = key => key === 'c' ? 'c'
        : key === 'identity' ? zExpr
        : key === 'power' ? `(${zExpr})<sup>${powerExponent()}</sup>`
        : FUNCTION_LABELS[key]?.[1]?.replaceAll('z', zExpr) || `${key}(${zExpr})`;
    const base = funcKey === 'c' ? 'c'
        : funcKey === 'identity' ? zExpr
        : funcKey === 'power' ? `(·)<sup>${powerExponent()}</sup>`
        : funcKey === 'polynomial' ? `P (deg ${state.polynomialN})`
        : FUNCTION_LABELS[funcKey]?.[0] || funcKey;
    const inner = factor?.chainedFunc && factor.chainedFunc !== 'none' ? argHtml(factor.chainedFunc) : zExpr;
    let out = funcKey === 'c' ? 'c'
        : funcKey === 'identity' ? inner
        : funcKey === 'power' ? base.replace('(·)', inner) : `${base}(${inner})`;
    if (!factor) return out;
    if (typeof factor.power === 'number' && factor.power !== 1) out = `(${out})<sup>${fmtNum(factor.power)}</sup>`;
    if (factor.reciprocal) out = `1/(${out})`;
    if (factor.log) out = `ln(${out})`;
    if (factor.exp) out = `e<sup>${out}</sup>`;
    return out;
}

function formatSeed(seed) {
    const re = formatTaylorNumericValue(seed?.re);
    const imVal = Number(seed?.im);
    const im = formatTaylorNumericValue(Math.abs(imVal));
    if (!imVal) return re;
    if (!Number(seed?.re)) return `${imVal < 0 ? '-' : ''}${im === '1' ? 'i' : `${im}i`}`;
    return `${re}${imVal < 0 ? ' - ' : ' + '}${im}i`;
}

function currentFunctionFormulaHtml() {
    const dynamic = getDynamicFunctionFormulaHtml();
    if (dynamic) return dynamic;
    if (state.currentFunction === 'algebraic_chaining') {
        const terms = state.algebraicChainingTerms;
        if (!terms.length) return '0';
        return terms.map(term => {
            const factors = term.factors.filter(f => f?.func && f.func !== 'none').map(f => formatFuncForFormula(f.func, f)).join('·');
            const coeff = formatComplexCoeff(term?.coeff);
            if (coeff === '') return factors || '1';
            if (coeff === '-') return `-${factors || '1'}`;
            return factors ? `${coeff}·${factors}` : coeff;
        }).join(' + ').replace(/\+ -/g, '- ');
    }
    if (state.currentFunction === 'polynomial') return `P(z) (deg ${state.polynomialN})`;
    if (state.currentFunction === 'power') return 'z<sup>n</sup>';
    return FUNCTION_LABELS[state.currentFunction]?.[2] || `${state.currentFunction}(z)`;
}

function outputFormulaModel() {
    let fND = currentFunctionFormulaHtml();
    const totalCount = state.chainCount;
    const effectiveCount = getEffectiveChainCount(state);
    const hasChain = state.chainingEnabled && totalCount > 1;
    const progressive = hasChain && state.progressiveIterationEnabled;
    if (hasChain) {
        const n = effectiveCount, depth = Math.min(n, 3);
        const wrap = inner => `${'f('.repeat(depth)}... f(${inner})${')'.repeat(depth)}`;
        if (state.chainingMode === 'zero_seed') {
            fND = `${wrap(formatSeed(state.chainSeed))} <span class="formula-note">[${n} times, where f(z, c) = ${fND}]</span>`;
        } else if (n > 3 || state.currentFunction === 'algebraic_chaining') {
            fND = `${wrap('z')} <span class="formula-note">[${n} times, where f(z) = ${fND}]</span>`;
        } else {
            const sym = state.currentFunction === 'polynomial' ? `P<sub>deg ${state.polynomialN}</sub>(·)`
                : state.currentFunction === 'power' ? `(·)<sup>${powerExponent()}</sup>`
                : FUNCTION_LABELS[state.currentFunction]?.[3] || `${state.currentFunction}(·)`;
            for (let i = 1; i < n; i++) fND = sym.includes('(·)') ? sym.replace('(·)', fND) : `${sym}(${fND})`;
        }
    }
    const wOut = hasChain ? chainingTitleHtml(effectiveCount - 1, state.chainingMode) : `w = ${fND}`;
    const dPref = state.mapPresentation === 'derivative' ? "f'(z) · " : '';
    const nBadge = hasChain ? (progressive ? `n=${effectiveCount}/${totalCount} · ` : `n=${totalCount} · `) : '';
    return { fND, hasChain, nBadge, wOut, dPref, wDesc: `${nBadge}${dPref}<code id="w-plane-title-func" class="plane-title-meta">${wOut}</code>` };
}

function defaultZPlaneTitle(model) {
    const fND = model.fND;
    const nBadge = model.nBadge || '';
    const dPref = state.mapPresentation === 'derivative' ? "f'(z) · " : '';
    if (state.domainColoringEnabled) return `z-plane <span class="plane-title-meta">Domain · ${nBadge}${dPref}<code id="z-plane-title-func">w = ${fND}</code></span>`;
    if (state.vectorFieldEnabled || state.streamlineFlowEnabled) {
        return `z-plane <span class="plane-title-meta">${state.streamlineFlowEnabled ? 'Streamlines' : 'Vector field'} · ${nBadge}${dPref}<code id="z-plane-title-func">w = ${fND}</code></span>`;
    }
    if (state.radialDiscreteStepsEnabled) return `z-plane <span class="plane-title-meta">Radial steps · ${nBadge}${dPref}<code id="z-plane-title-func">w = ${fND}</code></span>`;
    if (state.navigationModeEnabled) return 'z-plane <span class="plane-title-meta">Navigation</span>';
    const shapeTitle = INPUT_SHAPE_TITLES[state.currentInputShape] ?? '';
    return shapeTitle ? `z-plane <span class="plane-title-meta">${shapeTitle}</span>` : 'z-plane';
}

function syncPrimaryPlaneTitles() {
    const model = outputFormulaModel();
    if (state.realPlotsEnabled) {
        setValue('realPlotsColorMode', state.realPlotsColorMode);
        setValue('realPlotsOutputComponent', state.realPlotsOutputComponent);
        for (const name of ['Brightness', 'Contrast', 'Saturation', 'HeightScale']) {
            setValue(`realPlots${name}Slider`, state[`realPlots${name}`]);
            setFixed(`realPlots${name}ValueDisplay`, state[`realPlots${name}`], 2);
        }
        syncContourControls('realPlots');
        setText('enableChainingText', 'Output chaining (z)');
        setText('enableAlgebraicChainingText', 'Algebraic chaining (z)');
        const out = model.hasChain ? 'w' : 'f(z)', comp = state.realPlotsOutputComponent;
        const display = comp === 'magnitude' ? `|${out}|` : `${comp === 'imag' ? 'Im' : 'Re'}(${out})`;
        const zin = state.realPlotsImagExpr === '0' ? state.realPlotsInputExpr : `${state.realPlotsInputExpr} + i·${state.realPlotsImagExpr}`;
        setHtml('realPlotsTitleLabel', `Real 3D <span class="plane-title-meta">${display}, ${out} = ${model.fND}, z = ${zin}</span>`);
        return;
    }

    setText('enableChainingText', 'Output chaining (iteration)');
    setText('enableAlgebraicChainingText', 'Algebraic chaining');
    const zTitle = defaultZPlaneTitle(model);
    if (state.riemannSurfaceEnabled) {
        setHtml('zPlaneTitle', zTitle);
        setHtml('wPlaneTitle', `Riemann surface ${model.wDesc}`);
        setHidden('cauchyIntegralResultsInfo', true);
        return;
    }
    if (state.manifold3dViewEnabled) {
        const manifold = getManifold(state.selectedManifold);
        if (state.manifoldTransformationEnabled) {
            setHtml('zPlaneTitle', `z-manifold <span class="plane-title-meta">Morph to ${manifold.name}</span>`);
            setHtml('wPlaneTitle', `w-manifold <span class="plane-title-meta">Morph to ${manifold.name}</span>`);
        } else {
            setHtml('zPlaneTitle', zTitle);
            setHtml('wPlaneTitle', `w-manifold <span class="plane-title-meta">${manifold.name}</span>`);
        }
        setHidden('cauchyIntegralResultsInfo', true);
        return;
    }
    setHtml('zPlaneTitle', zTitle);
    setHtml('wPlaneTitle', state.navigationModeEnabled
        ? `w-plane <span class="plane-title-meta">Navigation · ${model.dPref}<code id="w-plane-title-func">${model.wOut}</code></span>`
        : `w-plane ${model.wDesc}`);
}

function updateDomainColoringKey() {
    const palette = domainPalettes.find(p => p.id === (state.domainPalette || 'arctic-fox')) || domainPalettes[0];
    const orbit = normalizeOrbitColoringMode(state.orbitColoringMode);
    const lines = [`<strong>Domain coloring key · ${palette.name}</strong>`];
    if (palette?.desc) lines.push(`<span class="domain-key-desc">${palette.desc}</span>`);
    if (palette?.key) {
        lines.push('<span class="domain-key-line">Argument (phase angle)</span>');
        for (const item of palette.key) {
            lines.push(`<span class="domain-key-entry"><span class="domain-key-swatch" style="background:${item.color}"></span><strong style="color:${item.color}">${item.label}</strong>${item.hex ? ` <code>${item.hex}</code>` : ''} · ${item.angle}</span>`);
        }
    }
    if (state.chainingEnabled) lines.push(`<span class="domain-key-note">Orbit observable: ${ORBIT_COLORING_MODE_LABELS[orbit] || orbit}</span>`);
    lines.push('<span class="domain-key-note">Modulus contour shading encodes |f(z)|</span>');
    setHtml('domainColoringKey', lines.join('<br>'));
}

function syncApplicationShell() {
    [
        ['complex_functions', 'toggleComplexFunctionsBtn'],
        ['fractals', 'toggleFractalsBtn'], ['real_plots', 'selectRealPlotsBtn'], ['laplace', 'selectLaplaceBtn']
    ].forEach(([cat, key]) => setActive(key, state.controlCategory === cat));
    setHidden('complexFunctionsGridContainer', state.controlCategory !== 'complex_functions');
    setHidden('fractalsGridContainer', state.controlCategory !== 'fractals');
    const activeBaseFn = state.algebraicChainingEnabled ? state.selectedBaseFunction : state.currentFunction;
    STANDARD_FUNCTIONS.forEach(k => setActive(`select${k[0].toUpperCase()}${k.slice(1)}Btn`, state.controlCategory === 'complex_functions' && activeBaseFn === k));
    ['mandelbrot', 'newton_fractal', 'tan_sec'].forEach(k => setActive(controlKeyFromId(`select_${k}_btn`), state.controlCategory === 'fractals' && state.currentFunctionPreset === k));
    patchClass('controlsOptionsSection', 'is-collapsed', state.topControlsCollapsed);

    [
        ['zPlaneColumn', state.isZFullScreen], ['wPlaneColumn', state.isWFullScreen],
        ['laplace3DColumn', state.isLaplace3DFullScreen], ['laplaceComColumn', state.isLaplaceComFullScreen],
        ['laplaceSpectrumColumn', state.isLaplaceSpectrumFullScreen], ['fourier3DColumn', state.isFourier3DFullScreen],
        ['graphColumn', state.isGraphFullScreen], ['realPlotsColumn', state.isRealPlotsFullScreen],
        ['contour2DColumn', state.isContour2DFullScreen]
    ].forEach(([key, on]) => patchClass(key, 'workspace-panel-fullscreen', on));

    for (const [key, full, name] of [['toggleFullscreenZBtn', state.isZFullScreen, 'z-plane'], ['toggleFullscreenWBtn', state.isWFullScreen, 'w-plane']]) {
        const tip = full ? 'Exit fullscreen' : `Toggle fullscreen view for ${name}`;
        patchProps(key, { title: tip, 'data-tooltip': tip, 'aria-label': full ? `Exit ${name} fullscreen` : tip });
    }
    setHidden('topControlsCollapsedBar', true);
    const topLabel = state.topControlsCollapsed ? 'Show inspector panel' : 'Hide inspector panel';
    patchProps('toggleTopControlsBtn', { title: topLabel, 'aria-label': topLabel, 'data-tooltip': topLabel });
    setHidden('domainPaletteCirclePanel', !state.domainPaletteGuideVisible);
    setHidden('realPlotsPaletteCirclePanel', !state.surfacePaletteGuideVisible);

    const customGrid = !state.laplaceModeEnabled && CUSTOM_GRID_INPUT_SHAPE_SET.has(state.currentInputShape);
    const showShape = state.currentInputShape === 'line' || state.currentInputShape === 'circle';
    const showRadial = state.radialDiscreteStepsEnabled;
    const showVector = Boolean(state.vectorFieldEnabled || state.streamlineFlowEnabled || state.particleAnimationEnabled);
    const positions = showVector
        ? [
            ['vectorFlowCanvasOverlay', 'bottom-right'],
            ...(showRadial ? [['radialDiscreteStepsOptionsDiv', 'top-left']] : []),
            ...(showShape ? [['zPlaneShapeControlsOverlay', showRadial ? 'top-right' : 'top-left']] : []),
            ...(customGrid ? [['gridShapeControlsOverlay', showRadial ? 'top-right' : 'top-left']] : [])
        ]
        : [
            ...(showShape ? [['zPlaneShapeControlsOverlay', 'bottom-right']] : []),
            ...(customGrid ? [['gridShapeControlsOverlay', 'bottom-right']] : []),
            ...(showRadial ? [['radialDiscreteStepsOptionsDiv', showShape || customGrid ? 'top-left' : 'bottom-left']] : [])
        ];
    positions.forEach(([key, pos]) => patchProps(key, { 'data-position': pos }));
    setHidden('gridShapeControlsOverlay', !customGrid);
    patchProps('gridShapeControlsOverlay', {
        'aria-hidden': String(!customGrid),
        'data-position': positions.find(([k]) => k === 'gridShapeControlsOverlay')?.[1] || 'bottom-right'
    });
}

function updateTitlesAndGlobalUI() {
    syncApplicationShell();
    syncComplexParameterControls();
    syncFunctionEquationCard();
    if (!state.laplaceModeEnabled) syncBindings(NORMAL_VALUE_BINDINGS);

    setHidden('taylorSeriesOptionsDetailDiv', !state.taylorSeriesEnabled && state.contextMenuPanel !== 'taylor');
    patchClass('pickTaylorCenterCanvasBtn', 'is-picking', state.taylorSeriesCanvasClickCenterEnabled);
    setText('pickTaylorCenterBtnText', state.taylorSeriesCanvasClickCenterEnabled ? 'Click canvas to pin z₀' : 'Pick center on canvas');
    const center = state.taylorSeriesCustomCenter || state.taylorSeriesCenter || DEFAULT_TAYLOR_SERIES_CENTER;
    const preset = findTaylorCenterPreset(center.re, center.im);
    setText('taylorSeriesCenterStatus', preset
        ? `z₀ = ${preset.label}`
        : `z₀ = ${formatTaylorNumericValue(center.re)} ${center.im >= 0 ? '+' : '−'} ${formatTaylorNumericValue(Math.abs(center.im))}i`);

    setHidden('vectorFlowCanvasOverlay', !(state.vectorFieldEnabled || state.streamlineFlowEnabled || state.particleAnimationEnabled));
    setHidden('vectorFieldOptionsDiv', !state.vectorFieldEnabled);
    setHidden('streamlineOptionsDetailsDiv', !state.streamlineFlowEnabled);
    setHidden('particleAnimationDetailsDiv', !state.particleAnimationEnabled);
    syncBindings(FLOW_VALUE_BINDINGS);
    syncRiemannAndTransformDisplays();

    const isPolar = state.currentInputShape === 'grid_polar' || state.currentInputShape === 'grid_logpolar';
    setHidden('graphGridFamilySelector', !state.graphFullGridEnabled);
    setValue('graphGridFamilySelector', state.graphGridFamily);
    setHidden('graphFourierToggle', !state.graphViewEnabled || state.graphLayerLockEnabled);
    setChecked('enableGraphFourierCb', state.graphFourierEnabled);
    setHidden('graphTraceToggle', !state.graphViewEnabled || state.graphLayerLockEnabled);
    setText('graphTitleLabel', state.graphFullGridEnabled
        ? (state.graphLayerLockEnabled ? 'Locked Layer Perspective' : 'Full Grid Perspective')
        : (state.graphFourierEnabled ? 'Graph + Fourier' : 'Graph'));
    patchProps('graphGridFamilySelector', {
        children: [h('option', { value: 'primary' }, isPolar ? 'Circles' : 'Horizontal'), h('option', { value: 'secondary' }, isPolar ? 'Lines' : 'Vertical')]
    });
    setHidden('graphColumn', !state.graphViewEnabled || state.realPlotsEnabled || !isGraphViewSupported());
    setHidden('parameterControlsPanel', false);
    setText('laplacePlayPauseBtn', state.laplaceAnimationPlaying ? 'Pause' : 'Play');

    Object.entries(animations.value).forEach(([sliderId, anim]) => {
        if (sliderId.startsWith('poly_coeff_')) return;
        const btnKey = controlKeyFromId(`play_${sliderId.replace(/_slider$/, '')}_btn`);
        setText(btnKey, anim.animating ? 'Pause' : 'Play');
        patchClass(btnKey, 'active', anim.animating);
    });

    updateProbeInfo();

    const zoomOn = Boolean(state.canvasZoomControlsEnabled);
    const block2D = Boolean(state.riemannSurfaceEnabled || state.foldSurface3dEnabled || state.graphViewEnabled || state.laplaceModeEnabled);
    setHidden('zPlaneZoomControls', !(zoomOn && !block2D && !state.manifoldTransformationEnabled));
    setHidden('wPlaneZoomControls', !(zoomOn && !block2D && !state.manifold3dViewEnabled));
    setHidden('realPlotsZoomControls', !(zoomOn && state.realPlotsEnabled));

    if (state.laplaceModeEnabled) {
        setHtml('zPlaneTitle', 'Time domain <span class="plane-title-meta">f(t)</span>');
        setHtml('wPlaneTitle', 'Frequency domain <span class="plane-title-meta">Laplace winding (Fourier at σ = 0)</span>');
        const titles = { magnitude: '3D surface <span class="plane-title-meta">|F(s)| magnitude</span>', phase: '3D surface <span class="plane-title-meta">∠F(s) phase</span>', combined: '3D surface <span class="plane-title-meta">Magnitude & phase</span>' };
        setHtml('laplace3DTitleLabel', titles[state.laplaceVizMode || 'magnitude'] ?? titles.combined);
    } else {
        syncPrimaryPlaneTitles();
        setHidden('riemannSurfaceOptionsDiv', !state.riemannSurfaceEnabled && state.contextMenuPanel !== 'riemann');
        setValue('riemannSurfaceComponentSelector', state.riemannSurfaceComponent);
        setChecked('riemannSurfaceWireframeCb', state.riemannSurfaceWireframe);
        syncContourControls('riemannSurface');
        setHidden('manifoldSurfaceOptionsDiv', !state.manifold3dViewEnabled);

        setHidden('domainColoringOptionsDiv', !state.domainColoringEnabled && state.contextMenuPanel !== 'domain');
        setHidden('orbitColoringModeGroup', !(state.domainColoringEnabled && state.chainingEnabled));
        setValue('orbitColoringModeSelect', normalizeOrbitColoringMode(state.orbitColoringMode));
        setValue('domainResScaleSelect', String(state.domainResScale || 2));
        setChecked('domainShowModulusCb', state.domainShowModulus !== false);
        setChecked('domainShowPhaseCb', Boolean(state.domainShowPhase));
        setChecked('showDomainColoringKeyCb', state.domainColoringKeyVisible);
        setHidden('domainColoringKey', !state.domainColoringEnabled || !state.domainColoringKeyVisible);
        updateDomainColoringKey();

        setHidden('radialDiscreteStepsOptionsDiv', !state.radialDiscreteStepsEnabled);
        const isZeta = collectActiveFunctionKeys().has('zeta');
        setHidden('zetaContinuationToggle', !isZeta);
        setHidden('zetaContinuationToggleRealPlots', !isZeta);
        if (isZeta) {
            setChecked('enableZetaContinuationCb', state.zetaContinuationEnabled);
            setChecked('enableZetaContinuationRealPlotsCb', state.zetaContinuationEnabled);
        }

        const manifoldActive = Boolean(state.manifold3dViewEnabled);
        const transformActive = Boolean(state.manifoldTransformationEnabled && manifoldActive);
        const foldActive = state.foldSurface3dEnabled && (state.currentInputShape === 'media' || isFoldableInputShape(state.currentInputShape));
        setHidden('zPlaneThreejsContainer', !transformActive);
        setHidden('wPlaneTransformationOverlay', !transformActive);
        setHidden('zPlaneTransformationOverlay', !(transformActive && state.isZFullScreen));
        setHidden('zPlaneCanvas', transformActive);
        setHidden('wPlaneThreejsContainer', !manifoldActive);
        setHidden('wPlaneCanvas', manifoldActive || state.riemannSurfaceEnabled || foldActive);
        setHidden('manifoldOptionsDiv', !manifoldActive && state.contextMenuPanel !== 'manifold');
        setValue('manifoldShapeSelector', state.selectedManifold);
        setChecked('enableManifoldTransformationCb', state.manifoldTransformationEnabled);
    }

    const cauchy = getCauchyDisplay();
    setText('wPlaneAnalysisInfo', getWindingDisplay());
    const cauchyHidden = cauchy.hidden || state.laplaceModeEnabled || state.realPlotsEnabled || state.riemannSurfaceEnabled || state.manifold3dViewEnabled;
    setHidden('cauchyIntegralResultsInfo', cauchyHidden);
    if (!cauchyHidden) {
        if (cauchy.html !== null) setHtml('cauchyIntegralResultsInfo', cauchy.html);
        else setText('cauchyIntegralResultsInfo', cauchy.text);
    }

    const hasSurface = state.realPlotsEnabled || state.riemannSurfaceEnabled || state.laplaceModeEnabled;
    const showContour = state.show2DContourPlot && hasSurface;
    ['realPlotsShow2DContourBtn', 'riemannSurfaceShow2DContourBtn', 'laplaceShow2DContourBtn'].forEach(k => {
        patchClass(k, 'contour-btn-active', state.show2DContourPlot);
        patchProps(k, { 'aria-pressed': String(state.show2DContourPlot) });
    });
    setHidden('contour2DColumn', !showContour);
    if (state.realPlotsEnabled) {
        setHidden('zPlaneColumn', true);
        setHidden('wPlaneColumn', true);
        setHidden('realPlotsColumn', false);
    } else if (state.riemannSurfaceEnabled) {
        setHidden('realPlotsColumn', true);
        setHidden('zPlaneColumn', showContour);
        setHidden('wPlaneColumn', false);
    } else if (state.laplaceModeEnabled) {
        setHidden('realPlotsColumn', true);
    } else {
        setHidden('contour2DColumn', true);
    }
}

export function buildViewModel() {
    modelProps.clear();
    updateTitlesAndGlobalUI();
    return new Map(modelProps);
}
