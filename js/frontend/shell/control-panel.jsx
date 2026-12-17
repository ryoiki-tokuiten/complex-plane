/** @jsxImportSource preact */
import { useEffect, useState } from 'preact/hooks';
import { state } from '../../store/state.js';
import { Ui } from '../ui-element.jsx';
import { useAppState } from '../ui-state.js';
import { resetCurrentCustomFunction, selectBaseFunction, setCustomFunctionMode, updateCustomFunctionExpression } from '../actions.js';
import { requestDomainRedraw } from '../../rendering/redraw-scheduler.js';
import { validateRealPlotExpression } from '../../rendering/real-plots-renderer.js';
import { createExpressionMathML, validateExpression } from '../../math/expression/index.js';
import { MobiusCoefficientControls } from '../components/mobius-coefficient-controls.jsx';
import { AnimationSpeedSelect, CheckboxControl, ContourControls, RangeControl } from '../components/ui-controls.jsx';
import { Icon } from '../components/icon.jsx';

const CATEGORY_TABS = [
    ['toggle_complex_functions_btn', 'Functions', 'Complex functions and custom formulas', true],
    ['toggle_fractals_btn', 'Fractals', 'Mandelbrot and Newton fractal presets'],
    ['select_real_plots_btn', 'Real 3D', '3D real surface plots'],
    ['select_laplace_btn', 'Laplace', 'Laplace and Fourier transform studio']
];

const COMPLEX_FUNCTIONS = [
    ['cos', 'cos(z)', 'w = cos(z)', true], ['sin', 'sin(z)', 'w = sin(z)'], ['tan', 'tan(z)', 'w = tan(z)'],
    ['sec', 'sec(z)', 'w = sec(z)'], ['exp', <>e<sup>z</sup></>, 'w = e^z'], ['ln', 'ln(z)', 'w = ln(z)'],
    ['sinh', 'sinh(z)', 'w = sinh(z)'], ['tanh', 'tanh(z)', 'w = tanh(z)'], ['asin', 'asin(z)', 'w = asin(z)'],
    ['atan', 'atan(z)', 'w = atan(z)'], ['power', <>z<sup>n</sup></>, 'Fractional power w = z^n'],
    ['mobius', 'Möbius', 'w = (az+b)/(cz+d)'], ['zeta', 'ζ(z)', 'Riemann Zeta function'],
    ['gamma', 'Γ(z)', 'Gamma function'], ['loggamma', 'log Γ(z)', 'log-Gamma function'],
    ['bessel', <>J<sub>ν</sub>(z)</>, 'Bessel function Jν(z)'], ['polynomial', 'P(z)', 'Polynomial w = P(z)']
];

const REAL_PLOT_FUNCTIONS = [
    ['cos', 'cos(z)'], ['sin', 'sin(z)'], ['tan', 'tan(z)'], ['sec', 'sec(z)'],
    ['exp', 'e^z'], ['ln', 'ln(z)'], ['sinh', 'sinh(z)'], ['tanh', 'tanh(z)'],
    ['asin', 'asin(z)'], ['atan', 'atan(z)'], ['power', 'z^n'], ['mobius', 'Möbius'],
    ['zeta', 'ζ(z)'], ['gamma', 'Γ(z)'], ['loggamma', 'log Γ(z)'], ['bessel', 'Jν(z)'],
    ['polynomial', 'P(z)']
];

const LAPLACE_FOURIER_WAVEFORMS = [
    ['sine', 'Sine wave'], ['cosine', 'Cosine wave'], ['square', 'Square wave'], ['sawtooth', 'Sawtooth wave'],
    ['triangle', 'Triangle wave'], ['am', 'AM signal'], ['fm', 'FM signal'], ['chirp', 'Chirp'],
    ['gaussian', 'Gaussian pulse'], ['pulse', 'Rectangular pulse'], ['harmonics', 'Harmonic series'],
    ['beat', 'Beat frequency'], ['noise', 'White noise']
];

const LAPLACE_ANALYTICAL_SIGNALS = [
    ['step', 'Unit step u(t)'], ['exponential', 'Exponential e^(-at)', true], ['damped_sine', 'Damped sine'],
    ['ramp', 'Ramp t·u(t)'], ['impulse', 'Impulse δ(t)'], ['damped_cosine', 'Damped cosine'],
    ['exponential_sine', 'e^(at)·sin(ωt)'], ['underdamped', 'Underdamped system'],
    ['critically_damped', 'Critically damped'], ['overdamped', 'Overdamped system']
];

