import { getCanvasAxesColor, getCanvasTextColor, getCanvasGridColors } from '../frontend/theme.js';
import { COLOR_ZERO_MARKER, COLOR_POLE_MARKER, COLOR_POLE_INSIDE_CONTOUR_MARKER } from '../constants/colors.js';
import { TWO_PI } from '../constants/numerical.js';
import { LINE_WIDTH_THIN, LINE_WIDTH_NORMAL, LINE_WIDTH_THICK } from '../constants/rendering.js';
import { isPointInsideContour, resolveCauchyContour } from '../analysis/cauchy.js';
import { mapToCanvasCoords } from '../utils/canvas-utils.js';
import { state } from '../store/state.js';
import { requireFiniteNumber, requireVisibleViewport } from '../utils/numeric-contracts.js';

export function withSavedContext(ctx, draw) {
    ctx.save();
    try { return draw(); } finally { ctx.restore(); }
}

export function drawCircleMarker(ctx, point, radius, fillStyle, strokeStyle = null, lineWidth = 1) {
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return;
    ctx.beginPath();
    ctx.arc(point.x, point.y, radius, 0, TWO_PI);
    if (fillStyle) { ctx.fillStyle = fillStyle; ctx.fill(); }
    if (strokeStyle) { ctx.strokeStyle = strokeStyle; ctx.lineWidth = lineWidth; ctx.stroke(); }
}

export function drawZerosAndPolesMarkers(ctx, planeParams) {
    let contour = null;
    if (state.cauchyIntegralModeEnabled && !(state.manifold3dViewEnabled && state.manifoldTransformationEnabled)) {
        const resolved = resolveCauchyContour(state, { planeParams, curvePoints: 0 });
        if (resolved.valid) contour = { type: resolved.type, params: resolved.params };
    }
    for (const zero of state.zeros) {
        const pt = mapToCanvasCoords(zero.re, zero.im, planeParams);
        drawCircleMarker(ctx, pt, 5, COLOR_ZERO_MARKER, 'rgba(150, 0, 0, 0.8)', LINE_WIDTH_THIN);
    }
    for (const pole of state.poles) {
        const pt = mapToCanvasCoords(pole.re, pole.im, planeParams);
        const inside = contour && isPointInsideContour(pole, contour.type, contour.params);
        const r = inside ? 5 : 4;
        ctx.strokeStyle = inside ? COLOR_POLE_INSIDE_CONTOUR_MARKER : COLOR_POLE_MARKER;
        ctx.lineWidth = inside ? LINE_WIDTH_THICK : 2;
        ctx.lineJoin = ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(pt.x - r, pt.y - r); ctx.lineTo(pt.x + r, pt.y + r);
        ctx.moveTo(pt.x + r, pt.y - r); ctx.lineTo(pt.x - r, pt.y + r);
        ctx.stroke();
    }
}

export function drawCriticalPointMarker(ctx, canvasPoint, color) {
    withSavedContext(ctx, () => {
        ctx.fillStyle = color;
        ctx.strokeStyle = 'rgba(250, 250, 250, 0.85)';
        ctx.lineWidth = LINE_WIDTH_NORMAL;
        ctx.lineJoin = ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(canvasPoint.x, canvasPoint.y - 5);
        ctx.lineTo(canvasPoint.x + 4, canvasPoint.y);
        ctx.lineTo(canvasPoint.x, canvasPoint.y + 5);
        ctx.lineTo(canvasPoint.x - 4, canvasPoint.y);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
    });
}


export function hslToRgb(h, s, l) {
    h = requireFiniteNumber(h, 'HSL hue');
    s = requireFiniteNumber(s, 'HSL saturation');
    l = requireFiniteNumber(l, 'HSL lightness');
    let r = l, g = l, b = l;
    if (s !== 0) {
        const hue2rgb = (p, q, t) => {
            if (t < 0) t += 1;
            if (t > 1) t -= 1;
            if (t < 1 / 6) return p + (q - p) * 6 * t;
            if (t < 1 / 2) return q;
            if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
            return p;
        };
        const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
        const p = 2 * l - q;
        r = hue2rgb(p, q, h + 1 / 3);
        g = hue2rgb(p, q, h);
        b = hue2rgb(p, q, h - 1 / 3);
    }
    const rgb = [Math.round(r * 255), Math.round(g * 255), Math.round(b * 255)];
    [rgb.r, rgb.g, rgb.b] = rgb;
    return rgb;
}

export function calculateGridStep(span, targetCount = 10) {
    span = requireFiniteNumber(span, 'Grid span');
    targetCount = requireFiniteNumber(targetCount, 'Grid target count');
    if (span <= 0 || targetCount <= 0) throw new Error('Grid span and target count must be positive.');
    const rawStep = span / targetCount;
    const base = Math.pow(10, Math.floor(Math.log10(rawStep)));
    const ratio = rawStep / base;
    const step = ratio < 1.5 ? 1 : ratio < 3 ? 2 : ratio < 7 ? 5 : 10;
    return Math.max(Number.MIN_VALUE, step * base);
}

