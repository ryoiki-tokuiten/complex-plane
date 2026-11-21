/** @jsxImportSource preact */
import { Ui } from '../ui-element.jsx';
import { CheckboxControl, ContourControls, RangeControl } from '../components/ui-controls.jsx';

const DOMAIN_RANGES = [
    ['domain_brightness_slider', 'Brightness:', 'domain_brightness_value_display', '1.0', '0.5', '1.5', '0.01', 'Adjust overall brightness of the domain coloring'],
    ['domain_contrast_slider', 'Contrast:', 'domain_contrast_value_display', '1.0', '0.5', '2.0', '0.05', 'Adjust contrast of the domain coloring'],
    ['domain_saturation_slider', 'Saturation:', 'domain_saturation_value_display', '1.0', '0.0', '2.0', '0.05', 'Adjust color saturation of the domain coloring'],
    ['domain_lightness_cycles_slider', 'Lightness Cycles:', 'domain_lightness_cycles_value_display', '1.00', '0.0', '4.0', '0.25', '0 disables magnitude lightness modulation; higher values add optional magnitude shading']
];

const RIEMANN_RANGES = [
    ['riemann_surface_resolution_slider', 'Resolution:', 'riemann_surface_resolution_value_display', '50', '5', '50', '1', 'Geometric detail of the Riemann surface mesh'],
    ['riemann_surface_sheets_slider', 'Visible Sheets:', 'riemann_surface_sheets_value_display', '5', '1', '9', '2', 'Number of branch sheets rendered at once'],
    ['riemann_surface_branch_center_slider', 'Branch Center k:', 'riemann_surface_branch_center_value_display', '0', '-20', '20', '1', 'Move the visible window through the infinite branch family'],
    ['riemann_surface_height_scale_slider', 'Height Scale:', 'riemann_surface_height_scale_value_display', '1.00', '0.15', '2.5', '0.05'],
    ['riemann_surface_height_clip_slider', 'Height Clip:', 'riemann_surface_height_clip_value_display', '8.0', '0.5', '40', '0.5', 'Symmetric value range mapped into the surface height']
];

const MANIFOLD_OPTIONS = [
    ['sphere', 'Riemann Sphere (S²)'], ['cylinder', 'Log-Cylinder'], ['torus', 'Complex Torus (T²)'],
    ['helicoid', 'Riemann Helicoid'], ['catenoid', 'Catenoid Minimal'], ['enneper', 'Enneper Minimal'],
    ['bonnet', 'Bonnet Isometric Family'], ['klein_bottle', 'Klein Bottle Immersion'],
    ['pseudosphere', 'Beltrami Pseudosphere (H²)'], ['scherk', 'Scherk Minimal Surface']
];

const RangeControls = ({ controls, labelClass = '' }) => controls.map(([id, label, outputId, value, min, max, step, tooltip]) => (
    <RangeControl key={id} id={id} name={id} label={label} labelClass={labelClass}
        outputId={outputId} outputValue={value} min={min} max={max} step={step} value={value} data-tooltip={tooltip} />
));

