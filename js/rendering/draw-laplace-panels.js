import { state, laplaceComPlaneParams, laplaceSpectrumPlaneParams } from '../store/state.js';
import { getCanvasBackgroundColor, getCanvasTextColor } from '../frontend/theme.js';
import { mapToCanvasCoords } from '../utils/canvas-utils.js';
import { TWO_PI } from '../constants/numerical.js';
import { drawAxes, drawGrid, drawTipToTailVectors, drawSpiral, drawArrowHead, withSavedContext, drawCircleMarker } from './canvas-primitives.js';

function clearPanel(ctx, planeParams, xLabel, yLabel) {
    ctx.fillStyle = getCanvasBackgroundColor();
    ctx.fillRect(0, 0, planeParams.width, planeParams.height);
    if (xLabel && yLabel) {
        drawGrid(ctx, planeParams);
        drawAxes(ctx, planeParams, xLabel, yLabel);
    }
}

function strokePolyline(ctx, items, toPoint) {
    ctx.beginPath();
    items.forEach((item, i) => {
        const p = toPoint(item, i);
        if (i === 0) ctx.moveTo(p.x, p.y);
        else ctx.lineTo(p.x, p.y);
    });
    ctx.stroke();
}

function radialGlow(ctx, pt, r, stops) {
    const g = ctx.createRadialGradient(pt.x, pt.y, 0, pt.x, pt.y, r);
    stops.forEach(([o, c]) => g.addColorStop(o, c));
    return g;
}

function drawHighlightedVector(ctx, from, to, { stroke, width, glow, blur, arrowColor, tipRadius, tipFill, tipStroke = '#ffffff', tipStrokeWidth = 1.5 }) {
    withSavedContext(ctx, () => {
        ctx.strokeStyle = stroke;
        ctx.lineWidth = width;
        ctx.shadowColor = glow;
        ctx.shadowBlur = blur;
        ctx.beginPath();
        ctx.moveTo(from.x, from.y);
        ctx.lineTo(to.x, to.y);
        ctx.stroke();
        ctx.shadowBlur = 0;
        drawArrowHead(ctx, to.x, to.y, Math.atan2(to.y - from.y, to.x - from.x), 12, arrowColor);
        drawCircleMarker(ctx, to, tipRadius, tipFill, tipStroke, tipStrokeWidth);
    });
}

function drawEmptyHint(ctx, planeParams, message) {
    ctx.fillStyle = 'rgba(200, 220, 255, 0.7)';
    ctx.font = '12px "SF Pro Text", sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(message, planeParams.width / 2, planeParams.height / 2);
}

