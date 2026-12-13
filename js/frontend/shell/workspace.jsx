/** @jsxImportSource preact */
import { Ui } from '../ui-element.jsx';
import { AnimationSpeedSelect, FullscreenButton, RangeControl, RenderStatusIndicator, RiemannSurfaceHud, ZoomControls } from '../components/ui-controls.jsx';
import { ProgressiveIterationHud } from '../components/progressive-iteration-hud.jsx';
import { attachWorkspace, snapIndicator, workspaceExtent } from '../../ui/panel-layout-manager.js';

const VECTOR_FLOW_COLUMNS = [
    ['vector_field_options_div', 'Vector field', [
        ['vector_field_scale', 'Scale', '0.01', '2.0', '0.01', '1.0', '1.00', 'Adjust vector length'],
        ['vector_arrow_thickness', 'Thickness', '0.5', '5', '0.1', '1.5', '1.5', 'Adjust arrow thickness'],
        ['vector_arrow_head_size', 'Head size', '2', '15', '0.5', '2', '2', 'Adjust arrow head size']
    ]],
    ['streamline_options_details_div', 'Streamlines', [
        ['streamline_step_size', 'Step size', '0.005', '0.3', '0.005', '0.06', '0.06', 'Step length relative to viewport'],
        ['streamline_max_length', 'Max length', '50', '2000', '50', '400', '400', 'Max integration steps'],
        ['streamline_thickness', 'Thickness', '0.5', '4.0', '0.1', '1.5', '1.5', 'Streamline thickness'],
        ['streamline_seed_density_factor', 'Density', '0.2', '2.0', '0.05', '0.8', '0.8', 'Seed density relative to grid']
    ]],
    ['particle_animation_details_div', 'Particle motion', [
        ['particle_density', 'Count', '10', '1000', '10', '150', '150', 'Number of particles'],
        ['particle_speed', 'Speed', '0.005', '0.2', '0.005', '0.04', '0.04', 'Particle drift speed'],
        ['particle_max_lifetime', 'Lifetime', '50', '1500', '50', '300', '300', 'Particle max frames']
    ]]
];

function AnimatedSliderRow({ keyName, label, outVal, min, max, step, val, sliderTip, playTip, speedTip, groupId, groupClass }) {
    return (
        <RangeControl groupId={groupId} groupClass={groupClass} wrapClass=""
            id={`${keyName}_slider`} name={`${keyName}_slider`} label={label}
            outputId={`${keyName}_value_display`} outputValue={outVal}
            min={min} max={max} step={step} value={val} data-tooltip={sliderTip}
            extra={<>
                <Ui as="button" id={`play_${keyName}_btn`} data-tooltip={playTip}>Play</Ui>
                <AnimationSpeedSelect id={`speed_${keyName}_selector`} tooltip={speedTip} />
            </>} />
    );
}

function HeaderToggle({ id, cbId, label, tooltip, extraClass = '' }) {
    return (
        <Ui as="label" id={id} for={cbId} class={`viz-toggle-card graph-trace-toggle${extraClass ? ` ${extraClass}` : ''}`} data-tooltip={tooltip}>
            <Ui as="input" type="checkbox" id={cbId} />
            <span class="custom-checkbox-visual" />
            <span>{label}</span>
        </Ui>
    );
}

