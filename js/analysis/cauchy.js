import { state } from '../store/state.js';
import { runtime } from '../store/runtime.js';
import { nativeOptionsForActiveMap } from '../native/map-runtime.js';
import { resolveActiveMap } from '../math/active-map.js';
import { classifyNativeContourSingularities, generateNativeContourPoints } from '../native/complex-engine.js';
import { queryComputeChannel, cancelComputeChannel } from '../native/compute-scheduler.js';
import { NUM_INTEGRAL_STEPS, RESIDUE_CALC_EPSILON_RADIUS, RESIDUE_BOUNDARY_CHECK_FACTOR } from '../constants/numerical.js';
import { buildInputShapeGeometryConfig, generateInputShapePointSets } from '../rendering/shape-generators.js';

let cauchyDisplay = { key: null, text: '', html: null, hidden: true };
let windingDisplay = '';
let cauchyCache = null;

const fmt = (value, digits) => (Math.abs(value) < 0.5 * 10 ** -digits ? 0 : value).toFixed(digits);
const fmtC = (z, digits) => {
    const im = Math.abs(z.im) < 0.5 * 10 ** -digits ? 0 : z.im;
    return `${fmt(z.re, digits)} ${im < 0 ? '-' : '+'} ${fmt(Math.abs(im), digits)}i`;
};
const listKey = vals => Array.isArray(vals)
    ? vals.map(v => [v?.re, v?.im, v?.type, v?.order, v?.residue?.re, v?.residue?.im].join(':')).join(';')
    : '';

export const getCauchyDisplay = () => cauchyDisplay;
export const getWindingDisplay = () => windingDisplay;

export function isPointInsideContour(point, contourType, params) {
    if (!point || !params) throw new Error('Contour classification requires a point and parameters.');
    const polygons = contourType === 'contours'
        ? (Array.isArray(params.contours) ? params.contours : (() => { throw new Error('Contour collections require a contours array.'); })())
        : contourType === 'contour'
            ? (Array.isArray(params.points) ? [params.points] : (() => { throw new Error('Polygon contours require a points array.'); })())
            : [];
    const results = classifyNativeContourSingularities(contourType, params, polygons, 0, [point]);
    if (!results[0]) throw new Error('Native contour classification returned no result.');
    return results[0].inside;
}

export function resolveCauchyContour(st, { planeParams = null, curvePoints = NUM_INTEGRAL_STEPS } = {}) {
    if (st.currentInputShape === 'circle') {
        if (st.circleR <= 0) return { valid: false, error: 'invalid-circle-radius', message: 'Cauchy mode: Circle radius must be positive.' };
        const params = { cx: st.a0, cy: st.b0, r: st.circleR };
        return {
            type: 'circle', params, valid: true,
            pointSets: curvePoints ? [generateNativeContourPoints('circle', { type: 'circle', ...params }, curvePoints)] : null
        };
    }
    if (st.currentInputShape === 'arbitrary') {
        if (!st.arbitraryShapeClosed) return { valid: false, error: 'open-arbitrary-shape', message: 'Cauchy mode: Close the arbitrary shape before integrating.' };
        const contours = generateInputShapePointSets(buildInputShapeGeometryConfig(planeParams, {
            currentInputShape: 'arbitrary', ...(curvePoints ? { curvePoints } : {})
        })).map(s => s.points).filter(pts => pts.length >= 4);
        if (!contours.length || contours.some(pts => pts.some(p => !Number.isFinite(p?.re) || !Number.isFinite(p?.im)))) {
            return { valid: false, error: 'invalid-arbitrary-shape', message: 'Cauchy mode: Draw or enter finite closed shapes C.' };
        }
        return { type: 'contours', params: { contours }, pointSets: contours, valid: true };
    }
    return { valid: false, error: 'unsupported-shape', message: 'Cauchy mode: Select Circle or Arbitrary Shape.' };
}

function contourDescriptor(resolved) {
    return resolved.type === 'contours'
        ? { type: 'contours', contours: resolved.pointSets }
        : { type: resolved.type, ...resolved.params };
}

