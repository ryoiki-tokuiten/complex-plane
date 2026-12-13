/** @jsxImportSource preact */
import { Ui } from '../ui-element.jsx';
import { CheckboxControl, ContourControls, RangeControl } from '../components/ui-controls.jsx';
import { domainGpu } from '../../rendering/domain-coloring.js';

const DOMAIN_RANGES = [
    ['domain_brightness_slider', 'Brightness', 'domain_brightness_value_display', '1.00', '0.5', '1.5', '0.01', 'Adjust overall brightness of domain coloring'],
    ['domain_contrast_slider', 'Contrast', 'domain_contrast_value_display', '1.00', '0.5', '2.0', '0.05', 'Adjust contrast of domain coloring'],
    ['domain_saturation_slider', 'Saturation', 'domain_saturation_value_display', '1.00', '0.0', '2.0', '0.05', 'Adjust color saturation of domain coloring'],
    ['domain_lightness_cycles_slider', 'Lightness cycles', 'domain_lightness_cycles_value_display', '1.00', '0.0', '4.0', '0.25', '0 disables magnitude lightness modulation; higher values add periodic shading']
];

const RIEMANN_RANGES = [
    ['riemann_surface_resolution_slider', 'Resolution', 'riemann_surface_resolution_value_display', '50', '5', '50', '1', 'Geometric detail of the Riemann surface mesh'],
    ['riemann_surface_sheets_slider', 'Visible sheets', 'riemann_surface_sheets_value_display', '5', '1', '9', '2', 'Number of branch sheets rendered at once'],
    ['riemann_surface_branch_center_slider', 'Branch center k', 'riemann_surface_branch_center_value_display', '0', '-20', '20', '1', 'Shift the visible window across the branch family'],
    ['riemann_surface_height_scale_slider', 'Height scale', 'riemann_surface_height_scale_value_display', '1.00', '0.15', '2.5', '0.05', 'Vertical scale of the Riemann surface'],
    ['riemann_surface_height_clip_slider', 'Height clip', 'riemann_surface_height_clip_value_display', '8.0', '0.5', '40', '0.5', 'Symmetric value range mapped into surface height']
];

const MANIFOLD_OPTIONS = [
    ['sphere', 'Riemann sphere (S²)'], ['cylinder', 'Log-cylinder'], ['torus', 'Complex torus (T²)'],
    ['helicoid', 'Riemann helicoid'], ['catenoid', 'Catenoid minimal'], ['enneper', 'Enneper minimal'],
    ['bonnet', 'Bonnet isometric family'], ['klein_bottle', 'Klein bottle immersion'],
    ['pseudosphere', 'Beltrami pseudosphere (H²)'], ['scherk', 'Scherk minimal surface']
];

const RangeControls = ({ controls, labelClass = '' }) => controls.map(([id, label, outputId, value, min, max, step, tooltip]) => (
    <RangeControl key={id} id={id} name={id} label={label} labelClass={labelClass}
        outputId={outputId} outputValue={value} min={min} max={max} step={step} value={value} data-tooltip={tooltip} />
));

function DomainColoringControls() {
    const renderer = domainGpu.value;
    const device = renderer
        .replace(/^ANGLE \([^,]+, (.*), [^,]+\)$/, '$1')
        .replace(/^Vulkan [\d.]+ \((.*)\)$/, '$1')
        .replace(/^([\w]+) \1 /, '$1 ')
        .replace(/ \(0x[0-9a-f]+\)$/i, '');
    return (
        <Ui as="div" id="domain_coloring_options_div" class="inspector-subpanel hidden">
            <div class="domain-palette-selector-container">
                <div class="domain-palette-header">
                    <span class="domain-palette-selector-label domain-palette-label">
                        <span>Palette</span>
                        <Ui as="span" id="active_domain_palette_name" class="active-palette-label" />
                    </span>
                    <Ui as="button" id="view_palette_circle_btn" class="view-palette-circle-btn" type="button" data-tooltip="Open phase wheel and amplitude guide">
                        Color guide
                    </Ui>
                </div>
                <Ui as="div" class="domain-palette-circles" id="domain_palette_circles" />
            </div>
            <div class="inspector-field-grid">
                <Ui as="div" class="control-group" id="orbit_coloring_mode_group">
                    <label for="orbit_coloring_mode_select" class="compact-text">Orbit coloring</label>
                    <Ui as="select" id="orbit_coloring_mode_select" class="control-select" data-tooltip="Observable used to color recursive output chains">
                        <option value="value">Final value</option>
                        <option value="escape">Escape</option>
                        <option value="attractor">Attractor</option>
                    </Ui>
                </Ui>
                <div class="control-group">
                    <label for="domain_res_scale_select" class="compact-text">Quality (SSAA)</label>
                    <Ui as="select" id="domain_res_scale_select" class="control-select" data-tooltip="Supersampling resolution scale for domain coloring">
                        <option value="1">1× Standard</option>
                        <option value="1.5" selected>1.5× High</option>
                        <option value="2">2× Ultra</option>
                        <option value="3">3× Extreme</option>
                    </Ui>
                </div>
            </div>
            {renderer && <small class="compact-text" title={renderer} style={{ overflowWrap: 'anywhere' }}>
                GPU · {device}
            </small>}
            <div class="inspector-check-stack">
                <CheckboxControl id="domain_show_modulus_cb" label="|f(z)| modulus rings" checked />
                <CheckboxControl id="domain_show_phase_cb" label="arg(f) phase rays" />
                <CheckboxControl id="show_domain_coloring_key_cb" label="Color key overlay" />
            </div>
            <div class="inspector-slider-stack">
                <RangeControls controls={DOMAIN_RANGES} labelClass="compact-text" />
            </div>
        </Ui>
    );
}

