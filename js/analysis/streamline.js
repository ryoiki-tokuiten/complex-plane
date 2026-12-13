import {
    STREAMLINE_COLOR_MIN_MAG,
    STREAMLINE_COLOR_MAX_MAG,
    STREAMLINE_COLOR_LOW_MAG,
    STREAMLINE_COLOR_HIGH_MAG,
    COLOR_STREAMLINE
} from '../constants/colors.js';

export function getStreamlineColorByMagnitude(magnitude) {
    let t = (magnitude - STREAMLINE_COLOR_MIN_MAG) /
        (STREAMLINE_COLOR_MAX_MAG - STREAMLINE_COLOR_MIN_MAG);
    t = Math.max(0, Math.min(1, t));
    const r = Math.round(STREAMLINE_COLOR_LOW_MAG.r * (1 - t) + STREAMLINE_COLOR_HIGH_MAG.r * t);
    const g = Math.round(STREAMLINE_COLOR_LOW_MAG.g * (1 - t) + STREAMLINE_COLOR_HIGH_MAG.g * t);
    const b = Math.round(STREAMLINE_COLOR_LOW_MAG.b * (1 - t) + STREAMLINE_COLOR_HIGH_MAG.b * t);
    const alpha = Number(COLOR_STREAMLINE.slice(COLOR_STREAMLINE.lastIndexOf(',') + 1, -1)) || 0.75;
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}
