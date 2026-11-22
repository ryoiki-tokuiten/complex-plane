/** @jsxImportSource preact */
import { Ui } from '../ui-element.jsx';
import { Icon } from './icon.jsx';
import { animationSpeed, setAnimationSpeed } from '../animation-controller.js';
import { riemannSurfaceHud, useAppState } from '../ui-state.js';
import { toggleUploadedVideoPlayback, videoPlaybackUi } from '../../utils/raster-media.js';

const SPEEDS = ['0.01', '0.1', '0.5', '1', '2'];

export function AnimationSpeedSelect({ id, tooltip }) {
    return (
        <Ui as="select" id={id} class="animation-speed-selector" data-tooltip={tooltip}
            value={String(animationSpeed(id))} onChange={event => setAnimationSpeed(id, event.currentTarget.value)}>
            {SPEEDS.map(speed => <option key={speed} value={speed}>{speed}x</option>)}
        </Ui>
    );
}

export function RangeControl({
    id, label, outputId, outputValue, outputClass, suffix,
    groupId, groupClass = '', labelClass = '', extra, wrapClass = 'range-control', ...inputProps
}) {
    const cls = `control-group${wrapClass ? ` ${wrapClass}` : ''}${groupClass ? ` ${groupClass}` : ''}`;
    const body = (
        <>
            <label for={id} class={labelClass || undefined}>
                {label}
                {outputId && <Ui as="output" id={outputId} class={outputClass || undefined}>{outputValue}</Ui>}
                {suffix}
            </label>
            <div class="slider-container">
                <Ui as="input" type="range" id={id} {...inputProps} />
                {extra}
            </div>
        </>
    );
    return groupId ? <Ui as="div" id={groupId} class={cls}>{body}</Ui> : <div class={cls}>{body}</div>;
}

export function CheckboxControl({ id, label, textId, tooltip, groupClass = 'control-group-flush', labelClass = 'slider-label', checked }) {
    return (
        <div class={`control-group${groupClass ? ` ${groupClass}` : ''}`}>
            <label for={id} class={labelClass || undefined} data-tooltip={tooltip}>
                <Ui as="input" type="checkbox" id={id} checked={checked} />
                <span class="custom-checkbox-visual" />
                {textId ? <Ui as="span" id={textId}>{label}</Ui> : label}
            </label>
        </div>
    );
}

export function ContourControls({ prefix, checkboxTooltip, panelClass = '', wrapSlider = false }) {
    const slider = (field, label, min, max, step, val) => {
        const input = <Ui as="input" type="range" id={`${prefix}_contour_${field}_slider`} min={min} max={max} step={step} value={val} />;
        return (
            <div class="control-group contour-slider-field">
                <div class="contour-slider-label">
                    <label for={`${prefix}_contour_${field}_slider`}>{label}</label>
                    <Ui as="output" id={`${prefix}_contour_${field}_value_display`}>{val}</Ui>
                </div>
                {wrapSlider ? <div class="slider-container">{input}</div> : input}
            </div>
        );
    };
    return (
        <>
            <div class={`control-group${wrapSlider ? '' : ' spaced-control'}`}>
                <label for={`${prefix}_contours_cb`} data-tooltip={checkboxTooltip}>
                    <Ui as="input" type="checkbox" id={`${prefix}_contours_cb`} />
                    <span class="custom-checkbox-visual" />
                    Contour lines
                </label>
            </div>
            <Ui as="div" id={`${prefix}_contours_details`} class={`contour-controls-panel${panelClass ? ` ${panelClass}` : ''} hidden`}>
                {slider('interval', 'Interval', '0.05', '5.00', '0.05', '2.00')}
                {slider('thickness', 'Line width', '0.2', '5.0', '0.1', '0.5')}
                <div class="contour-action-row">
                    <Ui as="button" id={`${prefix}_show_2d_contour_btn`} class="contour-2d-toggle-btn" type="button">
                        <Icon name="image" />
                        <span>2D contour plot</span>
                    </Ui>
                </div>
            </Ui>
        </>
    );
}

export function FullscreenButton({ id, label, stateKey }) {
    const active = stateKey ? Boolean(useAppState(stateKey)) : false;
    const tip = active ? `Exit ${label} fullscreen` : `Toggle fullscreen view for ${label}`;
    return (
        <Ui as="button" id={id} class="icon-button canvas-icon-button" type="button" data-tooltip={tip} aria-label={tip}>
            <Icon name={active ? 'minimize-2' : 'maximize-2'} />
            <span class="hidden-visually">{tip}</span>
        </Ui>
    );
}

export function ZoomControls({ id, inId, outId, ariaLabel, tipTarget, ariaTarget }) {
    return (
        <Ui as="div" id={id} class="canvas-zoom-controls" aria-label={ariaLabel}>
            <Ui as="button" id={inId} class="canvas-zoom-btn" type="button" data-tooltip={`Zoom in (${tipTarget})`} aria-label={`Zoom in ${ariaTarget}`}>
                <Icon name="plus" />
            </Ui>
            <div class="canvas-zoom-btn-divider" />
            <Ui as="button" id={outId} class="canvas-zoom-btn" type="button" data-tooltip={`Zoom out (${tipTarget})`} aria-label={`Zoom out ${ariaTarget}`}>
                <Icon name="minus" />
            </Ui>
        </Ui>
    );
}

export function RiemannSurfaceHud() {
    const hud = riemannSurfaceHud.value;
    return <div class={`riemann-surface-hud${hud.visible ? '' : ' hidden'}`}>{hud.text}</div>;
}

export function VideoPlaybackButton() {
    const playback = videoPlaybackUi.value;
    return (
        <button id="video_play_pause_btn" type="button" disabled={!playback.available} onClick={toggleUploadedVideoPlayback}>
            {playback.label}
        </button>
    );
}

export function VideoPlaybackStatus() {
    return <div id="video_status_display" class="media-status-text">{videoPlaybackUi.value.status}</div>;
}
