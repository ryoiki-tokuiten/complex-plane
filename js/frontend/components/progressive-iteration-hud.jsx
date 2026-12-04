/** @jsxImportSource preact */
import { useEffect } from 'preact/hooks';
import { state } from '../../store/state.js';
import { useAppState } from '../ui-state.js';
import { requestDomainRedraw } from '../../rendering/redraw-scheduler.js';
import { hasPendingCompute } from '../../native/compute-scheduler.js';
import { isPlanarDomainComputing } from '../../rendering/domain-coloring.js';
import { Icon } from './icon.jsx';

const SPEED_OPTIONS = [0.5, 1, 2, 4, 8, 15];

function resolveHudLayout(s) {
    if (s.laplace) return { hosts: [], driver: null };
    if (s.realPlots) return { hosts: ['real'], driver: 'real' };
    if (s.graphFull && s.graphView) return { hosts: ['graph'], driver: 'graph' };

    const zShowsOutput = Boolean(
        !s.wFull &&
        !s.manifoldTransform &&
        (s.domainColor || s.streamlines || s.vectorField || s.particles || s.radialSteps)
    );
    const wShowsOutput = Boolean(
        !s.zFull &&
        (s.riemann || s.manifold || s.fold3d || s.inputShape !== 'empty_grid')
    );

    const hosts = [];
    if (zShowsOutput) hosts.push('z');
    if (wShowsOutput) hosts.push('w');
    if (!hosts.length && !s.zFull) hosts.push('w');
    return { hosts, driver: hosts[hosts.length - 1] ?? null };
}

function stopEvent(e) {
    e.stopPropagation();
}

