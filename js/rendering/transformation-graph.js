import * as THREE from 'three';
import { state, context, zPlaneParams } from '../store/state.js';
import { resolveActiveMap } from '../math/active-map.js';
import { nativeOptionsForActiveMap } from '../native/map-runtime.js';
import { queryComputeChannel, cancelComputeChannel } from '../native/compute-scheduler.js';
import { NUM_POINTS_CURVE } from '../constants/numerical.js';
import { mapCanvasToWorldCoords, mapToCanvasCoords } from '../utils/canvas-utils.js';
import { buildInputShapeGeometryConfig, generateInputShapePointSets } from './shape-generators.js';
import {
    addCanvasTextSprite, addThreeLineSegments, addThreePointCloud, appendPolylineSegments,
    createOrthographicSceneHost, disposeThreeObject, scaleSignedOutput
} from './three-utils.js';
import { buildLaplaceWinding } from '../analysis/laplace-transform.js';
import { requireFiniteNumber, requireInteger, isFiniteComplex } from '../utils/numeric-contracts.js';
import { CUSTOM_GRID_INPUT_SHAPES } from '../constants/grid-shapes.js';

const GRID_INPUT_SHAPES = new Set(['grid_cartesian', 'grid_polar', 'grid_logpolar', 'grid_logcartesian']);
const GRAPHABLE_INPUT_SHAPES = new Set([...GRID_INPUT_SHAPES, 'line', 'circle', 'arbitrary', ...CUSTOM_GRID_INPUT_SHAPES]);

const AXIS_COLOR = 0xaeb8cc, GRID_COLOR = 0x43506b, INPUT_TICK_COLOR = 0xf3f6ff;
const RE_COLOR = 0xffd45f, IM_COLOR = 0x5dd8e8, TRACE_COLOR = 0xdfe8ff;
const FOCUS_BOX_COLOR = 0xffd43b, INTERSECTION_COLOR = 0xf8fafc;
const RE_EMISSIVE = 0x4c3504, IM_EMISSIVE = 0x053846;
const SAMPLE_COUNT = 121, FULL_GRID_SAMPLE_COUNT = 81;
const INPUT_AXIS_HALF = 4.4, OUTPUT_AXIS_HALF = 2.05, DEPTH_AXIS_HALF = 2.05;
const GRAPH_CLIP_RATIO = 1.15, CLIP_Y = OUTPUT_AXIS_HALF * GRAPH_CLIP_RATIO, CLIP_Z = DEPTH_AXIS_HALF * GRAPH_CLIP_RATIO;
const MAX_TICK_LABELS = 5, CURVE_RADIUS = 0.026, AXIS_RADIUS = 0.014, GRID_RADIUS = 0.0045, TRACE_RADIUS = 0.014;
const FRUSTUM_HEIGHT = 6.3, FULL_GRID_FRAME_SPACING = 7.5, FOURIER_RING_RADIUS = 0.72;
const EPS = 1e-10;

let activeGraphRenderer = null;
let graphDataCache = null;
let fullGridDataCache = null;

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const lerp = (a, b, t) => a + (b - a) * t;
const normZero = v => Math.abs(v) < EPS ? 0 : v;
const trimFixed = t => t.replace(/(\.\d*?[1-9])0+$/u, '$1').replace(/\.0+$/u, '');
const isPolarShape = (s = state.currentInputShape) => s === 'grid_polar' || s === 'grid_logpolar';
const graphModeActive = () => state.graphViewEnabled && !state.laplaceModeEnabled;

function pointSetPoints(ps, label = 'Transformation-graph point set') {
    if (!Array.isArray(ps?.points)) throw new Error(`${label} requires a points array.`);
    return ps.points;
}

function formatNumber(value) {
    const n = normZero(value), abs = Math.abs(n);
    if (!Number.isFinite(n)) return 'NaN';
    if (abs >= 1000 || (abs > 0 && abs < 0.001)) return n.toExponential(2);
    return trimFixed(n.toFixed(abs >= 100 ? 1 : abs >= 10 ? 2 : 3));
}

function formatComplexPoint(pt) {
    const re = normZero(pt.re), im = normZero(pt.im);
    const reT = formatNumber(re), imT = formatNumber(Math.abs(im));
    if (im === 0) return reT;
    if (re === 0) return `${im < 0 ? '-' : ''}${imT}i`;
    return `${reT} ${im < 0 ? '-' : '+'} ${imT}i`;
}

export const isGraphViewSupported = (shape = state.currentInputShape) => GRAPHABLE_INPUT_SHAPES.has(shape);
export const isFullGridPerspectiveSupported = (shape = state.currentInputShape) => GRID_INPUT_SHAPES.has(shape);

function getGraphPointSets(planeParams = zPlaneParams, curvePoints = null) {
    if (!isGraphViewSupported()) return [];
    const pointSets = generateInputShapePointSets(buildInputShapeGeometryConfig(planeParams, {
        curvePoints: curvePoints ?? Math.max(SAMPLE_COUNT * 2, Math.min(NUM_POINTS_CURVE, 1000))
    }));
    if (!Array.isArray(pointSets)) throw new Error('Input-shape generation must return point sets.');
    pointSets.forEach((s, i) => pointSetPoints(s, `Transformation-graph point set ${i}`));
    return pointSets.filter(s => s.points.length > 1);
}

function projectToSegment(pt, a, b) {
    const dx = b.re - a.re, dy = b.im - a.im, lenSq = dx * dx + dy * dy;
    const t = lenSq <= EPS ? 0 : clamp(((pt.re - a.re) * dx + (pt.im - a.im) * dy) / lenSq, 0, 1);
    const distSq = (pt.re - (a.re + dx * t)) ** 2 + (pt.im - (a.im + dy * t)) ** 2;
    return { t, lenSq, distSq };
}

function pointSetDistanceSq(pt, ps) {
    const pts = pointSetPoints(ps);
    let best = Infinity;
    for (let i = 1; i < pts.length; i++) {
        if (isFiniteComplex(pts[i - 1]) && isFiniteComplex(pts[i])) best = Math.min(best, projectToSegment(pt, pts[i - 1], pts[i]).distSq);
    }
    return best;
}

const gridFamilyForPointSet = (ps, shape = state.currentInputShape) => {
    const role = String(ps?.role || '');
    return (isPolarShape(shape) ? role.includes('radial') : role.includes('horizontal')) ? 'primary' : 'secondary';
};
const pointSetMatchesGridFamily = (ps, shape = state.currentInputShape, family = state.graphGridFamily) =>
    gridFamilyForPointSet(ps, shape) === (family === 'secondary' ? 'secondary' : 'primary');

function defaultLineIndex(pointSets) {
    if (!pointSets.length) return -1;
    if (isPolarShape()) {
        const circular = pointSets.map((set, index) => ({ set, index })).filter(x => String(x.set.role || '').includes('radial'));
        if (circular.length) return circular[Math.floor(circular.length * 0.5)].index;
    }
    let bestIndex = 0, bestDist = Infinity;
    const origin = { re: 0, im: 0 };
    pointSets.forEach((set, i) => {
        const d = pointSetDistanceSq(origin, set);
        if (d < bestDist) { bestDist = d; bestIndex = i; }
    });
    return bestIndex;
}

function selectedLineIndex(pointSets, commitShapeChange = false) {
    const candidates = pointSets
        .map((set, index) => ({ set, index }))
        .filter(({ set }) => !state.graphFullGridEnabled || state.graphLayerLockEnabled || pointSetMatchesGridFamily(set));
    if (!candidates.length) return -1;
    const sel = Math.floor(Number(state.graphSelectedLineIndex));
    if (state.graphSelectedShape === state.currentInputShape && Number.isFinite(sel) && candidates.some(c => c.index === sel)) {
        return sel;
    }
    const defaults = state.graphFullGridEnabled && state.graphLayerLockEnabled
        ? candidates.filter(({ set }) => pointSetMatchesGridFamily(set))
        : candidates;
    const nextIndex = defaults[defaultLineIndex(defaults.map(c => c.set))]?.index ?? -1;
    if (commitShapeChange) {
        state.graphSelectedShape = state.currentInputShape;
        state.graphSelectedLineIndex = nextIndex;
    }
    return nextIndex;
}