export function drawLaplaceTimeDomain(ctx, signal, planeParams, frameData) {
    if (!Array.isArray(signal) || signal.length < 2 || frameData?.weighted?.length !== signal.length || frameData?.envelope?.length !== signal.length) {
        throw new Error('Laplace time-domain rendering requires complete native frame data.');
    }

    withSavedContext(ctx, () => {
        clearPanel(ctx, planeParams, 'Time (t)', 'f(t)');
        const { sigma, maxAmplitude: maxAmp, weighted, envelope } = frameData;
        const progress = Math.max(0, Math.min(1, frameData.animTime ?? 1));
        const timeWindow = signal.at(-1)?.t || 1;
        const windingTime = timeWindow * progress;

        ctx.strokeStyle = 'rgba(100, 200, 255, 0.5)';
        ctx.lineWidth = 2;
        ctx.setLineDash([5, 3]);
        strokePolyline(ctx, signal, pt => mapToCanvasCoords(pt.t, pt.value, planeParams));
        ctx.setLineDash([]);

        ctx.lineWidth = 3;
        ctx.shadowColor = 'rgba(255, 100, 150, 0.5)';
        ctx.shadowBlur = 8;
        for (let i = 1; i < signal.length; i++) {
            const prev = mapToCanvasCoords(signal[i - 1].t, weighted[i - 1], planeParams);
            const curr = mapToCanvasCoords(signal[i].t, weighted[i], planeParams);
            const t = i / signal.length;
            ctx.strokeStyle = `hsla(${340 - t * 20}, 90%, 65%, ${0.7 + t * 0.3})`;
            ctx.beginPath(); ctx.moveTo(prev.x, prev.y); ctx.lineTo(curr.x, curr.y); ctx.stroke();
        }
        ctx.shadowBlur = 0;

        if (Math.abs(sigma) > 0.01) {
            ctx.strokeStyle = sigma > 0 ? 'rgba(255, 200, 100, 0.4)' : 'rgba(100, 255, 200, 0.4)';
            ctx.lineWidth = 2;
            ctx.setLineDash([8, 4]);
            strokePolyline(ctx, signal, (pt, i) => mapToCanvasCoords(pt.t, envelope[i], planeParams));
            strokePolyline(ctx, signal, (pt, i) => mapToCanvasCoords(pt.t, -envelope[i], planeParams));
            ctx.setLineDash([]);
        }

        const step = Math.max(1, Math.floor(signal.length / 50));
        for (let i = 0; i < signal.length; i += step) {
            const pt = signal[i];
            const pos = mapToCanvasCoords(pt.t, weighted[i], planeParams);
            const isPast = pt.t <= windingTime;
            const damping = maxAmp > 0 ? envelope[i] / maxAmp : 0;
            const intensity = sigma > 0 ? damping : Math.min(1, damping);
            drawCircleMarker(ctx, pos, 5, isPast ? `rgba(255, 100, 200, ${0.12 * intensity})` : 'rgba(100, 150, 200, 0.08)');
            const grad = radialGlow(ctx, pos, 3, isPast
                ? [[0, 'rgba(255, 180, 230, 1)'], [1, 'rgba(255, 100, 180, 0.9)']]
                : [[0, 'rgba(120, 160, 210, 0.55)'], [1, 'rgba(80, 120, 170, 0.35)']]);
            drawCircleMarker(ctx, pos, 3, grad, isPast ? 'rgba(255, 210, 240, 0.85)' : null, 1.25);
        }

        if (state.laplaceShowBarriers !== false && Math.abs(frameData.omega) > 0.05) {
            const period = TWO_PI / Math.abs(frameData.omega);
            const maxCycles = Math.floor(timeWindow / period);
            withSavedContext(ctx, () => {
                ctx.strokeStyle = 'rgba(255, 255, 255, 0.35)';
                ctx.lineWidth = 1.5;
                ctx.setLineDash([4, 4]);
                ctx.fillStyle = 'rgba(220, 240, 255, 0.65)';
                ctx.font = '9px "SF Mono", monospace';
                ctx.textAlign = 'center';
                for (let k = 1; k <= maxCycles; k++) {
                    const tBarrier = k * period;
                    if (tBarrier > timeWindow) break;
                    const bx = mapToCanvasCoords(tBarrier, 0, planeParams).x;
                    ctx.beginPath(); ctx.moveTo(bx, 0); ctx.lineTo(bx, planeParams.height); ctx.stroke();
                    ctx.fillText(`${k}T (${tBarrier.toFixed(1)}s)`, bx, planeParams.height - 8);
                }
            });
        }

        if (progress > 0 && progress <= 1) {
            const cursorX = mapToCanvasCoords(windingTime, 0, planeParams).x;
            const cursor = ctx.createLinearGradient(cursorX, 0, cursorX, planeParams.height);
            cursor.addColorStop(0, 'rgba(255, 180, 100, 0.2)');
            cursor.addColorStop(0.5, 'rgba(255, 150, 100, 0.6)');
            cursor.addColorStop(1, 'rgba(255, 180, 100, 0.2)');
            ctx.strokeStyle = cursor; ctx.lineWidth = 2;
            ctx.beginPath(); ctx.moveTo(cursorX, 0); ctx.lineTo(cursorX, planeParams.height); ctx.stroke();

            ctx.fillStyle = 'rgba(255, 200, 150, 1)';
            ctx.font = 'bold 11px "SF Pro Text", sans-serif';
            ctx.textAlign = 'center';
            ctx.fillText(`t = ${windingTime.toFixed(2)}s`, cursorX, 16);

            if (state.laplaceSyncWindingVector !== false) {
                const idx = Math.min(signal.length - 1, Math.max(0, Math.floor(progress * (signal.length - 1))));
                drawHighlightedVector(ctx, mapToCanvasCoords(windingTime, 0, planeParams), mapToCanvasCoords(windingTime, weighted[idx] ?? 0, planeParams), {
                    stroke: 'rgba(255, 255, 255, 0.95)', width: 3.5, glow: 'rgba(255, 230, 100, 0.85)', blur: 10,
                    arrowColor: 'rgba(255, 255, 255, 1)', tipRadius: 4.5, tipFill: 'rgba(255, 240, 150, 1)'
                });
            }
        }
    });
}

