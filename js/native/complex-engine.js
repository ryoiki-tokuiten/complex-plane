// Pure-JavaScript Complex Analysis Compute Engine.
// All 42 compute primitives execute directly in JS / BigInt without C or WebAssembly.

export {
    EXPRESSION_ERROR_MESSAGES,
    compileNativeExpressionProgram,
    compileNativeDynamicAggregate,
    validateNativeAlgebraicExpression,
    nativeMapOptions,
    generateNativeDiscreteValues,
    evaluateNativePoints,
    evaluateNativeAlgebraic,
    evaluateNativeSheets,
    evaluateNativeDynamic,
    computeNativeTaylorCoefficients
} from '../math/map-evaluator.js';

export {
    generateNativeInputShape,
    generateNativeViewportGridPixels,
    generateNativeRadialSteps,
    buildNativePlanarLines,
    buildNativePlanarPolyline,
    buildNativeManifoldCurves,
    traceNativeStreamlines,
    buildNativeVectorField,
    buildNativeTissot
} from '../math/geometry-engine.js';

export {
    findNativePreimages,
    findNativePolynomialRoots,
    analyzeNativeContour,
    estimateNativeResidue,
    generateNativeContourPoints,
    classifyNativeContourSingularities,
    generateNativeTransformSignal,
    computeNativeSpectrum,
    buildNativeLaplaceWinding,
    buildNativeLaplaceAnalysis,
    buildNativeLaplaceSurface
} from '../math/analysis-engine.js';

export {
    projectNativePrecisePixels,
    projectNativePrecisePixelsToCanvas,
    projectNativeValuesToPrecise,
    buildNativePreciseCurve
} from '../math/precision-bigint.js';

export {
    renderNativeMapContour,
    buildNativeImageMesh,
    buildNativeGridFold,
    buildNativeFoldPreimageMarkers,
    buildNativeRealSurface,
    renderNativeRealContour
} from '../math/surfaces-engine.js';
