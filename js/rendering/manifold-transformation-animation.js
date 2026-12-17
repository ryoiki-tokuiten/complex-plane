import { state, context, zPlaneParams, getEffectiveChainCount } from '../store/state.js';
import { ThreeManifoldsRenderer, isManifoldSoftwareGl } from './3d-manifolds-renderer.js';
import { generateCurrentInputShapePointSets } from './shape-generators.js';
import { resolveActiveMap } from '../math/active-map.js';
import { getMediaSource, isMediaInputShape } from '../utils/raster-media.js';

const ANIMATION_DURATION = 4.6;
const BOUNCE_PAUSE_TIME = 1.25;

let masterDirection = 1;
let masterPauseTimer = 0;
let animationHandle = null;
let softwareTimerHandle = null;
let lastFrameTime = 0;
let lastReframedManifoldId = null;
let layoutSyncRaf = null;

function resolveManifoldMap() {
    const effectiveCount = getEffectiveChainCount(state);
    return resolveActiveMap(state.chainingEnabled ? Math.max(0, effectiveCount - 1) : 0);
}

function getSyncedProgress() {
    if (!state.manifoldTransformationEnabled) return 1.0;
    const raw = Number(state.manifoldTransformationProgressW);
    return Number.isFinite(raw) ? Math.max(0, Math.min(1, raw)) : 0.0;
}

function setSyncedProgress(value) {
    const clamped = Math.max(0, Math.min(1, Number(value) || 0));
    state.manifoldTransformationProgressZ = clamped;
    state.manifoldTransformationProgressW = clamped;
    return clamped;
}

function isSyncedPlaying() {
    return Boolean(state.manifoldTransformationEnabled && (state.manifoldTransformationPlayingZ || state.manifoldTransformationPlayingW));
}

function setSyncedPlaying(playing) {
    const flag = Boolean(playing);
    state.manifoldTransformationPlayingZ = flag;
    state.manifoldTransformationPlayingW = flag;
}

function getSyncedSpeed() {
    const s = Number(state.manifoldTransformationSpeedW ?? state.manifoldTransformationSpeedZ);
    return Number.isFinite(s) && s > 0 ? s : 1.0;
}

class PlaneController {
    constructor(id) {
        this.id = id;
        this.containerKey = `${id}PlaneThreejsContainer`;
        this.renderer = null;
        this.lastBuildSig = '';
    }

    init(onCameraChange) {
        if (this.renderer) return;
        const container = context.controls[this.containerKey];
        if (!container) return;
        this.renderer = new ThreeManifoldsRenderer(container, this.id, { onCameraChange });
    }

    isActive() {
        if (!state.manifold3dViewEnabled) return false;
        return this.id === 'w' ? true : Boolean(state.manifoldTransformationEnabled);
    }

    build(map, sharedPointSets, progress, extraKey) {
        if (!this.renderer || !this.isActive()) return;
        this.renderer.setTransform(this.id === 'w' ? map : null);
        this.renderer.setManifold(state.selectedManifold);

        if (isMediaInputShape()) {
            const source = getMediaSource();
            if (source) {
                this.renderer.buildRasterManifold(source, progress);
                return;
            }
        }
        this.renderer.buildGridFromPointSets(sharedPointSets, progress, extraKey);
    }

    render(progress) {
        if (!this.renderer || !this.isActive()) return;
        this.renderer.updateGeometry(progress);
        if (this.renderer.renderDirty) this.renderer.render();
    }

    resizeAndRender() {
        if (!this.renderer || !this.isActive()) return;
        this.renderer.resize();
        if (!this.renderer._userHasOrbited) {
            this.renderer.frameManifold();
        }
        this.renderer.renderDirty = true;
        this.renderer.render();
    }

    dispose() {
        this.renderer?.dispose();
        this.renderer = null;
        this.lastBuildSig = '';
    }
}

const zController = new PlaneController('z');
const wController = new PlaneController('w');
const controllers = [zController, wController];

function handleLinkedCameraChange(sourceRenderer) {
    if (!state.manifold3dViewEnabled || !state.manifoldTransformationEnabled) return;
    const other = sourceRenderer === zController.renderer ? wController.renderer : zController.renderer;
    if (!other) return;
    other.applyCameraState(sourceRenderer.getCameraState());
}

function scheduleLayoutResize() {
    if (layoutSyncRaf !== null) return;
    layoutSyncRaf = requestAnimationFrame(() => {
        layoutSyncRaf = null;
        if (!state.manifold3dViewEnabled) return;
        for (const c of controllers) c.resizeAndRender();
    });
}