function drawIntegralResult(ctx, windingData, planeParams) {
    const origin = mapToCanvasCoords(0, 0, planeParams);
    const result = mapToCanvasCoords(windingData.integral.real, windingData.integral.imag, planeParams);
    withSavedContext(ctx, () => {
        drawCircleMarker(ctx, result, 22, radialGlow(ctx, result, 22, [[0, 'rgba(255, 220, 50, 0.32)'], [1, 'rgba(255, 220, 50, 0)']]));
        const vecGrad = ctx.createLinearGradient(origin.x, origin.y, result.x, result.y);
        vecGrad.addColorStop(0, 'rgba(100, 200, 255, 0.4)');
        vecGrad.addColorStop(1, 'rgba(255, 220, 50, 1)');
        drawHighlightedVector(ctx, origin, result, {
            stroke: vecGrad, width: 4, glow: 'rgba(255, 220, 50, 0.6)', blur: 12,
            arrowColor: 'rgba(255, 220, 50, 1)', tipRadius: 8,
            tipFill: radialGlow(ctx, result, 8, [[0, 'rgba(255, 255, 200, 1)'], [0.7, 'rgba(255, 220, 50, 1)'], [1, 'rgba(255, 180, 0, 1)']]),
            tipStroke: 'rgba(255, 255, 255, 0.9)', tipStrokeWidth: 2.5
        });

        const label = 'Center of Mass', lx = result.x + 15, ly = result.y - 8;
        ctx.font = 'bold 13px "SF Pro Display", sans-serif';
        const lw = ctx.measureText(label).width;
        ctx.fillStyle = getCanvasBackgroundColor();
        ctx.fillRect(lx - 4, ly - 14, lw + 8, 20);
        ctx.fillStyle = getCanvasTextColor();
        ctx.textAlign = 'left'; ctx.textBaseline = 'top';
        ctx.fillText(label, lx, ly);
    });
}