export function Workspace() {
    return (
        <Ui as="section" id="canvases_section">
            <div class="canvas-row two-column-layout" ref={attachWorkspace}>
                <Ui as="div" id="z_plane_column" class="plane-column">
                    <div class="canvas-header-line">
                        <h2 class="section-title">
                            <Ui as="span" id="z-plane-title">z-plane <span class="plane-title-meta">Cartesian grid</span></Ui>
                        </h2>
                        <div class="canvas-header-controls">
                            <Ui as="div" id="input_shape_picker" class="input-shape-picker" />
                            <FullscreenButton id="toggle_fullscreen_z_btn" label="z-plane" stateKey="isZFullScreen" />
                        </div>
                    </div>
                    <Ui as="div" id="z_plane_canvas_wrapper" class="canvas-layer-host">
                        <Ui as="canvas" id="z_plane_domain_canvas" aria-hidden="true" hidden />
                        <Ui as="canvas" id="z_plane_canvas" />
                        <Ui as="div" id="z_plane_probe_info" class="probe-info-overlay hidden" />
                        <Ui as="div" id="z_plane_threejs_container" class="hidden canvas-overlay" />
                        <Ui as="div" id="z_plane_transformation_overlay" class="transformation-hud hidden" />
                        <Ui as="div" id="domain_coloring_key" class="hidden" />
                        <Ui as="div" id="navigation_keyhint_overlay" class="navigation-keyhint-overlay hidden" />
                        <Ui as="div" id="z_plane_shape_controls_overlay" class="canvas-shape-controls-overlay hidden">
                            <Ui as="div" id="common_params_sliders" class="canvas-shape-controls-group">
                                <AnimatedSliderRow keyName="a0" label={<><Ui as="span" id="a0_label_desc">Real part of z (<code>a<sub>0</sub></code>)</Ui>:</>}
                                    outVal="0.80" min="-5" max="5" step="0.05" val="0.0"
                                    sliderTip="Adjusts real part (a0) of z for line input, or center for shapes"
                                    playTip="Animate the real part (a0)" speedTip="Select animation speed for real part (a0)" />
                                <AnimatedSliderRow keyName="b0" label={<><Ui as="span" id="b0_label_desc">Imaginary part of z (<code>b<sub>0</sub></code>)</Ui>:</>}
                                    outVal="0.50" min="-5" max="5" step="0.05" val="0.0"
                                    sliderTip="Adjusts imaginary part (b0) of z for line input, or center for shapes"
                                    playTip="Animate the imaginary part (b0)" speedTip="Select animation speed for imaginary part (b0)" />
                            </Ui>
                            <Ui as="div" id="shape_params_sliders" class="canvas-shape-controls-group hidden">
                                <AnimatedSliderRow groupId="circleR_slider_group" groupClass="hidden" keyName="circleR" label="Radius (R):"
                                    outVal="1.0" min="0.1" max="10" step="0.05" val="1.0"
                                    sliderTip="Adjusts radius (R) of the circle input shape"
                                    playTip="Animate circle radius (R)" speedTip="Select animation speed for circle radius (R)" />
                            </Ui>
                        </Ui>
                        <Ui as="div" id="grid_shape_controls_overlay" class="canvas-grid-controls-overlay hidden" aria-label="Grid tuning controls" aria-hidden="true">
                            <div class="canvas-grid-controls-header">
                                <span data-grid-shape-title>Grid tuning</span>
                                <span class="canvas-grid-controls-kicker">z-plane</span>
                            </div>
                            <Ui as="div" id="grid_shape_controls_groups" />
                        </Ui>
                        <Ui as="div" id="radial_discrete_steps_options_div" class="canvas-radial-steps-overlay hidden">
                            <RangeControl wrapClass="" id="radial_discrete_steps_count_slider" name="radial_discrete_steps_count_slider"
                                label="Radial Steps:" outputId="radial_discrete_steps_count_value_display" outputValue="200"
                                min="0" max="800" step="1" value="200" data-tooltip="Adjust the number of discrete radial steps" />
                        </Ui>
                        <Ui as="div" id="vector_flow_canvas_overlay" class="canvas-vector-flow-overlay hidden">
                            {VECTOR_FLOW_COLUMNS.map(([id, title, rows]) => (
                                <Ui key={id} as="div" id={id} class="vector-flow-column hidden">
                                    <div class="vector-flow-column-header">{title}</div>
                                    {rows.map(([key, label, min, max, step, val, out, tip]) => (
                                        <div key={key} class="vector-flow-row">
                                            <label for={`${key}_slider`}>{label}</label>
                                            <Ui as="input" type="range" id={`${key}_slider`} name={`${key}_slider`} min={min} max={max} step={step} value={val} data-tooltip={tip} />
                                            <Ui as="output" id={`${key}_value_display`}>{out}</Ui>
                                        </div>
                                    ))}
                                </Ui>
                            ))}
                        </Ui>
                        <ProgressiveIterationHud host="z" />
                        <RenderStatusIndicator host="z" />
                        <ZoomControls id="z_plane_zoom_controls" inId="zoom_in_z_btn" outId="zoom_out_z_btn"
                            ariaLabel="Z-plane zoom controls" tipTarget="z-plane" ariaTarget="z-plane" />
                    </Ui>
                </Ui>

                <Ui as="div" id="w_plane_column" class="plane-column">
                    <div class="canvas-header-line">
                        <h2 class="section-title">
                            <Ui as="span" id="w-plane-title">w-plane <code id="w-plane-title-func" class="plane-title-meta">w = cos(z)</code></Ui>
                        </h2>
                        <div class="canvas-header-controls">
                            <Ui as="div" id="w_plane_analysis_info" />
                            <HeaderToggle id="zeta_continuation_toggle" cbId="enable_zeta_continuation_cb" label="Analytic continuation"
                                extraClass="hidden" tooltip="Toggle analytic continuation for ζ(z) beyond Re(z) > 1" />
                            <FullscreenButton id="toggle_fullscreen_w_btn" label="w-plane" stateKey="isWFullScreen" />
                        </div>
                    </div>
                    <Ui as="div" id="w_plane_canvas_wrapper" class="canvas-layer-host">
                        <Ui as="canvas" id="w_plane_canvas" />
                        <RiemannSurfaceHud />
                        <Ui as="div" id="w_plane_threejs_container" class="hidden canvas-overlay" />
                        <Ui as="div" id="w_plane_three_container" class="hidden fill-container" />
                        <Ui as="div" id="w_plane_probe_info" class="probe-info-overlay hidden" />
                        <Ui as="div" id="w_plane_transformation_overlay" class="transformation-hud hidden" />
                        <Ui as="div" id="w_plane_folds_overlay" class="canvas-shape-controls-overlay hidden">
                            <RangeControl wrapClass="" id="grid_surface_3d_height_scale_slider" label={<span>3D Folds Height:</span>}
                                outputId="grid_surface_3d_height_scale_value_display" outputValue="1.00"
                                min="0.15" max="2.5" step="0.05" value="1.0" data-tooltip="Scale the height of the 3D surface folds" />
                        </Ui>
                        <Ui as="div" id="cauchy_integral_results_info" class="cauchy-info-overlay hidden analysis-copy" />
                        <ProgressiveIterationHud host="w" />
                        <RenderStatusIndicator host="w" />
                        <ZoomControls id="w_plane_zoom_controls" inId="zoom_in_w_btn" outId="zoom_out_w_btn"
                            ariaLabel="W-plane zoom controls" tipTarget="w-plane" ariaTarget="w-plane" />
                    </Ui>
                </Ui>

                <Ui as="div" id="laplace_spectrum_column" class="hidden auxiliary-surface-column">
                    <div class="canvas-header-line">
                        <h2 class="section-title">Discrete Spectrum</h2>
                        <div class="canvas-header-controls">
                            <FullscreenButton id="toggle_fullscreen_laplace_spectrum_btn" label="Discrete Spectrum" stateKey="isLaplaceSpectrumFullScreen" />
                        </div>
                    </div>
                    <div class="flex-relative-host">
                        <Ui as="canvas" id="laplace_spectrum_canvas" width="420" height="320" aria-label="Discrete Fourier spectrum magnitude" />
                    </div>
                </Ui>

                <Ui as="div" id="laplace_com_column" class="hidden auxiliary-surface-column">
                    <div class="canvas-header-line">
                        <h2 class="section-title"><Ui as="span" id="laplace_com_title_label">Center of Mass vs Frequency</Ui></h2>
                        <div class="canvas-header-controls canvas-header-control-row">
                            <div class="control-row">
                                <label class="compact-label" for="laplace_com_component_selector">Plot:</label>
                                <Ui as="select" id="laplace_com_component_selector" class="control-select compact-control-select">
                                    <option value="both" selected>Both (X & Y)</option>
                                    <option value="x">X-coord: Re(COM)</option>
                                    <option value="y">Y-coord: Im(COM)</option>
                                    <option value="magnitude">Magnitude |COM|</option>
                                </Ui>
                            </div>
                            <FullscreenButton id="toggle_fullscreen_laplace_com_btn" label="Center of Mass Graph" stateKey="isLaplaceComFullScreen" />
                        </div>
                    </div>
                    <div class="flex-relative-host">
                        <Ui as="canvas" id="laplace_com_canvas" width="420" height="320" aria-label="Center of mass against frequency graph" />
                    </div>
                </Ui>

                <Ui as="div" id="fourier_3d_column" class="hidden auxiliary-surface-column">
                    <div class="canvas-header-line">
                        <h2 class="section-title"><Ui as="span" id="fourier_3d_title_label">3D Fourier Decomposition & Sum</Ui></h2>
                        <div class="canvas-header-controls canvas-header-control-row">
                            <div class="control-row">
                                <label class="compact-label" for="laplace_fourier_3d_count_slider">
                                    Parallel Graphs:<Ui as="output" id="laplace_fourier_3d_count_value_display" class="slider-value small-output">4</Ui>
                                </label>
                                <Ui as="input" type="range" id="laplace_fourier_3d_count_slider" min="1" max="12" step="1" value="4" class="control-slider compact-control-slider" style="width: 85px;" />
                            </div>
                            <FullscreenButton id="toggle_fullscreen_fourier_3d_btn" label="3D Fourier Decomposition" stateKey="isFourier3DFullScreen" />
                        </div>
                    </div>
                    <div class="flex-relative-host"><Ui as="div" id="fourier_3d_container" class="fill-container" /></div>
                </Ui>

                <Ui as="div" id="graph_column" class="hidden">
                    <div class="canvas-header-line">
                        <h2 class="section-title"><Ui as="span" id="graph_title_label">Graph</Ui></h2>
                        <div class="canvas-header-controls">
                            <Ui as="select" id="graph_grid_family_selector" class="canvas-shape-select graph-family-select hidden" aria-label="Choose grid family">
                                <option value="primary">Horizontal</option>
                                <option value="secondary">Vertical</option>
                            </Ui>
                            <HeaderToggle id="graph_fourier_toggle" cbId="enable_graph_fourier_cb" label="Fourier" tooltip="Wind both graph components into their Fourier domains" />
                            <HeaderToggle id="graph_trace_toggle" cbId="enable_graph_trace_cb" label="Trace" tooltip="Show the combined 3D Re/Im trace" />
                            <FullscreenButton id="toggle_fullscreen_graph_btn" label="Graph" stateKey="isGraphFullScreen" />
                        </div>
                    </div>
                    <Ui as="div" id="graph_container" class="flex-relative-host">
                        <Ui as="div" id="graph_3d_container" class="fill-relative" />
                        <ProgressiveIterationHud host="graph" />
                        <RenderStatusIndicator host="graph" />
                    </Ui>
                </Ui>

                <Ui as="div" id="laplace_3d_column" class="hidden auxiliary-surface-column">
                    <div class="canvas-header-line">
                        <h2 class="section-title"><Ui as="span" id="laplace_3d_title_label">3D Surface: |F(s)| Magnitude</Ui></h2>
                        <div class="canvas-header-controls"><FullscreenButton id="toggle_fullscreen_laplace_3d_btn" label="3D surface" stateKey="isLaplace3DFullScreen" /></div>
                    </div>
                    <div class="flex-relative-host"><Ui as="div" id="laplace_3d_container" class="fill-container" /></div>
                </Ui>

                <Ui as="div" id="real_plots_column" class="hidden">
                    <div class="canvas-header-line">
                        <h2 class="section-title"><Ui as="span" id="real_plots_title_label">Real Plot (3D Surface)</Ui></h2>
                        <div class="canvas-header-controls canvas-header-control-row">
                            <div class="control-row">
                                <label class="compact-label" for="real_plots_output_component">Component</label>
                                <Ui as="select" id="real_plots_output_component" class="control-select compact-control-select">
                                    <option value="real" selected>Real part Re(f)</option>
                                    <option value="imag">Imaginary part Im(f)</option>
                                    <option value="magnitude">Magnitude |f|</option>
                                </Ui>
                            </div>
                            <HeaderToggle id="zeta_continuation_toggle_real_plots" cbId="enable_zeta_continuation_real_plots_cb" label="Analytical Continuation"
                                extraClass="hidden" tooltip="Toggle analytic continuation for ζ(z) beyond Re(z) > 1" />
                            <FullscreenButton id="toggle_fullscreen_real_plots_btn" label="Real Plot" stateKey="isRealPlotsFullScreen" />
                        </div>
                    </div>
                    <div class="flex-relative-host">
                        <Ui as="div" id="real_plots_container" class="fill-relative">
                            <Ui as="div" id="real_plots_3d_container" class="fill-container" />
                            <ProgressiveIterationHud host="real" />
                            <RenderStatusIndicator host="real" />
                            <ZoomControls id="real_plots_zoom_controls" inId="zoom_in_real_plots_btn" outId="zoom_out_real_plots_btn"
                                ariaLabel="Real plots zoom controls" tipTarget="Real Plot" ariaTarget="real plot" />
                        </Ui>
                    </div>
                </Ui>

                <Ui as="div" id="contour_2d_column" class="plane-column hidden">
                    <div class="canvas-header-line">
                        <h2 class="section-title"><span>2D Contour Plot</span></h2>
                        <div class="canvas-header-controls"><FullscreenButton id="toggle_fullscreen_contour_2d_btn" label="2D Contour Plot" stateKey="isContour2DFullScreen" /></div>
                    </div>
                    <div class="canvas-fill-host">
                        <Ui as="canvas" id="contour_2d_canvas" />
                        <RenderStatusIndicator host="contour" />
                    </div>
                </Ui>

                <div id="panel_snap_indicator" class={`panel-snap-indicator${snapIndicator.value ? ' is-active' : ''}`} style={snapIndicator.value || undefined} />
                <div class="workspace-bounds-extender" style={workspaceExtent.value} />
            </div>
        </Ui>
    );
}