const LAPLACE_VIEW_TOGGLES = [
    ['laplace_show_roc_cb', 'Region of convergence (ROC)', 'Show ROC boundary and shading on the s-plane', false],
    ['laplace_hide_integral_evaluation_cb', 'Hide integral vector sum', 'Hide the tip-to-tail integral evaluation on the winding canvas', true],
    ['laplace_show_spectrum_cb', 'Discrete spectrum panel', 'Show or hide the discrete spectrum canvas', true],
    ['laplace_show_com_cb', 'Center of mass panel', 'Show Center of Mass vs Frequency analysis graph', true],
    ['laplace_show_fourier_3d_cb', '3D Fourier decomposition', 'Show 3D Fourier decomposition pipeline', true],
    ['laplace_hide_3d_surface_cb', 'Hide 3D surface panel', 'Hide the Laplace 3D surface canvas', false]
];

const REAL_PLOT_SLIDERS = [
    ['brightness', 'Brightness', '0.50', '0.1', '1.5', '0.05', '0.5', 'Overall brightness of the 3D surface'],
    ['contrast', 'Contrast', '1.00', '0.5', '2.0', '0.05', '1.0', 'Color contrast of the 3D surface'],
    ['saturation', 'Saturation', '1.00', '0.0', '2.0', '0.05', '1.0', 'Color saturation of the 3D surface'],
    ['height_scale', 'Height scale', '1.00', '0.15', '10.0', '0.05', '1.0', 'Vertical scale of the 3D surface']
];

function RealPlotExprCol({ id, exprKey, errKey, label, placeholder }) {
    const committed = useAppState(exprKey) ?? '';
    const err = useAppState(errKey) || '';
    const [draft, setDraft] = useState(committed);
    useEffect(() => { if (!err) setDraft(committed); }, [committed]);
    let previewHtml = '';
    if (!err && draft.trim()) {
        try { previewHtml = createExpressionMathML(draft.trim(), { allowedVariables: ['x', 'y'] }).outerHTML; }
        catch { previewHtml = ''; }
    }
    return (
        <div class="real-plots-uv-col">
            <label class="compact-label" for={id}>{label}</label>
            <input id={id} type="text" class="dynamic-formula-input compact-formula-input"
                value={draft} placeholder={placeholder} spellCheck="false" autoComplete="off"
                onInput={e => {
                    const raw = e.currentTarget.value;
                    setDraft(raw);
                    const nextErr = validateRealPlotExpression(raw);
                    state[errKey] = nextErr || '';
                    if (!nextErr) { state[exprKey] = raw.trim(); requestDomainRedraw(false); }
                }} />
            {err
                ? <div class="dynamic-math-display compact-formula-preview dynamic-math-error">{err}</div>
                : <div class="dynamic-math-display compact-formula-preview" dangerouslySetInnerHTML={{ __html: previewHtml }} />}
        </div>
    );
}

function CustomExpressionEditor() {
    const expr = useAppState('customFunctionExpr') ?? '';
    const err = useAppState('customFunctionError') || '';
    let previewHtml = '';
    if (!err && expr.trim()) {
        try {
            validateExpression(expr.trim(), { allowedVariables: ['z', 'c'] });
            previewHtml = createExpressionMathML(expr.trim(), { allowedVariables: ['z', 'c'] }).outerHTML;
        } catch {
            previewHtml = '';
        }
    }
    return (
        <div class="formula-editor-stack">
            <label class="formula-editor-label" for="custom_function_expr_input">Formula f(z)</label>
            <input id="custom_function_expr_input" type="text" class="dynamic-formula-input compact-formula-input"
                value={expr} placeholder="e.g. sin(z^2) + 1/z" spellCheck="false" autoComplete="off"
                onInput={e => updateCustomFunctionExpression(e.currentTarget.value)} />
            {err
                ? <div class="dynamic-math-display compact-formula-preview dynamic-math-error">{err}</div>
                : <div class="dynamic-math-display compact-formula-preview" dangerouslySetInnerHTML={{ __html: previewHtml }} />}
            <span class="custom-fn-hint">Supports z, c, i, pi, e, sin, cos, exp, ln, sqrt, zeta, gamma, bessel</span>
        </div>
    );
}