function axisStepRange(range, step, limit) {
    const start = Math.ceil(range[0] / step) * step;
    const end = Math.floor(range[1] / step) * step;
    const raw = (end - start) / step;
    const maxIdx = Number.isFinite(raw) && raw >= 0 ? Math.min(limit, Math.floor(raw + 1e-6)) : -1;
    return { start, maxIdx };
}

function drawAxisGridLines(ctx, params, range, step, color, isVertical) {
    const { start, maxIdx } = axisStepRange(range, step, 256);
    const maxAbs = Math.max(Math.abs(range[0]), Math.abs(range[1])) + step;
    ctx.strokeStyle = color;
    ctx.beginPath();
    for (let i = 0; i <= maxIdx; i++) {
        const v = start + i * step;
        if (Math.abs(v) > maxAbs && v !== 0) continue;
        if (isVertical) {
            const x = mapToCanvasCoords(v, 0, params).x;
            ctx.moveTo(x, 0);
            ctx.lineTo(x, params.height);
        } else {
            const y = mapToCanvasCoords(0, v, params).y;
            ctx.moveTo(0, y);
            ctx.lineTo(params.width, y);
        }
    }
    ctx.stroke();
}

function drawGridLines(ctx, params, stepX, stepY, verticalColor, horizontalColor) {
    const { currentVisXRange: xRange, currentVisYRange: yRange } = requireVisibleViewport(params, 'Canvas plane');
    ctx.save();
    ctx.lineWidth = 0.5;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    drawAxisGridLines(ctx, params, xRange, stepX, verticalColor, true);
    drawAxisGridLines(ctx, params, yRange, stepY, horizontalColor, false);
    ctx.restore();
}

const minorStepOf = step => Math.abs(step / Math.pow(10, Math.floor(Math.log10(step))) - 2) < 1e-6 ? step / 4 : step / 5;
const extractAlpha = (rgba, fallback) => {
    const m = rgba.match(/rgba\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*,\s*([\d.]+)\s*\)/);
    return m ? parseFloat(m[1]) : fallback;
};
const fadeColor = (rgba, alpha, fade) => (fade > 0 ? rgba.replace(/[\d.]+\)$/, `${(alpha * fade).toFixed(3)})`) : 'rgba(0,0,0,0)');

export function drawGrid(ctx, params, options = {}) {
    const { currentVisXRange: xRange, currentVisYRange: yRange } = requireVisibleViewport(params, 'Canvas plane');
    const gridOpacity = state.backgroundGridOpacity ?? 1.0;
    if (gridOpacity <= 0) return;

    const targetCount = options.targetCount ?? requireFiniteNumber(state.gridDensity, 'Grid density');
    const stepX = calculateGridStep(xRange[1] - xRange[0], targetCount);
    const stepY = calculateGridStep(yRange[1] - yRange[0], targetCount);

    const defaults = getCanvasGridColors();
    const minorColor = options.minorColor ?? defaults.minorColor;
    const majorColor = options.majorColor ?? defaults.majorColor;
    const minorAlpha = Math.min(1, extractAlpha(minorColor, 0.15) * gridOpacity);
    const majorAlpha = Math.min(1, extractAlpha(majorColor, 0.3) * gridOpacity);

    const pxX = stepX * Math.abs(requireFiniteNumber(params.scale?.x, 'Canvas x scale'));
    const pxY = stepY * Math.abs(requireFiniteNumber(params.scale?.y, 'Canvas y scale'));
    const minorFadeX = Math.max(0, Math.min(1, (pxX - 45) / 45));
    const minorFadeY = Math.max(0, Math.min(1, (pxY - 45) / 45));
    const majorFadeX = Math.max(0, Math.min(1, (pxX - 15) / 20));
    const majorFadeY = Math.max(0, Math.min(1, (pxY - 15) / 20));

    if (minorFadeX > 0 || minorFadeY > 0) {
        drawGridLines(ctx, params, minorStepOf(stepX), minorStepOf(stepY), fadeColor(minorColor, minorAlpha, minorFadeX), fadeColor(minorColor, minorAlpha, minorFadeY));
    }
    if (majorFadeX > 0 || majorFadeY > 0) {
        drawGridLines(ctx, params, stepX, stepY, fadeColor(majorColor, majorAlpha, majorFadeX), fadeColor(majorColor, majorAlpha, majorFadeY));
    }
}

