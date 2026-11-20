/** @jsxImportSource preact */
import { Ui } from '../ui-element.jsx';
import { MobiusCoefficientControls } from '../components/mobius-coefficient-controls.jsx';
import { AnimationSpeedSelect, CheckboxControl, ContourControls, RangeControl } from '../components/ui-controls.jsx';
import { Icon } from '../components/icon.jsx';

const CATEGORY_TABS = [
    ['toggle_complex_functions_btn', 'Complex Functions', 'Standard Complex Functions', true],
    ['select_custom_complex_btn', 'Custom Complex Function', 'Build a custom complex function via algebraic chaining'],
    ['toggle_fractals_btn', 'Fractals', 'Fractals'],
    ['select_real_plots_btn', 'Real Plots', 'Render 3D real surface plots'],
    ['select_laplace_btn', 'Laplace', 'Open the Laplace transform hub']
];

const COMPLEX_FUNCTIONS = [
    ['cos', 'w = cos(z)', 'Select w = cos(z) function', true],
    ['sin', 'w = sin(z)', 'Select w = sin(z) function'],
    ['tan', 'w = tan(z)', 'Select w = tan(z) function'],
    ['sec', 'w = sec(z)', 'Select w = sec(z) function'],
    ['exp', <>w = e<sup>z</sup></>, 'Select w = e^z function'],
    ['ln', 'w = ln(z)', 'Select w = ln(z) function'],
    ['sinh', 'w = sinh(z)', 'Select w = sinh(z) function'],
    ['tanh', 'w = tanh(z)', 'Select w = tanh(z) function'],
    ['asin', 'w = asin(z)', 'Select w = asin(z) function'],
    ['atan', 'w = atan(z)', 'Select w = atan(z) function'],
    ['power', <>w = z<sup>n</sup></>, 'Select fractional power w = z^n'],
    ['mobius', 'Möbius', 'Select w = (az+b)/(cz+d) Möbius transformation'],
    ['zeta', 'w = ζ(z)', 'Select w = ζ(z) Riemann Zeta function'],
    ['gamma', 'w = Γ(z)', 'Select the Gamma function'],
    ['loggamma', 'w = log Γ(z)', 'Select the log Gamma function'],
    ['bessel', <>w = J<sub>ν</sub>(z)</>, 'Select the generalized Bessel function'],
    ['polynomial', 'Polynomial', 'Select w = P(z) polynomial function']
];

const LAPLACE_FOURIER_WAVEFORMS = [
    ['sine', 'Sine Wave'], ['cosine', 'Cosine Wave'], ['square', 'Square Wave'], ['sawtooth', 'Sawtooth Wave'],
    ['triangle', 'Triangle Wave'], ['am', 'AM Signal'], ['fm', 'FM Signal'], ['chirp', 'Chirp'],
    ['gaussian', 'Gaussian Pulse'], ['pulse', 'Rectangular Pulse'], ['harmonics', 'Harmonic Series'],
    ['beat', 'Beat Frequency'], ['noise', 'White Noise']
];

const LAPLACE_ANALYTICAL_SIGNALS = [
    ['step', 'Unit Step u(t)'], ['exponential', 'Exponential e^(-at)', true], ['damped_sine', 'Damped Sine'],
    ['ramp', 'Ramp t·u(t)'], ['impulse', 'Impulse δ(t)'], ['damped_cosine', 'Damped Cosine'],
    ['exponential_sine', 'e^(at)·sin(ωt)'], ['underdamped', 'Underdamped System'],
    ['critically_damped', 'Critically Damped'], ['overdamped', 'Overdamped System']
];

const LAPLACE_VIEW_TOGGLES = [
    ['laplace_show_roc_cb', 'Show ROC (Region of Convergence)', 'Show/hide Region of Convergence boundary and shading on the s-plane', false],
    ['laplace_hide_integral_evaluation_cb', 'Hide the Integral Evaluation', 'Hide the tip-to-tail integral evaluation from the winding canvas', true],
    ['laplace_show_spectrum_cb', 'Show Discrete Spectrum', 'Show or hide the discrete spectrum canvas', true],
    ['laplace_show_com_cb', 'Show Center of Mass Graph', 'Show Center of Mass vs Frequency analysis graph', true],
    ['laplace_show_fourier_3d_cb', 'Show 3D Fourier Decomposition', 'Show 3D Fourier Decomposition and Linearity Sum pipeline', true],
    ['laplace_hide_3d_surface_cb', "Don't show 3D Surface", 'Hide the Laplace 3D surface canvas', false]
];