export function selectGraphInputFromCanvasPoint(canvasX, canvasY, planeParams = zPlaneParams) {
    if (!state.graphViewEnabled || !isGraphViewSupported()) return false;
    const world = mapCanvasToWorldCoords(canvasX, canvasY, planeParams);
    const probe = { re: world.x, im: world.y };
    if (!isFiniteComplex(probe)) return false;

    const pointSets = getGraphPointSets(planeParams);
    const lockedIdx = selectedLineIndex(pointSets, false);
    const lockedFamily = gridFamilyForPointSet(pointSets[lockedIdx]);
    const candidates = pointSets.map((set, index) => ({ set, index })).filter(({ set, index }) =>
        !state.graphFullGridEnabled || (!state.graphLayerLockEnabled ? pointSetMatchesGridFamily(set) : index === lockedIdx || gridFamilyForPointSet(set) !== lockedFamily)
    );
    if (!candidates.length) return false;

    const viewportWidth = requireFiniteNumber(planeParams.width, 'Transformation-graph viewport width');
    if (viewportWidth <= 0) throw new Error('Transformation-graph viewport width must be positive.');
    const tolSq = (Math.abs((planeParams.currentVisXRange[1] - planeParams.currentVisXRange[0]) / viewportWidth) * 14) ** 2;

    let bestIndex = -1, bestDist = Infinity, bestPref = false;
    candidates.forEach(({ set, index }) => {
        const d = pointSetDistanceSq(probe, set);
        const pref = isPolarShape() && String(set?.role || '').includes('radial');
        if (d < bestDist || (Math.abs(d - bestDist) <= tolSq * 0.02 && pref && !bestPref)) {
            bestDist = d; bestIndex = index; bestPref = pref;
        }
    });
    if (bestIndex < 0 || bestDist > tolSq) return false;

    state.graphSelectedShape = state.currentInputShape;
    state.graphSelectedLineIndex = bestIndex;
    if (state.graphFullGridEnabled && state.graphLayerLockEnabled) state.graphGridFamily = gridFamilyForPointSet(pointSets[bestIndex]);
    state.graphSelectionRevision = (state.graphSelectionRevision || 0) + 1;
    return true;
}

export function drawGraphSelectionOverlay(ctx, planeParams = zPlaneParams) {
    if (!ctx || !state.graphViewEnabled || !isGraphViewSupported()) return;
    const pointSets = getGraphPointSets(planeParams);
    const selected = pointSets[selectedLineIndex(pointSets, false)];
    if (!selected) return;
    const points = pointSetPoints(selected, 'Selected transformation-graph point set');
    const trace = () => {
        ctx.beginPath();
        let started = false;
        points.forEach(pt => {
            if (!isFiniteComplex(pt)) { started = false; return; }
            const p = mapToCanvasCoords(pt.re, pt.im, planeParams);
            if (!started) { ctx.moveTo(p.x, p.y); started = true; } else ctx.lineTo(p.x, p.y);
        });
    };
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    trace(); ctx.strokeStyle = 'rgba(255, 199, 92, 0.28)'; ctx.lineWidth = 9; ctx.stroke();
    trace(); ctx.strokeStyle = 'rgba(255, 220, 120, 0.95)'; ctx.lineWidth = 3; ctx.stroke();
    ctx.restore();
}

function cumulativeDistances(points) {
    const distances = new Float64Array(points.length);
    let total = 0;
    for (let i = 1; i < points.length; i++) {
        if (isFiniteComplex(points[i - 1]) && isFiniteComplex(points[i])) {
            total += Math.hypot(points[i].re - points[i - 1].re, points[i].im - points[i - 1].im);
        }
        distances[i] = total;
    }
    return { distances, total };
}

function resamplePolyline(points, count = SAMPLE_COUNT) {
    const safe = points.filter(isFiniteComplex);
    if (!safe.length) return [];
    if (safe.length === 1 || count <= 1) return [safe[0]];
    const { distances, total } = cumulativeDistances(safe);
    if (total <= EPS) return Array.from({ length: count }, (_, i) => safe[Math.min(safe.length - 1, i % safe.length)]);
    const samples = new Array(count);
    let seg = 1;
    for (let i = 0; i < count; i++) {
        const target = total * (i / (count - 1));
        while (seg < distances.length - 1 && distances[seg] < target) seg++;
        const span = distances[seg] - distances[seg - 1];
        const t = span > EPS ? (target - distances[seg - 1]) / span : 0;
        samples[i] = { re: lerp(safe[seg - 1].re, safe[seg].re, t), im: lerp(safe[seg - 1].im, safe[seg].im, t) };
    }
    return samples;
}

const linearComponentScale = (samples, comp) =>
    Math.max(EPS, samples.reduce((m, s) => isFiniteComplex(s.output) ? Math.max(m, Math.abs(s.output[comp])) : m, 0));

function normalizedComponentScale(samples, comp) {
    const vals = samples.filter(s => isFiniteComplex(s.output)).map(s => Math.abs(s.output[comp])).sort((a, b) => a - b);
    if (!vals.length || vals[vals.length - 1] <= EPS) return 1;
    const maxV = vals[vals.length - 1];
    const robust = Math.max(EPS, (vals[Math.floor((vals.length - 1) * 0.9)] || maxV) * 1.2);
    return maxV <= robust * 1.35 ? maxV : robust;
}

function pointSetLabel(ps) {
    const pts = pointSetPoints(ps);
    const first = pts.find(isFiniteComplex);
    const last = [...pts].reverse().find(isFiniteComplex);
    const role = String(ps?.role || '');
    if (!first) return role;
    if (role.includes('horizontal')) return `Im(z) = ${formatNumber(first.im)}`;
    if (role.includes('vertical')) return `Re(z) = ${formatNumber(first.re)}`;
    if (role.includes('radial')) return `|z| = ${formatNumber(Math.hypot(first.re, first.im))}`;
    if (role.includes('angular')) return `arg(z) = ${formatNumber(Math.atan2((last || first).im, (last || first).re))}`;
    return formatComplexPoint(first);
}

function polylineParameterAtPoint(points, target) {
    const safe = points.filter(isFiniteComplex);
    if (safe.length < 2) return 0;
    const { distances, total } = cumulativeDistances(safe);
    if (total <= EPS) return 0;
    let bestSq = Infinity, bestDist = 0;
    for (let i = 1; i < safe.length; i++) {
        const { t, lenSq, distSq } = projectToSegment(target, safe[i - 1], safe[i]);
        if (distSq < bestSq) { bestSq = distSq; bestDist = distances[i - 1] + Math.sqrt(lenSq) * t; }
    }
    return clamp(bestDist / total, 0, 1);
}

function insertMappedSample(samples, mapped, t) {
    const next = { input: { ...mapped.input }, output: { ...mapped.output }, t: clamp(t, 0, 1) };
    const idx = samples.findIndex(s => Math.abs(s.t - next.t) <= 1e-8);
    if (idx >= 0) samples[idx] = next;
    else { samples.push(next); samples.sort((a, b) => a.t - b.t); }
}

function gridIntersectionPoint(left, right) {
    const find = tag => String(left?.role || '').includes(tag) ? left : String(right?.role || '').includes(tag) ? right : null;
    const h = find('horizontal'), v = find('vertical');
    if (h && v) {
        const hp = h.points.find(isFiniteComplex), vp = v.points.find(isFiniteComplex);
        return hp && vp ? { re: vp.re, im: hp.im } : null;
    }
    const c = find('radial'), r = find('angular');
    if (!c || !r) return null;
    const cp = c.points.find(isFiniteComplex);
    const dir = [...r.points].reverse().find(p => isFiniteComplex(p) && Math.hypot(p.re, p.im) > EPS);
    if (!cp || !dir) return null;
    const scale = Math.hypot(cp.re, cp.im) / Math.hypot(dir.re, dir.im);
    return { re: scale * dir.re, im: scale * dir.im };
}

const selectEvenly = (items, max) => items.length <= max ? items : Array.from({ length: max }, (_, i) => items[Math.round(i * (items.length - 1) / (max - 1))]);

export function filterGraphFullGridPointSets(pointSets) {
    if (!state.graphFullGridEnabled) return pointSets;
    if (!state.graphLayerLockEnabled) return pointSets.filter(ps => pointSetMatchesGridFamily(ps));
    const lockedIdx = selectedLineIndex(pointSets, false);
    const lockedFamily = gridFamilyForPointSet(pointSets[lockedIdx]);
    return pointSets.filter((ps, i) => i === lockedIdx || gridFamilyForPointSet(ps) !== lockedFamily);
}