function normalizeAxesOptions(labelOrOptions, maybeYLabel) {
    if (typeof labelOrOptions === 'string' || typeof maybeYLabel === 'string') {
        return {
            xLabel: labelOrOptions || 'Re', yLabel: maybeYLabel || 'Im',
            showAxisLabels: true, showTicks: true, showTickLabels: true, showOriginDot: false,
            glow: false, color: getCanvasAxesColor(), lineWidth: LINE_WIDTH_THIN
        };
    }
    const o = labelOrOptions || {};
    return {
        xLabel: o.xLabel || 'Re', yLabel: o.yLabel || 'Im',
        showAxisLabels: o.labels !== false, showTicks: o.ticks === true,
        showTickLabels: o.tickLabels === true, showOriginDot: o.originDot !== false,
        glow: !!o.glow, color: o.color || getCanvasAxesColor(), lineWidth: o.lineWidth || LINE_WIDTH_NORMAL
    };
}

function formatCompactExp(val, sigDigits) {
    const [mantissa, expPart] = val.toExponential(sigDigits).split('e');
    const cleanMantissa = mantissa.replace(/(\.\d*?[1-9])0+$/, '$1').replace(/\.0+$/, '');
    const expNum = parseInt(expPart, 10);
    return `${cleanMantissa}e${expNum >= 0 ? `+${expNum}` : expNum}`;
}

export function formatAxisTick(val, step) {
    if (!Number.isFinite(val) || Math.abs(val) < 1e-3 * step) return '0';
    const abs = Math.abs(val);
    if (abs >= 1e4 || abs < 1e-3) {
        const valExp = Math.floor(Math.log10(abs));
        const stepExp = Number.isFinite(step) && step > 0 ? Math.floor(Math.log10(step)) : valExp;
        const sigDigits = Math.max(0, Math.min(4, valExp - stepExp));
        return formatCompactExp(val, sigDigits);
    }
    const prec = !Number.isFinite(step) || step <= 0 || step >= 1 ? 0 : Math.min(6, Math.max(0, Math.ceil(-Math.log10(step))));
    const s = val.toFixed(prec).replace(/(\.\d*?[1-9])0+$/, '$1').replace(/\.0+$/, '');
    return parseFloat(s) === 0 ? '0' : s;
}

export function drawAxes(ctx, params, labelOrOptions, maybeYLabel) {
    const opts = normalizeAxesOptions(labelOrOptions, maybeYLabel);
    const origin = mapToCanvasCoords(0, 0, params);
    const { currentVisXRange: xRange, currentVisYRange: yRange } = requireVisibleViewport(params, 'Canvas plane');

    ctx.save();
    if (ctx.imageSmoothingEnabled !== undefined) ctx.imageSmoothingEnabled = false;
    ctx.strokeStyle = opts.color;
    ctx.fillStyle = getCanvasTextColor();
    ctx.lineWidth = opts.lineWidth;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    if (opts.glow) { ctx.shadowColor = opts.color; ctx.shadowBlur = 5; }

    ctx.beginPath();
    ctx.moveTo(0, origin.y); ctx.lineTo(params.width, origin.y);
    ctx.moveTo(origin.x, 0); ctx.lineTo(origin.x, params.height);
    ctx.stroke();
    ctx.shadowBlur = 0;

    if (opts.showOriginDot) {
        ctx.beginPath();
        ctx.arc(origin.x, origin.y, 3, 0, TWO_PI);
        ctx.fill();
    }

    if (opts.showAxisLabels) {
        ctx.font = "11px 'IBM Plex Sans', sans-serif";
        ctx.textAlign = 'left'; ctx.textBaseline = 'top';
        ctx.fillText(opts.yLabel, origin.x + 5, 5);
        ctx.textAlign = 'right'; ctx.textBaseline = 'bottom';
        ctx.fillText(opts.xLabel, params.width - 5, origin.y - 5);
    }

    if (opts.showTicks) {
        ctx.font = "10px 'IBM Plex Mono', monospace";
        const drawTicks = (range, isX) => {
            const step = calculateGridStep(range[1] - range[0], 10);
            const { start, maxIdx } = axisStepRange(range, step, 128);
            ctx.textAlign = isX ? 'center' : 'right';
            ctx.textBaseline = isX ? 'top' : 'middle';
            let lastXRight = -Infinity;
            let lastY = Infinity;
            for (let i = 0; i <= maxIdx; i++) {
                const v = start + i * step;
                const pt = isX ? mapToCanvasCoords(v, 0, params) : mapToCanvasCoords(0, v, params);
                let label = formatAxisTick(v, step);
                if (!isX && label === '0' && origin.x > 10 && origin.x < params.width - 10) label = '';
                if (opts.showTickLabels && label !== '') {
                    if (isX) {
                        const halfW = ctx.measureText(label).width * 0.5;
                        const left = pt.x - halfW;
                        if (left >= lastXRight + 8) {
                            ctx.fillText(label, pt.x, pt.y + 5);
                            lastXRight = pt.x + halfW;
                        }
                    } else if (Math.abs(lastY - pt.y) >= 14) {
                        ctx.fillText(label, pt.x - 5, pt.y);
                        lastY = pt.y;
                    }
                }
                ctx.beginPath();
                if (isX) { ctx.moveTo(pt.x, pt.y - 3); ctx.lineTo(pt.x, pt.y + 3); }
                else { ctx.moveTo(pt.x - 3, pt.y); ctx.lineTo(pt.x + 3, pt.y); }
                ctx.stroke();
            }
        };
        drawTicks(xRange, true);
        drawTicks(yRange, false);
    }

    if (ctx.imageSmoothingEnabled !== undefined) ctx.imageSmoothingEnabled = true;
    ctx.restore();
}