const REAL_PLOT_SLIDERS = [
    ['brightness', 'Brightness:', '0.50', '0.1', '1.5', '0.05', '0.5', 'Adjust overall brightness of the 3D real surface plot'],
    ['contrast', 'Contrast:', '1.00', '0.5', '2.0', '0.05', '1.0', 'Adjust color contrast of the 3D real surface plot'],
    ['saturation', 'Saturation:', '1.00', '0.0', '2.0', '0.05', '1.0', 'Adjust color saturation of the 3D real surface plot'],
    ['height_scale', 'Height Scale:', '1.00', '0.15', '10.0', '0.05', '1.0', 'Scale the vertical height of the 3D surface plot']
];

const UV_PRESETS = [['x', 'x'], ['y', 'y'], ['x+y', 'x + y'], ['x-y', 'x - y'], ['x*y', 'x * y'], ['2x+y', '2x + y'], ['custom', 'Custom...']];

function RealPlotExprCol({ prefix, label, defaultVal, placeholder, options }) {
    return (
        <div class="real-plots-uv-col">
            <div class="control-row-between">
                <label class="compact-label" for={`real_plots_${prefix}_preset`}>{label}</label>
                <Ui as="select" id={`real_plots_${prefix}_preset`} class="control-select compact-control-select">
                    {options.map(([val, text]) => <option key={val} value={val} selected={val === defaultVal}>{text}</option>)}
                </Ui>
            </div>
            <Ui as="div" id={`real_plots_custom_${prefix}_container`} class="hidden compact-formula-stack">
                <Ui as="input" type="text" id={`real_plots_custom_${prefix}`} class="dynamic-formula-input compact-formula-input"
                    placeholder={placeholder} value={defaultVal} spellCheck="false" autoComplete="off" />
                <Ui as="div" id={`real_plots_custom_${prefix}_math`} class="dynamic-math-display compact-formula-preview" />
            </Ui>
        </div>
    );
}

