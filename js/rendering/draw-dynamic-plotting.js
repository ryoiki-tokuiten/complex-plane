import { state } from '../store/state.js';
import { formatDynamicValue, getDynamicPlotResult, isDynamicAggregateActive } from '../analysis/dynamic-plotting.js';
import { mapToCanvasCoords } from '../utils/canvas-utils.js';
import { requireFiniteNumber, requireInteger, isFiniteComplex } from '../utils/numeric-contracts.js';

const COLORS = Object.freeze({
    input: '#78a6c8', term: '#d8dee9', partial: 'rgba(167, 139, 250, 0.58)',
    vector: 'rgba(196, 181, 253, 0.42)', final: '#5fc7a0', invalid: '#fb7185'
});
const POINT_RADIUS = 3;

function drawMarker(ctx, planeParams, value, { radius = POINT_RADIUS, color = COLORS.term, variant = 'solid' } = {}) {
    if (!isFiniteComplex(value)) return;
    const pt = mapToCanvasCoords(value.re, value.im, planeParams);
    ctx.save();
    ctx.beginPath();
    ctx.arc(pt.x, pt.y, radius, 0, 2 * Math.PI);
    if (variant !== 'outline') { ctx.fillStyle = color; ctx.fill(); }
    ctx.lineWidth = variant === 'outline' ? 1.35 : 1;
    ctx.strokeStyle = variant === 'outline' ? color : 'rgba(10, 13, 22, 0.82)';
    ctx.stroke();
    if (variant === 'final') {
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, radius + 2.2, 0, 2 * Math.PI);
        ctx.lineWidth = 1.1;
        ctx.strokeStyle = 'rgba(95, 199, 160, 0.58)';
        ctx.stroke();
    }
    ctx.restore();
}

function drawPartialPath(ctx, planeParams, points) {
    if (!Array.isArray(points) || points.length < 2) return;
    ctx.save();
    ctx.strokeStyle = COLORS.partial;
    ctx.lineWidth = 1.5;
    ctx.globalAlpha = 0.9;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    let open = false;
    ctx.beginPath();
    for (const v of points) {
        if (!isFiniteComplex(v)) {
            if (open) ctx.stroke();
            ctx.beginPath();
            open = false;
            continue;
        }
        const pt = mapToCanvasCoords(v.re, v.im, planeParams);
        if (!open) { ctx.moveTo(pt.x, pt.y); open = true; }
        else ctx.lineTo(pt.x, pt.y);
    }
    if (open) ctx.stroke();
    ctx.restore();
}

function drawArrow(ctx, planeParams, from, to, color = COLORS.vector) {
    if (!isFiniteComplex(from) || !isFiniteComplex(to)) return;
    const s = mapToCanvasCoords(from.re, from.im, planeParams);
    const e = mapToCanvasCoords(to.re, to.im, planeParams);
    const dx = e.x - s.x, dy = e.y - s.y, len = Math.hypot(dx, dy);
    if (len < 2) return;
    const ux = dx / len, uy = dy / len, hl = Math.min(9, Math.max(4, len * 0.18)), hw = hl * 0.55;
    ctx.save();
    ctx.strokeStyle = ctx.fillStyle = color;
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.moveTo(s.x, s.y); ctx.lineTo(e.x, e.y);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(e.x, e.y);
    ctx.lineTo(e.x - ux * hl - uy * hw, e.y - uy * hl + ux * hw);
    ctx.lineTo(e.x - ux * hl + uy * hw, e.y - uy * hl - ux * hw);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
}

function drawInvalid(ctx, planeParams, value) {
    if (!isFiniteComplex(value)) return;
    const pt = mapToCanvasCoords(value.re, value.im, planeParams), r = POINT_RADIUS + 1;
    ctx.save();
    ctx.strokeStyle = COLORS.invalid;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(pt.x - r, pt.y - r); ctx.lineTo(pt.x + r, pt.y + r);
    ctx.moveTo(pt.x + r, pt.y - r); ctx.lineTo(pt.x - r, pt.y + r);
    ctx.stroke();
    ctx.restore();
}

const partialValue = s => (state.dynamicPlotting.productView === 'normalized' && s.partial?.normalized) ? s.partial.normalized : (s.partial?.value || null);
const drawFinalMarker = (ctx, p, val) => drawMarker(ctx, p, val, { color: COLORS.final, radius: POINT_RADIUS + 1.2, variant: 'final' });

