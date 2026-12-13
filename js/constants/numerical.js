// js/constants/numerical.js
import { DOMAIN_DYNAMICS_MAX_CHAIN_LENGTH } from './domain-dynamics.js';

export const PI = Math.PI;
export const TWO_PI = 2 * PI;
export const HALF_PI = PI * 0.5;
export const INV_TWO_PI = 1 / TWO_PI;
export const LN2 = Math.LN2;
export const LN_PI = Math.log(PI);
export const LN_SQRT_2PI = 0.5 * Math.log(TWO_PI);

export const NUM_POINTS_CURVE = 1600;
export const MAX_POLY_DEGREE = 10;
export const ZERO_POLE_GRID_SIZE = 100;
export const CRITICAL_POINT_FIND_GRID_SIZE = 60;
export const CRITICAL_POINT_EPSILON = 1e-5;

export const LIMITS = Object.freeze({
    eps: Object.freeze({
        zero: 1e-12,
        tight: 1e-14,
        poleSq: 1e-28,
        detScale: 16 * Number.EPSILON,
        hypotLow: 1e-150,
        hypotHigh: 1e150,
        maxAbs: 1e150,
        trigClamp: 36,
        expClip: 700
    }),
    map: Object.freeze({
        maxPolyDegree: MAX_POLY_DEGREE,
        maxChain: DOMAIN_DYNAMICS_MAX_CHAIN_LENGTH,
        maxDerivOrder: 2,
        maxTaylorOrder: 128,
        maxExprStack: 256,
        exprPoolDepth: 8,
        maxFactorial: 170,
        maxSafeInt: Number.MAX_SAFE_INTEGER,
        besselSeriesIter: 160,
        hankelIter: 32,
        zetaMinM: 14,
        zetaMaxM: 512
    }),
    curve: Object.freeze({
        stackMax: 64,
        spanSplits: 512,
        maxBudget: 32768,
        totalCap: 1_000_000,
        manifoldCap: 500_000,
        manifoldBudget: 4096,
        maxDepth: 20,
        manifoldDepth: 16,
        minTolSq: 0.01,
        minSegSq: 0.25,
        shapeEps: 1e-9,
        shapeMinR: 0.1,
        shapeLogMinR: 0.05
    }),
    surface: Object.freeze({
        size: 6.0,
        half: 3.0,
        heightHalf: 1.75,
        clamp: 8.0,
        foldRadius: 5.0,
        foldTolRatio: 0.0004,
        foldMaxPts: 8192,
        imageDiscontinuity: 0.2,
        imageMinSpan: 1e-12,
        hueLutSize: 4096,
        maxPixels: 0x3fffffff
    }),
    precision: Object.freeze({
        guardBits: 32,
        minBits: 128,
        maxBits: 4096,
        curveMaxDepth: 14,
        curveOutCap: 16384
    }),
    scheduler: Object.freeze({
        preemptGraceMs: 280,
        maxChannelCache: 48,
        indicatorDelayMs: 110
    }),
    solver: Object.freeze({
        preimageDensityMin: 8,
        preimageDensityMax: 64,
        streamlineMaxSteps: 10000,
        vectorDensityMax: 256
    })
});

export const MAX_POINTS_ADAPTIVE_DEFAULT = 10000;
export const DEFAULT_POINTS_PER_LINE = 2500;

export const ZETA_POLE = { re: 1, im: 0 };
export const ZETA_REFLECTION_POINT_RE = 1.0;
export const ZOOM_IN_FACTOR = 1.15;
export const ZOOM_OUT_FACTOR = 1 / ZOOM_IN_FACTOR;
export const MIN_STATE_ZOOM_LEVEL = 1e-30;
export const MAX_STATE_ZOOM_LEVEL = 1e300;
export const NUM_INTEGRAL_STEPS = 250;
export const RESIDUE_CALC_EPSILON_RADIUS = 0.02;
export const RESIDUE_BOUNDARY_CHECK_FACTOR = 1.5;
export const PROBE_CROSSHAIR_SIZE_FACTOR = 3.5;
export const DEFAULT_TAYLOR_SERIES_CENTER = Object.freeze({ re: 0, im: 0 });
const TAYLOR_CENTER_PRESET_GROUPS = Object.freeze([
    Object.freeze({
        label: 'Real Axis',
        presets: Object.freeze([
            Object.freeze({ label: '0', re: 0, im: 0 }),
            Object.freeze({ label: '+1', re: 1, im: 0 }),
            Object.freeze({ label: '-1', re: -1, im: 0 }),
            Object.freeze({ label: 'π/2', re: PI / 2, im: 0 }),
            Object.freeze({ label: '-π/2', re: -PI / 2, im: 0 }),
            Object.freeze({ label: 'π', re: PI, im: 0 }),
            Object.freeze({ label: '-π', re: -PI, im: 0 }),
            Object.freeze({ label: '2π', re: TWO_PI, im: 0 }),
            Object.freeze({ label: '-2π', re: -TWO_PI, im: 0 }),
            Object.freeze({ label: '4π', re: 2 * TWO_PI, im: 0 })
        ])
    }),
    Object.freeze({
        label: 'Imaginary Axis',
        presets: Object.freeze([
            Object.freeze({ label: 'i', re: 0, im: 1 }),
            Object.freeze({ label: '-i', re: 0, im: -1 }),
            Object.freeze({ label: 'πi', re: 0, im: PI }),
            Object.freeze({ label: '-πi', re: 0, im: -PI }),
            Object.freeze({ label: '2πi', re: 0, im: TWO_PI }),
            Object.freeze({ label: '-2πi', re: 0, im: -TWO_PI })
        ])
    })
]);
export const TAYLOR_CENTER_PRESETS = Object.freeze(TAYLOR_CENTER_PRESET_GROUPS.flatMap(group => group.presets));
