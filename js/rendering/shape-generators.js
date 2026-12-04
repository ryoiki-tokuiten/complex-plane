import { state } from '../store/state.js';
import { NUM_POINTS_CURVE } from '../constants/numerical.js';
import { COLOR_Z_GRID_ZETA_UNDEFINED_SUM_REGION, COLOR_INPUT_SHAPE_Z, COLOR_INPUT_LINE_IM_Z } from '../constants/colors.js';
import { LINE_WIDTH_THIN, LINE_WIDTH_NORMAL, LINE_WIDTH_THICK } from '../constants/rendering.js';
import { generateNativeInputShape, generateNativeRadialSteps, generateNativeViewportGridPixels, nativeMapOptions } from '../native/complex-engine.js';
import { requireVisibleViewport } from '../utils/numeric-contracts.js';
import { CUSTOM_GRID_INPUT_SHAPE_SET } from '../constants/grid-shapes.js';

const RADIAL_DISCRETE_STEP_COLOR = 'rgba(255, 255, 0, 0.7)';
const GENERAL_DOMAIN = Object.freeze({ min: -5, max: 5 });
const TRIG_DOMAIN = Object.freeze({ min: 0, max: Math.PI / 2 });
const RADIAL_STEP_DOMAINS = Object.freeze({
    identity: GENERAL_DOMAIN, sin: TRIG_DOMAIN, cos: TRIG_DOMAIN, tan: TRIG_DOMAIN, sec: TRIG_DOMAIN,
    exp: GENERAL_DOMAIN, ln: Object.freeze({ min: 0.01, max: 10 }),
    sinh: GENERAL_DOMAIN, tanh: GENERAL_DOMAIN, asin: GENERAL_DOMAIN, atan: GENERAL_DOMAIN,
    gamma: GENERAL_DOMAIN, loggamma: GENERAL_DOMAIN, bessel: GENERAL_DOMAIN, power: GENERAL_DOMAIN,
    polynomial: Object.freeze({ min: 0, max: 5 }), mobius: GENERAL_DOMAIN,
    zeta: Object.freeze({ min: -10, max: 10 }), algebraic_chaining: GENERAL_DOMAIN
});

const GRID_INPUT_SHAPES = new Set(['grid_cartesian', 'grid_polar', 'grid_logpolar', 'grid_logcartesian', 'grid_dots', ...CUSTOM_GRID_INPUT_SHAPE_SET]);
const EPS = 1e-9;

const integerAtLeast = (value, min) => {
    const n = Number(value);
    if (!Number.isInteger(n) || n < min) throw new Error(`Input-shape geometry requires an integer sample count of at least ${min}.`);
    return n;
};
const clamp = (v, min, max) => Math.max(min, Math.min(max, v));
const gridParam = (config, shapeKey, key) => {
    const v = Number(config.gridParameters[shapeKey][key]);
    if (!Number.isFinite(v)) throw new Error(`Invalid ${shapeKey}.${key} grid parameter.`);
    return v;
};

function requireGridColors(context) {
    const horizontal = state.gridColor1, vertical = state.gridColor2;
    if (typeof horizontal !== 'string' || !horizontal || typeof vertical !== 'string' || !vertical) {
        throw new Error(`${context} requires both grid colors.`);
    }
    return { horizontal, vertical };
}

const makeSet = (points, role, color) => ({ points, role, color, lineWidth: LINE_WIDTH_NORMAL });
const sampleCount = config => Math.max(16, Math.min(320, Math.floor(config.curvePoints / 4)));
const sampleCurve = (fn, count) => Array.from({ length: count + 1 }, (_, i) => fn(i / count));
const sampleSegment = (a, b, count) => sampleCurve(t => ({ re: a.re + (b.re - a.re) * t, im: a.im + (b.im - a.im) * t }), count);
const linspace = (min, max, n) => Array.from({ length: n + 1 }, (_, i) => min + ((max - min) * i) / n);
const axisIntervals = (density, spacing) => Math.max(1, Math.min(180, Math.round(density / Math.max(spacing, 0.05))));

