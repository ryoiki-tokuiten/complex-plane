import { state } from '../store/state.js';
import {
    buildNativeLaplaceWinding,
    buildNativeLaplaceAnalysis,
    buildNativeLaplaceSurface,
    generateNativeTransformSignal,
    computeNativeSpectrum
} from '../native/complex-engine.js';
import { PI, TWO_PI, LIMITS } from '../constants/numerical.js';
import { LAPLACE_SURFACE_FRAME } from '../constants/surface-rendering.js';
import { paletteColor, paletteLutFor } from '../constants/surface-palettes.js';
import { requireFiniteNumber, requireInteger } from '../utils/numeric-contracts.js';

const ANALYTICAL_LAPLACE_FUNCTIONS = Object.freeze(new Set([
    'step', 'exponential', 'sine', 'cosine', 'damped_sine', 'damped_cosine',
    'ramp', 'impulse', 'exponential_sine', 'underdamped', 'critically_damped', 'overdamped'
]));

let windingCache = null;
let surfaceGeometryCache = null;
let laplaceSurfaceRevision = 0;

function currentOptions() {
    if (typeof state.laplaceFunction !== 'string' || !state.laplaceFunction) {
        throw new Error('Laplace analysis requires a function key.');
    }
    return {
        functionKey: state.laplaceFunction,
        frequency: requireFiniteNumber(state.laplaceFrequency, 'Laplace frequency'),
        damping: requireFiniteNumber(state.laplaceDamping, 'Laplace damping'),
        amplitude: requireFiniteNumber(state.laplaceAmplitude, 'Laplace amplitude'),
        timeWindow: requireFiniteNumber(state.laplaceTimeWindow, 'Laplace time window'),
        sampleCount: requireInteger(state.laplaceSamples, 'Laplace sample count')
    };
}

export function buildLaplaceWinding(signal, options = {}) {
    if (!Array.isArray(signal) || !signal.length) {
        return { points: [], weighted: [], envelope: [], integral: { real: 0, imag: 0 }, maxRadius: 1, maxAmplitude: 0, sigma: 0, omega: 0, animTime: 1 };
    }
    if (signal.length < 2) throw new Error('Laplace winding requires at least two signal samples.');
    const sigma = requireFiniteNumber(options.sigma ?? state.laplaceSigma, 'Laplace sigma');
    const omega = requireFiniteNumber(options.omega ?? state.laplaceOmega, 'Laplace omega');
    const progress = requireFiniteNumber(options.progress ?? state.laplaceAnimationTime, 'Laplace animation progress');
    return buildNativeLaplaceWinding(signal, sigma, omega, progress);
}

export function getLaplaceFrameData(signal = state.laplaceTimeDomainSignal, progress = state.laplaceAnimationTime) {
    if (!Array.isArray(signal) || signal.length < 2) throw new Error('Laplace frame rendering requires at least two signal samples.');
    const sigma = requireFiniteNumber(state.laplaceSigma, 'Laplace sigma');
    const omega = requireFiniteNumber(state.laplaceOmega, 'Laplace omega');
    const p = requireFiniteNumber(progress, 'Laplace animation progress');
    if (windingCache?.signal === signal && windingCache.sigma === sigma && windingCache.omega === omega && windingCache.progress === p) {
        return windingCache.value;
    }
    const value = buildLaplaceWinding(signal, { sigma, omega, progress: p });
    windingCache = { signal, sigma, omega, progress: p, value };
    return value;
}

function generateLaplaceSignal(funcType, frequency, amplitude, timeWindow, samples) {
    return generateNativeTransformSignal(
        funcType,
        requireFiniteNumber(frequency, 'Laplace frequency'),
        requireFiniteNumber(amplitude, 'Laplace amplitude'),
        requireFiniteNumber(timeWindow, 'Laplace time window'),
        requireInteger(samples, 'Laplace sample count'),
        Math.floor(Math.random() * 0x7fffffff)
    );
}

function computeLaplaceSpectrum(signal) {
    if (!Array.isArray(signal) || !signal.length) return [];
    return computeNativeSpectrum(signal.map((s, i) => requireFiniteNumber(s?.value, `Laplace sample ${i}`)));
}