function CustomFunctionSection() {
    const isCustomModified = useAppState('algebraicChainingEnabled') || useAppState('chainingEnabled');
    const isFractal = useAppState('controlCategory') === 'fractals';
    const mode = useAppState('customFunctionMode') === 'builder' ? 'builder' : 'expression';
    const progressiveIter = useAppState('progressiveIterationEnabled');
    return (
        <Ui as="div" id="algebraic_chaining_params" class={`inspector-section${isCustomModified ? ' is-custom-active' : ''}`}>
            <div class="inspector-static-header">
                <span class="inspector-section-title">Custom function</span>
                {!isFractal && isCustomModified && (
                    <button id="reset_custom_function_btn" type="button" class="custom-use-btn"
                        data-tooltip="Revert to the clean selected function"
                        onClick={() => resetCurrentCustomFunction()}>Reset</button>
                )}
            </div>
            <div class="inspector-section-body">
                <div class="segmented-control segmented-control--two" role="group" aria-label="Custom function mode">
                    <button type="button" class={`segmented-btn${mode === 'expression' ? ' active' : ''}`}
                        onClick={() => setCustomFunctionMode('expression')}>Type</button>
                    <button type="button" class={`segmented-btn${mode === 'builder' ? ' active' : ''}`}
                        onClick={() => setCustomFunctionMode('builder')}>Builder</button>
                </div>
                <Ui as="input" type="checkbox" id="enable_algebraic_chaining_cb" class="hidden" />
                <Ui as="span" id="enable_algebraic_chaining_text" class="hidden">Custom function</Ui>
                <Ui as="div" id="algebraic_chaining_controls_container">
                    {mode === 'expression' ? <CustomExpressionEditor /> : (
                        <>
                            <div class="formula-editor-stack">
                                <label class="formula-editor-label" for="algebraic_chaining_z_input">Input substitution z</label>
                                <Ui as="input" type="text" id="algebraic_chaining_z_input" class="dynamic-formula-input compact-formula-input" placeholder="e.g. z^2 + 1" value="z" spellCheck="false" autoComplete="off" />
                                <Ui as="div" id="algebraic_chaining_z_math" class="dynamic-math-display compact-formula-preview" />
                            </div>
                            <Ui as="div" id="algebraic_terms_list" />
                            <Ui as="button" id="add_algebraic_term_btn" type="button">
                                <Icon name="plus" size={14} /><span>Add summand term</span>
                            </Ui>
                        </>
                    )}
                    <Ui as="div" id="chaining_params" class="control-group nested-chaining-panel">
                        <label for="enable_chaining_cb" class="slider-label" data-tooltip="Apply f iteratively to its own output">
                            <Ui as="input" type="checkbox" id="enable_chaining_cb" />
                            <span class="custom-checkbox-visual" />
                            <Ui as="span" id="enable_chaining_text">Output chaining</Ui>
                        </label>
                        <Ui as="div" id="chaining_controls_container" class="chaining-controls hidden">
                            <div class="control-group">
                                <label for="chain_mode_selector" class="compact-text">Mode</label>
                                <Ui as="select" id="chain_mode_selector" class="control-select" data-tooltip="Operation chained across outputs">
                                    <option value="recursion">Recursion: f(w)</option>
                                    <option value="zero_seed">Seed: f(w), z₀ = s</option>
                                </Ui>
                            </div>
                            <Ui as="div" id="chain_seed_control" class="control-group chaining-seed-control hidden">
                                <label class="chaining-seed-label">Seed value z₀</label>
                                <Ui as="div" id="chain_seed_ui_container" />
                            </Ui>
                            <div class="control-group">
                                <label for="chain_count_slider" class="compact-text">
                                    Chain depth<Ui as="output" id="chain_count_value_display">1</Ui>
                                </label>
                                <div class="slider-container">
                                    <Ui as="input" type="range" id="chain_count_slider" name="chain_count_slider" min="1" max="3000" step="1" value="1" data-tooltip="Number of iterations" />
                                </div>
                            </div>
                            <div class="control-group control-group-flush">
                                <label for="enable_progressive_iteration_cb" class="slider-label" data-tooltip="Render output-chained maps iteration by iteration with on-canvas playback controls">
                                    <input
                                        type="checkbox"
                                        id="enable_progressive_iteration_cb"
                                        checked={Boolean(progressiveIter)}
                                        onChange={e => {
                                            const checked = e.currentTarget.checked;
                                            state.progressiveIterationEnabled = checked;
                                            if (typeof localStorage !== 'undefined') {
                                                localStorage.setItem('complex_progressiveIterationEnabled_v2', String(checked));
                                            }
                                        }}
                                    />
                                    <span class="custom-checkbox-visual" />
                                    See progressive disclosure iteration by iteration
                                </label>
                            </div>
                        </Ui>
                    </Ui>
                </Ui>
            </div>
        </Ui>
    );
}

