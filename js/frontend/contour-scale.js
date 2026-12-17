export const CONTOUR_INTERVAL_MIN = 0.02;
export const CONTOUR_INTERVAL_MAX = 500;
export const CONTOUR_INTERVAL_SLIDER_MAX = 1000;
export const CONTOUR_INTERVAL_EDIT_MIN = 0.001;
export const CONTOUR_INTERVAL_EDIT_MAX = 100000;

export const CONTOUR_THICKNESS_MIN = 0.2;
export const CONTOUR_THICKNESS_MAX = 2.0;
export const CONTOUR_THICKNESS_STEP = 0.05;

const LOG_RATIO = Math.log(CONTOUR_INTERVAL_MAX / CONTOUR_INTERVAL_MIN);

function snapContourInterval(raw) {
    if (raw < 0.1) return Number((Math.round(raw / 0.005) * 0.005).toFixed(3));
    if (raw < 1) return Number((Math.round(raw / 0.02) * 0.02).toFixed(2));
    if (raw < 10) return Number((Math.round(raw / 0.1) * 0.1).toFixed(1));
    if (raw < 50) return Number((Math.round(raw / 0.5) * 0.5).toFixed(1));
    if (raw < 100) return Math.round(raw);
    return Math.round(raw / 5) * 5;
}

export function clampContourInterval(value) {
    if (!Number.isFinite(value) || value <= 0) return CONTOUR_INTERVAL_EDIT_MIN;
    return Math.min(CONTOUR_INTERVAL_EDIT_MAX, Math.max(CONTOUR_INTERVAL_EDIT_MIN, value));
}

export function contourIntervalFromSlider(pos) {
    const t = Math.min(1, Math.max(0, (Number(pos) || 0) / CONTOUR_INTERVAL_SLIDER_MAX));
    if (t <= 0) return CONTOUR_INTERVAL_MIN;
    if (t >= 1) return CONTOUR_INTERVAL_MAX;
    const raw = CONTOUR_INTERVAL_MIN * Math.exp(t * LOG_RATIO);
    return Math.min(CONTOUR_INTERVAL_MAX, Math.max(CONTOUR_INTERVAL_MIN, snapContourInterval(raw)));
}

export function sliderFromContourInterval(interval) {
    const clamped = Math.min(CONTOUR_INTERVAL_MAX, Math.max(CONTOUR_INTERVAL_MIN, Number(interval) || CONTOUR_INTERVAL_MIN));
    const t = Math.log(clamped / CONTOUR_INTERVAL_MIN) / LOG_RATIO;
    return Math.round(Math.min(1, Math.max(0, t)) * CONTOUR_INTERVAL_SLIDER_MAX);
}

export function formatContourInterval(interval) {
    const v = Number(interval);
    if (!Number.isFinite(v)) return '2.00';
    if (v < 0.1) return Number(v.toFixed(3)).toString();
    if (v < 10) return v.toFixed(2);
    if (v < 100) return Number.isInteger(v) ? String(v) : v.toFixed(1);
    return String(Math.round(v));
}

export function formatContourThickness(thickness) {
    const v = Number(thickness);
    if (!Number.isFinite(v)) return '0.50';
    return v.toFixed(2);
}
