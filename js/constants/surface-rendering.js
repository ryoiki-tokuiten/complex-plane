import { LIMITS } from './numerical.js';

export const REAL_SURFACE_FRAME = Object.freeze({
    width: LIMITS.surface.size,
    depth: LIMITS.surface.size,
    yMin: -LIMITS.surface.heightHalf,
    yMax: LIMITS.surface.heightHalf,
    floorY: -LIMITS.surface.heightHalf
});

export const LAPLACE_SURFACE_FRAME = Object.freeze({
    width: 6.8,
    depth: 6.2,
    height: 4.4,
    yMin: -2.2,
    yMax: 4.4,
    floorY: 0
});
