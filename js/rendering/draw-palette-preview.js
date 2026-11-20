import { state } from '../store/state.js';
import { domainColorForValue } from './domain-coloring.js';
import { SURFACE_PALETTES } from '../constants/surface-palettes.js';
import { DOMAIN_COLOR_LOG_MAGNITUDE_MAX, DOMAIN_COLOR_LOG_MAGNITUDE_MIN } from '../constants/domain-dynamics.js';

const R_OUTER = 130;
const R_INNER = 95;

function cssVar(name, fallback) {
    return getComputedStyle(document.documentElement).getPropertyValue(name) || fallback;
}

function drawPaletteCircleAnnotations(ctx, cx, cy) {
    ctx.save();
    ctx.strokeStyle = cssVar('--border-color', 'rgba(255, 255, 255, 0.15)');
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(cx - R_OUTER, cy); ctx.lineTo(cx + R_OUTER, cy);
    ctx.moveTo(cx, cy - R_OUTER); ctx.lineTo(cx, cy + R_OUTER);
    ctx.stroke();

    ctx.setLineDash([]);
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(cx, cy, R_OUTER, 0, 2 * Math.PI);
    ctx.arc(cx, cy, R_INNER, 0, 2 * Math.PI);
    ctx.stroke();

    ctx.fillStyle = cssVar('--text-color', '#FAFAFA');
    ctx.font = '500 13px Outfit, Inter, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('0', cx + R_OUTER + 16, cy);
    ctx.fillText('π/2', cx, cy - R_OUTER - 16);
    ctx.fillText('π', cx - R_OUTER - 16, cy);
    ctx.fillText('3π/2', cx, cy + R_OUTER + 16);
    ctx.restore();
}

function paletteStops(paletteId) {
    const palette = SURFACE_PALETTES.find(p => p.id === paletteId) || SURFACE_PALETTES.find(p => p.id === 'viridis');
    return palette ? palette.colors.split(',').map(c => c.trim()) : null;
}

export function drawDomainPalettePreview(circleCanvas, stripCanvas) {
    const baseState = {
        domainPalette: state.domainPalette, domainBrightness: state.domainBrightness,
        domainContrast: state.domainContrast, domainSaturation: state.domainSaturation
    };

    if (circleCanvas) {
        const ctx = circleCanvas.getContext('2d');
        const { width: w, height: h } = circleCanvas;
        ctx.clearRect(0, 0, w, h);
        const cx = w / 2, cy = h / 2;
        const img = ctx.createImageData(w, h), data = img.data;
        const circleState = { ...baseState, domainLightnessCycles: 0 };
        for (let y = 0; y < h; y++) {
            const dy = -(y - cy);
            for (let x = 0; x < w; x++) {
                const dx = x - cx, r = Math.hypot(dx, dy);
                if (r > R_OUTER + 1.5 || r < R_INNER - 1.5) continue;
                let alpha = 255;
                if (r > R_OUTER - 1.5) alpha = Math.max(0, Math.min(255, Math.round((R_OUTER + 1.5 - r) * 85)));
                else if (r < R_INNER + 1.5) alpha = Math.max(0, Math.min(255, Math.round((r - (R_INNER - 1.5)) * 85)));
                const phase = Math.atan2(dy, dx);
                const rgb = domainColorForValue(Math.cos(phase), Math.sin(phase), circleState);
                const idx = (y * w + x) * 4;
                data[idx] = rgb[0]; data[idx + 1] = rgb[1]; data[idx + 2] = rgb[2]; data[idx + 3] = alpha;
            }
        }
        ctx.putImageData(img, 0, 0);
        drawPaletteCircleAnnotations(ctx, cx, cy);
    }

    if (stripCanvas) {
        const ctx = stripCanvas.getContext('2d');
        const { width: w, height: h } = stripCanvas;
        ctx.clearRect(0, 0, w, h);
        const img = ctx.createImageData(w, h), data = img.data;
        const stripState = { ...baseState, domainLightnessCycles: state.domainLightnessCycles };
        const span = DOMAIN_COLOR_LOG_MAGNITUDE_MAX - DOMAIN_COLOR_LOG_MAGNITUDE_MIN;
        for (let x = 0; x < w; x++) {
            const modVal = Math.exp(DOMAIN_COLOR_LOG_MAGNITUDE_MIN + (x / Math.max(1, w - 1)) * span);
            const rgb = domainColorForValue(-modVal, 0, stripState);
            for (let y = 0; y < h; y++) {
                const idx = (y * w + x) * 4;
                data[idx] = rgb[0]; data[idx + 1] = rgb[1]; data[idx + 2] = rgb[2]; data[idx + 3] = 255;
            }
        }
        ctx.putImageData(img, 0, 0);
        ctx.save();
        ctx.strokeStyle = cssVar('--border-color', 'rgba(255, 255, 255, 0.15)');
        ctx.lineWidth = 1.5;
        ctx.strokeRect(0, 0, w, h);
        ctx.restore();
    }
}

export function drawSurfacePalettePreview(circleCanvas, stripCanvas) {
    const colors = paletteStops(state.surfacePalette);
    if (!colors) return;

    if (circleCanvas) {
        const ctx = circleCanvas.getContext('2d');
        const { width: w, height: h } = circleCanvas, cx = w / 2, cy = h / 2;
        ctx.clearRect(0, 0, w, h);
        const grad = ctx.createConicGradient(-Math.PI / 2, cx, cy);
        colors.forEach((c, i) => grad.addColorStop(i / (colors.length - 1), c));
        ctx.beginPath();
        ctx.arc(cx, cy, R_OUTER, 0, Math.PI * 2);
        ctx.arc(cx, cy, R_INNER, Math.PI * 2, 0, true);
        ctx.closePath();
        ctx.fillStyle = grad;
        ctx.fill();
        drawPaletteCircleAnnotations(ctx, cx, cy);
    }

    if (stripCanvas) {
        const ctx = stripCanvas.getContext('2d');
        const { width: w, height: h } = stripCanvas;
        ctx.clearRect(0, 0, w, h);
        const grad = ctx.createLinearGradient(0, 0, w, 0);
        colors.forEach((c, i) => grad.addColorStop(i / (colors.length - 1), c));
        ctx.fillStyle = grad;
        ctx.fillRect(0, 0, w, h);
    }
}
