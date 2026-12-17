/** @jsxImportSource preact */
import { state } from '../../store/state.js';
import { useAppState, isThemeModalOpen, closeThemeModal } from '../ui-state.js';
import { requestDomainRedraw } from '../../rendering/redraw-scheduler.js';
import { persistThemePreferences } from '../theme.js';
import { ThemeOptions } from './theme-and-palette-options.jsx';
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

export function ThemeModal() {
    return (
        <div id="theme_modal" class={isThemeModalOpen.value ? '' : 'hidden'}>
            <div class="theme-modal-backdrop" id="theme_modal_backdrop" onClick={closeThemeModal} />
            <div class="theme-modal-content">
                <button id="close_theme_modal_btn" class="theme-modal-close-btn" aria-label="Close theme modal" onClick={closeThemeModal}><Icon name="x" /></button>
                <div class="theme-modal-header">
                    <h2>Display & themes</h2>
                    <p>Choose a color theme and custom grid line colors</p>
                </div>
                <div class="theme-list-container" id="theme_list_container"><ThemeOptions /></div>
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
