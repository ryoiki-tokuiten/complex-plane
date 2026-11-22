/** @jsxImportSource preact */
import { useEffect } from 'preact/hooks';
import { state } from '../../store/state.js';
import { useAppState, isThemeModalOpen, closeThemeModal } from '../ui-state.js';
import { requestDomainRedraw, requestUiRedraw } from '../../rendering/redraw-scheduler.js';
import { persistThemePreferences } from '../theme.js';
import { ThemeOptions } from './theme-and-palette-options.jsx';
import { gridDensityMax } from '../grid-density.js';
import { Icon } from './icon.jsx';

function GridColor({ index, stateKey }) {
    const color = useAppState(stateKey);
    return (
        <div class="circle-color-picker-wrapper">
            <div class="circle-color-picker" id={`grid_color_${index}_picker_wrapper`} style={{ backgroundColor: color }}>
                <input type="color" id={`grid_color_${index}_input`} value={color} onInput={e => {
                    state[stateKey] = e.currentTarget.value;
                    persistThemePreferences();
                    requestDomainRedraw();
                }} />
            </div>
            <span class="circle-color-picker-label">Grid Line {index}</span>
        </div>
    );
}

function ModalSlider({ id, outputId, label, display, value, min, max, step, tooltip, onValue }) {
    return (
        <div class="control-group theme-modal-slider-group">
            <label for={id} class="theme-slider-label">
                <span>{label}</span>
                <output id={outputId} class="theme-slider-output">{display}</output>
            </label>
            <div class="slider-container theme-slider-container">
                <input type="range" id={id} name={id} min={min} max={max} step={step} value={value}
                    data-tooltip={tooltip} onInput={e => onValue(e.currentTarget.value)} />
            </div>
        </div>
    );
}

export function ThemeModal() {
    const zoomControls = useAppState('canvasZoomControlsEnabled');
    const progressiveIter = useAppState('progressiveIterationEnabled');
    const density = useAppState('gridDensity') ?? 15;
    const opacity = useAppState('backgroundGridOpacity') ?? 1.0;
    const probeSize = useAppState('probeNeighborhoodSize') ?? 0.2;

    useEffect(() => {
        if (typeof localStorage !== 'undefined') localStorage.setItem('complex_canvasZoomControlsEnabled', String(Boolean(zoomControls)));
    }, [zoomControls]);

    useEffect(() => {
        if (typeof localStorage !== 'undefined') localStorage.setItem('complex_progressiveIterationEnabled', String(Boolean(progressiveIter)));
    }, [progressiveIter]);

    const toggleRow = (id, checked, label, tip, key) => (
        <div class="control-group theme-modal-control-group">
            <label for={id} class="slider-label" data-tooltip={tip}>
                <input type="checkbox" id={id} checked={Boolean(checked)} onChange={e => { state[key] = e.currentTarget.checked; }} />
                <span class="custom-checkbox-visual" />{label}
            </label>
        </div>
    );

    return (
        <div id="theme_modal" class={isThemeModalOpen.value ? '' : 'hidden'}>
            <div class="theme-modal-backdrop" id="theme_modal_backdrop" onClick={closeThemeModal} />
            <div class="theme-modal-content">
                <button id="close_theme_modal_btn" class="theme-modal-close-btn" aria-label="Close theme modal" onClick={closeThemeModal}><Icon name="x" /></button>
                <div class="theme-modal-header">
                    <h2>Display & themes</h2>
                    <p>Choose a color theme, canvas layout, and grid appearance</p>
                </div>
                <div class="theme-list-container" id="theme_list_container"><ThemeOptions /></div>
                <div class="theme-modal-section">
                    <div class="theme-modal-sliders-row">
                        <ModalSlider id="grid_density_slider" outputId="grid_density_value_display" label="Grid density" display={density}
                            value={density} min="5" max={gridDensityMax(state)} step="1" tooltip="Number of lines in the z-plane input grid"
                            onValue={v => { state.gridDensity = parseInt(v, 10); requestDomainRedraw(true); }} />
                        <ModalSlider id="background_grid_opacity_slider" outputId="background_grid_opacity_value_display" label="Grid opacity" display={`${Math.round(opacity * 100)}%`}
                            value={opacity} min="0" max="2.5" step="0.05" tooltip="Background grid opacity across all canvases"
                            onValue={v => { state.backgroundGridOpacity = parseFloat(v); requestDomainRedraw(true); }} />
                        <ModalSlider id="neighborhood_size_slider" outputId="neighborhood_size_value_display" label={<>Probe radius (r)</>} display={Number(probeSize).toFixed(2)}
                            value={probeSize} min="0.05" max="0.5" step="0.01" tooltip="Probe radius for local derivative estimation"
                            onValue={v => { state.probeNeighborhoodSize = parseFloat(v); requestUiRedraw(); }} />
                    </div>
                </div>
                <div class="theme-modal-section theme-modal-toggles">
                    {toggleRow('enable_canvas_zoom_controls_cb', zoomControls, 'On-canvas zoom buttons (+ / −)', 'Show zoom controls on the bottom-right corner of canvases', 'canvasZoomControlsEnabled')}
                    {toggleRow('enable_progressive_iteration_cb', progressiveIter, 'I want to see progressive disclosure iteration by iteration', 'Render output-chained maps iteration by iteration with on-canvas playback controls', 'progressiveIterationEnabled')}
                </div>
                <div class="theme-modal-section">
                    <h3>Custom grid lines</h3>
                    <div class="grid-color-pickers-container">
                        <GridColor index="1" stateKey="gridColor1" />
                        <GridColor index="2" stateKey="gridColor2" />
                    </div>
                </div>
            </div>
        </div>
    );
}