function normalRange(normal, xRange, yRange) {
    const vals = [
        normal.x * xRange[0] + normal.y * yRange[0], normal.x * xRange[0] + normal.y * yRange[1],
        normal.x * xRange[1] + normal.y * yRange[0], normal.x * xRange[1] + normal.y * yRange[1]
    ];
    return [Math.min(...vals), Math.max(...vals)];
}

function clipLine(dir, normal, offset, xRange, yRange) {
    const hits = [];
    const push = t => {
        const pt = { re: dir.x * t + normal.x * offset, im: dir.y * t + normal.y * offset };
        if (pt.re >= xRange[0] - EPS && pt.re <= xRange[1] + EPS &&
            pt.im >= yRange[0] - EPS && pt.im <= yRange[1] + EPS &&
            !hits.some(h => Math.hypot(h.pt.re - pt.re, h.pt.im - pt.im) < EPS)) {
            hits.push({ t, pt });
        }
    };
    if (Math.abs(dir.x) > EPS) { push((xRange[0] - normal.x * offset) / dir.x); push((xRange[1] - normal.x * offset) / dir.x); }
    if (Math.abs(dir.y) > EPS) { push((yRange[0] - normal.y * offset) / dir.y); push((yRange[1] - normal.y * offset) / dir.y); }
    if (hits.length < 2) return null;
    hits.sort((a, b) => a.t - b.t);
    return [hits[0].pt, hits[hits.length - 1].pt];
}

function appendClippedFamily(out, config, { direction, role, color, spacing, samples, intervals }) {
    const normal = { x: -direction.y, y: direction.x };
    const [oMin, oMax] = normalRange(normal, config.xRange, config.yRange);
    const span = Math.max(config.xRange[1] - config.xRange[0], config.yRange[1] - config.yRange[0]);
    const count = intervals ?? Math.max(1, Math.min(180, Math.round((oMax - oMin) / ((span / config.gridDensity) * spacing))));
    linspace(oMin, oMax, count).forEach(offset => {
        const seg = clipLine(direction, normal, offset, config.xRange, config.yRange);
        if (seg) out.push(makeSet(sampleSegment(seg[0], seg[1], samples), role, color));
    });
}

function irregularValues(min, max, intervals, variation, clustering, phase) {
    if (variation <= 0) return linspace(min, max, intervals);
    const weights = Array.from({ length: intervals }, (_, i) => {
        const t = (i + 0.5) / intervals;
        const wave = 0.5 + 0.5 * Math.sin((i + 1) * 2.17 + phase);
        const cluster = Math.cos((t - 0.5) * Math.PI * (2.5 + Math.abs(clustering) * 2));
        return Math.max(0.12, 1 + variation * (wave - 0.35 + clustering * 0.45 * cluster));
    });
    const total = weights.reduce((s, w) => s + w, 0);
    let acc = 0;
    return [min, ...weights.map(w => min + (max - min) * (acc += w / total))];
}

function emitAxisAlignedSets(xVals, yVals, xRange, yRange, samples, styles) {
    return [
        ...yVals.map(im => makeSet(sampleSegment({ re: xRange[0], im }, { re: xRange[1], im }, samples), 'grid-horizontal', styles.horizontal)),
        ...xVals.map(re => makeSet(sampleSegment({ re, im: yRange[0] }, { re, im: yRange[1] }, samples), 'grid-vertical', styles.vertical))
    ];
}