function featureLabel(pt) {
    const r = Math.abs(pt.sigma) < 1e-12 ? 0 : pt.sigma;
    const im = Math.abs(pt.omega) < 1e-12 ? 0 : pt.omega;
    const base = !im ? `s = ${r.toFixed(2)}`
        : !r ? `s = ${im < 0 ? '-' : ''}j${Math.abs(im).toFixed(2)}`
            : `s = ${r.toFixed(2)} ${im < 0 ? '-' : '+'} j${Math.abs(im).toFixed(2)}`;
    return pt.order > 1 ? `${base} (×${pt.order})` : base;
}

const emptyROC = () => ({ rocType: 'entire', boundary: null, description: 'Entire s-plane (finite sampled signal)' });

function setLaplaceSurface(options, signal, analysis = null) {
    let minS = -3, maxS = 2, maxW = Math.max(5, options.frequency * 2 * PI);
    if (analysis?.poles?.length) {
        let pMin = Infinity, pMax = -Infinity;
        for (const p of analysis.poles) {
            pMin = Math.min(pMin, p.sigma);
            pMax = Math.max(pMax, p.sigma);
            maxW = Math.max(maxW, Math.abs(p.omega));
        }
        minS = Math.min(-1, pMin - 2, analysis.rocBoundary - 3);
        maxS = Math.max(1, pMax + 2, analysis.rocBoundary + 3);
    }
    state.laplaceSurface = Object.freeze({
        ...options,
        sigmaRange: Object.freeze([minS, maxS]),
        omegaRange: Object.freeze([-(maxW + 2), maxW + 2]),
        sigmaSteps: 70, omegaSteps: 70,
        revision: ++laplaceSurfaceRevision,
        sampled: !ANALYTICAL_LAPLACE_FUNCTIONS.has(options.functionKey),
        signal: Object.freeze(signal.slice())
    });
}

export function updateLaplaceEvaluationPoint() {
    if (!state.laplaceModeEnabled) return;
    const signal = state.laplaceTimeDomainSignal;
    if (!Array.isArray(signal) || signal.length < 2) {
        state.laplaceCurrentValue = null;
        state.laplaceComSweep = [];
        return;
    }
    const { real, imag } = buildLaplaceWinding(signal, {
        sigma: requireFiniteNumber(state.laplaceSigma, 'Laplace sigma'),
        omega: requireFiniteNumber(state.laplaceOmega, 'Laplace omega'),
        progress: 1
    }).integral;
    state.laplaceCurrentValue = { real, imag, magnitude: Math.hypot(real, imag), phase: Math.atan2(imag, real) };
    state.laplaceComSweep = computeCenterOfMassFrequencySweep(signal);
}

export function setLaplaceSurfaceViewport(sigmaRange, omegaRange, viewportZoom) {
    state.laplaceSurface = Object.freeze({
        ...state.laplaceSurface,
        sigmaRange: Object.freeze([...sigmaRange]),
        omegaRange: Object.freeze([...omegaRange]),
        viewportZoom
    });
}

export function scaleLaplaceSurfaceViewport(factor, viewportZoom) {
    const scale = ([lo, hi]) => {
        const c = (lo + hi) * 0.5, h = (hi - lo) * factor * 0.5;
        return [c - h, c + h];
    };
    setLaplaceSurfaceViewport(scale(state.laplaceSurface.sigmaRange), scale(state.laplaceSurface.omegaRange), viewportZoom);
}

export function updateLaplaceTransform() {
    if (!state.laplaceModeEnabled) return;
    const opts = currentOptions();
    let signal;
    if (ANALYTICAL_LAPLACE_FUNCTIONS.has(opts.functionKey)) {
        const analysis = buildNativeLaplaceAnalysis(opts);
        signal = analysis.samples;
        state.laplacePoles = analysis.poles.map(p => ({ ...p, label: featureLabel(p) }));
        state.laplaceZeros = analysis.zeros.map(z => ({ ...z, label: featureLabel(z) }));
        state.laplaceROC = Number.isFinite(analysis.rocBoundary)
            ? { rocType: 'right_half', boundary: analysis.rocBoundary, description: `ROC: σ > ${analysis.rocBoundary.toFixed(2)} (right-sided signal)` }
            : emptyROC();
        setLaplaceSurface(opts, signal, analysis);
    } else {
        signal = generateLaplaceSignal(opts.functionKey, opts.frequency, opts.amplitude, opts.timeWindow, opts.sampleCount);
        state.laplacePoles = [];
        state.laplaceZeros = [];
        state.laplaceROC = emptyROC();
        setLaplaceSurface(opts, signal);
    }
    state.laplaceTimeDomainSignal = signal;
    state.laplaceSpectrum = computeLaplaceSpectrum(signal);
    updateLaplaceEvaluationPoint();
}