function gridFamilySortValue(ps) {
    const first = pointSetPoints(ps).find(isFiniteComplex);
    if (!first) return 0;
    const role = String(ps.role || '');
    if (role.includes('horizontal')) return first.im;
    if (role.includes('vertical')) return first.re;
    if (role.includes('radial')) return Math.hypot(first.re, first.im);
    if (role.includes('angular')) {
        const d = [...ps.points].reverse().find(isFiniteComplex) || first;
        const a = Math.atan2(d.im, d.re);
        return a < 0 ? a + Math.PI * 2 : a;
    }
    return 0;
}

const makeGraphDisplayKey = inputKey => [
    inputKey, `trace:${state.graphTraceEnabled ? 1 : 0}`, `fourier:${state.graphFourierEnabled ? 1 : 0}`,
    state.laplaceFrequency, state.laplaceAmplitude, state.laplaceTimeWindow,
    state.laplaceSamples, state.laplaceOmega, state.laplaceAnimationTime
].join('|');

function syncFullGridSelection(data, pointSets) {
    const sourceIndex = selectedLineIndex(pointSets, true);
    data.selectedCurveIndex = data.curves.findIndex(c => c.sourceIndex === sourceIndex);
    data.selectionKey = [state.currentInputShape, state.graphGridFamily, sourceIndex, state.graphSelectionRevision || 0, data.curves.length, state.graphFocusBoxEnabled ? 1 : 0].join('|');
    data.key = `${makeGraphDisplayKey(data.geometryKey)}|selection:${data.selectionKey}`;
    return data;
}

function buildLockedGridData(pointSets, lockedIndex, map, inputKey, sampleCount) {
    const lockedSet = pointSets[lockedIndex];
    if (!lockedSet) return null;
    const lockedFamily = gridFamilyForPointSet(lockedSet);
    const crossingSets = pointSets
        .map((pointSet, sourceIndex) => ({ pointSet, sourceIndex }))
        .filter(({ pointSet }) => gridFamilyForPointSet(pointSet) !== lockedFamily)
        .sort((a, b) => gridFamilySortValue(a.pointSet) - gridFamilySortValue(b.pointSet));

    const curveInputs = [
        resamplePolyline(lockedSet.points, sampleCount),
        ...crossingSets.map(({ pointSet }) => resamplePolyline(pointSet.points, sampleCount))
    ];
    const anchorMeta = crossingSets.map(({ pointSet, sourceIndex }) => {
        const input = gridIntersectionPoint(lockedSet, pointSet);
        return {
            input,
            sourceIndex,
            lockedT: input ? polylineParameterAtPoint(lockedSet.points, input) : 0,
            crossingT: input ? polylineParameterAtPoint(pointSet.points, input) : 0
        };
    });
    const anchorPoints = anchorMeta.filter(m => m.input).map(m => m.input);
    const res = queryComputeChannel('graph-3d', inputKey, 'computeGraphCurvesTask', [{
        mapOptions: nativeOptionsForActiveMap(map),
        curves: curveInputs,
        anchors: anchorPoints,
        dims: { inputHalf: INPUT_AXIS_HALF, outputHalf: OUTPUT_AXIS_HALF, depthHalf: DEPTH_AXIS_HALF, maxDepth: 6, lockScaleToFirst: true }
    }]);
    if (!res.ready || !res.value) return fullGridDataCache?.data || null;

    const lockedSamples = res.value.curves[0].map(s => ({ ...s }));
    const intersections = [];
    let anchorCursor = 0;
    const crossingCurves = crossingSets.map(({ pointSet, sourceIndex }, idx) => {
        const meta = anchorMeta[idx];
        const samples = res.value.curves[idx + 1].map(s => ({ ...s }));
        if (meta.input) {
            const mapped = { input: { ...meta.input }, output: res.value.anchorOutputs[anchorCursor++], t: meta.lockedT };
            insertMappedSample(lockedSamples, mapped, meta.lockedT);
            insertMappedSample(samples, mapped, meta.crossingT);
            intersections.push({ input: mapped.input, output: mapped.output, t: meta.lockedT, sourceIndex });
        }
        return { sourceIndex, role: pointSet.role || '', label: pointSetLabel(pointSet), samples, intersectionT: meta.lockedT, anchorT: meta.crossingT };
    });

    const reScale = normalizedComponentScale(lockedSamples, 're');
    const imScale = normalizedComponentScale(lockedSamples, 'im');
    const lockedCurve = { sourceIndex: lockedIndex, role: lockedSet.role || '', label: pointSetLabel(lockedSet), samples: lockedSamples, reScale, imScale, locked: true };
    const curves = [lockedCurve, ...crossingCurves].map(c => ({ ...c, reScale, imScale }));
    const finiteCount = curves.reduce((n, c) => n + c.samples.filter(s => isFiniteComplex(s.output)).length, 0);
    return { mode: 'locked-grid', geometryKey: inputKey, key: makeGraphDisplayKey(inputKey), curves, lockedCurve: curves[0], samples: lockedSamples, intersections, reScale, imScale, axisLabel: lockedCurve.label, finiteCount };
}

function buildFullGridData(planeParams = zPlaneParams) {
    if (!graphModeActive() || !state.graphFullGridEnabled || !isFullGridPerspectiveSupported()) return null;
    const map = resolveActiveMap();
    const pointSets = getGraphPointSets(planeParams, FULL_GRID_SAMPLE_COUNT * 2);
    const lockedIdx = state.graphLayerLockEnabled ? selectedLineIndex(pointSets, true) : -1;
    if (state.graphLayerLockEnabled && lockedIdx >= 0) state.graphGridFamily = gridFamilyForPointSet(pointSets[lockedIdx]);

    const inputKey = [
        'full-grid', map.signature, state.currentInputShape, state.graphGridFamily,
        state.graphLayerLockEnabled ? 'locked' : 'separate', state.graphLayerLockEnabled ? lockedIdx : '-',
        state.gridDensity, state.gridColor1, state.gridColor2, state.zetaContinuationEnabled ? 1 : 0,
        FULL_GRID_SAMPLE_COUNT, ...planeParams.currentVisXRange, ...planeParams.currentVisYRange
    ].join('|');
    if (fullGridDataCache?.inputKey === inputKey) {
        fullGridDataCache.data.key = makeGraphDisplayKey(inputKey);
        return syncFullGridSelection(fullGridDataCache.data, fullGridDataCache.pointSets);
    }

    const data = state.graphLayerLockEnabled
        ? buildLockedGridData(pointSets, lockedIdx, map, inputKey, FULL_GRID_SAMPLE_COUNT)
        : (() => {
            const matched = pointSets
                .map((pointSet, sourceIndex) => ({ pointSet, sourceIndex }))
                .filter(({ pointSet }) => pointSetMatchesGridFamily(pointSet))
                .sort((a, b) => gridFamilySortValue(a.pointSet) - gridFamilySortValue(b.pointSet));
            const res = queryComputeChannel('graph-3d', inputKey, 'computeGraphCurvesTask', [{
                mapOptions: nativeOptionsForActiveMap(map),
                curves: matched.map(({ pointSet }) => resamplePolyline(pointSet.points, FULL_GRID_SAMPLE_COUNT)),
                anchors: [],
                dims: { inputHalf: INPUT_AXIS_HALF, outputHalf: OUTPUT_AXIS_HALF, depthHalf: DEPTH_AXIS_HALF, maxDepth: 5 }
            }]);
            if (!res.ready || !res.value) return fullGridDataCache?.data || null;
            const curves = matched.map(({ pointSet, sourceIndex }, idx) => {
                const samples = res.value.curves[idx];
                return {
                    sourceIndex, role: pointSet.role || '', label: pointSetLabel(pointSet), samples,
                    fourierReScale: linearComponentScale(samples, 're'), fourierImScale: linearComponentScale(samples, 'im'),
                    reScale: normalizedComponentScale(samples, 're'), imScale: normalizedComponentScale(samples, 'im')
                };
            });
            const finiteCount = curves.reduce((n, c) => n + c.samples.filter(s => isFiniteComplex(s.output)).length, 0);
            return { mode: 'grid', geometryKey: inputKey, key: makeGraphDisplayKey(inputKey), curves, finiteCount };
        })();
    if (!data) return null;
    if (data.geometryKey === inputKey) fullGridDataCache = { inputKey, data, pointSets };
    return syncFullGridSelection(data, pointSets);
}