export function ProgressiveIterationHud({ host }) {
    const enabled = useAppState('progressiveIterationEnabled');
    const chaining = useAppState('chainingEnabled');
    const total = Math.max(1, Math.floor(Number(useAppState('chainCount')) || 1));
    const step = Math.max(1, Math.min(total, Math.floor(Number(useAppState('progressiveIterationStep')) || total)));
    const playing = Boolean(useAppState('progressiveIterationPlaying'));
    const speed = Number(useAppState('progressiveIterationSpeed')) || 2;

    const laplace = Boolean(useAppState('laplaceModeEnabled'));
    const realPlots = Boolean(useAppState('realPlotsEnabled'));
    const graphView = Boolean(useAppState('graphViewEnabled'));
    const graphFull = Boolean(useAppState('isGraphFullScreen'));
    const zFull = Boolean(useAppState('isZFullScreen'));
    const wFull = Boolean(useAppState('isWFullScreen'));
    const domainColor = Boolean(useAppState('domainColoringEnabled'));
    const streamlines = Boolean(useAppState('streamlineFlowEnabled'));
    const vectorField = Boolean(useAppState('vectorFieldEnabled'));
    const particles = Boolean(useAppState('particleAnimationEnabled'));
    const radialSteps = Boolean(useAppState('radialDiscreteStepsEnabled'));
    const riemann = Boolean(useAppState('riemannSurfaceEnabled'));
    const manifold = Boolean(useAppState('manifold3dViewEnabled'));
    const manifoldTransform = Boolean(useAppState('manifoldTransformationEnabled'));
    const fold3d = Boolean(useAppState('foldSurface3dEnabled'));
    const inputShape = useAppState('currentInputShape');

    const { hosts, driver } = resolveHudLayout({
        laplace, realPlots, graphView, graphFull, zFull, wFull,
        domainColor, streamlines, vectorField, particles, radialSteps,
        riemann, manifold, manifoldTransform, fold3d, inputShape
    });
    const active = Boolean(enabled && chaining && total > 1);
    const visible = Boolean(active && hosts.includes(host));
    const isDriver = Boolean(active && host === driver);

    useEffect(() => {
        if (!isDriver || !playing) return undefined;
        let rafId = null;
        let lastTime = typeof performance !== 'undefined' ? performance.now() : Date.now();
        let carryMs = 0;

        const tick = now => {
            const cur = typeof now === 'number' ? now : (typeof performance !== 'undefined' ? performance.now() : Date.now());
            const dt = Math.max(0, Math.min(250, cur - lastTime));
            lastTime = cur;

            // Lockstep barrier: wait until all active panels (GPU domain coloring + worker pipelines)
            // finish rendering the current iteration before advancing to the next iteration.
            if (!hasPendingCompute() && !isPlanarDomainComputing()) {
                carryMs += dt;
                const intervalMs = 1000 / Math.max(0.25, Number(state.progressiveIterationSpeed) || 2);
                if (carryMs >= intervalMs) {
                    carryMs = 0;
                    const maxStep = Math.max(1, Math.floor(Number(state.chainCount) || 1));
                    const nextStep = Math.floor(Number(state.progressiveIterationStep) || 1) + 1;
                    if (nextStep >= maxStep) {
                        state.progressiveIterationStep = maxStep;
                        state.progressiveIterationPlaying = false;
                        requestDomainRedraw(true);
                        return;
                    }
                    state.progressiveIterationStep = nextStep;
                    requestDomainRedraw(true);
                }
            }

            if (state.progressiveIterationPlaying && state.progressiveIterationEnabled && state.chainingEnabled) {
                rafId = requestAnimationFrame(tick);
            }
        };

        rafId = requestAnimationFrame(tick);
        return () => { if (rafId !== null) cancelAnimationFrame(rafId); };
    }, [isDriver, playing, speed, total]);

    if (!visible) return null;

    const setStep = next => {
        const clamped = Math.max(1, Math.min(total, Math.floor(Number(next) || 1)));
        state.progressiveIterationPlaying = false;
        if (state.progressiveIterationStep !== clamped) {
            state.progressiveIterationStep = clamped;
            requestDomainRedraw(true);
        }
    };

    const togglePlay = () => {
        if (playing) {
            state.progressiveIterationPlaying = false;
            return;
        }
        if (step >= total) {
            state.progressiveIterationStep = 1;
            requestDomainRedraw(true);
        }
        state.progressiveIterationPlaying = true;
    };

    const setSpeed = next => {
        const val = Number(next);
        if (Number.isFinite(val) && val > 0) state.progressiveIterationSpeed = val;
    };

    return (
        <div
            class="progressive-iteration-hud"
            data-progressive-hud={host}
            role="group"
            aria-label="Progressive iteration playback"
            onMouseDown={stopEvent}
            onMouseMove={stopEvent}
            onMouseUp={stopEvent}
            onPointerDown={stopEvent}
            onWheel={stopEvent}
            onClick={stopEvent}
            onContextMenu={stopEvent}
        >
            <div class="progressive-hud-transport">
                <button
                    type="button"
                    class="progressive-hud-btn"
                    aria-label="Previous iteration"
                    title="Previous iteration"
                    disabled={step <= 1}
                    onClick={() => setStep(step - 1)}
                >
                    <Icon name="arrow-left" size={15} />
                </button>
                <button
                    type="button"
                    class={`progressive-hud-btn progressive-hud-play${playing ? ' is-playing' : ''}`}
                    aria-label={playing ? 'Pause progressive iterations' : 'Play progressive iterations'}
                    title={playing ? 'Pause' : 'Play'}
                    onClick={togglePlay}
                >
                    <Icon name={playing ? 'pause' : 'play'} size={15} />
                </button>
                <button
                    type="button"
                    class="progressive-hud-btn"
                    aria-label="Next iteration"
                    title="Next iteration"
                    disabled={step >= total}
                    onClick={() => setStep(step + 1)}
                >
                    <Icon name="arrow-right" size={15} />
                </button>
                <button
                    type="button"
                    class="progressive-hud-btn"
                    aria-label="Reset to iteration 1"
                    title="Reset to iteration 1"
                    onClick={() => setStep(1)}
                >
                    <Icon name="rotate-ccw" size={14} />
                </button>
            </div>
            <span class="progressive-hud-divider" aria-hidden="true" />
            <span class="progressive-hud-readout" aria-live="polite">
                <span>iter</span>
                <strong>{step}</strong>
                <span>/ {total}</span>
            </span>
            <input
                type="range"
                class="progressive-hud-scrubber"
                min="1"
                max={total}
                step="1"
                value={step}
                aria-label="Iteration step"
                onInput={e => setStep(e.currentTarget.value)}
            />
            <select
                class="progressive-hud-speed"
                aria-label="Playback speed"
                value={String(speed)}
                onChange={e => setSpeed(e.currentTarget.value)}
            >
                {SPEED_OPTIONS.map(opt => (
                    <option key={opt} value={String(opt)}>{opt}/s</option>
                ))}
            </select>
        </div>
    );
}