export function computeCenterOfMassFrequencySweep(signal, options = {}) {
    if (!Array.isArray(signal) || signal.length < 2) return [];
    const sigma = requireFiniteNumber(options.sigma ?? state.laplaceSigma, 'Laplace sigma');
    const maxFreq = requireFiniteNumber(options.maxFreq ?? Math.max(10, (state.laplaceFrequency || 2) * 2.5), 'COM max frequency');
    const minFreq = requireFiniteNumber(options.minFreq ?? 0, 'COM min frequency');
    const steps = requireInteger(options.steps ?? 300, 'COM sweep steps');
    const n = signal.length;
    const times = Float64Array.from(signal, s => s.t);
    const totalT = Math.max(1e-6, times[n - 1] - times[0]);
    const wdt = new Float64Array(n);
    for (let i = 0; i < n; i++) {
        const dt = i === 0 ? times[1] - times[0] : i === n - 1 ? times[n - 1] - times[n - 2] : (times[i + 1] - times[i - 1]) * 0.5;
        const damp = sigma ? Math.exp(Math.max(-LIMITS.eps.expClip, Math.min(LIMITS.eps.expClip, -sigma * times[i]))) : 1;
        wdt[i] = signal[i].value * damp * dt;
    }
    const sweep = new Array(steps + 1);
    for (let s = 0; s <= steps; s++) {
        const freq = minFreq + (s / steps) * (maxFreq - minFreq);
        const omega = TWO_PI * freq;
        let re = 0, im = 0;
        for (let i = 0; i < n; i++) {
            const a = -omega * times[i];
            re += wdt[i] * Math.cos(a);
            im += wdt[i] * Math.sin(a);
        }
        const real = re / totalT, imag = im / totalT;
        sweep[s] = { freq, omega, real, imag, magnitude: Math.hypot(real, imag) };
    }
    return sweep;
}