const CUSTOM_GRID_GENERATORS = Object.freeze({
    grid_rectilinear(config) {
        const styles = requireGridColors('Custom grid rendering');
        const xN = axisIntervals(config.gridDensity, gridParam(config, 'rectilinear', 'xSpacing'));
        const yN = axisIntervals(config.gridDensity, gridParam(config, 'rectilinear', 'ySpacing'));
        return emitAxisAlignedSets(
            linspace(config.xRange[0], config.xRange[1], xN),
            linspace(config.yRange[0], config.yRange[1], yN),
            config.xRange, config.yRange, sampleCount(config), styles
        );
    },
    grid_nonorthogonal(config) {
        const styles = requireGridColors('Custom grid rendering');
        const samples = sampleCount(config);
        const spacing = gridParam(config, 'nonOrthogonal', 'spacing');
        const angle = (gridParam(config, 'nonOrthogonal', 'angle') * Math.PI) / 180;
        const span = Math.max(config.xRange[1] - config.xRange[0], config.yRange[1] - config.yRange[0]);
        const out = [];
        appendClippedFamily(out, config, {
            direction: { x: 1, y: 0 }, role: 'grid-horizontal', color: styles.horizontal, spacing, samples,
            intervals: Math.max(1, Math.min(180, Math.round((config.yRange[1] - config.yRange[0]) / ((span / config.gridDensity) * spacing))))
        });
        appendClippedFamily(out, config, {
            direction: { x: Math.cos(angle), y: Math.sin(angle) }, role: 'grid-vertical', color: styles.vertical, spacing, samples,
            intervals: Math.max(1, Math.min(180, Math.round(config.gridDensity / spacing)))
        });
        return out;
    },
    grid_triangular(config) {
        const styles = requireGridColors('Custom grid rendering');
        const samples = sampleCount(config);
        const size = gridParam(config, 'triangular', 'size');
        const rot = (gridParam(config, 'triangular', 'rotation') * Math.PI) / 180;
        const span = Math.max(config.xRange[1] - config.xRange[0], config.yRange[1] - config.yRange[0]);
        const baseN = Math.max(1, Math.min(180, Math.round(config.gridDensity / size)));
        const roles = ['grid-horizontal', 'grid-vertical', 'grid-diagonal'];
        const colors = [styles.horizontal, styles.vertical, styles.horizontal];
        const out = [];
        [0, Math.PI / 3, (2 * Math.PI) / 3].forEach((off, i) => {
            const a = rot + off;
            const [nMin, nMax] = normalRange({ x: -Math.sin(a), y: Math.cos(a) }, config.xRange, config.yRange);
            appendClippedFamily(out, config, {
                direction: { x: Math.cos(a), y: Math.sin(a) }, role: roles[i], color: colors[i], spacing: size, samples,
                intervals: Math.max(1, Math.min(180, Math.round((baseN * Math.max(0.65, nMax - nMin)) / span)))
            });
        });
        return out;
    },
    grid_curvilinear(config) {
        const styles = requireGridColors('Custom grid rendering');
        const samples = Math.max(24, sampleCount(config));
        const bend = clamp(gridParam(config, 'curvilinear', 'bend'), 0.15, 1);
        const focus = clamp(gridParam(config, 'curvilinear', 'focus'), -1, 1);
        const spanX = config.xRange[1] - config.xRange[0], spanY = config.yRange[1] - config.yRange[0];
        const center = { re: (config.xRange[0] + config.xRange[1]) / 2 + focus * spanX * 0.35, im: config.yRange[0] - spanY * (0.08 + bend * 0.12) };
        const halfA = Math.PI * (0.22 + bend * 0.3), aMin = Math.PI / 2 - halfA, aMax = Math.PI / 2 + halfA;
        const rMin = Math.max(Math.min(spanX, spanY) * 0.045, 0.001), rMax = Math.max(spanX, spanY) * (0.95 + bend * 0.8);
        const n = Math.max(1, Math.min(180, Math.round(config.gridDensity)));
        return [
            ...linspace(aMin, aMax, n).map(a => makeSet(
                sampleCurve(t => { const r = rMin + (rMax - rMin) * t; return { re: center.re + r * Math.cos(a), im: center.im + r * Math.sin(a) }; }, samples),
                'grid-curvilinear-vertical', styles.vertical
            )),
            ...linspace(0, 1, n).map(t => {
                const r = rMin + (rMax - rMin) * Math.pow(t, 1 + bend * 1.4);
                return makeSet(
                    sampleCurve(at => ({ re: center.re + r * Math.cos(aMin + (aMax - aMin) * at), im: center.im + r * Math.sin(aMin + (aMax - aMin) * at) }), samples),
                    'grid-curvilinear-horizontal', styles.horizontal
                );
            })
        ];
    },
    grid_spiral(config) {
        const styles = requireGridColors('Custom grid rendering');
        const turns = clamp(gridParam(config, 'spiral', 'turns'), 0.5, 5);
        const tightness = clamp(gridParam(config, 'spiral', 'tightness'), 0.2, 1.5);
        const arms = Math.round(clamp(gridParam(config, 'spiral', 'arms'), 1, 6));
        const samples = Math.max(48, Math.min(480, sampleCount(config) * 2));
        const center = { re: (config.xRange[0] + config.xRange[1]) / 2, im: (config.yRange[0] + config.yRange[1]) / 2 };
        const maxR = Math.hypot(config.xRange[1] - config.xRange[0], config.yRange[1] - config.yRange[0]) * 0.58;
        const minR = Math.max(maxR * 0.018, 0.001), logRatio = Math.log(maxR / minR), power = 0.45 + tightness * 0.7;
        const out = [];
        const addFamily = (phaseOffset, role, color) => {
            for (let arm = 0; arm < arms; arm++) {
                const phase = phaseOffset + (arm * 2 * Math.PI) / arms;
                out.push(makeSet(sampleCurve(t => {
                    const r = minR * Math.exp(logRatio * Math.pow(t, power));
                    const a = phase + turns * 2 * Math.PI * t;
                    return { re: center.re + r * Math.cos(a), im: center.im + r * Math.sin(a) };
                }, samples), role, color));
            }
        };
        addFamily(0, 'grid-spiral-primary', styles.horizontal);
        addFamily(Math.PI / arms, 'grid-spiral-secondary', styles.vertical);
        return out;
    },
    grid_irregular(config) {
        const styles = requireGridColors('Custom grid rendering');
        const variation = clamp(gridParam(config, 'irregular', 'variation'), 0, 0.8);
        const clustering = clamp(gridParam(config, 'irregular', 'clustering'), -1, 1);
        const n = Math.max(2, Math.min(180, Math.round(config.gridDensity)));
        return emitAxisAlignedSets(
            irregularValues(config.xRange[0], config.xRange[1], n, variation, clustering, 2.4),
            irregularValues(config.yRange[0], config.yRange[1], n, variation, clustering, 0.8),
            config.xRange, config.yRange, sampleCount(config), styles
        );
    }
});