function RealPlotFunctionSelector() {
    const currentFn = useAppState('currentFunction');
    const baseFn = useAppState('selectedBaseFunction');
    const isCustom = useAppState('algebraicChainingEnabled');
    return (
        <div class="control-group">
            <label for="real_plots_function_select" class="compact-text">Function f(z)</label>
            <select id="real_plots_function_select" class="control-select" value={isCustom ? baseFn : currentFn}
                onChange={e => selectBaseFunction(e.currentTarget.value, { keepRealPlots: true })}>
                {REAL_PLOT_FUNCTIONS.map(([val, text]) => <option key={val} value={val}>{text}</option>)}
            </select>
        </div>
    );
}

export function TopBar() {
    const collapsed = useAppState('topControlsCollapsed');
    return (
        <header class="workbench-topbar">
            <div class="topbar-left">
                <span class="brand-name">Complex Plane</span>
                <div class="topbar-divider" aria-hidden="true" />
                <nav class="mode-segmented" aria-label="Workspace modes">
                    {CATEGORY_TABS.map(([id, label, tip, active]) => (
                        <Ui key={id} as="button" id={id} class={`category-nav-btn${active ? ' active' : ''}`} type="button" data-tooltip={tip}>
                            {label}
                        </Ui>
                    ))}
                </nav>
            </div>
            <div class="topbar-utility-actions">
                <Ui as="button" id="toggle_top_controls_btn" class="icon-button topbar-icon-btn" type="button"
                    data-tooltip={collapsed ? 'Show sidebar' : 'Hide sidebar'}
                    aria-label={collapsed ? 'Show sidebar' : 'Hide sidebar'}>
                    <Icon name={collapsed ? 'panel-left-open' : 'panel-left-close'} />
                </Ui>
                <Ui as="button" id="reset_workspace_layout_btn" class="icon-button topbar-icon-btn" type="button"
                    data-tooltip="Reset panel layout" aria-label="Reset panel layout">
                    <Icon name="rotate-ccw" />
                </Ui>
                <Ui as="button" id="theme_selector_btn" class="icon-button topbar-icon-btn" type="button"
                    data-tooltip="Display & themes" aria-label="Display & themes">
                    <Icon name="palette" />
                </Ui>
            </div>
        </header>
    );
}