function buildSampledLaplaceSurface(surface, { mode, clipHeight }) {
    if (!surface?.sampled || !Array.isArray(surface.signal)) throw new Error('Sampled Laplace surface data is required.');
    if (!['magnitude', 'phase', 'combined'].includes(mode)) throw new Error(`Unsupported Laplace surface mode: ${mode}.`);
    const clip = requireFiniteNumber(clipHeight, 'Laplace clip height');
    if (clip <= 0) throw new Error('Laplace clip height must be positive.');
    const sSteps = requireInteger(surface.sigmaSteps, 'Laplace sigma steps');
    const wSteps = requireInteger(surface.omegaSteps, 'Laplace omega steps');
    const [minS, maxS] = surface.sigmaRange, [minW, maxW] = surface.omegaRange;
    const cols = sSteps + 1, rows = wSteps + 1, vCount = cols * rows;
    const positions = new Float32Array(vCount * 3), normals = new Float32Array(vCount * 3);
    const magnitudeValues = new Float32Array(vCount), phaseValues = new Float32Array(vCount);
    const indices = new Uint32Array(sSteps * wSteps * 6);
    const sig = surface.signal;
    const logClip = Math.log1p(clip);

    for (let r = 0; r < rows; r++) {
        const omega = minW + (r / wSteps) * (maxW - minW);
        const zPos = ((omega - (minW + maxW) * 0.5) / (maxW - minW)) * LAPLACE_SURFACE_FRAME.depth;
        for (let c = 0; c < cols; c++) {
            const sigma = minS + (c / sSteps) * (maxS - minS);
            let re = 0, im = 0;
            for (let i = 0; i < sig.length - 1; i++) {
                const a = sig[i], b = sig[i + 1], dt = b.t - a.t;
                if (!(dt > 0)) continue;
                const sa = a.value * Math.exp(Math.max(-LIMITS.eps.expClip, Math.min(LIMITS.eps.expClip, -sigma * a.t)));
                const sb = b.value * Math.exp(Math.max(-LIMITS.eps.expClip, Math.min(LIMITS.eps.expClip, -sigma * b.t)));
                re += (sa * Math.cos(-omega * a.t) + sb * Math.cos(-omega * b.t)) * dt * 0.5;
                im += (sa * Math.sin(-omega * a.t) + sb * Math.sin(-omega * b.t)) * dt * 0.5;
            }
            const idx = r * cols + c, off = idx * 3;
            const mag = Math.min(clip, Math.max(0, Math.hypot(re, im)));
            const ph = Math.atan2(im, re);
            magnitudeValues[idx] = mag;
            phaseValues[idx] = ph;
            positions[off] = ((sigma - (minS + maxS) * 0.5) / (maxS - minS)) * LAPLACE_SURFACE_FRAME.width;
            positions[off + 1] = mode === 'phase'
                ? Math.max(-1, Math.min(1, ph / PI)) * (LAPLACE_SURFACE_FRAME.height * 0.5)
                : (Math.log1p(mag) / logClip) * LAPLACE_SURFACE_FRAME.height;
            positions[off + 2] = zPos;
        }
    }
    for (let r = 0; r < rows; r++) {
        const d = r ? r - 1 : r, u = r < wSteps ? r + 1 : r;
        for (let c = 0; c < cols; c++) {
            const l = c ? c - 1 : c, ri = c < sSteps ? c + 1 : c;
            const idx = r * cols + c;
            const sx = positions[(r * cols + ri) * 3] - positions[(r * cols + l) * 3];
            const sz = positions[(u * cols + c) * 3 + 2] - positions[(d * cols + c) * 3 + 2];
            const nx = sx ? -(positions[(r * cols + ri) * 3 + 1] - positions[(r * cols + l) * 3 + 1]) / sx : 0;
            const nz = sz ? -(positions[(u * cols + c) * 3 + 1] - positions[(d * cols + c) * 3 + 1]) / sz : 0;
            const inv = 1 / Math.sqrt(nx * nx + nz * nz + 1);
            normals[idx * 3] = nx * inv; normals[idx * 3 + 1] = inv; normals[idx * 3 + 2] = nz * inv;
        }
    }
    let cur = 0;
    for (let r = 0; r < wSteps; r++) {
        for (let c = 0; c < sSteps; c++) {
            const a = r * cols + c, b = a + 1, k = a + cols, d = k + 1;
            indices[cur++] = a; indices[cur++] = k; indices[cur++] = b;
            indices[cur++] = b; indices[cur++] = k; indices[cur++] = d;
        }
    }
    return { positions, normals, magnitudeValues, phaseValues, indices, minSigma: minS, maxSigma: maxS, minOmega: minW, maxOmega: maxW };
}

export function laplaceSurfaceGeometryKey(surface, options = {}) {
    return [
        surface?.revision, ...(surface?.sigmaRange ?? []), ...(surface?.omegaRange ?? []),
        options.mode ?? state.laplaceVizMode, options.clipHeight ?? state.laplaceClipHeight, options.palette ?? state.surfacePalette
    ].join('|');
}

export function buildLaplaceSurfaceGeometry(surface, options = {}) {
    if (!surface) throw new Error('Laplace surface data is required.');
    const key = laplaceSurfaceGeometryKey(surface, options);
    if (surfaceGeometryCache?.key === key) return surfaceGeometryCache.geometry;
    const mode = options.mode ?? state.laplaceVizMode;
    const clipHeight = requireFiniteNumber(options.clipHeight ?? state.laplaceClipHeight, 'Laplace clip height');
    if (clipHeight <= 0) throw new Error('Laplace clip height must be positive.');
    const geom = surface.sampled
        ? buildSampledLaplaceSurface(surface, { mode, clipHeight })
        : buildNativeLaplaceSurface(surface, { mode, clipHeight });
    const colors = new Float32Array(geom.positions.length);
    const lut = paletteLutFor(options.palette ?? state.surfacePalette);
    const logClip = Math.log1p(clipHeight);
    for (let i = 0, o = 0; i < geom.magnitudeValues.length; i++, o += 3) {
        paletteColor(lut, mode === 'magnitude' ? Math.log1p(geom.magnitudeValues[i]) / logClip : (geom.phaseValues[i] + PI) / (2 * PI), colors, o);
    }
    const result = { ...geom, colors, contourValues: mode === 'phase' ? geom.phaseValues : geom.magnitudeValues };
    surfaceGeometryCache = { key, geometry: result };
    return result;
}