export function ControlPanel() {
    return (
        <Ui as="section" id="controls_options_section">
            <Ui as="div" id="top_controls_collapsed_bar" class="controls-collapsed-bar hidden">
                <span class="controls-collapsed-label">Controls</span>
                <Ui as="button" id="toggle_top_controls_collapsed_btn" class="icon-button top-controls-toggle-btn"
                    type="button" data-tooltip="Expand top half panels" aria-label="Expand top half panels">
                    <Icon name="maximize-2" />
                    <span class="hidden-visually">Expand top half panels</span>
                </Ui>
            </Ui>
            <Ui as="div" id="controls_panels_row">
                <Ui as="div" id="function-controls-panel" class="controls-panel">
                    <div class="panel-category-nav">
                        <div class="category-nav-btn-group">
                            {CATEGORY_TABS.map(([id, label, tip, active]) => (
                                <Ui key={id} as="button" id={id} class={`category-nav-btn${active ? ' active' : ''}`} type="button" data-tooltip={tip}>
                                    <span>{label}</span>
                                </Ui>
                            ))}
                        </div>
                    </div>
                    <Ui as="div" id="complex_functions_grid_container" class="function-subgrid-container">
                        <div class="function-button-grid">
                            {COMPLEX_FUNCTIONS.map(([key, label, tip, active]) => (
                                <Ui key={key} as="button" id={`select_${key}_btn`} class={active ? 'active' : undefined} data-tooltip={tip}>
                                    {label}
                                </Ui>
                            ))}
                        </div>
                    </Ui>
                    <Ui as="div" id="fractals_grid_container" class="function-subgrid-container hidden">
                        <div class="function-button-grid">
                            <Ui as="button" id="select_mandelbrot_btn" data-tooltip="Load Mandelbrot as zero-seed output chaining of f(w,c)=w²+c">Mandelbrot</Ui>
                            <Ui as="button" id="select_newton_fractal_btn" data-tooltip="Load Newton fractals as recursive algebraic chaining">Newton Fractals</Ui>
                        </div>
                    </Ui>
                    <Ui as="div" id="parameter-controls-panel" class="panel-content-details">
                        <Ui as="div" id="laplace_specific_controls" class="hidden transform-control-grid is-four-column">
                            <div class="control-section laplace-signal">
                                <div class="section-header"><div class="section-header-icon" /><Ui as="span" id="laplace_signal_section_title">Signal Configuration</Ui></div>
                                <div class="control-group control-group-compact">
                                    <Ui as="label" id="laplace_function_label" for="laplace_function_selector" class="slider-label">Waveform Type</Ui>
                                    <Ui as="select" id="laplace_function_selector" class="control-select laplace-select" data-tooltip="Select the signal used by the unified Laplace transform">
                                        <optgroup label="Fourier-ready Waveforms">
                                            {LAPLACE_FOURIER_WAVEFORMS.map(([val, label]) => <option key={val} value={val}>{label}</option>)}
                                        </optgroup>
                                        <optgroup label="Analytical Laplace Signals">
                                            {LAPLACE_ANALYTICAL_SIGNALS.map(([val, label, sel]) => <option key={val} value={val} selected={sel}>{label}</option>)}
                                        </optgroup>
                                        <Ui as="option" id="laplace_current_graph_option" value="current_graph" hidden>Current Graph (σ = 0 slice)</Ui>
                                    </Ui>
                                </div>
                                <RangeControl groupId="laplace_frequency_control" wrapClass="" groupClass="control-group-tight" labelClass="slider-label"
                                    id="laplace_frequency_slider" label={<Ui as="span" id="laplace_frequency_label">Frequency:</Ui>}
                                    outputId="laplace_frequency_value_display" outputValue="2.0" outputClass="slider-value" suffix="Hz"
                                    min="0.5" max="10" step="0.1" value="2.0" data-tooltip="Oscillation frequency" class="accent-pink" />
                                <RangeControl wrapClass="" groupClass="control-group-flush" labelClass="slider-label"
                                    id="laplace_damping_slider" label="Signal Damping:" outputId="laplace_damping_value_display" outputValue="0.5" outputClass="slider-value"
                                    min="0.1" max="5" step="0.1" value="0.5" data-tooltip="Damping factor (decay rate)" class="accent-pink" />
                                <RangeControl wrapClass="" groupClass="control-group-flush" labelClass="slider-label"
                                    id="laplace_amplitude_slider" label="Amplitude:" outputId="laplace_amplitude_value_display" outputValue="1.0" outputClass="slider-value"
                                    min="0.1" max="5" step="0.1" value="1.0" data-tooltip="Signal amplitude" class="accent-pink" />
                            </div>
                            <div class="control-section laplace-sampling">
                                <div class="section-header"><div class="section-header-icon" />Sampling Parameters</div>
                                <RangeControl wrapClass="" groupClass="control-group-tight" labelClass="slider-label"
                                    id="laplace_time_window_slider" label="Time Window:" outputId="laplace_time_window_value_display" outputValue="4.0" outputClass="slider-value" suffix="s"
                                    min="1" max="10" step="0.5" value="4.0" data-tooltip="Duration of the signal to integrate" class="accent-teal" />
                                <RangeControl wrapClass="" groupClass="control-group-flush" labelClass="slider-label"
                                    id="laplace_samples_slider" label="Samples:" outputId="laplace_samples_value_display" outputValue="1024" outputClass="slider-value"
                                    min="32" max="2048" step="32" value="1024" data-tooltip="Number of samples used by every transform view" class="accent-teal" />
                                <div class="section-divider" />
                                <div class="section-header section-header-winding"><div class="section-header-icon section-header-icon-winding" />Winding Analysis</div>
                                <RangeControl wrapClass="" groupClass="control-group-compact" labelClass="slider-label micro-text"
                                    id="laplace_winding_frequency_slider" label="Winding Freq:" outputId="laplace_winding_frequency_value_display" outputValue="1.0" outputClass="slider-value small-output" suffix="rad/s"
                                    min="-10" max="10" step="0.1" value="1.0" data-tooltip="Angular frequency used by the winding" class="accent-orange" />
                                <RangeControl wrapClass="" groupClass="control-group-tight" labelClass="slider-label"
                                    id="laplace_animation_time_slider" label="Progress:" outputId="laplace_animation_time_value_display" outputValue="100" outputClass="slider-value" suffix="%"
                                    min="0" max="1" step="0.01" value="1.0" data-tooltip="Control how much of the signal to show" class="accent-orange" />
                                <CheckboxControl id="laplace_sync_winding_vector_cb" label="Sync Tracer Vector" tooltip="Synchronize moving tracer arrow between the time-domain graph and winding spiral" checked />
                                <CheckboxControl id="laplace_show_barriers_cb" label="Show Winding Barriers" tooltip="Show winding period cycle boundaries (dotted lines)" checked />
                            </div>
                            <div class="control-section laplace-splane">
                                <div class="section-header"><div class="section-header-icon" />S-Plane</div>
                                <RangeControl wrapClass="" groupClass="control-group-tight" labelClass="slider-label micro-text"
                                    id="laplace_sigma_slider" label="σ (Real):" outputId="laplace_sigma_value_display" outputValue="0.0" outputClass="slider-value small-output"
                                    min="-5" max="5" step="0.1" value="0.0" data-tooltip="Real part of s = σ + jω" class="accent-green" />
                                <RangeControl wrapClass="" groupClass="control-group-tight" labelClass="slider-label"
                                    id="laplace_omega_slider" label="ω (Imaginary):" outputId="laplace_omega_value_display" outputValue="1.0" outputClass="slider-value"
                                    min="-10" max="10" step="0.1" value="1.0" data-tooltip="Imaginary part of s = σ + jω" class="accent-green" />
                                <div class="control-group control-group-tight">
                                    <Ui as="button" id="laplace_fourier_slice_btn" type="button" class="laplace-full-spiral" data-tooltip="Set the Laplace damping coordinate to zero">
                                        Fourier Slice (σ = 0)
                                    </Ui>
                                </div>
                            </div>
                            <div class="control-section laplace-toggles">
                                <div class="section-header"><div class="section-header-icon" />View Options</div>
                                {LAPLACE_VIEW_TOGGLES.map(([id, label, tip, checked]) => (
                                    <CheckboxControl key={id} id={id} label={label} tooltip={tip} checked={checked} />
                                ))}
                            </div>
                            <Ui as="div" id="laplace_3d_controls_section" class="control-section laplace-3d">
                                <div class="section-header"><div class="section-header-icon" />3D Visualization</div>
                                <div class="control-group control-group-compact">
                                    <label for="laplace_viz_mode_selector" class="slider-label">Display Mode</label>
                                    <Ui as="select" id="laplace_viz_mode_selector" class="control-select laplace-3d-select">
                                        <option value="magnitude" selected>Magnitude |F(s)|</option>
                                        <option value="phase">Phase ∠F(s)</option>
                                        <option value="combined">Combined (Mag+Phase)</option>
                                    </Ui>
                                </div>
                                <div class="control-stack">
                                    <div class="palette-controls-header">
                                        <span class="palette-label-row">
                                            <span>Surface Palette:</span>
                                            <Ui as="span" id="active_laplace_surface_palette_name" class="active-palette-label" />
                                        </span>
                                    </div>
                                    <Ui as="div" class="domain-palette-circles" id="laplace_surface_palette_circles" />
                                </div>
                                <RangeControl wrapClass="" groupClass="control-group-tight" labelClass="slider-label"
                                    id="laplace_clip_height_slider" label="Clip Height:" outputId="laplace_clip_height_value_display" outputValue="10" outputClass="slider-value"
                                    min="1" max="50" step="1" value="10" data-tooltip="Maximum height for poles (prevents infinite spikes)" class="accent-purple" />
                                <CheckboxControl id="laplace_show_poles_zeros_cb" label="Show Poles & Zeros" tooltip="Show/hide poles (×) and zeros (○) on the 3D surface and winding visualization" checked />
                                <CheckboxControl id="laplace_show_fourier_line_cb" label="Highlight Fourier Slice" tooltip="Highlight the imaginary axis s = jω, where Fourier lives" checked />
                                <ContourControls prefix="laplace" checkboxTooltip="Overlay level contours on the shared 3D surface renderer" />
                            </Ui>
                            <Ui as="div" id="laplace_animation_section" class="control-section laplace-animation">
                                <div class="section-header"><div class="section-header-icon" />Integral Animation</div>
                                <div class="laplace-playback-actions">
                                    <Ui as="button" id="laplace_play_pause_btn" data-tooltip="Play/Pause animation" class="laplace-playback-button is-play">Play</Ui>
                                    <Ui as="button" id="laplace_reset_btn" data-tooltip="Reset to beginning" class="laplace-playback-button is-reset">Reset</Ui>
                                </div>
                                <RangeControl wrapClass="" groupClass="control-group-compact" labelClass="slider-label"
                                    id="laplace_animation_speed_slider" label="Speed:" outputId="laplace_animation_speed_display" outputValue="3.0" outputClass="slider-value" suffix="s"
                                    min="0.5" max="10" step="0.5" value="3.0" data-tooltip="Animation duration in seconds" class="accent-salmon" />
                                <CheckboxControl id="laplace_animation_loop_cb" label="Loop Animation" groupClass="control-group-tight"
                                    tooltip="Automatically restart the animation when it completes" checked />
                                <div class="control-group-flush">
                                    <Ui as="button" id="laplace_show_full_btn" data-tooltip="Show complete spiral (no animation)" class="laplace-full-spiral">
                                        Show Full Spiral
                                    </Ui>
                                </div>
                            </Ui>
                        </Ui>

                        <Ui as="div" id="real_plots_controls_container" class="hidden nested-control-stack">
                            <div class="real-plots-uv-grid">
                                <RealPlotExprCol prefix="input" label="u(x,y):" defaultVal="x" placeholder="e.g. sin(x)*cos(y)" options={UV_PRESETS} />
                                <RealPlotExprCol prefix="imag" label="v(x,y):" defaultVal="0" placeholder="e.g. cos(x)*sin(y)"
                                    options={[['y', 'y'], ['0', '0'], ['x', 'x'], ...UV_PRESETS.slice(2)]} />
                            </div>
                            <div class="dependent-settings-block real-plots-palette-panel">
                                <div class="viz-settings-grid">
                                    <div class="domain-palette-selector-container viz-control-span-2">
                                        <div class="domain-palette-header">
                                            <span class="domain-palette-selector-label domain-palette-label">
                                                <span>Color Palette:</span>
                                                <Ui as="span" id="active_real_plots_palette_name" class="active-palette-label" />
                                            </span>
                                            <div class="palette-header-actions">
                                                <Ui as="select" id="real_plots_color_mode" class="control-select compact-control-select" data-tooltip="Color mapped to Height (Value) or Phase (Argument)">
                                                    <option value="height" selected>Height (Value)</option>
                                                    <option value="phase">Phase (Argument)</option>
                                                </Ui>
                                                <Ui as="button" id="view_real_plots_palette_circle_btn" class="view-palette-circle-btn" type="button" data-tooltip="View color guide circle for active palette">
                                                    View Color Circle
                                                </Ui>
                                            </div>
                                        </div>
                                        <Ui as="div" class="domain-palette-circles" id="real_plots_palette_circles" />
                                    </div>
                                    {REAL_PLOT_SLIDERS.map(([key, label, out, min, max, step, val, tip]) => (
                                        <RangeControl key={key} wrapClass="" labelClass="compact-text"
                                            id={`real_plots_${key}_slider`} name={`real_plots_${key}_slider`} label={label}
                                            outputId={`real_plots_${key}_value_display`} outputValue={out}
                                            min={min} max={max} step={step} value={val} data-tooltip={tip} />
                                    ))}
                                </div>
                            </div>
                            <ContourControls prefix="real_plots" checkboxTooltip="Overlay level contours on the 3D real surface and its 2D contour plane" />
                            <div class="control-divider" />
                        </Ui>

                        <Ui as="div" id="algebraic_chaining_params" class="control-group hidden">
                            <label for="enable_algebraic_chaining_cb" class="slider-label" data-tooltip="Sum multiple complex functions together: a*f(z)*g(z) + b*h(z)...">
                                <Ui as="input" type="checkbox" id="enable_algebraic_chaining_cb" />
                                <span class="custom-checkbox-visual" />
                                <Ui as="span" id="enable_algebraic_chaining_text">Enable Algebraic Chaining</Ui>
                            </label>
                            <Ui as="div" id="algebraic_chaining_controls_container" class="hidden">
                                <div class="formula-editor-stack">
                                    <label class="formula-editor-label">Custom z expression (optional):</label>
                                    <Ui as="input" type="text" id="algebraic_chaining_z_input" class="dynamic-formula-input compact-formula-input" placeholder="e.g. z^2 + 1" value="z" spellCheck="false" autoComplete="off" />
                                    <Ui as="div" id="algebraic_chaining_z_math" class="dynamic-math-display compact-formula-preview" />
                                </div>
                                <Ui as="div" id="algebraic_terms_list" />
                                <Ui as="button" id="add_algebraic_term_btn"><span>＋</span>Add Summand Term</Ui>
                                <Ui as="div" id="chaining_params" class="control-group control-toggle-heading nested-chaining-panel">
                                    <label for="enable_chaining_cb" class="slider-label" data-tooltip="Enable chained sequence of output transformations across multiple panels">
                                        <Ui as="input" type="checkbox" id="enable_chaining_cb" />
                                        <span class="custom-checkbox-visual" />
                                        <Ui as="span" id="enable_chaining_text">Enable Output Chaining</Ui>
                                    </label>
                                    <Ui as="div" id="chaining_controls_container" class="chaining-controls hidden">
                                        <label for="chain_mode_selector">Chain Mode:</label>
                                        <Ui as="select" id="chain_mode_selector" class="control-select chaining-mode-select" data-tooltip="Mathematical operation to chain across outputs">
                                            <option value="recursion">Recursion: f(w)</option>
                                            <option value="zero_seed">Seed: f(w), z₀ = s</option>
                                        </Ui>
                                        <Ui as="div" id="chain_seed_control" class="control-group chaining-seed-control hidden">
                                            <label class="chaining-seed-label">Seed value z₀</label>
                                            <Ui as="div" id="chain_seed_ui_container" />
                                        </Ui>
                                        <label for="chain_count_slider">Chain Depth:<Ui as="output" id="chain_count_value_display">1</Ui></label>
                                        <div class="slider-container">
                                            <Ui as="input" type="range" id="chain_count_slider" name="chain_count_slider" min="1" max="3000" step="1" value="1" data-tooltip="Number of repeated applications" />
                                        </div>
                                    </Ui>
                                </Ui>
                            </Ui>
                        </Ui>

                        <Ui as="div" id="core_application_controls">
                            <Ui as="div" id="function_equation_container" class="control-group dependent-settings-block hidden" />
                            {[
                                ['exp_base', 'Exponential Base'],
                                ['log_base', 'Logarithm Base'],
                                ['bessel_order', 'Bessel Order ν']
                            ].map(([key, title]) => (
                                <Ui key={key} as="div" id={`${key}_specific_controls`} class="control-group dependent-settings-block hidden">
                                    <div class="section-header"><span>{title}</span></div>
                                    <Ui as="div" id={`${key}_ui_container`} />
                                </Ui>
                            ))}
                            <Ui as="div" id="branch_tools_controls" class="control-group dependent-settings-block hidden">
                                <div class="section-header"><span>Branch Cut & Continuation</span></div>
                                <div class="branch-controls-line">
                                    <Ui as="div" id="branch_cut_angle_group" class="branch-cut-angle-group">
                                        <Ui as="output" id="branch_cut_angle_value_display">π</Ui>
                                        <Ui as="input" id="branch_cut_angle_slider" type="range" min="-3.141592653589793" max="3.141592653589793" step="0.017453292519943295" value="3.141592653589793" />
                                    </Ui>
                                    <Ui as="button" id="draw_continuation_path_btn" type="button">Continue Along Path</Ui>
                                    <Ui as="button" id="reset_continuation_btn" type="button" class="hidden">Reset</Ui>
                                </div>
                            </Ui>
                            <Ui as="div" id="arbitrary_shape_controls" class="dependent-settings-block hidden">
                                <div class="panel-inline-heading"><span class="panel-inline-title">Arbitrary Shape</span></div>
                                <div class="arbitrary-shape-mode-row" role="group" aria-label="Arbitrary shape definition">
                                    <Ui as="button" id="arbitrary_shape_parametric_mode_btn" type="button">Expression</Ui>
                                    <Ui as="button" id="arbitrary_shape_draw_mode_btn" type="button">Freehand</Ui>
                                </div>
                                <Ui as="div" id="parametric_arbitrary_shape_controls" class="formula-editor-stack">
                                    <label for="arbitrary_shape_expression_input" class="formula-editor-label">Custom z(t) expression</label>
                                    <Ui as="input" id="arbitrary_shape_expression_input" type="text" class="dynamic-formula-input compact-formula-input" value="cos(t) + i*sin(t)" placeholder="e.g. cos(t) + i*sin(t)" spellCheck="false" autoComplete="off" />
                                    <Ui as="div" id="arbitrary_shape_expression_math" class="dynamic-math-display compact-formula-preview" />
                                    <div class="taylor-series-input-row">
                                        <label class="taylor-series-input-field"><span>t min</span><Ui as="input" id="arbitrary_shape_t_min_input" class="small-number-input taylor-series-text-input" type="number" step="0.1" value="0" /></label>
                                        <label class="taylor-series-input-field"><span>t max</span><Ui as="input" id="arbitrary_shape_t_max_input" class="small-number-input taylor-series-text-input" type="number" step="0.1" value="6.283185307179586" /></label>
                                    </div>
                                </Ui>
                                <Ui as="div" id="drawn_arbitrary_shape_controls" class="hidden">
                                    <div class="arbitrary-shape-draw-row"><Ui as="button" id="clear_arbitrary_shape_btn" type="button">Clear</Ui></div>
                                    <Ui as="div" id="arbitrary_shape_draw_status" class="compact-status-text">Drag anywhere on the z-plane. New strokes are appended.</Ui>
                                </Ui>
                                <CheckboxControl id="arbitrary_shape_closed_cb" label="Close shape" groupClass="arbitrary-shape-close-control" labelClass="slider-label arbitrary-shape-close-label" checked />
                            </Ui>
                            <Ui as="div" id="media_upload_controls" class="dependent-settings-block hidden image-upload-panel">
                                <div class="panel-inline-heading"><span class="panel-inline-title">Media Upload</span></div>
                                <div class="control-group image-upload-field">
                                    <label for="media_upload_input" class="upload-control-label">
                                        <span class="upload-control-title">Choose Source Image or Video</span>
                                        <span class="upload-control-copy">PNG, JPG, GIF, WEBP, MP4, WEBM, MOV, OGG</span>
                                    </label>
                                    <Ui as="input" type="file" id="media_upload_input" accept="image/*,video/*" class="control-file-input" />
                                </div>
                                <RangeControl wrapClass="" id="media_size_slider" name="media_size_slider" label="Media Base Size:" outputId="media_size_value_display" outputValue="2.0"
                                    min="0.5" max="20" step="0.1" value="2.0" data-tooltip="Set logical size of the media in the complex plane." />
                                <RangeControl wrapClass="" id="media_opacity_slider" name="media_opacity_slider" label="Opacity:" outputId="media_opacity_value_display" outputValue="1.0"
                                    min="0.1" max="1.0" step="0.05" value="1.0" data-tooltip="Set transparency of the drawn media points." />
                                <Ui as="div" id="media_video_controls" class="control-group hidden">
                                    <div class="media-status-row">
                                        <Ui as="button" id="video_play_pause_btn" type="button" disabled />
                                        <Ui as="div" id="video_status_display" class="media-status-text" />
                                    </div>
                                    <RangeControl wrapClass="" id="video_fps_slider" name="video_fps_slider" label="Processing FPS:" outputId="video_fps_value_display" outputValue="60"
                                        min="1" max="60" step="1" value="60" data-tooltip="Set how often the uploaded video is sampled and redrawn." />
                                </Ui>
                            </Ui>
                            <Ui as="div" id="mobius_params_sliders" class="dependent-settings-block hidden">
                                <div class="control-group"><label class="panel-formula-label">Möbius Parameters (w = (az+b)/(cz+d)):</label></div>
                                <MobiusCoefficientControls />
                            </Ui>
                            <Ui as="div" id="polynomial_params_sliders" class="dependent-settings-block hidden">
                                <div class="control-group"><label class="panel-formula-label">Polynomial: w = a<sub>0</sub>z<sup>n</sup> + ... + a<sub>n-1</sub>z + a<sub>n</sub></label></div>
                                <div class="control-group full-width-control polynomial-degree-row">
                                    <label for="polynomialN_slider">Degree (n):</label>
                                    <div class="slider-container">
                                        <Ui as="input" type="range" id="polynomialN_slider" name="polynomialN_slider" min="0" max="10" step="1" value="2" data-tooltip="Degree (n) of the polynomial P(z)" />
                                    </div>
                                    <Ui as="output" id="polynomialN_value_display" class="slider-value-output">2</Ui>
                                </div>
                                <Ui as="div" id="polynomial_coeffs_container" />
                            </Ui>
                            <Ui as="div" id="fractional_power_params_sliders" class="dependent-settings-block hidden">
                                <div class="control-group"><label class="panel-formula-label">Fractional Power: w = z<sup>n</sup></label></div>
                                <div class="control-group full-width-control fractional-power-row">
                                    <label for="fractionalPowerN_slider">Power (n):</label>
                                    <div class="slider-container">
                                        <Ui as="input" type="range" id="fractionalPowerN_slider" name="fractionalPowerN_slider" min="-5" max="5" step="0.05" value="0.5" data-tooltip="Fractional power (n)" />
                                    </div>
                                    <Ui as="output" id="fractionalPowerN_value_display" class="slider-value-output">0.5</Ui>
                                    <Ui as="button" id="play_fractionalPowerN_btn" data-tooltip="Animate n">Play</Ui>
                                    <AnimationSpeedSelect id="speed_fractionalPowerN_selector" tooltip="Animation speed" />
                                </div>
                            </Ui>
                        </Ui>
                    </Ui>
                </Ui>
                <Ui as="div" id="controls_sidebar_footer" class="controls-panel-header-actions">
                    <Ui as="button" id="reset_workspace_layout_btn" class="icon-button top-controls-toggle-btn" type="button" data-tooltip="Reset workspace layout (Normal & Laplace)" aria-label="Reset workspace layout">
                        <span aria-hidden="true" class="centered-row"><Icon name="rotate-ccw" /></span>
                        <span class="hidden-visually">Reset layout</span>
                    </Ui>
                    <Ui as="button" id="theme_selector_btn" class="icon-button top-controls-toggle-btn" type="button" data-tooltip="Select application theme" aria-label="Select application theme">
                        <span aria-hidden="true" class="centered-row"><Icon name="palette" /></span>
                        <span class="hidden-visually">Select theme</span>
                    </Ui>
                    <Ui as="button" id="toggle_top_controls_btn" class="icon-button top-controls-toggle-btn" type="button" data-tooltip="Minimize top half panels" aria-label="Minimize top half panels">
                        <span class="top-controls-minimize-icon" aria-hidden="true"><Icon name="minimize-2" /></span>
                        <span class="top-controls-maximize-icon" aria-hidden="true"><Icon name="maximize-2" /></span>
                        <span class="hidden-visually">Toggle top controls</span>
                    </Ui>
                </Ui>
            </Ui>
        </Ui>
    );
}