function stopScheduledFrames() {
    if (animationHandle !== null) {
        cancelAnimationFrame(animationHandle);
        animationHandle = null;
    }
    if (softwareTimerHandle !== null) {
        clearTimeout(softwareTimerHandle);
        softwareTimerHandle = null;
    }
}

function afterSoftwareDraw(cb) {
    const activeRenderer = wController.renderer || zController.renderer;
    const gl = activeRenderer?.renderer?.getContext?.();
    if (!gl || typeof gl.fenceSync !== 'function') {
        softwareTimerHandle = window.setTimeout(cb, 85);
        return;
    }
    const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    gl.flush();
    const poll = () => {
        const status = sync && gl.getSyncParameter(sync, gl.SYNC_STATUS);
        if (status === gl.UNSIGNALED) {
            softwareTimerHandle = window.setTimeout(poll, 8);
        } else {
            if (sync) gl.deleteSync(sync);
            softwareTimerHandle = window.setTimeout(cb, 85);
        }
    };
    softwareTimerHandle = window.setTimeout(poll, 8);
}

export function initThreeJSRenderers() {
    let created = false;
    for (const c of controllers) {
        if (!c.renderer && c.isActive()) {
            c.init(handleLinkedCameraChange);
            created = true;
        }
    }
    if (created) {
        // Sync initial camera state between Z and W if one already existed
        if (zController.renderer && wController.renderer) {
            zController.renderer.applyCameraState(wController.renderer.getCameraState());
        }
        scheduleLayoutResize();
    }
}

export function syncManifoldRenderers() {
    if (!state.manifold3dViewEnabled) return;
    initThreeJSRenderers();

    const manifoldChanged = lastReframedManifoldId !== state.selectedManifold;
    if (manifoldChanged) {
        lastReframedManifoldId = state.selectedManifold;
        for (const c of controllers) {
            if (c.renderer) {
                c.renderer.setManifold(state.selectedManifold, { reframeCamera: true });
            }
        }
    }

    const map = resolveManifoldMap();
    const progress = getSyncedProgress();
    // Ensure Z & W state values stay locked together even after external state mutations
    if (state.manifoldTransformationEnabled &&
        Math.abs((state.manifoldTransformationProgressZ ?? 0) - progress) > 1e-6) {
        state.manifoldTransformationProgressZ = progress;
    }

    const xRange = zPlaneParams?.currentVisXRange || [-4, 4];
    const yRange = zPlaneParams?.currentVisYRange || [-4, 4];
    const rangeKey = `${xRange[0].toFixed(4)},${xRange[1].toFixed(4)},${yRange[0].toFixed(4)},${yRange[1].toFixed(4)}`;
    const gridParamsKey = state.gridParameters ? JSON.stringify(state.gridParameters) : '';
    const arbPtsKey = Array.isArray(state.arbitraryShapePoints) ? state.arbitraryShapePoints.length : 0;

    const sharedKey = [
        state.selectedManifold,
        state.manifoldTransformationEnabled ? 'anim' : 'static',
        state.currentInputShape,
        state.currentFunction,
        state.zetaContinuationEnabled,
        state.gridDensity,
        gridParamsKey,
        state.a0, state.b0, state.circleR,
        state.arbitraryShapeMode, state.arbitraryShapeExpression,
        state.arbitraryShapeTMin, state.arbitraryShapeTMax,
        state.arbitraryShapeClosed, arbPtsKey,
        state.gridColor1, state.gridColor2,
        state.themeId,
        state.mediaSize, state.mediaAspectRatio, state.mediaVersion, state.mediaOpacity,
        rangeKey,
        map?.signature || 'id'
    ].join('|');

    const activeProbe = state.probeActive && state.probeZ ? state.probeZ : null;
    let sharedPointSets = null;

    for (const c of controllers) {
        if (!c.renderer || !c.isActive()) continue;
        const needsBuild = c.lastBuildSig !== sharedKey;
        if (needsBuild) {
            if (!sharedPointSets && !isMediaInputShape()) {
                const manifoldDensity = state.currentInputShape === 'grid_dots'
                    ? Math.min(Math.max(state.gridDensity, 2), 90)
                    : Math.max(state.gridDensity, 14);
                sharedPointSets = generateCurrentInputShapePointSets(zPlaneParams, {
                    currentFunction: state.currentFunction,
                    zetaContinuationEnabled: state.zetaContinuationEnabled,
                    curvePoints: 320,
                    gridDensity: manifoldDensity
                });
            }
            c.lastBuildSig = sharedKey;
            c.build(map, sharedPointSets || [], progress, `${rangeKey}|${gridParamsKey}`);
        }
        c.renderer.updateProbe(activeProbe);
        c.render(progress);
    }

    if (manifoldChanged) scheduleLayoutResize();
}