export function laplaceSurfaceFrame(surface, mode = state.laplaceVizMode) {
    const isPhase = mode === 'phase';
    return {
        ...LAPLACE_SURFACE_FRAME,
        yMin: isPhase ? -LAPLACE_SURFACE_FRAME.height * 0.5 : 0,
        yMax: isPhase ? LAPLACE_SURFACE_FRAME.height * 0.5 : LAPLACE_SURFACE_FRAME.height,
        axisLabels: { x: 'σ', z: 'jω', y: mode === 'magnitude' ? '|F(s)|' : isPhase ? '∠F(s)' : '|F(s)| + ∠F(s)' },
        coordinateBounds: { xRange: [...surface.sigmaRange], zRange: [...surface.omegaRange] }
    };
}

function laplaceCoord(v, min, max, span) {
    const range = max - min;
    if (![v, min, max, span].every(Number.isFinite) || range <= 0) throw new Error('Laplace surface coordinates require finite increasing bounds.');
    return ((v - (min + max) * 0.5) / range) * span;
}

function checkFeatures(list, label) {
    if (!Array.isArray(list)) throw new Error(`${label} must be an array.`);
    list.forEach((p, i) => { if (!Number.isFinite(p?.sigma) || !Number.isFinite(p?.omega)) throw new Error(`${label} ${i} requires finite sigma and omega coordinates.`); });
    return list;
}

export function laplaceSurfaceOverlayKey(surface, options = {}) {
    const poles = checkFeatures(state.laplacePoles, 'Laplace poles');
    const zeros = checkFeatures(state.laplaceZeros, 'Laplace zeros');
    return [
        surface?.revision, options.mode, ...(surface?.sigmaRange || []), ...(surface?.omegaRange || []),
        options.showPolesZeros ? 1 : 0, options.showFourierLine ? 1 : 0,
        options.showROC ? 1 : 0, state.laplaceROC?.boundary,
        ...poles.flatMap(p => ['p', p.sigma, p.omega]), ...zeros.flatMap(z => ['z', z.sigma, z.omega])
    ].join('|');
}

export function buildLaplaceSurfaceOverlays(surface, options = {}) {
    const poles = checkFeatures(state.laplacePoles, 'Laplace poles');
    const zeros = checkFeatures(state.laplaceZeros, 'Laplace zeros');
    const [minS, maxS] = surface.sigmaRange, [minW, maxW] = surface.omegaRange;
    const toScene = (s, w, y = 0.08) => [
        laplaceCoord(s, minS, maxS, LAPLACE_SURFACE_FRAME.width), y,
        laplaceCoord(w, minW, maxW, LAPLACE_SURFACE_FRAME.depth)
    ];
    const overlays = [];
    if (options.showFourierLine && minS <= 0 && maxS >= 0) {
        overlays.push({ type: 'line', points: [toScene(0, minW, 0.11), toScene(0, maxW, 0.11)], color: 0xfde68a, dashed: true, opacity: 0.8 });
    }
    const boundary = state.laplaceROC?.boundary;
    if (options.showROC && boundary !== null && boundary !== undefined && boundary >= minS && boundary <= maxS) {
        overlays.push(
            { type: 'line', points: [toScene(boundary, minW, 0.11), toScene(boundary, maxW, 0.11)], color: 0x4ade80, dashed: true, opacity: 0.8 },
            {
                type: 'plane',
                width: Math.abs(laplaceCoord(maxS, minS, maxS, LAPLACE_SURFACE_FRAME.width) - laplaceCoord(boundary, minS, maxS, LAPLACE_SURFACE_FRAME.width)),
                depth: LAPLACE_SURFACE_FRAME.depth, color: 0x4ade80, opacity: 0.08,
                position: toScene((maxS + boundary) / 2, (minW + maxW) / 2, 0.01)
            }
        );
    }
    if (!options.showPolesZeros) return overlays;
    const h = laplaceSurfaceFrame(surface, options.mode).yMax + 0.16;
    poles.forEach(p => overlays.push({ type: 'marker', shape: 'pole', color: 0xfb923c, position: toScene(p.sigma, p.omega, h) }));
    zeros.forEach(z => overlays.push({ type: 'marker', shape: 'zero', color: 0x67e8f9, position: toScene(z.sigma, z.omega, h) }));
    return overlays;
}