export function drawLaplaceWindingVisualization(ctx, signal, planeParams, frameData, options = {}) {
    if (!Array.isArray(signal) || signal.length < 2 || !Array.isArray(frameData?.points)) {
        throw new Error('Laplace winding rendering requires complete native frame data.');
    }

    withSavedContext(ctx, () => {
        clearPanel(ctx, planeParams);
        if (!frameData.points.length) return;

        drawGrid(ctx, planeParams);
        drawAxes(ctx, planeParams, 'Real', 'Imaginary');

        const origin = mapToCanvasCoords(0, 0, planeParams);
        const orbitR = Math.max(1, frameData.maxRadius || 1) * Math.abs(planeParams.scale.x);
        withSavedContext(ctx, () => {
            drawCircleMarker(ctx, origin, orbitR, null, 'rgba(150, 180, 255, 0.10)', 8);
            ctx.setLineDash([8, 6]);
            drawCircleMarker(ctx, origin, orbitR, null, 'rgba(200, 220, 255, 0.30)', 2);
        });

        const points = frameData.points;
        const radialStep = Math.max(1, Math.floor(points.length / 28));
        withSavedContext(ctx, () => {
            ctx.lineWidth = 1;
            for (let i = 0; i < points.length; i += radialStep) {
                const c = mapToCanvasCoords(points[i].real, points[i].imag, planeParams);
                ctx.strokeStyle = `rgba(100, 180, 255, ${0.10 + (i / Math.max(1, points.length - 1)) * 0.25})`;
                ctx.beginPath(); ctx.moveTo(origin.x, origin.y); ctx.lineTo(c.x, c.y); ctx.stroke();
            }
        });

        drawSpiral(ctx, frameData, planeParams, { baseColor: { r: 255, g: 100, b: 200 } });

        points.forEach((pt, idx) => {
            const c = mapToCanvasCoords(pt.real, pt.imag, planeParams);
            const progress = points.length > 1 ? idx / (points.length - 1) : 1;
            const size = 2.5 + progress * 1.5;
            drawCircleMarker(ctx, c, size + 3, `rgba(255, 100, 200, ${0.08 + progress * 0.12})`);
            drawCircleMarker(ctx, c, size, radialGlow(ctx, c, size, [[0, 'rgba(255, 180, 230, 1)'], [1, 'rgba(255, 100, 200, 0.9)']]), 'rgba(255, 200, 240, 0.9)', 1);
        });

        if (state.laplaceSyncWindingVector !== false && points.length > 0) {
            const last = points[points.length - 1];
            drawHighlightedVector(ctx, origin, mapToCanvasCoords(last.real, last.imag, planeParams), {
                stroke: 'rgba(255, 255, 255, 0.95)', width: 3.5, glow: 'rgba(255, 230, 100, 0.85)', blur: 12,
                arrowColor: 'rgba(255, 255, 255, 1)', tipRadius: 5, tipFill: 'rgba(255, 240, 150, 1)'
            });
        }

        if (options.showIntegralEvaluation !== false) {
            drawTipToTailVectors(ctx, frameData, planeParams, {
                style: 'enhanced', numVectors: 16, animTime: 1,
                showLabels: (planeParams.scale.x + planeParams.scale.y) / 2 > 800
            });
            drawIntegralResult(ctx, frameData, planeParams);
        }

        withSavedContext(ctx, () => {
            ctx.font = '12px "SF Pro Text", -apple-system, sans-serif';
            ctx.textAlign = 'right';
            const eqLabel = Math.abs(frameData.sigma) > 0.01 ? '∫ g(t) e^-(σ+iω)t dt' : 'COM(f) = 1/(t₂-t₁) ∫ g(t) e^(-2πift) dt';
            const eqW = ctx.measureText(eqLabel).width;
            ctx.fillStyle = getCanvasBackgroundColor();
            ctx.fillRect(planeParams.width - eqW - 22, 10, eqW + 14, 22);
            ctx.fillStyle = getCanvasTextColor();
            ctx.fillText(eqLabel, planeParams.width - 15, 25);
        });

        drawCircleMarker(ctx, origin, 5, radialGlow(ctx, origin, 6, [[0, 'rgba(255, 255, 255, 1)'], [1, 'rgba(180, 200, 255, 0.8)']]), 'rgba(100, 150, 255, 1)', 2);
    });

    drawPolesAndZerosOverlay(ctx, planeParams);
}