export function startManifoldTransformationAnimation() {
    if (animationHandle !== null || softwareTimerHandle !== null) return;
    if (!state.manifold3dViewEnabled || !state.manifoldTransformationEnabled) return;
    if (!isSyncedPlaying() && !(isMediaInputShape() && state.videoIsPlaying)) return;

    lastFrameTime = performance.now();

    const stepFrame = timestamp => {
        animationHandle = null;
        softwareTimerHandle = null;

        if (!state.manifold3dViewEnabled || !state.manifoldTransformationEnabled) return;

        const now = typeof timestamp === 'number' ? timestamp : performance.now();
        const raw = (now - lastFrameTime) / 1000;
        const dt = Number.isFinite(raw) && raw > 0 ? Math.min(raw, 0.08) : 0.016;
        lastFrameTime = now;

        const playing = isSyncedPlaying();
        let progress = getSyncedProgress();
        if (playing) {
            if (masterPauseTimer > 0) {
                masterPauseTimer -= dt;
            } else {
                const speed = getSyncedSpeed();
                progress += (masterDirection * dt * speed) / ANIMATION_DURATION;
                if (progress >= 1.0) {
                    progress = 1.0;
                    masterDirection = -1;
                    masterPauseTimer = BOUNCE_PAUSE_TIME;
                } else if (progress <= 0.0) {
                    progress = 0.0;
                    masterDirection = 1;
                    masterPauseTimer = BOUNCE_PAUSE_TIME;
                }
                setSyncedProgress(progress);
            }
        }

        const activeProbe = state.probeActive && state.probeZ ? state.probeZ : null;
        for (const c of controllers) {
            if (!c.renderer || !c.isActive()) continue;
            c.renderer.updateProbe(activeProbe);
            c.render(progress);
        }

        const keepGoing = playing || (isMediaInputShape() && state.videoIsPlaying);
        if (!keepGoing) return;

        if (isManifoldSoftwareGl()) {
            afterSoftwareDraw(() => {
                if (state.manifold3dViewEnabled && state.manifoldTransformationEnabled && (isSyncedPlaying() || (isMediaInputShape() && state.videoIsPlaying))) {
                    stepFrame(performance.now());
                }
            });
        } else {
            animationHandle = requestAnimationFrame(stepFrame);
        }
    };

    animationHandle = requestAnimationFrame(stepFrame);
}

export function resetManifoldTransformationCycle({ startProgress = 0, playing = true } = {}) {
    masterDirection = startProgress >= 0.99 ? -1 : 1;
    masterPauseTimer = 0;
    setSyncedProgress(startProgress);
    setSyncedPlaying(playing);
    stopScheduledFrames();
    syncManifoldRenderers();
    if (playing && state.manifoldTransformationEnabled) startManifoldTransformationAnimation();
}

export function toggleManifoldTransformationAnimation() {
    const next = !isSyncedPlaying();
    setSyncedPlaying(next);
    if (next) {
        masterPauseTimer = 0;
        startManifoldTransformationAnimation();
    } else {
        stopScheduledFrames();
    }
}

export function setManifoldTransformationProgress(_plane, progress) {
    const value = setSyncedProgress(progress);
    setSyncedPlaying(false);
    masterDirection = value >= 0.99 ? -1 : 1;
    masterPauseTimer = 0;
    stopScheduledFrames();
    for (const c of controllers) c.render(value);
}

export function setManifoldTransformationSpeed(_plane, speed) {
    const val = Number(speed);
    if (!Number.isFinite(val) || val <= 0) return;
    state.manifoldTransformationSpeedZ = val;
    state.manifoldTransformationSpeedW = val;
}

export function disposeThreeJSRenderers() {
    stopScheduledFrames();
    if (layoutSyncRaf !== null) {
        cancelAnimationFrame(layoutSyncRaf);
        layoutSyncRaf = null;
    }
    lastReframedManifoldId = null;
    masterDirection = 1;
    masterPauseTimer = 0;
    controllers.forEach(c => c.dispose());
}
