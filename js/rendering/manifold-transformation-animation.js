import { state, context, zPlaneParams } from '../store/state.js';
import { ThreeManifoldsRenderer } from './3d-manifolds-renderer.js';
import { generateCurrentInputShapePointSets } from './shape-generators.js';
import { resolveActiveMap } from '../math/active-map.js';
import { getMediaSource, isMediaInputShape } from '../utils/raster-media.js';

const ANIMATION_DURATION = 4.0;
const BOUNCE_PAUSE_TIME = 1.0;

const planeConfig = id => {
    const u = id.toUpperCase();
    return {
        containerKey: `${id}PlaneThreejsContainer`,
        progressKey: `manifoldTransformationProgress${u}`,
        playingKey: `manifoldTransformationPlaying${u}`,
        speedKey: `manifoldTransformationSpeed${u}`
    };
};

class PlaneController {
    constructor(id) {
        this.id = id;
        this.config = planeConfig(id);
        this.renderer = null;
        this.direction = 1;
        this.pauseTimer = 0;
        this.buildInputs = [];
    }

    init() {
        if (this.renderer) return;
        const container = context.controls[this.config.containerKey];
        if (container) this.renderer = new ThreeManifoldsRenderer(container, this.id);
    }

    build(map = this.id === 'w' ? resolveActiveMap() : null) {
        if (!this.renderer) return;
        this.renderer.setTransform(map);
        this.renderer.setManifold(state.selectedManifold);

        const progress = !state.manifoldTransformationEnabled && this.id === 'w'
            ? 1.0
            : (state[this.config.progressKey] ?? 0);

        if (isMediaInputShape()) {
            const source = getMediaSource();
            if (source) { this.renderer.buildRasterManifold(source, progress); return; }
        }

        const pointSets = generateCurrentInputShapePointSets(
            { ...zPlaneParams, minX: -14, maxX: 14, minY: -14, maxY: 14 },
            { currentFunction: state.currentFunction, zetaContinuationEnabled: state.zetaContinuationEnabled, curvePoints: 350, gridDensity: Math.max(state.gridDensity, 20) }
        );
        this.renderer.buildGridFromPointSets(pointSets, progress);
    }

    updateAnimation(dt) {
        if (!state[this.config.playingKey]) return false;
        if (this.pauseTimer > 0) { this.pauseTimer -= dt; return true; }

        let progress = state[this.config.progressKey] + (this.direction * dt * (state[this.config.speedKey] || 1.0)) / ANIMATION_DURATION;
        if (progress >= 1.0) { progress = 1.0; this.direction = -1; this.pauseTimer = BOUNCE_PAUSE_TIME; }
        else if (progress <= 0.0) { progress = 0.0; this.direction = 1; this.pauseTimer = BOUNCE_PAUSE_TIME; }
        state[this.config.progressKey] = progress;
        return true;
    }

    syncRuntime() {
        const map = this.id === 'w' ? resolveActiveMap() : null;
        const inputs = [
            state.selectedManifold, state.currentInputShape, state.currentFunction,
            state.zetaContinuationEnabled, state.gridDensity, state.gridParameters,
            state.a0, state.b0, state.circleR,
            state.arbitraryShapeMode, state.arbitraryShapeExpression,
            state.arbitraryShapeTMin, state.arbitraryShapeTMax,
            state.arbitraryShapeClosed, state.arbitraryShapePoints,
            state.gridColor1, state.gridColor2,
            state.mediaSize, state.mediaAspectRatio, state.mediaVersion, map?.signature
        ];
        if (inputs.some((v, i) => v !== this.buildInputs[i])) {
            this.buildInputs = inputs;
            this.build(map);
        }
    }

    render(progress) {
        if (!this.renderer) return;
        this.renderer.updateGeometry(progress);
        if (this.renderer.renderDirty) this.renderer.render();
    }

    dispose() {
        this.renderer?.dispose();
        this.renderer = null;
        this.buildInputs = [];
    }
}

const controllers = ['z', 'w'].map(id => new PlaneController(id));
const controllerFor = plane => {
    const c = controllers.find(item => item.id === plane);
    if (!c) throw new Error(`Unknown manifold plane: ${plane}.`);
    return c;
};

let animationHandle = null;
let lastFrameTime = 0;

export const initThreeJSRenderers = () => controllers.forEach(c => c.init());
export const syncManifoldRenderers = () => controllers.forEach(c => c.syncRuntime());

export function startManifoldTransformationAnimation() {
    if (animationHandle || !state.manifoldTransformationEnabled ||
        (!state.manifoldTransformationPlayingZ && !state.manifoldTransformationPlayingW)) return;
    lastFrameTime = performance.now();

    const animateFrame = timestamp => {
        if (!state.manifoldTransformationEnabled) { animationHandle = null; return; }
        const raw = (timestamp - lastFrameTime) / 1000;
        const dt = Number.isFinite(raw) && raw > 0 ? Math.min(raw, 0.1) : 0.016;
        lastFrameTime = timestamp;

        let moving = isMediaInputShape() && state.videoIsPlaying;
        const activeProbe = state.probeActive && state.probeZ ? state.probeZ : null;
        for (const c of controllers) {
            if (c.updateAnimation(dt)) moving = true;
            c.renderer?.updateProbe(activeProbe);
            c.render(state[c.config.progressKey]);
        }
        animationHandle = moving ? requestAnimationFrame(animateFrame) : null;
    };
    animationHandle = requestAnimationFrame(animateFrame);
}

export function toggleManifoldTransformationAnimation(plane) {
    const c = controllerFor(plane);
    state[c.config.playingKey] = !state[c.config.playingKey];
    if (state.manifoldTransformationPlayingZ || state.manifoldTransformationPlayingW) startManifoldTransformationAnimation();
}

export function setManifoldTransformationProgress(plane, progress) {
    const c = controllerFor(plane);
    const value = Math.max(0, Math.min(1, Number(progress)));
    state[c.config.playingKey] = false;
    state[c.config.progressKey] = value;
    c.direction = 1;
    c.pauseTimer = 0;
    c.render(value);
}

export function setManifoldTransformationSpeed(plane, speed) {
    state[controllerFor(plane).config.speedKey] = Number(speed);
}

export function disposeThreeJSRenderers() {
    if (animationHandle) { cancelAnimationFrame(animationHandle); animationHandle = null; }
    controllers.forEach(c => c.dispose());
}