export function buildInputShapeGeometryConfig(planeParams, options = {}) {
    const params = requireVisibleViewport(planeParams, 'Input-shape viewport');
    return {
        currentInputShape: options.currentInputShape ?? state.currentInputShape,
        currentFunction: options.currentFunction ?? state.currentFunction,
        zetaContinuationEnabled: options.zetaContinuationEnabled ?? state.zetaContinuationEnabled,
        xRange: options.xRange ?? params.currentVisXRange,
        yRange: options.yRange ?? params.currentVisYRange,
        gridDensity: integerAtLeast(options.gridDensity ?? state.gridDensity, 1),
        gridParameters: options.gridParameters ?? state.gridParameters,
        curvePoints: integerAtLeast(options.curvePoints ?? NUM_POINTS_CURVE, 8),
        a0: options.a0 ?? state.a0,
        b0: options.b0 ?? state.b0,
        circleR: options.circleR ?? state.circleR,
        arbitraryShapeMode: options.arbitraryShapeMode ?? state.arbitraryShapeMode,
        arbitraryShapeExpression: options.arbitraryShapeExpression ?? state.arbitraryShapeExpression,
        arbitraryShapeTMin: options.arbitraryShapeTMin ?? state.arbitraryShapeTMin,
        arbitraryShapeTMax: options.arbitraryShapeTMax ?? state.arbitraryShapeTMax,
        arbitraryShapeClosed: options.arbitraryShapeClosed ?? state.arbitraryShapeClosed,
        arbitraryShapePoints: options.arbitraryShapePoints ?? state.arbitraryShapePoints,
        preciseViewport: planeParams?.preciseViewport ? { ...planeParams.preciseViewport, width: planeParams.width, height: planeParams.height } : null
    };
}