export function performCauchyAnalysis() {
    const isZPlanar = !(state.manifold3dViewEnabled && state.manifoldTransformationEnabled);
    const active = state.cauchyIntegralModeEnabled && isZPlanar;
    const analysisKey = active ? [
        1, resolveActiveMap().signature, state.currentInputShape,
        state.a0, state.b0, state.circleR, state.arbitraryShapeMode,
        state.arbitraryShapeExpression, state.arbitraryShapeTMin, state.arbitraryShapeTMax,
        listKey(state.arbitraryShapePoints), state.arbitraryShapeClosed ? 1 : 0,
        state.showZerosPoles ? 1 : 0, listKey(state.poles)
    ].join('|') : `inactive:${isZPlanar ? 1 : 0}`;
    const inputKey = `${analysisKey}|active:${active ? 1 : 0}`;

    const publishDisplay = (key, { text = null, html = null, hidden = false } = {}) => {
        if (cauchyDisplay.key === key && cauchyDisplay.hidden === hidden) return;
        cauchyDisplay = { key, text: text || '', html, hidden };
    };
    if (cauchyCache?.inputKey === inputKey) { publishDisplay(cauchyCache.outputKey, cauchyCache.result); return; }
    const publish = (outputKey, result) => { cauchyCache = { inputKey, outputKey, result }; publishDisplay(outputKey, result); };

    if (!active) { cancelComputeChannel('cauchy'); publish(`${analysisKey}|hidden`, { hidden: true }); return; }
    const resolved = resolveCauchyContour(state, { curvePoints: NUM_INTEGRAL_STEPS });
    if (!resolved.valid) { publish(`${analysisKey}|${resolved.error}`, { text: resolved.message }); return; }

    const map = nativeOptionsForActiveMap(resolveActiveMap());
    const pointSets = resolved.pointSets;
    if (!pointSets?.[0]?.length) { publish(`${analysisKey}|empty-contour`, { text: 'Error generating contour points for C.' }); return; }

    const intRes = queryComputeChannel('cauchy', analysisKey, 'computeCauchyIntegralTask', [{
        map, pointSets, maxSteps: NUM_INTEGRAL_STEPS * 128 + 1
    }]);
    if (!intRes.ready || !intRes.value) return;
    const integral = intRes.value.integral;
    let html = `∮<sub>C</sub> f(z)dz ≈ ${integral ? fmtC(integral, 3) : 'N/A (integral did not converge on C)'}`;

    if (state.showZerosPoles && Array.isArray(state.poles) && state.poles.length > 0) {
        const params = contourDescriptor(resolved);
        let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
        for (const set of pointSets) for (const p of set) {
            if (p.re < minX) minX = p.re; if (p.re > maxX) maxX = p.re;
            if (p.im < minY) minY = p.im; if (p.im > maxY) maxY = p.im;
        }
        const contourSpan = Math.max(1e-12, maxX - minX, maxY - minY);
        const eps = Math.min(RESIDUE_CALC_EPSILON_RADIUS * RESIDUE_BOUNDARY_CHECK_FACTOR, contourSpan * 1e-3);
        const classes = classifyNativeContourSingularities(params.type, params, pointSets, eps, state.poles);
        const inside = [];
        let tooClose = false;
        classes.forEach((cls, i) => {
            if (cls.inside) { if (cls.safeForResidue) inside.push(state.poles[i]); else tooClose = true; }
        });

        if (inside.length > 0) {
            let sumRes = { re: 0, im: 0 }, hasEssential = false;
            html += `<br/>Singularities inside C: ${inside.length}`;
            for (const pole of inside) {
                if (pole.type === 'essential') {
                    hasEssential = true;
                    html += `<br/>&nbsp;&nbsp;Essential singularity at z = ${fmtC(pole, 2)}`;
                } else if (pole.type === 'pole') {
                    const ord = pole.order !== 'unknown' && pole.order !== null ? `(order: ${pole.order})` : '';
                    html += `<br/>&nbsp;&nbsp;Pole at z = ${fmtC(pole, 2)} ${ord}`;
                    if (!pole.residue || !Number.isFinite(pole.residue.re) || !Number.isFinite(pole.residue.im)) {
                        hasEssential = true;
                        html += ` &nbsp;&nbsp;Res ≈ N/A`;
                    } else {
                        sumRes = { re: sumRes.re + pole.residue.re, im: sumRes.im + pole.residue.im };
                        html += ` &nbsp;&nbsp;Res ≈ ${fmtC(pole.residue, 2)}`;
                    }
                } else if (pole.type === 'branch_point') {
                    hasEssential = true;
                    html += `<br/>&nbsp;&nbsp;Branch point at z = ${fmtC(pole, 2)} (Residue theorem may not directly apply or needs careful branch cut handling).`;
                } else {
                    html += `<br/>&nbsp;&nbsp;Singularity at z = ${fmtC(pole, 2)} (type: ${pole.type || 'unknown'})`;
                }
            }
            html += hasEssential
                ? `<br/>2πi ΣRes: N/A (Presence of essential singularity or branch point; theorem requires careful application).`
                : `<br/>2πi ΣRes ≈ ${fmtC({ re: -2 * Math.PI * sumRes.im, im: 2 * Math.PI * sumRes.re }, 3)}`;
            if (tooClose) html += ` (Some singularities inside C are too close to contour for individual residue calc).`;
        } else {
            html += `<br/>No singularities found sufficiently inside C for residue calculation.`;
            if (tooClose || state.poles.some(p => isPointInsideContour(p, params.type, params))) {
                html += ` (Some poles may be too close to contour or on it).`;
            }
        }
    } else {
        html += state.showZerosPoles ? `<br/>No poles identified in view.` : `<br/>(Enable 'Show Zeros/Poles' for Residue Theorem)`;
    }

    publish(analysisKey, { html });
}