export function drawLaplaceSpectrum(ctx, spectrum = state.laplaceSpectrum, planeParams = laplaceSpectrumPlaneParams) {
    if (!ctx || !planeParams) return;
    withSavedContext(ctx, () => {
        clearPanel(ctx, planeParams, 'Harmonic (k)', 'Magnitude |X[k]|');
        if (!Array.isArray(spectrum) || !spectrum.length) return drawEmptyHint(ctx, planeParams, 'Spectrum appears after a signal is generated');

        const visible = spectrum.slice(0, Math.min(spectrum.length, 16));
        const maximum = Math.max(Number.EPSILON, ...visible.map(p => p.magnitude || 0));
        visible.forEach(pt => {
            const k = pt.k ?? 0, mag = Math.max(0, pt.magnitude || 0);
            const basePt = mapToCanvasCoords(k - 0.35, 0, planeParams);
            const topPt = mapToCanvasCoords(k + 0.35, mag, planeParams);
            const x = Math.min(basePt.x, topPt.x), w = Math.max(2, Math.abs(topPt.x - basePt.x)), h = Math.abs(basePt.y - topPt.y);
            const grad = ctx.createLinearGradient(x, topPt.y, x, basePt.y);
            grad.addColorStop(0, 'rgba(255, 220, 120, 0.95)');
            grad.addColorStop(1, 'rgba(160, 120, 255, 0.35)');
            ctx.fillStyle = grad; ctx.fillRect(x, topPt.y, w, h);
            ctx.strokeStyle = 'rgba(255, 220, 120, 0.8)'; ctx.lineWidth = 1; ctx.strokeRect(x, topPt.y, w, h);
        });

        ctx.fillStyle = 'rgba(200, 220, 255, 0.75)';
        ctx.font = '10px "SF Mono", monospace';
        ctx.textAlign = 'left';
        ctx.fillText(`Max |X[k]|: ${maximum.toFixed(2)}`, 12, 20);
    });
}

const COM_SERIES = [
    { key: 'real', modes: ['both', 'x'], stroke: 'rgba(255, 107, 107, 0.95)', glow: 'rgba(255, 107, 107, 0.6)', dot: 'rgba(255, 107, 107, 1)' },
    { key: 'imag', modes: ['both', 'y'], stroke: 'rgba(77, 171, 247, 0.95)', glow: 'rgba(77, 171, 247, 0.6)', dot: 'rgba(77, 171, 247, 1)' },
    { key: 'magnitude', modes: ['magnitude'], stroke: 'rgba(255, 212, 59, 0.95)', glow: 'rgba(255, 212, 59, 0.6)', dot: 'rgba(255, 212, 59, 1)' }
];

export function drawLaplaceComGraph(ctx, comSweep = state.laplaceComSweep, planeParams = laplaceComPlaneParams) {
    if (!ctx || !planeParams) return;
    withSavedContext(ctx, () => {
        clearPanel(ctx, planeParams, 'Frequency (Hz)', 'Center of Mass');
        if (!Array.isArray(comSweep) || comSweep.length < 2) return drawEmptyHint(ctx, planeParams, 'Center of mass graph appears after signal is generated');

        const activeSeries = COM_SERIES.filter(s => s.modes.includes(state.laplaceComComponent || 'both'));
        activeSeries.forEach(({ key, stroke, glow }) => {
            withSavedContext(ctx, () => {
                ctx.strokeStyle = stroke; ctx.lineWidth = 2.5; ctx.shadowColor = glow; ctx.shadowBlur = 8;
                strokePolyline(ctx, comSweep, pt => mapToCanvasCoords(pt.freq, pt[key], planeParams));
            });
        });

        const activeFreq = Math.abs((state.laplaceOmega || 0) / TWO_PI);
        const activeX = mapToCanvasCoords(activeFreq, 0, planeParams).x;
        if (activeX >= 0 && activeX <= planeParams.width) {
            withSavedContext(ctx, () => {
                ctx.setLineDash([4, 3]); ctx.strokeStyle = 'rgba(255, 220, 100, 0.85)'; ctx.lineWidth = 2;
                ctx.beginPath(); ctx.moveTo(activeX, 0); ctx.lineTo(activeX, planeParams.height); ctx.stroke();
                ctx.setLineDash([]);

                const maxFreq = comSweep[comSweep.length - 1].freq || 8;
                const pt = comSweep[Math.min(comSweep.length - 1, Math.max(0, Math.floor((activeFreq / maxFreq) * (comSweep.length - 1))))];
                if (pt) {
                    activeSeries.forEach(({ key, dot }) => drawCircleMarker(ctx, mapToCanvasCoords(activeFreq, pt[key], planeParams), 5, dot, '#fff', 1.5));
                }

                ctx.fillStyle = 'rgba(255, 220, 100, 0.95)';
                ctx.font = 'bold 11px "SF Pro Text", sans-serif';
                ctx.textAlign = 'center';
                ctx.fillText(`f = ${activeFreq.toFixed(2)} Hz`, activeX, 16);
            });
        }
    });
}