export function buildTransformationGraphData(planeParams = zPlaneParams) {
    if (!graphModeActive() || !isGraphViewSupported()) return null;
    if (state.graphFullGridEnabled) return buildFullGridData(planeParams);

    const map = resolveActiveMap();
    const makeKey = idx => [
        map.signature, state.currentInputShape, state.graphSelectedShape, idx, state.graphSelectionRevision || 0,
        state.gridDensity, JSON.stringify(state.gridParameters), state.a0, state.b0, state.circleR,
        SAMPLE_COUNT, ...planeParams.currentVisXRange, ...planeParams.currentVisYRange
    ].join('|');
    const getCache = k => graphDataCache?.inputKey === k ? (graphDataCache.data.key = makeGraphDisplayKey(k), graphDataCache.data) : null;

    const hintIdx = state.graphSelectedShape === state.currentInputShape ? Math.floor(Number(state.graphSelectedLineIndex)) : -1;
    const cached = getCache(makeKey(hintIdx));
    if (cached) return cached;

    const pointSets = getGraphPointSets(planeParams);
    const lineIndex = selectedLineIndex(pointSets, true);
    const selected = pointSets[lineIndex];
    if (!selected) return null;

    const inputKey = makeKey(lineIndex);
    const cachedSelected = getCache(inputKey);
    if (cachedSelected) return cachedSelected;

    const inputSamples = resamplePolyline(selected.points, SAMPLE_COUNT);
    if (inputSamples.length < 2) return null;
    const res = queryComputeChannel('graph-3d', inputKey, 'computeGraphCurvesTask', [{
        mapOptions: nativeOptionsForActiveMap(map),
        curves: [inputSamples],
        anchors: [],
        dims: { inputHalf: INPUT_AXIS_HALF, outputHalf: OUTPUT_AXIS_HALF, depthHalf: DEPTH_AXIS_HALF, maxDepth: 7 }
    }]);
    if (!res.ready || !res.value) return graphDataCache?.data || null;
    const samples = res.value.curves[0];
    const data = {
        mode: 'single', geometryKey: inputKey, key: makeGraphDisplayKey(inputKey), samples,
        fourierReScale: linearComponentScale(samples, 're'), fourierImScale: linearComponentScale(samples, 'im'),
        reScale: normalizedComponentScale(samples, 're'), imScale: normalizedComponentScale(samples, 'im'),
        finiteCount: samples.filter(s => isFiniteComplex(s.output)).length
    };
    graphDataCache = { inputKey, data };
    return data;
}

// 3D Geometry Helpers
function makeTube(pts, { color, radius = CURVE_RADIUS, opacity = 1, emissive = 0, emissiveIntensity = 0, roughness = 0.38, metalness = 0.06 } = {}) {
    if (!Array.isArray(pts) || pts.length < 2) return null;
    const curve = new THREE.CatmullRomCurve3(pts, false, 'centripetal', 0.45);
    return new THREE.Mesh(
        new THREE.TubeGeometry(curve, Math.max(12, pts.length * 2), radius, 10, false),
        new THREE.MeshStandardMaterial({ color, emissive, emissiveIntensity, roughness, metalness, transparent: opacity < 1, opacity, depthWrite: opacity >= 0.85 })
    );
}

function forEachContiguousSegment(points, fn) {
    let seg = [];
    for (const pt of points) {
        if (!pt) { if (seg.length >= 2) fn(seg); seg = []; } else seg.push(pt);
    }
    if (seg.length >= 2) fn(seg);
}

function addSegmentedTube(group, points, options) {
    forEachContiguousSegment(points, seg => {
        if (options.glowRadius && options.glowOpacity) {
            const glow = makeTube(seg, { color: options.color, radius: options.glowRadius, opacity: options.glowOpacity, emissive: options.color, emissiveIntensity: 0.35, roughness: 0.85, metalness: 0 });
            if (glow) { glow.renderOrder = 1; glow.material.depthWrite = false; group.add(glow); }
        }
        const core = makeTube(seg, options);
        if (core) group.add(core);
    });
}

const addSoftLine = (g, a, b, opts) => addSegmentedTube(g, [a, b], opts);
const addPolyline = (g, pts, { color = GRID_COLOR, opacity = 1 } = {}) => {
    const f = pts.filter(Boolean);
    if (f.length < 2) return;
    g.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(f), new THREE.LineBasicMaterial({ color, transparent: opacity < 1, opacity, depthWrite: opacity >= 0.85 })));
};
const addSegmentedPolyline = (g, pts, opts) => forEachContiguousSegment(pts, seg => addPolyline(g, seg, opts));
const addLineSegments = (g, segs, opts = {}) => addThreeLineSegments(THREE, g, segs, { color: GRID_COLOR, ...opts });
const addPointCloud = (g, pts, opts) => addThreePointCloud(THREE, g, pts, opts);
const addLabel = (g, text, pos, opts = {}) => addCanvasTextSprite(THREE, g, text, pos, {
    fontSize: 46, height: 0.28, weight: 600, fontFamily: '"Inter", "Outfit", sans-serif', shadowBlur: 10, ...opts
});

function addSphereMarker(group, point, color, radius, glow = false, opacity = 1) {
    const mat = glow
        ? new THREE.MeshBasicMaterial({ color, transparent: true, opacity, depthWrite: false })
        : new THREE.MeshStandardMaterial({ color, emissive: color, emissiveIntensity: 0.55, roughness: 0.28 });
    const mesh = new THREE.Mesh(new THREE.SphereGeometry(radius, 18, 12), mat);
    mesh.position.copy(point);
    if (glow) mesh.renderOrder = 2;
    group.add(mesh);
}

function addArrowHead(group, origin, tip, color = 0xffdc32) {
    const dir = tip.clone().sub(origin);
    if (dir.length() <= EPS) return;
    dir.normalize();
    const arrow = new THREE.Mesh(
        new THREE.ConeGeometry(0.055, 0.15, 14),
        new THREE.MeshStandardMaterial({ color, emissive: color, emissiveIntensity: 0.42, roughness: 0.32 })
    );
    arrow.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir);
    arrow.position.copy(tip).addScaledVector(dir, -0.075);
    group.add(arrow);
}

function lineArrowHeadSegments(origin, tip, plane) {
    const dir = tip.clone().sub(origin);
    if (dir.lengthSq() <= EPS) return [];
    dir.normalize();
    const side = new THREE.Vector3().crossVectors(plane === 're' ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(0, 1, 0), dir).normalize();
    const back = tip.clone().addScaledVector(dir, -0.12);
    return [[tip, back.clone().addScaledVector(side, 0.055)], [tip, back.clone().addScaledVector(side, -0.055)]];
}

function addFocusBox(group, size, center, color, fillOp, edgeOp) {
    const geom = new THREE.BoxGeometry(size.x, size.y, size.z);
    const box = new THREE.Mesh(geom, new THREE.MeshBasicMaterial({ color, transparent: true, opacity: fillOp, side: THREE.DoubleSide, depthWrite: false }));
    box.position.copy(center);
    const outline = new THREE.LineSegments(new THREE.EdgesGeometry(geom), new THREE.LineBasicMaterial({ color, transparent: true, opacity: edgeOp }));
    outline.position.copy(center);
    group.add(box, outline);
}

// Coordinate Projection & Fourier Helpers
function graphPointFor(sample, scales, mode, zOffset = 0) {
    if (!isFiniteComplex(sample.output)) return null;
    const x = lerp(-INPUT_AXIS_HALF, INPUT_AXIS_HALF, sample.t);
    const y = scaleSignedOutput(sample.output.re, scales?.reScale || 1, OUTPUT_AXIS_HALF);
    const z = zOffset + scaleSignedOutput(sample.output.im, scales?.imScale || 1, DEPTH_AXIS_HALF);
    return mode === 're' ? new THREE.Vector3(x, y, zOffset) : mode === 'im' ? new THREE.Vector3(x, 0, z) : new THREE.Vector3(x, y, z);
}

function hasGraphPoleJump(prev, cur, scales, comps) {
    if (!isFiniteComplex(prev?.output) || !isFiniteComplex(cur?.output)) return false;
    return comps.some(c => {
        const s = Math.max(EPS, (c === 're' ? scales?.reScale : scales?.imScale) || 1);
        const l = prev.output[c] / s, r = cur.output[c] / s;
        return l * r < 0 && Math.abs(l) > 1.05 && Math.abs(r) > 1.05 && Math.abs(l - r) > 4;
    });
}

function isPointInGraphBox(pt, zOffset = 0) {
    return Boolean(pt) && Math.abs(pt.y) <= CLIP_Y + EPS && Math.abs(pt.z - zOffset) <= CLIP_Z + EPS;
}