export function updateWindingNumberDisplay() {
    windingDisplay = '';
    const wIsPlanar = !state.manifold3dViewEnabled;
    let pts = null, params = null;
    if (wIsPlanar && (state.cauchyIntegralModeEnabled || (state.currentFunction === 'polynomial' && state.currentInputShape === 'circle'))) {
        const resolved = resolveCauchyContour(state, { curvePoints: 150 });
        if (resolved.valid) {
            pts = resolved.type === 'contours' ? resolved.pointSets.flatMap((p, i) => (i ? [null, ...p] : p)) : resolved.pointSets[0];
            params = contourDescriptor(resolved);
        }
    }

    if (!pts || pts.length <= 1) { runtime.rendering.previousWindingNumber = null; return; }

    const activeMap = resolveActiveMap();
    const wKey = [
        activeMap.signature, state.currentInputShape, state.a0, state.b0, state.circleR,
        state.arbitraryShapeMode, state.arbitraryShapeExpression,
        state.arbitraryShapeTMin, state.arbitraryShapeTMax,
        listKey(state.arbitraryShapePoints), pts.length
    ].join('|');
    const wRes = queryComputeChannel('winding', wKey, 'analyzeNativeContour', [nativeOptionsForActiveMap(activeMap), pts]);
    if (!wRes.ready || !wRes.value) return;
    const analysis = wRes.value;
    const hasNaN = !!(analysis.status & 1), crossesOrigin = !!(analysis.status & 2);
    const w = crossesOrigin ? 'N/A (f(C) intersects w=0)' : hasNaN ? 'N/A (f(z) undefined on C)' : Math.round(analysis.winding);

    let argText = '';
    if (state.cauchyIntegralModeEnabled && state.showZerosPoles && state.zeros && state.poles && typeof w === 'number') {
        const sumInside = list => list.reduce((acc, item) => acc + (isPointInsideContour(item, params.type, params) ? (item.order ?? 1) : 0), 0);
        const zIn = sumInside(state.zeros), pIn = sumInside(state.poles);
        argText = ` (Z-P in C = ${zIn}-${pIn} = ${zIn - pIn})`;
    }
    windingDisplay = `W(f(C),0): ${w}${argText}`;
    if (typeof w === 'number' && runtime.rendering.previousWindingNumber !== null && w !== runtime.rendering.previousWindingNumber) {
        runtime.rendering.wOriginGlowTime = Date.now();
    }
    runtime.rendering.previousWindingNumber = typeof w === 'number' ? w : null;
}
