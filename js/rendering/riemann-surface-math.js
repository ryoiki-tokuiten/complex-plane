import { requireInteger } from '../utils/numeric-contracts.js';

export const RIEMANN_SURFACE_LIMITS = Object.freeze({
    minResolution: 42,
    maxResolution: 1024,
    maxMeshResolution: 512,
    resolutionBase: 256,
    resolutionScale: 16,
    planeDiagonal: 1.546,
    minAspect: 0.5,
    maxAspect: 2.2,
    heightSoftKnee: 0.85,
    minHeightClip: 1e-7
});

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

export function computeRiemannSurfaceGridPlan(sliderResolution, viewportWidth = 800, viewportHeight = 600) {
    const fieldResolution = clamp(
        RIEMANN_SURFACE_LIMITS.resolutionBase +
            requireInteger(sliderResolution, 'Riemann surface resolution') * RIEMANN_SURFACE_LIMITS.resolutionScale,
        RIEMANN_SURFACE_LIMITS.minResolution,
        RIEMANN_SURFACE_LIMITS.maxResolution
    );
    const fieldSide = fieldResolution + 1;
    const meshResolution = Math.min(fieldResolution, RIEMANN_SURFACE_LIMITS.maxMeshResolution);

    const pw = Math.max(1, Number(viewportWidth) || 800);
    const ph = Math.max(1, Number(viewportHeight) || 600);
    const aspect = clamp(pw / ph, RIEMANN_SURFACE_LIMITS.minAspect, RIEMANN_SURFACE_LIMITS.maxAspect);
    const diag = Math.hypot(aspect, 1.0);
    const halfX = (aspect / diag) * RIEMANN_SURFACE_LIMITS.planeDiagonal;
    const halfZ = (1.0 / diag) * RIEMANN_SURFACE_LIMITS.planeDiagonal;

    return {
        fieldResolution,
        fieldSide,
        meshResolution,
        halfX,
        halfZ
    };
}

// C1 soft-knee height scaling: exact linear mapping for |h| <= 0.85 * hClip,
// smoothly rolling off toward +/- hScale so poles never create hard-edged flat shelves.
export function scaleRiemannHeight(rawHeight, heightClip, heightScale) {
    const clip = Math.max(RIEMANN_SURFACE_LIMITS.minHeightClip, heightClip);
    const t = rawHeight / clip;
    const at = Math.abs(t);
    const knee = RIEMANN_SURFACE_LIMITS.heightSoftKnee;
    if (at <= knee) {
        return t * heightScale;
    }
    const margin = 1.0 - knee;
    const compressed = knee + margin * Math.tanh((at - knee) / margin);
    return Math.sign(t) * compressed * heightScale;
}

// Smooth continuous dynamical potential height for escape-time (Mandelbrot/Julia)
// and attractor-convergence (Newton) fractal landscapes. Automatically adapts to the
// viewport's [minLog, maxLog] range so deep zooms retain full multi-tiered 3D relief
// with zero flat tabletop clamping.
export function scaleAutoRangedPotential(nu, settled, minLog, maxLog, heightClip, heightScale) {
    const lo = Math.max(0, Number(minLog) || 0);
    const hi = Math.max(lo + 1.2, Number(maxLog) || (lo + 4.0));
    const logVal = settled ? Math.log2(1 + Math.max(0, Number(nu) || 0)) : hi;
    const norm = Math.max(0, Math.min(1, (logVal - lo) / Math.max(1e-6, hi - lo)));
    // Mild gamma curve lifts subtle low-iteration terraces while keeping upper ridges sculptural
    const shaped = Math.pow(norm, 0.88);
    const clipGain = Math.max(0.25, Math.min(2.5, 8.0 / Math.max(RIEMANN_SURFACE_LIMITS.minHeightClip, heightClip)));
    const raw = (shaped * 0.96 - 0.36) * clipGain;
    return Math.tanh(raw * 0.88) * heightScale * 0.88;
}

export function scaleDynamicalPotential(nu, settled, maxSteps, heightClip, heightScale) {
    const capSteps = Math.max(2, Number(maxSteps) || 64);
    return scaleAutoRangedPotential(nu, settled, 0, Math.log2(1 + capSteps), heightClip, heightScale);
}

