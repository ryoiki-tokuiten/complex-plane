/** @jsxImportSource preact */
import { useAppState } from '../ui-state.js';
import { Icon } from './icon.jsx';
import { getManifold } from '../../rendering/manifold-registry.js';
import {
    setManifoldTransformationProgress,
    setManifoldTransformationSpeed,
    toggleManifoldTransformationAnimation
} from '../../rendering/manifold-transformation-animation.js';

const SPEEDS = [0.25, 0.5, 1, 2];

function stopCanvasPointer(e) {
    e.stopPropagation();
}

export function ManifoldTransformationControls({ plane }) {
    const progress = Number(useAppState('manifoldTransformationProgressW') ?? 0);
    const playing = Boolean(useAppState('manifoldTransformationPlayingW') || useAppState('manifoldTransformationPlayingZ'));
    const speed = Number(useAppState('manifoldTransformationSpeedW') ?? 1);
    const manifold = getManifold(useAppState('selectedManifold'));
    const pct = `${Math.round(Math.max(0, Math.min(1, progress)) * 100)}%`;

    return (
        <div
            class="transformation-hud-inner"
            onPointerDown={stopCanvasPointer}
            onMouseDown={stopCanvasPointer}
            onWheel={stopCanvasPointer}
            onClick={stopCanvasPointer}
        >
            <div class="transformation-hud-header">
                <span class="transformation-hud-title" id={`${plane}_transformation_title`}>{manifold.title}</span>
                <span class="transformation-hud-formula" id={`${plane}_transformation_formula`}>{manifold.formula}</span>
            </div>
            <div class="transformation-hud-controls">
                <button id={`${plane}_transformation_play_pause_btn`} type="button"
                    class={`hud-play-btn${playing ? ' playing' : ''}`} aria-label={playing ? 'Pause morph' : 'Play morph'}
                    onClick={() => toggleManifoldTransformationAnimation(plane)}>
                    <Icon name={playing ? 'pause' : 'play'} size={14} />
                </button>
                <div class="hud-slider-container">
                    <input type="range" id={`${plane}_transformation_progress_slider`} min="0" max="1" step="0.001"
                        aria-label="Manifold morph progress"
                        value={progress} onInput={event => setManifoldTransformationProgress(plane, event.currentTarget.value)} />
                </div>
                <div class="hud-speed-group" id={`${plane}_transformation_speed_group`}>
                    {SPEEDS.map(value => (
                        <button key={value} type="button" class={`speed-btn${Math.abs(value - speed) < 0.01 ? ' active' : ''}`}
                            data-speed={value} data-plane={plane} title={`${value}x Speed`}
                            onClick={() => setManifoldTransformationSpeed(plane, value)}>{value}x</button>
                    ))}
                </div>
            </div>
            <div class="transformation-hud-footer">
                <span>Flat Plane</span>
                <span class="transformation-hud-pct">{pct}</span>
                <span id={`${plane}_transformation_manifold_label`}>{manifold.name}</span>
            </div>
        </div>
    );
}