function clipSegmentToGraphBox(p0, p1, zOffset = 0) {
    const yMin = -CLIP_Y, yMax = CLIP_Y, zMin = zOffset - CLIP_Z, zMax = zOffset + CLIP_Z;
    if ((p0.y > yMax && p1.y < yMin) || (p0.y < yMin && p1.y > yMax)) return null;
    if ((p0.z > zMax && p1.z < zMin) || (p0.z < zMin && p1.z > zMax)) return null;
    let a = p0, b = p1, entered = false, exited = false;
    const clipPlane = (axis, bound, keepLe) => {
        const va = a[axis], vb = b[axis];
        if (Number.isNaN(va) || Number.isNaN(vb)) return false;
        const aIn = keepLe ? va <= bound : va >= bound;
        const bIn = keepLe ? vb <= bound : vb >= bound;
        if (aIn && bIn) return true;
        if (!aIn && !bIn) return false;
        const inPt = aIn ? a : b, outPt = aIn ? b : a;
        const den = outPt[axis] - inPt[axis];
        const t = !Number.isFinite(den) || Math.abs(den) <= EPS ? 0 : clamp((bound - inPt[axis]) / den, 0, 1);
        const step = (i, o) => (t === 0 ? i : Number.isFinite(o - i) ? i + (o - i) * t : i * (1 - t) + o * t);
        const hit = new THREE.Vector3(
            axis === 'x' ? bound : step(inPt.x, outPt.x),
            axis === 'y' ? bound : step(inPt.y, outPt.y),
            axis === 'z' ? bound : step(inPt.z, outPt.z)
        );
        if (!Number.isFinite(hit.x) || !Number.isFinite(hit.y) || !Number.isFinite(hit.z)) return false;
        if (aIn) { b = hit; exited = true; } else { a = hit; entered = true; }
        return true;
    };
    if (!clipPlane('y', yMax, true) || !clipPlane('y', yMin, false)
        || !clipPlane('z', zMax, true) || !clipPlane('z', zMin, false)) return null;
    if (!Number.isFinite(a.x) || !Number.isFinite(a.y) || !Number.isFinite(a.z)
        || !Number.isFinite(b.x) || !Number.isFinite(b.y) || !Number.isFinite(b.z)) return null;
    return { c0: a, c1: b, entered, exited };
}

function projectClippedGraphPoints(samples, scales, comps, project, zOffset = 0) {
    const out = [];
    let prevSample = null, prevPt = null, inRun = false, lastPt = null;
    const endRun = () => {
        if (inRun) { out.push(null); inRun = false; lastPt = null; }
    };
    for (const s of samples) {
        const curPt = project(s);
        if (!curPt) {
            endRun();
            prevSample = s;
            prevPt = null;
            continue;
        }
        if (prevPt) {
            const clipped = hasGraphPoleJump(prevSample, s, scales, comps) ? null : clipSegmentToGraphBox(prevPt, curPt, zOffset);
            if (!clipped || clipped.c0.distanceToSquared(clipped.c1) <= 1e-12) {
                endRun();
            } else {
                if (!inRun || clipped.entered) {
                    endRun();
                    out.push(clipped.c0, clipped.c1);
                    inRun = true;
                    lastPt = clipped.c1;
                } else if (!lastPt || lastPt.distanceToSquared(clipped.c1) > 1e-12) {
                    out.push(clipped.c1);
                    lastPt = clipped.c1;
                }
                if (clipped.exited) endRun();
            }
        }
        prevSample = s;
        prevPt = curPt;
    }
    return out;
}

const graphPointsForSamples = (samples, scales, mode, zOffset = 0) =>
    projectClippedGraphPoints(
        samples,
        scales,
        mode === 're' ? ['re'] : mode === 'im' ? ['im'] : ['re', 'im'],
        s => graphPointFor(s, scales, mode, zOffset),
        zOffset
    );

const curveIsClosed = curve => {
    const a = curve?.samples?.[0]?.input, b = curve?.samples?.at(-1)?.input;
    return isFiniteComplex(a) && isFiniteComplex(b) && Math.hypot(a.re - b.re, a.im - b.im) <= EPS;
};

function connectedLayerRatio(sample, curve) {
    if (curve.locked) return 0;
    const anchor = clamp(requireFiniteNumber(curve.anchorT, 'Connected graph anchor'), 0, 1);
    if (curveIsClosed(curve)) {
        let phase = sample.t - anchor;
        phase -= Math.round(phase);
        return phase / 0.5;
    }
    const delta = sample.t - anchor;
    return delta / Math.max(EPS, delta < 0 ? anchor : 1 - anchor);
}

function connectedGraphPointFor(sample, curve, mode) {
    if (!isFiniteComplex(sample.output)) return null;
    const x = lerp(-INPUT_AXIS_HALF, INPUT_AXIS_HALF, curve.locked ? sample.t : curve.intersectionT);
    const t = connectedLayerRatio(sample, curve);
    return mode === 're'
        ? new THREE.Vector3(x, scaleSignedOutput(sample.output.re, curve.reScale, OUTPUT_AXIS_HALF), t * DEPTH_AXIS_HALF)
        : new THREE.Vector3(x, t * OUTPUT_AXIS_HALF, scaleSignedOutput(sample.output.im, curve.imScale, DEPTH_AXIS_HALF));
}

function connectedGraphPointsForSamples(samples, curve, mode) {
    const ordered = !curve.locked && curveIsClosed(curve)
        ? samples.slice(0, -1).sort((a, b) => connectedLayerRatio(a, curve) - connectedLayerRatio(b, curve))
        : samples;
    return projectClippedGraphPoints(ordered, curve, [mode], s => connectedGraphPointFor(s, curve, mode), 0);
}

const ringPoints = (center, radius, plane) => Array.from({ length: 97 }, (_, i) => {
    const a = (i / 96) * Math.PI * 2;
    return plane === 're'
        ? new THREE.Vector3(center.x + radius * Math.cos(a), center.y + radius * Math.sin(a), center.z)
        : new THREE.Vector3(center.x + radius * Math.cos(a), center.y, center.z + radius * Math.sin(a));
});

const windingPointToVec = (pt, center, plane) => {
    const re = (pt.real ?? pt.re ?? 0) * FOURIER_RING_RADIUS, im = (pt.imag ?? pt.im ?? 0) * FOURIER_RING_RADIUS;
    return plane === 're' ? new THREE.Vector3(center.x + re, center.y + im, center.z) : new THREE.Vector3(center.x + re, center.y, center.z + im);
};

function windingGradient(len, cache) {
    let grads = cache?.get(len);
    if (!grads) {
        const den = Math.max(1, len - 1);
        grads = Array.from({ length: Math.max(0, len - 1) }, (_, k) => [
            new THREE.Color().setHSL((280 + (k / den) * 60) / 360, 0.7, 0.65),
            new THREE.Color().setHSL((280 + ((k + 1) / den) * 60) / 360, 0.7, 0.65)
        ]);
        cache?.set(len, grads);
    }
    return grads;
}

function graphFourierWinding(samples, comp, scale) {
    const requested = clamp(requireInteger(state.laplaceSamples, 'Graph transform sample count'), 32, 512);
    let src = samples;
    const a = src[0]?.input, b = src.at(-1)?.input;
    if (isFiniteComplex(a) && isFiniteComplex(b) && Math.hypot(a.re - b.re, a.im - b.im) <= EPS) src = src.slice(0, -1);
    src = selectEvenly(src, requested);
    const timeWindow = Math.max(EPS, requireFiniteNumber(state.laplaceTimeWindow, 'Graph transform time window'));
    const amp = clamp(requireFiniteNumber(state.laplaceAmplitude, 'Graph transform amplitude'), 0.1, 5);
    const freq = clamp(requireFiniteNumber(state.laplaceFrequency, 'Graph transform frequency'), 0.1, 10);
    const signal = [];
    for (let i = 0; i < requested; i++) {
        const nt = requested <= 1 ? 0 : i / (requested - 1);
        const trav = nt * timeWindow * freq;
        const pos = (trav - Math.floor(trav)) * Math.max(0, src.length - 1);
        const l = src[Math.floor(pos)], r = src[Math.min(src.length - 1, Math.floor(pos) + 1)];
        if (!isFiniteComplex(l?.output) || !isFiniteComplex(r?.output)) continue;
        signal.push({ t: nt * timeWindow, value: (lerp(l.output[comp], r.output[comp], pos - Math.floor(pos)) / Math.max(EPS, scale)) * amp });
    }
    if (signal.length < 2) return buildLaplaceWinding([]);
    return buildLaplaceWinding(signal, {
        sigma: Number.isFinite(state.laplaceSigma) ? state.laplaceSigma : 0,
        omega: requireFiniteNumber(state.laplaceOmega, 'Graph winding omega'),
        progress: requireFiniteNumber(state.laplaceAnimationTime, 'Graph winding progress')
    });
}