function drawPolesAndZerosOverlay(ctx, planeParams) {
    const showPZ = state.laplaceShowPolesZeros !== false, showROC = state.laplaceShowROC !== false;
    if ((!showPZ && !showROC) || (!state.laplacePoles && !state.laplaceZeros && !state.laplaceROC)) return;

    withSavedContext(ctx, () => {
        if (showROC && state.laplaceROC && state.laplaceROC.boundary !== null) {
            const bx = mapToCanvasCoords(state.laplaceROC.boundary, 0, planeParams).x;
            ctx.fillStyle = 'rgba(100, 255, 150, 0.08)';
            ctx.fillRect(bx, 0, planeParams.width - bx, planeParams.height);
            ctx.strokeStyle = 'rgba(100, 255, 150, 0.4)'; ctx.lineWidth = 2; ctx.setLineDash([8, 4]);
            ctx.beginPath(); ctx.moveTo(bx, 0); ctx.lineTo(bx, planeParams.height); ctx.stroke();
            ctx.setLineDash([]);
            ctx.fillStyle = 'rgba(100, 255, 150, 0.9)'; ctx.font = 'italic 11px "SF Pro Text", sans-serif'; ctx.textAlign = 'left';
            ctx.fillText('ROC', bx + 8, 20);
        }

        if (showPZ && Array.isArray(state.laplaceZeros)) {
            for (const zero of state.laplaceZeros) {
                const c = mapToCanvasCoords(zero.sigma, zero.omega, planeParams);
                drawCircleMarker(ctx, c, 12, 'rgba(100, 200, 255, 0.15)');
                drawCircleMarker(ctx, c, 8, null, 'rgba(100, 200, 255, 0.9)', 2.5);
                if (zero.label) {
                    ctx.fillStyle = 'rgba(150, 220, 255, 0.9)'; ctx.font = '10px "SF Mono", monospace'; ctx.textAlign = 'center';
                    ctx.fillText(zero.label, c.x, c.y + 20);
                }
            }
        }

        if (showPZ && Array.isArray(state.laplacePoles)) {
            for (const pole of state.laplacePoles) {
                const c = mapToCanvasCoords(pole.sigma, pole.omega, planeParams);
                drawCircleMarker(ctx, c, 18, radialGlow(ctx, c, 18, [[0, 'rgba(255, 150, 100, 0.4)'], [1, 'rgba(255, 150, 100, 0)']]));
                ctx.strokeStyle = 'rgba(255, 150, 100, 1)'; ctx.lineWidth = 3; ctx.lineCap = 'round';
                ctx.beginPath();
                ctx.moveTo(c.x - 10, c.y - 10); ctx.lineTo(c.x + 10, c.y + 10);
                ctx.moveTo(c.x + 10, c.y - 10); ctx.lineTo(c.x - 10, c.y + 10);
                ctx.stroke();
                if (pole.label) {
                    ctx.font = '10px "SF Mono", monospace';
                    const lw = ctx.measureText(pole.label).width;
                    ctx.fillStyle = getCanvasBackgroundColor(); ctx.fillRect(c.x - lw / 2 - 2, c.y + 16, lw + 4, 14);
                    ctx.fillStyle = getCanvasTextColor(); ctx.textAlign = 'center';
                    ctx.fillText(pole.label, c.x, c.y + 26);
                }
            }
        }
    });
}
