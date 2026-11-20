/** @jsxImportSource preact */
import { useEffect, useRef } from 'preact/hooks';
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
    const vertical = useAppState('verticalLayoutEnabled');
    const zoomControls = useAppState('canvasZoomControlsEnabled');
    const density = useAppState('gridDensity') ?? 15;
    const opacity = useAppState('backgroundGridOpacity') ?? 1.0;
    const probeSize = useAppState('probeNeighborhoodSize') ?? 0.2;
    const layoutApplied = useRef(false);

    useEffect(() => {
        if (vertical === undefined) {
            state.verticalLayoutEnabled = localStorage.getItem('complex_verticalLayoutEnabled') === 'true';
            return;
        }
        localStorage.setItem('complex_verticalLayoutEnabled', String(vertical));
        const needsRefresh = vertical || layoutApplied.current;
        layoutApplied.current = true;
        if (needsRefresh) window.dispatchEvent(new Event('resize'));
    }, [vertical]);

    useEffect(() => {
        if (typeof localStorage !== 'undefined') localStorage.setItem('complex_canvasZoomControlsEnabled', String(Boolean(zoomControls)));
    }, [zoomControls]);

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
                    <h2>Themes & Display</h2>
                    <p>Select application theme, accent colors, layout, and visualization controls.</p>
                </div>
                <div class="theme-list-container" id="theme_list_container"><ThemeOptions /></div>
                <div class="theme-modal-section">
                    <div class="theme-modal-sliders-row">
                        <ModalSlider id="grid_density_slider" outputId="grid_density_value_display" label="Grid Density:" display={density}
                            value={density} min="5" max={gridDensityMax(state)} step="1" tooltip="Number of lines in the z-plane input grid"
                            onValue={v => { state.gridDensity = parseInt(v, 10); requestDomainRedraw(true); }} />
                        <ModalSlider id="background_grid_opacity_slider" outputId="background_grid_opacity_value_display" label="Grid Opacity:" display={`${Math.round(opacity * 100)}%`}
                            value={opacity} min="0" max="2.5" step="0.05" tooltip="Background grid opacity across all canvases"
                            onValue={v => { state.backgroundGridOpacity = parseFloat(v); requestDomainRedraw(true); }} />
                        <ModalSlider id="neighborhood_size_slider" outputId="neighborhood_size_value_display" label={<>Probe (r<sub>local</sub>):</>} display={Number(probeSize).toFixed(2)}
                            value={probeSize} min="0.05" max="0.5" step="0.01" tooltip="Probe radius (r_local) for f'(z) and local properties"
                            onValue={v => { state.probeNeighborhoodSize = parseFloat(v); requestUiRedraw(); }} />
                    </div>
                </div>
                <div class="theme-modal-section">
                    {toggleRow('enable_vertical_layout_cb', vertical, 'Enable Vertical Layout', 'Switch to vertical layout: panels on left, planes on right', 'verticalLayoutEnabled')}
                    {toggleRow('enable_canvas_zoom_controls_cb', zoomControls, 'Enable On-Canvas Zoom (+ / -)', 'Show smooth zoom (+ / -) controls on the bottom-right corner of canvases', 'canvasZoomControlsEnabled')}
                </div>
                <div class="theme-modal-section">
                    <h3>Custom Grid Colors</h3>
                    <div class="grid-color-pickers-container">
                        <GridColor index="1" stateKey="gridColor1" />
                        <GridColor index="2" stateKey="gridColor2" />
                    </div>
                </div>
            </div>
        </div>
    );
}