function styleForRole(role) {
    const { horizontal, vertical } = requireGridColors('Native input-shape rendering');
    const styles = {
        1: { role: 'grid-horizontal', color: horizontal, lineWidth: LINE_WIDTH_NORMAL },
        2: { role: 'grid-vertical', color: vertical, lineWidth: LINE_WIDTH_NORMAL },
        3: { role: 'grid-vertical', color: COLOR_Z_GRID_ZETA_UNDEFINED_SUM_REGION, lineWidth: LINE_WIDTH_NORMAL },
        4: { role: 'polar-angular', color: horizontal, lineWidth: LINE_WIDTH_NORMAL },
        5: { role: 'polar-radial', color: vertical, lineWidth: LINE_WIDTH_NORMAL },
        6: { role: 'logpolar-angular', color: horizontal, lineWidth: LINE_WIDTH_NORMAL },
        7: { role: 'logpolar-radial', color: vertical, lineWidth: LINE_WIDTH_NORMAL },
        8: { role: 'grid-dots', color: vertical, lineWidth: Math.max(2, LINE_WIDTH_NORMAL) },
        9: { role: 'shape-arbitrary', color: COLOR_INPUT_SHAPE_Z, lineWidth: LINE_WIDTH_THICK },
        10: { role: 'line-horizontal', color: COLOR_INPUT_SHAPE_Z, lineWidth: LINE_WIDTH_THICK },
        11: { role: 'line-vertical', color: COLOR_INPUT_LINE_IM_Z, lineWidth: LINE_WIDTH_THICK },
        12: { role: 'shape-curve', color: COLOR_INPUT_SHAPE_Z, lineWidth: LINE_WIDTH_THICK }
    };
    const match = styles[role];
    if (!match) throw new Error(`Unknown native input-shape role ${role}.`);
    return match;
}

export function generateInputShapePointSets(config) {
    if (['empty_grid', 'navigate', 'media'].includes(config?.currentInputShape)) return [];
    if (CUSTOM_GRID_INPUT_SHAPE_SET.has(config?.currentInputShape)) {
        const generator = CUSTOM_GRID_GENERATORS[config.currentInputShape];
        if (!generator) throw new Error(`Missing custom grid generator for ${config.currentInputShape}.`);
        return generator(config);
    }
    const lines = generateNativeInputShape(config, nativeMapOptions(state, {
        functionKey: config.currentFunction, chainingEnabled: false, chainCount: 1
    }));
    const pointSets = lines.map(line => ({ points: line.points, ...styleForRole(line.role) }));
    if (config.preciseViewport && ['grid_cartesian', 'grid_dots'].includes(config.currentInputShape)) {
        const exact = generateNativeViewportGridPixels(config);
        for (let i = 0; i < pointSets.length; ++i) {
            if (!exact[i]?.canvasPoints) throw new Error(`Native precise input-shape geometry ${i} is missing canvas points.`);
            pointSets[i].canvasPoints = exact[i].canvasPoints;
        }
    }
    return pointSets;
}

export const generateCurrentInputShapePointSets = (planeParams, options = {}) =>
    generateInputShapePointSets(buildInputShapeGeometryConfig(planeParams, options));

export function generateRadialDiscreteStepPointSets(functionKey, stepsCount, options = {}) {
    const steps = integerAtLeast(stepsCount, 0);
    if (steps < 2) return [];
    const domain = RADIAL_STEP_DOMAINS[functionKey];
    if (!domain) throw new Error(`Radial discrete steps do not support ${functionKey}.`);
    const points = generateNativeRadialSteps(
        nativeMapOptions(state, { functionKey }), domain, steps,
        integerAtLeast(options.curvePoints ?? NUM_POINTS_CURVE / 2, 24)
    );
    return points.map(line => ({ points: line, color: RADIAL_DISCRETE_STEP_COLOR, role: 'radial-discrete-step', lineWidth: LINE_WIDTH_THIN }));
}

export const isFoldableInputShape = shape => GRID_INPUT_SHAPES.has(shape) || shape === 'arbitrary';