function graphFourierProgress(data) {
    const progress = clamp(requireFiniteNumber(state.laplaceAnimationTime, 'Graph winding progress'), 0, 1);
    const freq = clamp(requireFiniteNumber(state.laplaceFrequency, 'Graph transform frequency'), 0.1, 10);
    const win = Math.max(EPS, requireFiniteNumber(state.laplaceTimeWindow, 'Graph transform time window'));
    const trav = progress * win * freq;
    const phase = trav - Math.floor(trav);
    const cProg = progress === 1 && Math.abs(phase) <= EPS ? 1 : phase;
    const last = Math.max(0, data.samples.length - 1);
    return {
        progress,
        activeSamples: data.samples.slice(0, clamp(Math.floor((trav >= 1 ? 1 : cProg) * last), 0, last) + 1),
        cursorSample: data.samples[clamp(Math.floor(cProg * last), 0, last)]
    };
}

class TransformationGraphRenderer {
    constructor(container) {
        this.container = container;
        Object.assign(this, createOrthographicSceneHost(container, {
            cameraBounds: [-5, 5, 3, -3, 0.08, 5000],
            cameraTarget: [0, 0, 0],
            cameraOffset: [6.7, 4.9, 6.5],
            cameraDistance: 2000,
            getFrustum: aspect => ({ halfHeight: FRUSTUM_HEIGHT * 0.5, halfWidth: FRUSTUM_HEIGHT * 0.5 * aspect }),
            render: () => this.render()
        }));
        this.resize();
    }

    render() { this.renderer.render(this.scene, this.camera); }

    update(data) {
        if (!data) return;
        if (data.key === this.dataKey) { this.render(); return; }
        const geometryKey = `${data.mode}|${data.geometryKey}`;
        const traceKey = `${geometryKey}|trace:${state.graphTraceEnabled ? 1 : 0}`;
        const selectionKey = data.mode !== 'single' ? `${geometryKey}|selection:${data.selectionKey}|box:${state.graphFocusBoxEnabled ? 1 : 0}` : `${geometryKey}|selection:off`;
        const fourierKey = state.graphFourierEnabled
            ? [geometryKey, state.laplaceFrequency, state.laplaceAmplitude, state.laplaceTimeWindow, state.laplaceSamples, state.laplaceOmega, state.laplaceAnimationTime].join('|')
            : `${geometryKey}|fourier:off`;

        this.dataKey = data.key;
        if (geometryKey !== this.geometryKey) {
            disposeThreeObject(this.contentGroup);
            this.scene.remove(this.contentGroup);
            this.contentGroup = new THREE.Group();
            this.baseGroup = new THREE.Group();
            this.traceGroup = new THREE.Group();
            this.selectionGroup = new THREE.Group();
            this.fourierGroup = new THREE.Group();
            this.contentGroup.add(this.baseGroup, this.traceGroup, this.selectionGroup, this.fourierGroup);
            this.scene.add(this.contentGroup);
            this.#buildBase(this.baseGroup, data);
            this.#buildTrace(this.traceGroup, data);
            this.#buildSelection(this.selectionGroup, data);
            this.#buildFourier(this.fourierGroup, data);
        } else {
            const rebuild = (key, curKey, prop, fn) => {
                if (key === curKey) return;
                if (this[prop]) { disposeThreeObject(this[prop]); this.contentGroup.remove(this[prop]); }
                this[prop] = new THREE.Group();
                this.contentGroup.add(this[prop]);
                fn(this[prop], data);
            };
            rebuild(traceKey, this.traceKey, 'traceGroup', (g, d) => this.#buildTrace(g, d));
            rebuild(selectionKey, this.selectionKey, 'selectionGroup', (g, d) => this.#buildSelection(g, d));
            rebuild(fourierKey, this.fourierKey, 'fourierGroup', (g, d) => this.#buildFourier(g, d));
        }
        this.geometryKey = geometryKey;
        this.traceKey = traceKey;
        this.selectionKey = selectionKey;
        this.fourierKey = fourierKey;
        this.render();
    }

    #buildBase(group, data) {
        if (data.mode === 'locked-grid') return this.#addLockedGridBase(group, data);
        if (data.mode === 'grid') return this.#addFullGridBase(group, data);
        this.#addReferenceFrame(group, data);
        this.#addCurves(group, data);
    }

    #buildTrace(group, data) {
        if (!state.graphTraceEnabled || data.mode === 'locked-grid') return;
        if (data.mode === 'grid') {
            const segs = [], centerIdx = (data.curves.length - 1) * 0.5;
            data.curves.forEach((c, i) => appendPolylineSegments(segs, graphPointsForSamples(c.samples, c, 'trace', (i - centerIdx) * FULL_GRID_FRAME_SPACING)));
            addLineSegments(group, segs, { color: TRACE_COLOR, opacity: 0.5 });
        } else {
            addSegmentedTube(group, graphPointsForSamples(data.samples, data, 'trace'), {
                color: TRACE_COLOR, radius: TRACE_RADIUS, opacity: 0.54, glowRadius: TRACE_RADIUS * 2.4, glowOpacity: 0.08,
                emissive: 0x35415d, emissiveIntensity: 0.2, roughness: 0.5, metalness: 0
            });
        }
    }

    #buildSelection(group, data) {
        if (!state.graphFocusBoxEnabled) return;
        if (data.mode === 'locked-grid') {
            const pts = [
                ...connectedGraphPointsForSamples(data.lockedCurve.samples, data.lockedCurve, 're'),
                ...connectedGraphPointsForSamples(data.lockedCurve.samples, data.lockedCurve, 'im')
            ].filter(Boolean);
            if (pts.length < 2) return;
            const bounds = new THREE.Box3().setFromPoints(pts).expandByScalar(0.22);
            const size = bounds.getSize(new THREE.Vector3()).max(new THREE.Vector3(0.12, 0.12, 0.12));
            addFocusBox(group, size, bounds.getCenter(new THREE.Vector3()), FOCUS_BOX_COLOR, 0.018, 0.22);
        } else if (data.mode === 'grid' && data.selectedCurveIndex >= 0) {
            const laneZ = (data.selectedCurveIndex - (data.curves.length - 1) * 0.5) * FULL_GRID_FRAME_SPACING;
            addFocusBox(group, new THREE.Vector3(INPUT_AXIS_HALF * 2 + 0.5, OUTPUT_AXIS_HALF * 2 + 0.5, DEPTH_AXIS_HALF * 2 + 0.5), new THREE.Vector3(0, 0, laneZ), 0x8ed8ff, 0.025, 0.14);
        }
    }

    #addFullGridBase(group, data) {
        const x0 = -INPUT_AXIS_HALF, x1 = INPUT_AXIS_HALF, y0 = -OUTPUT_AXIS_HALF, y1 = OUTPUT_AXIS_HALF, z0 = -DEPTH_AXIS_HALF, z1 = DEPTH_AXIS_HALF;
        const centerIdx = (data.curves.length - 1) * 0.5;
        const inputAxes = [], reAxes = [], imAxes = [], reGrid = [], imGrid = [], inputTicks = [], reCurves = [], imCurves = [];

        data.curves.forEach((curve, i) => {
            const z = (i - centerIdx) * FULL_GRID_FRAME_SPACING;
            inputAxes.push([new THREE.Vector3(x0, 0, z), new THREE.Vector3(x1, 0, z)]);
            reAxes.push([new THREE.Vector3(x0, y0, z), new THREE.Vector3(x0, y1, z)]);
            imAxes.push([new THREE.Vector3(x0, 0, z + z0), new THREE.Vector3(x0, 0, z + z1)]);
            for (let k = 0; k <= 8; k++) {
                const x = lerp(x0, x1, k / 8);
                reGrid.push([new THREE.Vector3(x, y0, z), new THREE.Vector3(x, y1, z)]);
                imGrid.push([new THREE.Vector3(x, 0, z + z0), new THREE.Vector3(x, 0, z + z1)]);
            }
            [-1, -0.5, 0, 0.5, 1].forEach(r => {
                reGrid.push([new THREE.Vector3(x0, r * OUTPUT_AXIS_HALF, z), new THREE.Vector3(x1, r * OUTPUT_AXIS_HALF, z)]);
                imGrid.push([new THREE.Vector3(x0, 0, z + r * DEPTH_AXIS_HALF), new THREE.Vector3(x1, 0, z + r * DEPTH_AXIS_HALF)]);
            });
            const ticks = Math.min(MAX_TICK_LABELS, curve.samples.length);
            for (let k = 0; k < ticks; k++) {
                const sIdx = ticks === 1 ? 0 : Math.round((curve.samples.length - 1) * (k / (ticks - 1)));
                const x = lerp(x0, x1, curve.samples[sIdx].t);
                inputTicks.push([new THREE.Vector3(x, -0.07, z), new THREE.Vector3(x, 0.07, z)]);
            }
            appendPolylineSegments(reCurves, graphPointsForSamples(curve.samples, curve, 're', z));
            appendPolylineSegments(imCurves, graphPointsForSamples(curve.samples, curve, 'im', z));
            addLabel(group, curve.label, new THREE.Vector3(0, y1 + 0.36, z), { color: 'rgba(235, 239, 250, 0.9)', height: 0.25, fontSize: 40 });
        });