function drawSamplesAndReduction(ctx, planeParams, samples, reduction) {
    for (const s of samples) {
        if (s.status !== 'valid') drawInvalid(ctx, planeParams, s.termValue);
        else drawMarker(ctx, planeParams, s.termValue);
    }
    if (reduction.kind === 'none') return;
    const partials = samples.map(partialValue);
    drawPartialPath(ctx, planeParams, partials);
    if (reduction.kind === 'sum') {
        let prev = { re: 0, im: 0 };
        for (const cur of partials) {
            if (isFiniteComplex(cur)) { drawArrow(ctx, planeParams, prev, cur); prev = cur; }
        }
    }
    const final = [...partials].reverse().find(isFiniteComplex);
    if (final) drawFinalMarker(ctx, planeParams, final);
}

export function drawDynamicZPlane(ctx, planeParams) {
    if (!state.dynamicPlotting?.enabled) return;
    const result = getDynamicPlotResult();
    if (!result) return;
    for (const s of result.visibleSamples) {
        if (s.status !== 'valid') drawInvalid(ctx, planeParams, s.inputPoint);
        drawMarker(ctx, planeParams, s.inputPoint, { color: COLORS.input, variant: 'outline' });
    }
}

export function drawDynamicWPlane(ctx, planeParams, transform, stageIndex = 0) {
    if (!state.dynamicPlotting?.enabled) return;
    if (isDynamicAggregateActive()) {
        const result = getDynamicPlotResult({ stageIndex });
        if (!result) return;
        if (stageIndex === 0) drawSamplesAndReduction(ctx, planeParams, result.visibleSamples, result.reduction);
        const s = result.aggregateParameter;
        const val = typeof transform === 'function' ? transform(s.re, s.im) : result.reduction.finalValue;
        if (isFiniteComplex(val)) drawFinalMarker(ctx, planeParams, val);
    } else {
        const result = getDynamicPlotResult({ transform, stageIndex });
        if (result) drawSamplesAndReduction(ctx, planeParams, result.visibleSamples, result.reduction);
    }
}

export function findNearestDynamicSample(worldPoint, plane = 'z', options = {}) {
    if (!state.dynamicPlotting?.enabled || !isFiniteComplex(worldPoint)) return null;
    const result = getDynamicPlotResult({
        transform: plane === 'w' && !isDynamicAggregateActive() ? options.transform : undefined,
        stageIndex: options.stageIndex === undefined ? 0 : requireInteger(options.stageIndex, 'Dynamic sample stage')
    });
    if (!result) return null;

    const span = requireFiniteNumber(options.worldSpan, 'Dynamic sample world span');
    const pixelWidth = requireFiniteNumber(options.pixelWidth, 'Dynamic sample pixel width');
    if (span <= 0 || pixelWidth <= 0) throw new Error('Dynamic sample span and pixel width must be positive.');
    const tolerance = options.tolerance === undefined ? (span / pixelWidth) * 10 : requireFiniteNumber(options.tolerance, 'Dynamic sample tolerance');
    if (tolerance < 0) throw new Error('Dynamic sample tolerance must be non-negative.');
    const tolSq = tolerance * tolerance;

    let best = null, bestSq = Infinity;
    for (const s of result.visibleSamples) {
        for (const v of plane === 'z' ? [s.inputPoint] : [s.termValue, partialValue(s)]) {
            if (!isFiniteComplex(v)) continue;
            const dSq = (v.re - worldPoint.re) ** 2 + (v.im - worldPoint.im) ** 2;
            if (dSq <= tolSq && dSq < bestSq) { bestSq = dSq; best = s; }
        }
    }
    return best;
}

export function formatDynamicSampleTooltip(sample) {
    if (!sample) return '';
    const lines = [
        '<b>Dynamic Plotting</b>',
        `j = ${sample.ordinal}`,
        `d = ${formatDynamicValue(sample.domainValue)}`,
        `z = ${formatDynamicValue(sample.inputPoint)}`
    ];
    if (sample.termValue) lines.push(`a_j = ${formatDynamicValue(sample.termValue)}`);
    if (sample.partial?.value) lines.push(`partial = ${formatDynamicValue(sample.partial.value)}`);
    if (sample.status !== 'valid') lines.push(`status = ${sample.status}`);
    if (sample.error) lines.push(sample.error);
    return lines.join('<br>');
}