export function drawArrowHead(ctx, x, y, angle, size, color) {
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(x - size * Math.cos(angle - Math.PI / 6), y - size * Math.sin(angle - Math.PI / 6));
    ctx.lineTo(x - size * Math.cos(angle + Math.PI / 6), y - size * Math.sin(angle + Math.PI / 6));
    ctx.closePath();
    ctx.fill();
}

export function drawTipToTailVectors(ctx, windingData, params, options = {}) {
    const { numVectors = 12, style = 'enhanced', animTime = windingData.animTime || 1.0, showLabels = false } = options;
    const points = windingData.points;
    if (points.length === 0) return;

    const dt = points.length > 1 ? points[1].t - points[0].t : 0.01;
    const step = Math.max(1, Math.floor(points.length / numVectors));
    const maxIndex = Math.floor(points.length * animTime);
    const { x: ox, y: oy } = params.origin;
    let re = 0, im = 0;

    for (let i = 0; i < points.length && i < maxIndex; i += step) {
        const pt = points[i];
        const sx = ox + re * params.scale.x, sy = oy - im * params.scale.y;
        re += pt.real * dt * step;
        im += pt.imag * dt * step;
        const ex = ox + re * params.scale.x, ey = oy - im * params.scale.y;
        const isLast = i + step >= maxIndex;
        const progress = i / points.length;

        const stroke = style === 'optimized'
            ? (isLast ? 'rgba(255, 230, 100, 0.9)' : 'rgba(200, 150, 255, 0.6)')
            : (isLast ? 'rgba(255, 230, 100, 0.95)' : `hsla(${280 + progress * 60}, 75%, 65%, ${0.7 + progress * 0.3})`);
        const lineWidth = style === 'optimized' ? (isLast ? LINE_WIDTH_THICK : 2) : (isLast ? 4 : 2.5);
        const arrowSize = isLast ? 10 : (style === 'optimized' ? 7 : 8);

        ctx.strokeStyle = stroke;
        ctx.lineWidth = lineWidth;
        ctx.beginPath();
        ctx.moveTo(sx, sy);
        ctx.lineTo(ex, ey);
        ctx.stroke();
        drawArrowHead(ctx, ex, ey, Math.atan2(ey - sy, ex - sx), arrowSize, stroke);

        if (showLabels && i % (step * 2) === 0 && pt.t > 0) {
            ctx.fillStyle = 'rgba(255, 220, 180, 0.9)';
            ctx.font = '9px monospace';
            ctx.textAlign = 'center';
            ctx.fillText(`t=${pt.t.toFixed(1)}`, (sx + ex) / 2, (sy + ey) / 2 - 8);
        }
    }

    ctx.fillStyle = 'rgba(150, 255, 180, 1)';
    ctx.beginPath();
    ctx.arc(ox + windingData.integral.real * params.scale.x, oy - windingData.integral.imag * params.scale.y, 6, 0, TWO_PI);
    ctx.fill();
}

export function drawSpiral(ctx, data, params, options = {}) {
    const { baseColor = { r: 150, g: 200, b: 255 }, enhanced = true } = options;
    const points = data.points;
    if (points.length < 2) return;

    const strokeRange = (start, end, alpha, lineWidth) => {
        ctx.strokeStyle = `rgba(${baseColor.r}, ${baseColor.g}, ${baseColor.b}, ${alpha})`;
        ctx.lineWidth = lineWidth;
        ctx.beginPath();
        for (let j = start; j <= end; j++) {
            const x = params.origin.x + points[j].real * params.scale.x;
            const y = params.origin.y - points[j].imag * params.scale.y;
            if (j === start) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
        }
        ctx.stroke();
    };

    if (!enhanced) { strokeRange(0, points.length - 1, 1, LINE_WIDTH_NORMAL); return; }

    const segmentSize = Math.max(1, Math.floor(points.length / 20));
    for (let i = 0; i < points.length - 1; i += segmentSize) {
        const progress = i / points.length;
        strokeRange(i, Math.min(i + segmentSize, points.length - 1), 0.6 + progress * 0.4, 2 + progress);
    }
}