        [
            [inputAxes, AXIS_COLOR, 0.54], [reAxes, RE_COLOR, 0.86], [imAxes, IM_COLOR, 0.86],
            [reGrid, RE_COLOR, 0.1], [imGrid, IM_COLOR, 0.09], [inputTicks, INPUT_TICK_COLOR, 0.46],
            [reCurves, RE_COLOR, 1], [imCurves, IM_COLOR, 1]
        ].forEach(([segs, color, opacity]) => addLineSegments(group, segs, { color, opacity }));

        if (data.curves.length) {
            const labelLane = (Math.floor(centerIdx) - centerIdx) * FULL_GRID_FRAME_SPACING;
            addLabel(group, 'Re', new THREE.Vector3(x0 - 0.3, y1 + 0.25, labelLane), { color: 'rgba(255, 222, 124, 0.9)', height: 0.24, fontSize: 42 });
            addLabel(group, 'Im', new THREE.Vector3(x0 - 0.3, 0, labelLane + z1 + 0.27), { color: 'rgba(122, 219, 236, 0.9)', height: 0.24, fontSize: 42 });
        }
    }

    #addLockedGridBase(group, data) {
        this.#addReferenceFrame(group, data);
        const crossingRe = [], crossingIm = [];
        data.curves.forEach(c => {
            if (!c.locked) {
                appendPolylineSegments(crossingRe, connectedGraphPointsForSamples(c.samples, c, 're'));
                appendPolylineSegments(crossingIm, connectedGraphPointsForSamples(c.samples, c, 'im'));
            }
        });
        addLineSegments(group, crossingRe, { color: RE_COLOR, opacity: 0.72 });
        addLineSegments(group, crossingIm, { color: IM_COLOR, opacity: 0.72 });
        this.#addCurves(group, data);

        const toPts = mode => data.intersections
            .map(ix => connectedGraphPointFor(ix, data.lockedCurve, mode))
            .filter(pt => isPointInGraphBox(pt, 0));
        const reIx = toPts('re'), imIx = toPts('im');
        addPointCloud(group, reIx, { color: RE_COLOR, size: 5, opacity: 0.92 });
        addPointCloud(group, imIx, { color: IM_COLOR, size: 5, opacity: 0.92 });
        addPointCloud(group, [...reIx, ...imIx], { color: INTERSECTION_COLOR, size: 2.4, opacity: 0.98 });
    }

    #addReferenceFrame(group, data) {
        const x0 = -INPUT_AXIS_HALF, x1 = INPUT_AXIS_HALF, y0 = -OUTPUT_AXIS_HALF, y1 = OUTPUT_AXIS_HALF, z0 = -DEPTH_AXIS_HALF, z1 = DEPTH_AXIS_HALF;
        const addPlane = (w, h, rotX, color, opacity) => {
            const m = new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshBasicMaterial({ color, transparent: true, opacity, side: THREE.DoubleSide, depthWrite: false }));
            m.rotation.x = rotX;
            group.add(m);
        };
        addPlane(INPUT_AXIS_HALF * 2, OUTPUT_AXIS_HALF * 2, 0, RE_COLOR, 0.025);
        addPlane(INPUT_AXIS_HALF * 2, DEPTH_AXIS_HALF * 2, Math.PI / 2, IM_COLOR, 0.022);

        addSoftLine(group, new THREE.Vector3(x0, 0, 0), new THREE.Vector3(x1, 0, 0), { color: AXIS_COLOR, radius: AXIS_RADIUS, opacity: 0.52, emissive: AXIS_COLOR, emissiveIntensity: 0.02, roughness: 0.72 });
        addSoftLine(group, new THREE.Vector3(x0, y0, 0), new THREE.Vector3(x0, y1, 0), { color: RE_COLOR, radius: AXIS_RADIUS, opacity: 0.92, emissive: RE_EMISSIVE, emissiveIntensity: 0.35 });
        addSoftLine(group, new THREE.Vector3(x0, 0, z0), new THREE.Vector3(x0, 0, z1), { color: IM_COLOR, radius: AXIS_RADIUS, opacity: 0.92, emissive: IM_EMISSIVE, emissiveIntensity: 0.35 });

        for (let i = 0; i <= 8; i++) {
            const x = lerp(x0, x1, i / 8);
            addSoftLine(group, new THREE.Vector3(x, y0, 0), new THREE.Vector3(x, y1, 0), { color: GRID_COLOR, radius: GRID_RADIUS, opacity: 0.16, roughness: 0.9 });
            addSoftLine(group, new THREE.Vector3(x, 0, z0), new THREE.Vector3(x, 0, z1), { color: GRID_COLOR, radius: GRID_RADIUS, opacity: 0.13, roughness: 0.9 });
        }
        [-1, -0.5, 0, 0.5, 1].forEach(r => {
            addSoftLine(group, new THREE.Vector3(x0, r * y1, 0), new THREE.Vector3(x1, r * y1, 0), { color: r === 0 ? RE_COLOR : GRID_COLOR, radius: r === 0 ? GRID_RADIUS * 1.35 : GRID_RADIUS, opacity: r === 0 ? 0.24 : 0.11, roughness: 0.9 });
            addSoftLine(group, new THREE.Vector3(x0, 0, r * z1), new THREE.Vector3(x1, 0, r * z1), { color: r === 0 ? IM_COLOR : GRID_COLOR, radius: r === 0 ? GRID_RADIUS * 1.35 : GRID_RADIUS, opacity: r === 0 ? 0.22 : 0.10, roughness: 0.9 });
        });

        const ticks = Math.min(MAX_TICK_LABELS, data.samples.length);
        for (let i = 0; i < ticks; i++) {
            const s = data.samples[ticks === 1 ? 0 : Math.round((data.samples.length - 1) * (i / (ticks - 1)))];
            const x = lerp(x0, x1, s.t);
            addSoftLine(group, new THREE.Vector3(x, -0.08, 0), new THREE.Vector3(x, 0.08, 0), { color: INPUT_TICK_COLOR, radius: GRID_RADIUS * 1.3, opacity: 0.54, roughness: 0.9 });
            addLabel(group, formatComplexPoint(s.input), new THREE.Vector3(x, -0.38, -0.32), { color: 'rgba(235, 239, 250, 0.74)', height: 0.22, fontSize: 34, weight: 500, maxWidth: 640 });
        }
        [-1, 0, 1].forEach(r => {
            addSoftLine(group, new THREE.Vector3(x0 - 0.08, r * y1, 0), new THREE.Vector3(x0 + 0.08, r * y1, 0), { color: RE_COLOR, radius: GRID_RADIUS * 1.25, opacity: 0.45, roughness: 0.85 });
            addSoftLine(group, new THREE.Vector3(x0, 0, r * z1 - 0.08), new THREE.Vector3(x0, 0, r * z1 + 0.08), { color: IM_COLOR, radius: GRID_RADIUS * 1.25, opacity: 0.45, roughness: 0.85 });
        });

        addLabel(group, data.axisLabel || 'Input z', new THREE.Vector3(x1 + 0.68, -0.16, 0), { height: 0.34, fontSize: 48 });
        addLabel(group, 'Re', new THREE.Vector3(x0 - 0.35, y1 + 0.38, 0), { color: 'rgba(255, 222, 124, 0.96)', height: 0.34, fontSize: 52 });
        addLabel(group, 'Im', new THREE.Vector3(x0 - 0.35, 0, z1 + 0.38), { color: 'rgba(122, 219, 236, 0.96)', height: 0.34, fontSize: 52 });
    }

    #addCurves(group, data) {
        addSegmentedTube(group, graphPointsForSamples(data.samples, data, 're'), { color: RE_COLOR, radius: CURVE_RADIUS, glowRadius: CURVE_RADIUS * 2.6, glowOpacity: 0.14, emissive: RE_EMISSIVE, emissiveIntensity: 0.48, roughness: 0.24 });
        addSegmentedTube(group, graphPointsForSamples(data.samples, data, 'im'), { color: IM_COLOR, radius: CURVE_RADIUS, glowRadius: CURVE_RADIUS * 2.6, glowOpacity: 0.13, emissive: IM_EMISSIVE, emissiveIntensity: 0.48, roughness: 0.24 });
    }

    #buildFourier(group, data) {
        if (!state.graphFourierEnabled || data.mode === 'locked-grid') return;
        const isGrid = data.mode === 'grid';
        const items = isGrid ? data.curves : [data];
        const centerIdx = (items.length - 1) * 0.5;
        const gradCache = new Map();
        const rings = [], windingPath = [], windingColors = [], spokes = [], samplePoints = [];
        const comVecs = [], arrows = [], connectors = [], activeGraph = [], origins = [], comPts = [], cursors = [];

        items.forEach((item, i) => {
            const z = isGrid ? (i - centerIdx) * FULL_GRID_FRAME_SPACING : 0;
            const reW = graphFourierWinding(item.samples, 're', item.fourierReScale);
            const imW = graphFourierWinding(item.samples, 'im', item.fourierImScale);
            const maxR = Math.max(0.18, Math.max(0.18, reW.maxRadius || 0) * FOURIER_RING_RADIUS, Math.max(0.18, imW.maxRadius || 0) * FOURIER_RING_RADIUS);
            const center = new THREE.Vector3(-INPUT_AXIS_HALF - maxR - 0.34, 0, z);
            origins.push(center);
            if (isGrid) connectors.push([new THREE.Vector3(center.x + maxR, 0, z), new THREE.Vector3(-INPUT_AXIS_HALF, 0, z)]);
            else {
                addSoftLine(group, new THREE.Vector3(center.x + maxR, 0, 0), new THREE.Vector3(-INPUT_AXIS_HALF, 0, 0), { color: AXIS_COLOR, radius: GRID_RADIUS, opacity: 0.36, roughness: 0.9 });
                addSphereMarker(group, center, 0x8eb8ff, 0.09, true, 0.18);
                addSphereMarker(group, center, 0xeaf1ff, 0.038);
            }

            [
                { winding: reW, plane: 're', label: 'F(Re)', color: 'rgba(255, 222, 124, 0.9)' },
                { winding: imW, plane: 'im', label: 'F(Im)', color: 'rgba(122, 219, 236, 0.9)' }
            ].forEach(({ winding, plane, label, color }) => {
                const radius = Math.max(0.18, winding.maxRadius || 0) * FOURIER_RING_RADIUS;
                const ring = ringPoints(center, radius, plane);
                if (isGrid) appendPolylineSegments(rings, ring);
                else {
                    addSegmentedTube(group, ring, { color: 0x96b4ff, radius: 0.024, opacity: 0.075, emissive: 0x96b4ff, emissiveIntensity: 0.2, roughness: 0.9, metalness: 0 });
                    addPolyline(group, ring, { color: 0xc8dcff, opacity: 0.32 });
                }

                const pts = winding.points.map(p => windingPointToVec(p, center, plane));
                const grads = windingGradient(pts.length, gradCache);
                for (let k = 1; k < pts.length; k++) { windingPath.push([pts[k - 1], pts[k]]); windingColors.push(grads[k - 1]); }
                const vStep = Math.max(1, Math.floor(pts.length / 50)), pStep = Math.max(1, Math.floor(pts.length / 90));
                for (let k = 0; k < pts.length; k += vStep) spokes.push([center, pts[k]]);
                for (let k = 0; k < pts.length; k += pStep) samplePoints.push(pts[k]);

                const integral = windingPointToVec(winding.integral, center, plane);
                if (isGrid) {
                    comPts.push(integral);
                    if (center.distanceToSquared(integral) > EPS) { comVecs.push([center, integral]); arrows.push(...lineArrowHeadSegments(center, integral, plane)); }
                } else {
                    if (center.distanceToSquared(integral) > EPS) {
                        addSoftLine(group, center, integral, { color: 0xffdc32, radius: 0.018, glowRadius: 0.048, glowOpacity: 0.14, opacity: 0.94, emissive: 0xffb400, emissiveIntensity: 0.5, roughness: 0.3 });
                        addArrowHead(group, center, integral);
                    }
                    addSphereMarker(group, integral, 0xffdc32, 0.13, true, 0.2);
                    addSphereMarker(group, integral, 0xffdc32, 0.055);
                    addLabel(group, label, plane === 're' ? new THREE.Vector3(center.x, center.y + radius + 0.2, center.z) : new THREE.Vector3(center.x, center.y, center.z + radius + 0.2), { color, height: 0.21, fontSize: 38 });
                }
            });

            const { progress, activeSamples, cursorSample } = graphFourierProgress(item);
            if (progress < 1 - EPS) {
                if (isGrid) {
                    appendPolylineSegments(activeGraph, graphPointsForSamples(activeSamples, item, 're', z));
                    appendPolylineSegments(activeGraph, graphPointsForSamples(activeSamples, item, 'im', z));
                } else {
                    addSegmentedPolyline(group, graphPointsForSamples(activeSamples, item, 're'), { color: 0xff7bcf, opacity: 0.68 });
                    addSegmentedPolyline(group, graphPointsForSamples(activeSamples, item, 'im'), { color: 0xff7bcf, opacity: 0.62 });
                }
            }
            [graphPointFor(cursorSample, item, 're', z), graphPointFor(cursorSample, item, 'im', z)]
                .filter(pt => isPointInGraphBox(pt, z))
                .forEach(pt => {
                if (isGrid) cursors.push(pt);
                else { addSphereMarker(group, pt, 0xff9add, 0.095, true, 0.18); addSphereMarker(group, pt, 0xff9add, 0.035); }
            });
        });

        addLineSegments(group, windingPath, { vertexColors: windingColors, opacity: 0.82 });
        addLineSegments(group, spokes, { color: 0x64b4ff, opacity: 0.24 });
        addPointCloud(group, samplePoints, { color: 0xff64c8, size: isGrid ? 6 : 7, opacity: 0.14 });
        addPointCloud(group, samplePoints, { color: 0xffa6df, size: isGrid ? 2.7 : 3.2, opacity: 0.94 });
        if (isGrid) {
            addLineSegments(group, rings, { color: 0xc8dcff, opacity: 0.32 });
            addLineSegments(group, comVecs, { color: 0xffdc32, opacity: 0.94 });
            addLineSegments(group, arrows, { color: 0xffdc32, opacity: 0.96 });
            addLineSegments(group, connectors, { color: AXIS_COLOR, opacity: 0.36 });
            addPointCloud(group, origins, { color: 0x8eb8ff, size: 7, opacity: 0.18 });
            addPointCloud(group, origins, { color: 0xeaf1ff, size: 3.2, opacity: 0.96 });
            addPointCloud(group, comPts, { color: 0xffdc32, size: 8, opacity: 0.2 });
            addPointCloud(group, comPts, { color: 0xffec8a, size: 3.6, opacity: 0.98 });
            addLineSegments(group, activeGraph, { color: 0xff7bcf, opacity: 0.65 });
            addPointCloud(group, cursors, { color: 0xff9add, size: 7, opacity: 0.2 });
            addPointCloud(group, cursors, { color: 0xffc1e8, size: 3, opacity: 0.96 });
        }
    }

    dispose() { this.disposeSceneHost(); }
}

export function drawTransformationGraph() {
    const container = context.controls.graph3DContainer;
    const active = graphModeActive() && isGraphViewSupported();
    if (!active || !container) {
        if (!active) disposeTransformationGraphRenderer();
        return;
    }
    const data = buildTransformationGraphData();
    if (!data) return;
    if (data.finiteCount === 0) {
        activeGraphRenderer?.dispose();
        activeGraphRenderer = null;
        container.replaceChildren();
        return;
    }
    if (!activeGraphRenderer) activeGraphRenderer = new TransformationGraphRenderer(container);
    activeGraphRenderer.update(data);
}

export const resizeTransformationGraphRenderer = () => activeGraphRenderer?.resize();

export function disposeTransformationGraphRenderer() {
    cancelComputeChannel('graph-3d');
    graphDataCache = null;
    fullGridDataCache = null;
    activeGraphRenderer?.dispose();
    activeGraphRenderer = null;
}