export function ControlPanel() {
    return (
        <Ui as="aside" id="controls_options_section" class="workbench-inspector" aria-label="Mathematical controls">
            <Ui as="div" id="top_controls_collapsed_bar" class="hidden">
                <Ui as="button" id="toggle_top_controls_collapsed_btn" type="button" aria-label="Expand sidebar" />
            </Ui>
            <Ui as="div" id="controls_panels_row" class="inspector-scroll-host">
                <Ui as="div" id="function-controls-panel" class="inspector-content">
                    <Ui as="div" id="complex_functions_grid_container" class="inspector-section">
                        <div class="inspector-static-header">
                            <span class="inspector-section-title">Function</span>
                            <span class="inspector-section-badge">w = f(z)</span>
                        </div>
                        <div class="inspector-section-body">
                            <div class="function-button-grid">
                                {COMPLEX_FUNCTIONS.map(([key, label, tip, active]) => (
                                    <Ui key={key} as="button" id={`select_${key}_btn`} class={`fn-key-btn${active ? ' active' : ''}`} data-tooltip={tip}>
                                        {label}
                                    </Ui>
                                ))}
                            </div>
                        </div>
                    </Ui>

                    <Ui as="div" id="fractals_grid_container" class="inspector-section hidden">
                        <div class="inspector-static-header"><span class="inspector-section-title">Fractal presets</span></div>
                        <div class="inspector-section-body">
                            <div class="function-button-grid function-button-grid--two">
                                <Ui as="button" id="select_mandelbrot_btn" class="fn-key-btn" data-tooltip="Mandelbrot: f(w,c) = w² + c from z₀ = 0">Mandelbrot</Ui>
                                <Ui as="button" id="select_newton_fractal_btn" class="fn-key-btn" data-tooltip="Newton fractal for z³ − 1">Newton</Ui>
                                <Ui as="button" id="select_tan_sec_btn" class="fn-key-btn fn-key-btn--wide" data-tooltip="Output chaining recursion of tan(sec(z)) for 55 steps">tan(tan(...sec(z)))</Ui>
                            </div>
                        </div>
                    </Ui>

                    <Ui as="div" id="parameter-controls-panel" class="panel-content-details">
                        <Ui as="div" id="laplace_specific_controls" class="hidden laplace-inspector-stack">
                            <div class="inspector-section">
                                <div class="inspector-static-header"><Ui as="span" id="laplace_signal_section_title" class="inspector-section-title">Signal</Ui></div>
                                <div class="inspector-section-body">
                                    <div class="control-group">
                                        <Ui as="label" id="laplace_function_label" for="laplace_function_selector" class="compact-text">Waveform</Ui>
                                        <Ui as="select" id="laplace_function_selector" class="control-select" data-tooltip="Select signal for Laplace transform">
                                            <optgroup label="Fourier-ready waveforms">
                                                {LAPLACE_FOURIER_WAVEFORMS.map(([val, label]) => <option key={val} value={val}>{label}</option>)}
                                            </optgroup>
                                            <optgroup label="Analytical Laplace signals">
                                                {LAPLACE_ANALYTICAL_SIGNALS.map(([val, label, sel]) => <option key={val} value={val} selected={sel}>{label}</option>)}
                                            </optgroup>
                                            <Ui as="option" id="laplace_current_graph_option" value="current_graph" hidden>Current graph (σ = 0 slice)</Ui>
                                        </Ui>
                                    </div>
                                    <RangeControl groupId="laplace_frequency_control" wrapClass="" labelClass="compact-text"
                                        id="laplace_frequency_slider" label={<Ui as="span" id="laplace_frequency_label">Frequency</Ui>}
                                        outputId="laplace_frequency_value_display" outputValue="2.0" suffix="Hz" min="0.5" max="10" step="0.1" value="2.0" />
                                    <RangeControl wrapClass="" labelClass="compact-text" id="laplace_damping_slider" label="Damping"
                                        outputId="laplace_damping_value_display" outputValue="0.5" min="0.1" max="5" step="0.1" value="0.5" />
                                    <RangeControl wrapClass="" labelClass="compact-text" id="laplace_amplitude_slider" label="Amplitude"
                                        outputId="laplace_amplitude_value_display" outputValue="1.0" min="0.1" max="5" step="0.1" value="1.0" />
                                </div>
                            </div>

                            <div class="inspector-section">
                                <div class="inspector-static-header"><span class="inspector-section-title">s-plane coordinate</span></div>
                                <div class="inspector-section-body">
                                    <RangeControl wrapClass="" labelClass="compact-text" id="laplace_sigma_slider" label="σ (Real)"
                                        outputId="laplace_sigma_value_display" outputValue="0.0" min="-5" max="5" step="0.1" value="0.0" />
                                    <RangeControl wrapClass="" labelClass="compact-text" id="laplace_omega_slider" label="ω (Imaginary)"
                                        outputId="laplace_omega_value_display" outputValue="1.0" min="-10" max="10" step="0.1" value="1.0" />
                                    <Ui as="button" id="laplace_fourier_slice_btn" type="button" class="inspector-action-btn">Fourier slice (σ = 0)</Ui>
                                </div>
                            </div>

                            <div class="inspector-section">
                                <div class="inspector-static-header"><span class="inspector-section-title">Sampling & winding</span></div>
                                <div class="inspector-section-body">
                                    <RangeControl wrapClass="" labelClass="compact-text" id="laplace_time_window_slider" label="Time window"
                                        outputId="laplace_time_window_value_display" outputValue="4.0" suffix="s" min="1" max="10" step="0.5" value="4.0" />
                                    <RangeControl wrapClass="" labelClass="compact-text" id="laplace_samples_slider" label="Samples"
                                        outputId="laplace_samples_value_display" outputValue="1024" min="32" max="2048" step="32" value="1024" />
                                    <RangeControl wrapClass="" labelClass="compact-text" id="laplace_winding_frequency_slider" label="Winding frequency"
                                        outputId="laplace_winding_frequency_value_display" outputValue="1.0" suffix="rad/s" min="-10" max="10" step="0.1" value="1.0" />
                                    <RangeControl wrapClass="" labelClass="compact-text" id="laplace_animation_time_slider" label="Progress"
                                        outputId="laplace_animation_time_value_display" outputValue="100" suffix="%" min="0" max="1" step="0.01" value="1.0" />
                                    <CheckboxControl id="laplace_sync_winding_vector_cb" label="Sync tracer vector" checked />
                                    <CheckboxControl id="laplace_show_barriers_cb" label="Winding cycle barriers" checked />
                                </div>
                            </div>

                            <Ui as="div" id="laplace_animation_section" class="inspector-section">
                                <div class="inspector-static-header"><span class="inspector-section-title">Integral animation</span></div>
                                <div class="inspector-section-body">
                                    <div class="laplace-playback-actions">
                                        <Ui as="button" id="laplace_play_pause_btn" class="inspector-action-btn is-primary">Play</Ui>
                                        <Ui as="button" id="laplace_reset_btn" class="inspector-action-btn">Reset</Ui>
                                    </div>
                                    <RangeControl wrapClass="" labelClass="compact-text" id="laplace_animation_speed_slider" label="Duration"
                                        outputId="laplace_animation_speed_display" outputValue="3.0" suffix="s" min="0.5" max="10" step="0.5" value="3.0" />
                                    <CheckboxControl id="laplace_animation_loop_cb" label="Loop animation" checked />
                                    <Ui as="button" id="laplace_show_full_btn" class="inspector-action-btn">Show full spiral</Ui>
                                </div>
                            </Ui>

                            <Ui as="div" id="laplace_3d_controls_section" class="inspector-section">
                                <div class="inspector-static-header"><span class="inspector-section-title">3D surface</span></div>
                                <div class="inspector-section-body">
                                    <div class="control-group">
                                        <label for="laplace_viz_mode_selector" class="compact-text">Display mode</label>
                                        <Ui as="select" id="laplace_viz_mode_selector" class="control-select">
                                            <option value="magnitude" selected>Magnitude |F(s)|</option>
                                            <option value="phase">Phase ∠F(s)</option>
                                            <option value="combined">Combined (Mag + Phase)</option>
                                        </Ui>
                                    </div>
                                    <div class="control-stack">
                                        <div class="palette-controls-header">
                                            <span class="palette-label-row">
                                                <span>Surface palette</span>
                                                <Ui as="span" id="active_laplace_surface_palette_name" class="active-palette-label" />
                                            </span>
                                        </div>
                                        <Ui as="div" class="domain-palette-circles" id="laplace_surface_palette_circles" />
                                    </div>
                                    <RangeControl wrapClass="" labelClass="compact-text" id="laplace_clip_height_slider" label="Clip height"
                                        outputId="laplace_clip_height_value_display" outputValue="10" min="1" max="50" step="1" value="10" />
                                    <CheckboxControl id="laplace_show_poles_zeros_cb" label="Poles & zeros markers" checked />
                                    <CheckboxControl id="laplace_show_fourier_line_cb" label="Highlight Fourier slice" checked />
                                    <ContourControls prefix="laplace" checkboxTooltip="Overlay level contours on the 3D surface" />
                                </div>
                            </Ui>

                            <div class="inspector-section">
                                <div class="inspector-static-header"><span class="inspector-section-title">Visible panels</span></div>
                                <div class="inspector-section-body">
                                    {LAPLACE_VIEW_TOGGLES.map(([id, label, tip, checked]) => (
                                        <CheckboxControl key={id} id={id} label={label} tooltip={tip} checked={checked} />
                                    ))}
                                </div>
                            </div>
                        </Ui>

                        <Ui as="div" id="real_plots_controls_container" class="hidden real-plots-inspector-stack">
                            <div class="inspector-section">
                                <div class="inspector-static-header"><span class="inspector-section-title">Surface mapping</span></div>
                                <div class="inspector-section-body">
                                    <RealPlotFunctionSelector />
                                    <div class="real-plots-uv-grid">
                                        <RealPlotExprCol id="real_plots_custom_input" exprKey="realPlotsInputExpr" errKey="realPlotsInputError" label="u(x,y)" placeholder="e.g. x, sin(x)*cos(y)" />
                                        <RealPlotExprCol id="real_plots_custom_imag" exprKey="realPlotsImagExpr" errKey="realPlotsImagError" label="v(x,y)" placeholder="e.g. 0, y, cos(x)*sin(y)" />
                                    </div>
                                </div>
                            </div>
                            <div class="inspector-section real-plots-palette-panel">
                                <div class="inspector-static-header"><span class="inspector-section-title">Appearance & contours</span></div>
                                <div class="inspector-section-body">
                                    <div class="domain-palette-selector-container">
                                        <div class="domain-palette-header">
                                            <span class="domain-palette-selector-label">
                                                <span>Palette</span>
                                                <Ui as="span" id="active_real_plots_palette_name" class="active-palette-label" />
                                            </span>
                                            <Ui as="button" id="view_real_plots_palette_circle_btn" class="view-palette-circle-btn" type="button">Color guide</Ui>
                                        </div>
                                        <Ui as="div" class="domain-palette-circles" id="real_plots_palette_circles" />
                                    </div>
                                    <div class="control-group">
                                        <label for="real_plots_color_mode" class="compact-text">Color mapping</label>
                                        <Ui as="select" id="real_plots_color_mode" class="control-select">
                                            <option value="height" selected>Height (value)</option>
                                            <option value="phase">Phase (argument)</option>
                                        </Ui>
                                    </div>
                                    {REAL_PLOT_SLIDERS.map(([key, label, out, min, max, step, val, tip]) => (
                                        <RangeControl key={key} wrapClass="" labelClass="compact-text"
                                            id={`real_plots_${key}_slider`} name={`real_plots_${key}_slider`} label={label}
                                            outputId={`real_plots_${key}_value_display`} outputValue={out}
                                            min={min} max={max} step={step} value={val} data-tooltip={tip} />
                                    ))}
                                    <ContourControls prefix="real_plots" checkboxTooltip="Overlay level contours on the 3D surface and 2D contour plane" />
                                </div>
                            </div>
                        </Ui>

                        <CustomFunctionSection />

                        <Ui as="div" id="core_application_controls">
                            <Ui as="div" id="function_equation_container" class="control-group dependent-settings-block hidden" />
                            {[
                                ['exp_base', 'Exponential base'],
                                ['log_base', 'Logarithm base'],
                                ['bessel_order', 'Bessel order ν']
                            ].map(([key, title]) => (
                                <Ui key={key} as="div" id={`${key}_specific_controls`} class="inspector-section hidden">
                                    <div class="inspector-static-header"><span class="inspector-section-title">{title}</span></div>
                                    <div class="inspector-section-body"><Ui as="div" id={`${key}_ui_container`} /></div>
                                </Ui>
                            ))}
                            <Ui as="div" id="branch_tools_controls" class="inspector-section hidden">
                                <div class="inspector-static-header"><span class="inspector-section-title">Branch cut & continuation</span></div>
                                <div class="inspector-section-body">
                                    <Ui as="div" id="branch_cut_angle_group" class="control-group">
                                        <label for="branch_cut_angle_slider" class="compact-text">
                                            Cut angle<Ui as="output" id="branch_cut_angle_value_display">π</Ui>
                                        </label>
                                        <div class="slider-container">
                                            <Ui as="input" id="branch_cut_angle_slider" type="range" min="-3.141592653589793" max="3.141592653589793" step="0.017453292519943295" value="3.141592653589793" />
                                        </div>
                                    </Ui>
                                    <div class="branch-actions-row">
                                        <Ui as="button" id="draw_continuation_path_btn" type="button" class="inspector-action-btn">Continue along path</Ui>
                                        <Ui as="button" id="reset_continuation_btn" type="button" class="inspector-action-btn hidden">Reset</Ui>
                                    </div>
                                </div>
                            </Ui>
                            <Ui as="div" id="arbitrary_shape_controls" class="inspector-section hidden">
                                <div class="inspector-static-header"><span class="inspector-section-title">Arbitrary curve</span></div>
                                <div class="inspector-section-body">
                                    <div class="arbitrary-shape-mode-row" role="group" aria-label="Arbitrary shape definition">
                                        <Ui as="button" id="arbitrary_shape_parametric_mode_btn" type="button">Expression</Ui>
                                        <Ui as="button" id="arbitrary_shape_draw_mode_btn" type="button">Freehand</Ui>
                                    </div>
                                    <Ui as="div" id="parametric_arbitrary_shape_controls" class="formula-editor-stack">
                                        <label for="arbitrary_shape_expression_input" class="formula-editor-label">Parametric z(t)</label>
                                        <Ui as="input" id="arbitrary_shape_expression_input" type="text" class="dynamic-formula-input compact-formula-input" value="cos(t) + i*sin(t)" placeholder="e.g. cos(t) + i*sin(t)" spellCheck="false" autoComplete="off" />
                                        <Ui as="div" id="arbitrary_shape_expression_math" class="dynamic-math-display compact-formula-preview" />
                                        <div class="taylor-series-input-row">
                                            <label class="taylor-series-input-field"><span class="taylor-series-input-caption">t min</span><Ui as="input" id="arbitrary_shape_t_min_input" class="small-number-input taylor-series-text-input" type="number" step="0.1" value="0" /></label>
                                            <label class="taylor-series-input-field"><span class="taylor-series-input-caption">t max</span><Ui as="input" id="arbitrary_shape_t_max_input" class="small-number-input taylor-series-text-input" type="number" step="0.1" value="6.283185307179586" /></label>
                                        </div>
                                    </Ui>
                                    <Ui as="div" id="drawn_arbitrary_shape_controls" class="hidden">
                                        <div class="arbitrary-shape-draw-row"><Ui as="button" id="clear_arbitrary_shape_btn" type="button">Clear strokes</Ui></div>
                                        <Ui as="div" id="arbitrary_shape_draw_status" class="compact-status-text">Drag anywhere on the z-plane to draw</Ui>
                                    </Ui>
                                    <CheckboxControl id="arbitrary_shape_closed_cb" label="Close curve" groupClass="arbitrary-shape-close-control" labelClass="slider-label arbitrary-shape-close-label" checked />
                                </div>
                            </Ui>
                            <Ui as="div" id="media_upload_controls" class="inspector-section hidden">
                                <div class="inspector-static-header"><span class="inspector-section-title">Media upload</span></div>
                                <div class="inspector-section-body image-upload-panel">
                                    <div class="control-group image-upload-field">
                                        <label for="media_upload_input" class="upload-control-label">
                                            <span class="upload-control-title">Source image or video</span>
                                            <span class="upload-control-copy">PNG, JPG, GIF, WEBP, MP4, WEBM</span>
                                        </label>
                                        <Ui as="input" type="file" id="media_upload_input" accept="image/*,video/*" class="control-file-input" />
                                    </div>
                                    <RangeControl wrapClass="" id="media_size_slider" name="media_size_slider" label="Base size" outputId="media_size_value_display" outputValue="2.0" min="0.5" max="20" step="0.1" value="2.0" />
                                    <RangeControl wrapClass="" id="media_opacity_slider" name="media_opacity_slider" label="Opacity" outputId="media_opacity_value_display" outputValue="1.0" min="0.1" max="1.0" step="0.05" value="1.0" />
                                    <Ui as="div" id="media_video_controls" class="control-group hidden">
                                        <div class="media-status-row">
                                            <Ui as="button" id="video_play_pause_btn" type="button" disabled />
                                            <Ui as="div" id="video_status_display" class="media-status-text" />
                                        </div>
                                        <RangeControl wrapClass="" id="video_fps_slider" name="video_fps_slider" label="Sampling FPS" outputId="video_fps_value_display" outputValue="60" min="1" max="60" step="1" value="60" />
                                    </Ui>
                                </div>
                            </Ui>
                            <Ui as="div" id="mobius_params_sliders" class="inspector-section hidden">
                                <div class="inspector-static-header">
                                    <span class="inspector-section-title">Möbius parameters</span>
                                    <span class="inspector-section-badge">(az+b)/(cz+d)</span>
                                </div>
                                <div class="inspector-section-body"><MobiusCoefficientControls /></div>
                            </Ui>
                            <Ui as="div" id="polynomial_params_sliders" class="inspector-section hidden">
                                <div class="inspector-static-header"><span class="inspector-section-title">Polynomial P(z)</span></div>
                                <div class="inspector-section-body">
                                    <div class="control-group">
                                        <label for="polynomialN_slider" class="compact-text">
                                            Degree (n)<Ui as="output" id="polynomialN_value_display" class="slider-value-output">2</Ui>
                                        </label>
                                        <div class="slider-container">
                                            <Ui as="input" type="range" id="polynomialN_slider" name="polynomialN_slider" min="0" max="10" step="1" value="2" />
                                        </div>
                                    </div>
                                    <Ui as="div" id="polynomial_coeffs_container" />
                                </div>
                            </Ui>
                            <Ui as="div" id="fractional_power_params_sliders" class="inspector-section hidden">
                                <div class="inspector-static-header">
                                    <span class="inspector-section-title">Fractional power</span>
                                    <span class="inspector-section-badge">zⁿ</span>
                                </div>
                                <div class="inspector-section-body">
                                    <div class="control-group">
                                        <label for="fractionalPowerN_slider" class="compact-text">
                                            Exponent (n)<Ui as="output" id="fractionalPowerN_value_display" class="slider-value-output">0.50</Ui>
                                        </label>
                                        <div class="slider-container">
                                            <Ui as="input" type="range" id="fractionalPowerN_slider" name="fractionalPowerN_slider" min="-5" max="5" step="0.05" value="0.5" />
                                        </div>
                                        <div class="slider-anim-row">
                                            <Ui as="button" id="play_fractionalPowerN_btn" class="inspector-action-btn" data-tooltip="Animate n">Play</Ui>
                                            <AnimationSpeedSelect id="speed_fractionalPowerN_selector" tooltip="Animation speed" />
                                        </div>
                                    </div>
                                </div>
                            </Ui>
                        </Ui>
                    </Ui>
                </Ui>
            </Ui>
        </Ui>
    );
}