export function Overlays({ contextPanel = '' }) {
    return (
        <>
            {!contextPanel && <Ui as="div" id="frontend_modal_root" />}
            {contextPanel === 'domain' && (
                <Ui as="div" id="domain_coloring_context_panel">
                    <Ui as="div" id="domain_coloring_options_div" class="dependent-settings-block">
                        <div class="viz-settings-grid">
                            <div class="domain-palette-selector-container">
                                <div class="domain-palette-header">
                                    <span class="domain-palette-selector-label domain-palette-label">
                                        <span>Domain Palette:</span>
                                        <Ui as="span" id="active_domain_palette_name" class="active-palette-label" />
                                    </span>
                                    <Ui as="button" id="view_palette_circle_btn" class="view-palette-circle-btn" type="button" data-tooltip="View color guide circle for active palette">
                                        View Color Circle
                                    </Ui>
                                </div>
                                <Ui as="div" class="domain-palette-circles" id="domain_palette_circles" />
                            </div>
                            <Ui as="div" class="control-group" id="orbit_coloring_mode_group">
                                <label for="orbit_coloring_mode_select" class="compact-text">Orbit Coloring:</label>
                                <Ui as="select" id="orbit_coloring_mode_select" class="control-select" data-tooltip="Choose which orbit observable colors recursive output chains">
                                    <option value="value">Final Value</option>
                                    <option value="escape">Escape</option>
                                    <option value="attractor">Attractor</option>
                                </Ui>
                            </Ui>
                            <div class="control-group">
                                <label for="domain_res_scale_select" class="compact-text">Render Quality (SSAA):</label>
                                <Ui as="select" id="domain_res_scale_select" class="control-select" data-tooltip="Hardware supersampling resolution scale for domain coloring">
                                    <option value="1">1× Standard</option>
                                    <option value="1.5" selected>1.5× High SSAA</option>
                                    <option value="2">2× Ultra SSAA</option>
                                    <option value="3">3× Extreme SSAA</option>
                                </Ui>
                            </div>
                            <div class="control-group viz-control-span-2">
                                <label for="domain_show_modulus_cb" class="slider-label">
                                    <Ui as="input" type="checkbox" id="domain_show_modulus_cb" checked />
                                    <span class="custom-checkbox-visual" />|f(z)| Modulus Rings
                                </label>
                                <label for="domain_show_phase_cb" class="slider-label">
                                    <Ui as="input" type="checkbox" id="domain_show_phase_cb" />
                                    <span class="custom-checkbox-visual" />arg(f) Phase Rays
                                </label>
                            </div>
                            <RangeControls controls={DOMAIN_RANGES} labelClass="compact-text" />
                            <CheckboxControl id="show_domain_coloring_key_cb" label="Show the color key panel" groupClass="viz-control-span-2" />
                        </div>
                    </Ui>
                </Ui>
            )}
            {contextPanel === 'manifold' && (
                <Ui as="div" id="manifold_context_panel">
                    <Ui as="div" id="manifold_options_div" class="dependent-settings-block viz-stacked-options">
                        <div class="control-group" style="margin-bottom: 8px;">
                            <label for="manifold_shape_selector" class="slider-label" style="margin-bottom: 4px; font-weight: 600;">3D Manifold Surface:</label>
                            <Ui as="select" id="manifold_shape_selector" class="control-select" data-tooltip="Choose the 3D manifold embedding geometry">
                                {MANIFOLD_OPTIONS.map(([val, label]) => <option key={val} value={val} selected={val === 'sphere'}>{label}</option>)}
                            </Ui>
                        </div>
                        <div class="viz-toggle-grid viz-toggle-grid--compact viz-toggle-grid--single">
                            <label for="enable_manifold_transformation_cb" class="viz-toggle-card viz-toggle-card--compact">
                                <Ui as="input" type="checkbox" id="enable_manifold_transformation_cb" data-tooltip="Show continuous morph animation from flat plane into 3D manifold" />
                                <span class="custom-checkbox-visual" />
                                <span class="viz-toggle-card-content">
                                    <span class="viz-toggle-card-title">Show Transformation</span>
                                    <span class="viz-toggle-card-copy">Animate grid morph into 3D manifold.</span>
                                </span>
                            </label>
                        </div>
                        <Ui as="div" id="manifold_surface_options_div" class="dependent-settings-block viz-subdetail-block">
                            <RangeControls controls={[
                                ['manifold_surface_opacity_slider', 'Surface Opacity:', 'manifold_surface_opacity_value_display', '0.35', '0', '1', '0.05', 'Adjust opacity of the 3D surface mesh'],
                                ['manifold_grid_opacity_slider', 'Surface Grid Opacity:', 'manifold_grid_opacity_value_display', '0.25', '0', '1', '0.05', 'Adjust opacity of the manifold intrinsic wireframe grid']
                            ]} />
                        </Ui>
                    </Ui>
                </Ui>
            )}
            {contextPanel === 'riemann' && (
                <Ui as="div" id="riemann_surface_context_panel">
                    <Ui as="div" id="riemann_surface_options_div" class="dependent-settings-block">
                        <div class="viz-settings-grid">
                            <div class="control-group">
                                <label for="riemann_surface_component_selector">Surface Height</label>
                                <Ui as="select" id="riemann_surface_component_selector" class="control-select" data-tooltip="Choose the component of w used as surface height">
                                    <option value="imaginary" selected>Im(w)</option>
                                    <option value="real">Re(w)</option>
                                    <option value="magnitude">|w|</option>
                                    <option value="phase">arg(w)</option>
                                </Ui>
                            </div>
                            <RangeControls controls={RIEMANN_RANGES} />
                            <CheckboxControl id="riemann_surface_wireframe_cb" label="Surface Grid" groupClass="" labelClass="" checked />
                            <ContourControls prefix="riemann_surface" checkboxTooltip="Overlay height level contour lines onto the surface"
                                panelClass="contour-controls-panel--grid viz-control-span-2" wrapSlider />
                        </div>
                        <div class="riemann-surface-actions">
                            <Ui as="button" id="riemann_surface_reset_view_btn" type="button">Reset View</Ui>
                        </div>
                    </Ui>
                </Ui>
            )}
            {contextPanel === 'taylor' && (
                <Ui as="div" id="taylor_context_panel">
                    <Ui as="div" id="taylor_series_options_detail_div" class="taylor-series-panel">
                        <div class="taylor-series-header">
                            <div class="taylor-series-header-copy"><h4 class="taylor-series-title">Expand Around z0</h4></div>
                            <Ui as="div" id="taylor_series_center_status" class="taylor-series-center-status">z0 = 0</Ui>
                        </div>
                        <RangeControl id="taylor_series_order_slider" name="taylor_series_order_slider"
                            label="Taylor Series Terms" labelClass="taylor-series-section-label"
                            outputId="taylor_series_order_value_display" outputValue="3"
                            groupClass="taylor-series-card" min="1" max="15" step="1" value="3"
                            data-tooltip="Number of terms (0 to N) in the Taylor series approximation. Higher order is more accurate but computationally intensive." />
                        <Ui as="div" id="taylor_series_custom_center_inputs_div" class="control-group taylor-series-card taylor-series-custom-block">
                            <Ui as="div" id="taylor_complex_points_ui_container" />
                        </Ui>
                        <div class="control-group taylor-series-card taylor-pick-center-card">
                            <Ui as="button" type="button" id="pick_taylor_center_canvas_btn" class="taylor-pick-center-btn" data-tooltip="Click anywhere on the z or w plane canvas to pick that point as the expansion center">
                                <Ui as="span" id="pick_taylor_center_btn_text">Pick Center on Canvas</Ui>
                            </Ui>
                        </div>
                    </Ui>
                </Ui>
            )}
            {!contextPanel && (
                <>
                    <Ui as="div" id="dynamic_plotting_root" />
                    <Ui as="div" id="domain_palette_circle_panel" class="dynamic-plotting-controls hidden" role="dialog" aria-modal="false" aria-label="Domain Coloring Guide" />
                    <Ui as="div" id="real_plots_palette_circle_panel" class="dynamic-plotting-controls hidden" role="dialog" aria-modal="false" aria-label="Real Plots Color Guide" />
                </>
            )}
        </>
    );
}