function ManifoldControls() {
    return (
        <Ui as="div" id="manifold_options_div" class="inspector-subpanel hidden">
            <div class="control-group">
                <label for="manifold_shape_selector" class="compact-text">Manifold surface</label>
                <Ui as="select" id="manifold_shape_selector" class="control-select" data-tooltip="Choose the 3D manifold embedding geometry">
                    {MANIFOLD_OPTIONS.map(([val, label]) => <option key={val} value={val} selected={val === 'sphere'}>{label}</option>)}
                </Ui>
            </div>
            <CheckboxControl id="enable_manifold_transformation_cb" label="Animate flat-to-manifold morph"
                tooltip="Show continuous morph animation from flat plane into 3D manifold" />
            <Ui as="div" id="manifold_surface_options_div" class="inspector-slider-stack">
                <RangeControls controls={[
                    ['manifold_surface_opacity_slider', 'Surface opacity', 'manifold_surface_opacity_value_display', '0.35', '0', '1', '0.05', 'Adjust opacity of the 3D surface mesh'],
                    ['manifold_grid_opacity_slider', 'Wireframe opacity', 'manifold_grid_opacity_value_display', '0.25', '0', '1', '0.05', 'Adjust opacity of the manifold wireframe grid']
                ]} />
            </Ui>
        </Ui>
    );
}

function RiemannSurfaceControls() {
    return (
        <Ui as="div" id="riemann_surface_options_div" class="inspector-subpanel hidden">
            <div class="control-group">
                <label for="riemann_surface_component_selector" class="compact-text">Surface height</label>
                <Ui as="select" id="riemann_surface_component_selector" class="control-select" data-tooltip="Component of w mapped to surface height">
                    <option value="imaginary" selected>Im(w)</option>
                    <option value="real">Re(w)</option>
                    <option value="magnitude">|w|</option>
                    <option value="phase">arg(w)</option>
                </Ui>
            </div>
            <div class="inspector-slider-stack">
                <RangeControls controls={RIEMANN_RANGES} />
            </div>
            <CheckboxControl id="riemann_surface_wireframe_cb" label="Surface grid" checked />
            <ContourControls prefix="riemann_surface" checkboxTooltip="Overlay height level contour lines onto the surface" wrapSlider />
            <div class="riemann-surface-actions">
                <Ui as="button" id="riemann_surface_reset_view_btn" type="button" class="inspector-action-btn">Reset 3D view</Ui>
            </div>
        </Ui>
    );
}

function TaylorSeriesControls() {
    return (
        <Ui as="div" id="taylor_series_options_detail_div" class="inspector-subpanel hidden">
            <div class="taylor-series-header">
                <span class="taylor-series-title">Expand around z₀</span>
                <Ui as="span" id="taylor_series_center_status" class="taylor-series-center-status">z₀ = 0</Ui>
            </div>
            <RangeControl id="taylor_series_order_slider" name="taylor_series_order_slider"
                label="Terms (N)" labelClass="compact-text"
                outputId="taylor_series_order_value_display" outputValue="3"
                min="1" max="15" step="1" value="3"
                data-tooltip="Number of terms (0 to N) in the Taylor series approximation" />
            <Ui as="div" id="taylor_series_custom_center_inputs_div" class="control-group">
                <Ui as="div" id="taylor_complex_points_ui_container" />
            </Ui>
            <Ui as="button" type="button" id="pick_taylor_center_canvas_btn" class="taylor-pick-center-btn" data-tooltip="Click anywhere on a plane to pick the expansion center">
                <Ui as="span" id="pick_taylor_center_btn_text">Pick center on canvas</Ui>
            </Ui>
        </Ui>
    );
}

export function Overlays({ contextPanel = '' }) {
    return (
        <>
            {!contextPanel && <Ui as="div" id="frontend_modal_root" />}
            {contextPanel === 'domain' && <Ui as="div" id="domain_coloring_context_panel"><DomainColoringControls /></Ui>}
            {contextPanel === 'manifold' && <Ui as="div" id="manifold_context_panel"><ManifoldControls /></Ui>}
            {contextPanel === 'riemann' && <Ui as="div" id="riemann_surface_context_panel"><RiemannSurfaceControls /></Ui>}
            {contextPanel === 'taylor' && <Ui as="div" id="taylor_context_panel"><TaylorSeriesControls /></Ui>}
            {!contextPanel && (
                <>
                    <Ui as="div" id="dynamic_plotting_root" />
                    <Ui as="div" id="domain_palette_circle_panel" class="dynamic-plotting-controls hidden" role="dialog" aria-modal="false" aria-label="Domain coloring guide" />
                    <Ui as="div" id="real_plots_palette_circle_panel" class="dynamic-plotting-controls hidden" role="dialog" aria-modal="false" aria-label="Real plots color guide" />
                </>
            )}
        </>
    );
}
