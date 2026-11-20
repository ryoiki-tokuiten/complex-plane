/** @jsxImportSource preact */
import { Fragment } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { state } from '../../store/state.js';
import { useAppState, applyDynamicPlottingPresetFromUI, updateDynamicPlotting } from '../ui-state.js';
import { getDynamicPlotResult, getDynamicPlottingPresets, getDynamicFreeParameterSymbols, getDynamicTermBindings } from '../../analysis/dynamic-plotting.js';
import { formatComplex, generateDiscreteSource, MAX_DYNAMIC_SOURCE_COUNT } from '../../analysis/discrete-sources.js';
import { SEQUENCE_BINDING_KINDS } from '../../analysis/sequence-bindings.js';
import {
    createAggregateMathML, createGeneralTermMathML, createProductFactor,
    composeProductExpression, createExpressionMathML, decomposeProductExpression
} from '../../math/expression/index.js';
import { requireFiniteNumber, requireInteger } from '../../utils/numeric-contracts.js';

const PLACEMENTS = [['numerator', 'Numerator'], ['denominator', 'Denominator']];
const WRAPPERS = [
    ['none', 'No wrapper'], ['factorial', 'Factorial u!'], ['ln', 'ln(u)'], ['exp', 'exp(u)'],
    ['sqrt', 'sqrt(u)'], ['sin', 'sin(u)'], ['cos', 'cos(u)'], ['abs', '|u|'],
    ['conj', 'conj(u)'], ['selected', 'selected f(u)']
];
const SOURCE_OPTIONS = [
    ['naturals', 'Natural numbers'], ['integers', 'Integers'],
    ['arithmetic', 'Arithmetic progression'], ['geometric', 'Geometric progression'],
    ['harmonic', 'Harmonic progression'], ['primes', 'Rational primes'],
    ['gaussian_integers', 'Gaussian integers'], ['gaussian_primes', 'Gaussian primes'],
    ['custom_points', 'Custom point list'], ['expression', 'A formula I write']
];
const SOURCE_LABELS = Object.freeze({
    integers: 'Integers', naturals: 'Natural numbers', arithmetic: 'Arithmetic sequence',
    geometric: 'Geometric sequence', harmonic: 'Harmonic sequence', primes: 'Primes',
    gaussian_integers: 'Gaussian integers', gaussian_primes: 'Gaussian primes',
    custom_points: 'Custom points', expression: 'Generated sequence'
});
const OPERATION_COPY = Object.freeze({
    none: ['Map', 'Keep every term as its own output point', 'Each source value produces one output term.', '⊙'],
    sum: ['Sum', 'Add the terms in source order', 'Terms are added in sequence order.', 'Σ'],
    product: ['Product', 'Multiply the terms in source order', 'Terms are multiplied in sequence order.', 'Π']
});
const FUNCTION_LABELS = Object.freeze({
    sin: 'sin', cos: 'cos', tan: 'tan', sec: 'sec', exp: 'exp', ln: 'ln',
    mobius: 'Mobius', polynomial: 'P', zeta: 'zeta', sinh: 'sinh', tanh: 'tanh',
    power: 'power', algebraic_chaining: 'algebraic expression'
});
const EXPRESSION_STARTERS = [
    ['selected(z)', 'f(z)'], ['1 / d^2', '1 / d²'], ['d^(-s)', 'd^(−s)'],
    ['(-1)^j / d', '(−1)^j / d'], ['x^n / n!', 'xⁿ / n!'], ['exp(i*z)', 'exp(i z)']
];
const KIND_DEFAULTS = Object.freeze({
    naturals: { start: 0, step: 1, ordering: 'ascending' },
    integers: { start: 1, step: 1, ordering: 'symmetric', includeZero: true },
    arithmetic: { start: 1, step: 1 },
    harmonic: { start: 1, step: 1 },
    geometric: { start: 1, ratio: 2 }
});

const Select = ({ id, value, options, onChange }) => (
    <select id={id} class="control-select" value={value} onChange={e => onChange(e.currentTarget.value)}>
        {options.map(opt => {
            const [val, label] = Array.isArray(opt) ? opt : [opt.id ?? opt.value, opt.label];
            return <option key={val} value={val}>{label}</option>;
        })}
    </select>
);

const Field = ({ label, hint, children }) => (
    <label class="dynamic-field">
        <span>{label}</span>
        {hint && <div class="dynamic-field-hint">{hint}</div>}
        {children}
    </label>
);

const NumberField = ({ id, label, value, onChange, min, max, step = 'any', hint }) => (
    <Field label={label} hint={hint}>
        <input id={id} type="number" class="dynamic-number-input" value={value ?? ''} min={min} max={max} step={step}
            onChange={e => onChange(Number(e.currentTarget.value))} />
    </Field>
);

const CheckField = ({ id, checked, onChange, label }) => (
    <label class="dynamic-check">
        <input id={id} type="checkbox" checked={Boolean(checked)} onChange={e => onChange(e.currentTarget.checked)} />
        <span class="custom-checkbox-visual" />{label}
    </label>
);

function MathNode({ class: className = '', errorClass = 'dynamic-math-error', build, fallback = '' }) {
    try {
        const nodes = build();
        const html = (Array.isArray(nodes) ? nodes : [nodes]).map(n => n?.outerHTML || String(n?.textContent || '')).join('');
        return <div class={className} dangerouslySetInnerHTML={{ __html: html }} />;
    } catch (error) {
        return <div class={`${className} ${errorClass}`.trim()}>{fallback || error?.message || ''}</div>;
    }
}

function FormulaInput({ id, value, update, ...props }) {
    const [draft, setDraft] = useState(value);
    const timer = useRef(null);
    useEffect(() => { setDraft(value); return () => clearTimeout(timer.current); }, [value]);
    const commit = next => { clearTimeout(timer.current); update(next); };
    return <input {...props} id={id} value={draft}
        onInput={e => { const next = e.currentTarget.value; setDraft(next); clearTimeout(timer.current); timer.current = setTimeout(() => commit(next), 180); }}
        onChange={e => commit(e.currentTarget.value)} />;
}

const Step = ({ number, title, subtitle, action, children }) => (
    <div class="dynamic-step">
        <div class="dynamic-step-badge">{number}</div>
        <div class={`dynamic-step-header${action ? ' dynamic-step-header-with-action' : ''}`}>
            <div><div class="dynamic-step-title">{title}</div><div class="dynamic-step-subtitle">{subtitle}</div></div>
            {action}
        </div>
        <div class="dynamic-step-body">{children}</div>
    </div>
);

function getBindingRuleLabel(b) {
    switch (b.kind) {
        case 'parameter': return 'free complex parameter, fixed while j advances';
        case 'parameter_real': return 'free real parameter, fixed while j advances';
        case 'constant': return `constant ${formatComplex(b.value)}`;
        case 'naturals': return 'natural numbers 0, 1, 2, ...';
        case 'integers': return 'integers 0, 1, -1, 2, -2, ...';
        case 'primes': return `prime numbers from ${b.min}`;
        case 'gaussian_integers': return 'Gaussian integers in increasing norm order';
        case 'gaussian_primes': return 'Gaussian primes in increasing norm order';
        case 'arithmetic': return `${b.start} + j(${b.step})`;
        case 'geometric': return `${b.start}(${b.ratio})^j`;
        case 'harmonic': return `1 / (${b.start} + j(${b.step}))`;
        case 'custom_points': return 'explicit value list';
        case 'expression':
            if (!String(b.generatorExpression || '').trim()) throw new Error(`Sequence binding ${b.symbol} requires a generator expression.`);
            return b.generatorExpression;
        default: throw new Error(`Unsupported sequence-binding kind: ${b.kind}`);
    }
}

function sourceDescription(source) {
    const count = Math.max(0, requireInteger(source.count, 'Dynamic source count'));
    const start = requireFiniteNumber(source.start, 'Dynamic source start');
    const step = requireFiniteNumber(source.step, 'Dynamic source step');
    switch (source.kind) {
        case 'naturals': return `${count} natural numbers from ${start}`;
        case 'arithmetic': return `${count} terms with d_j = ${start} + j(${step})`;
        case 'geometric': return `${count} terms with d_j = ${start}(${requireFiniteNumber(source.ratio, 'Dynamic source ratio')})^j`;
        case 'harmonic': return `${count} terms with d_j = 1 / (${start} + j(${step}))`;
        case 'integers': return source.ordering === 'symmetric'
            ? `${count} symmetrically ordered integers`
            : start === 1 && step === 1 ? `${count} integers: 1, 2, 3, ...` : `${count} values starting at ${start}, stepping by ${step}`;
        case 'primes': return `${count} rational primes: 2, 3, 5, 7, ...`;
        case 'gaussian_integers': return `${count} Gaussian integers`;
        case 'gaussian_primes': return `${count} Gaussian primes`;
        case 'custom_points': return `${count} custom complex points`;
        case 'expression': return `${count} generated values d_j = ${source.generatorExpression}`;
        default: throw new Error(`Unsupported dynamic source kind: ${source.kind}`);
    }
}

function sourceRule(source) {
    switch (source.kind) {
        case 'naturals': return { expression: 'j', note: 'j = 0, 1, 2, ...' };
        case 'integers': return source.ordering === 'symmetric' ? { text: 'dⱼ = 0, 1, −1, 2, −2, ...' } : { expression: `${source.start} + j*(${source.step})` };
        case 'arithmetic': return { expression: `${source.start} + j*(${source.step})`, note: 'dⱼ = a + jΔ' };
        case 'geometric': return { expression: `(${source.start})*(${source.ratio})^j`, note: 'dⱼ = arʲ' };
        case 'harmonic': return { expression: `1/((${source.start}) + j*(${source.step}))`, note: 'dⱼ = 1/(a + jΔ)' };
        case 'primes': return { text: 'dⱼ = the j-th rational prime' };
        case 'gaussian_integers': return { text: 'dⱼ = the j-th Gaussian integer in norm order' };
        case 'gaussian_primes': return { text: 'dⱼ = the j-th Gaussian prime in norm order' };
        case 'custom_points': return { text: 'dⱼ = the j-th value in your point list' };
        case 'expression': return { expression: source.generatorExpression };
        default: throw new Error(`Unsupported dynamic source kind: ${source.kind}`);
    }
}

const commitFactors = factors => updateDynamicPlotting(d => { d.term.kind = 'expression'; d.term.expression = composeProductExpression(factors); });
const updateBinding = (index, mutator) => updateDynamicPlotting(d => { const b = d.term?.bindings?.[index]; if (b) mutator(b, d.term.bindings); });

function ProductFactor({ factor, index, factors }) {
    const patch = values => commitFactors(factors.map((item, i) => (i === index ? { ...item, ...values } : item)));
    const previewExpr = composeProductExpression([{ ...factor, denominator: false }]);
    return (
        <div class="dynamic-term-factor-card">
            <div class="dynamic-term-factor-heading">
                <strong>Factor {index + 1}</strong>
                <span class="dynamic-factor-position">{factor.denominator ? 'Denominator' : 'Numerator'}</span>
                {factors.length > 1 && <button type="button" class="dynamic-factor-remove"
                    onClick={() => commitFactors(factors.filter((_, i) => i !== index))}>Remove</button>}
            </div>
            <MathNode class="dynamic-factor-math" fallback={previewExpr} build={() => createExpressionMathML(previewExpr)} />
            <div class="dynamic-factor-controls">
                <Field label="Position"><Select value={factor.denominator ? 'denominator' : 'numerator'} options={PLACEMENTS} onChange={v => patch({ denominator: v === 'denominator' })} /></Field>
                <Field label="Base expression u"><input type="text" class="dynamic-formula-input" value={factor.base} onChange={e => patch({ base: e.currentTarget.value || '1' })} /></Field>
                <Field label="Power (optional)" hint="Examples: n, 2j+1, -s"><input type="text" class="dynamic-formula-input" value={factor.exponent} onChange={e => patch({ exponent: e.currentTarget.value })} /></Field>
                <Field label="Wrapper"><Select value={factor.wrapper || 'none'} options={WRAPPERS} onChange={v => patch({ wrapper: v })} /></Field>
            </div>
        </div>
    );
}

const BINDING_NOTES = Object.freeze({
    parameter: 'This symbol is the free complex argument plotted across the output plane. It stays fixed while j advances.',
    parameter_real: 'This symbol uses the real part of the plotted argument and stays fixed while j advances.',
    naturals: 'Uses 0, 1, 2, 3, ... in order. Choose Arithmetic progression or Custom rule for a different pattern.',
    integers: 'Uses 0, 1, -1, 2, -2, ... in symmetric order.'
});

function BindingControls({ binding, index }) {
    if (BINDING_NOTES[binding.kind]) {
        return <div class="dynamic-binding-controls"><div class="dynamic-binding-parameter-note">{BINDING_NOTES[binding.kind]}</div></div>;
    }
    const set = (k, v) => updateBinding(index, t => { t[k] = v; });
    const num = (label, key, extra = {}) => <NumberField label={label} value={binding[key]} onChange={v => set(key, extra.floor ? Math.max(extra.min ?? 1, Math.floor(v || 0)) : (v || 0))} min={extra.min} hint={extra.hint} />;
    const controls = [];
    if (binding.kind === 'constant') controls.push(
        <NumberField label="Real part" value={binding.value.re} onChange={v => updateBinding(index, t => { t.value.re = v || 0; })} />,
        <NumberField label="Imaginary part" value={binding.value.im} onChange={v => updateBinding(index, t => { t.value.im = v || 0; })} />
    );
    else if (binding.kind === 'arithmetic') controls.push(num('First value', 'start'), num('Common difference', 'step'));
    else if (binding.kind === 'geometric') controls.push(num('First value', 'start'), num('Common ratio', 'ratio'));
    else if (binding.kind === 'harmonic') controls.push(num('First denominator', 'start'), num('Denominator difference', 'step'));
    else if (binding.kind === 'primes') controls.push(
        num('Minimum prime', 'min', { min: 2, floor: true }),
        <Field label="Optional maximum"><input type="number" class="dynamic-number-input" min="2" value={binding.max ?? ''}
            onChange={e => set('max', e.currentTarget.value === '' ? '' : Number(e.currentTarget.value))} /></Field>,
        <CheckField checked={binding.includeNegative} onChange={v => set('includeNegative', v)} label="Include negative associates" />
    );
    else if (binding.kind === 'gaussian_integers' || binding.kind === 'gaussian_primes') controls.push(
        num('Starting search radius', 'bound', { min: 1, floor: true, hint: 'The search expands automatically until every requested term is found.' }),
        <Field label="Bound shape"><Select value={binding.boundType} options={[['norm', 'Norm radius'], ['square', 'Square']]} onChange={v => set('boundType', v)} /></Field>,
        <Field label="Associates"><Select value={binding.associatePolicy} options={[['all', 'All associates'], ['representatives', 'One representative']]} onChange={v => set('associatePolicy', v)} /></Field>
    );
    else if (binding.kind === 'expression') controls.push(
        <Field label={`${binding.symbol}_j =`} hint="Use j as the zero-based term index, for example 2j+1.">
            <input type="text" class="dynamic-formula-input" value={binding.generatorExpression} onChange={e => set('generatorExpression', e.currentTarget.value)} />
        </Field>
    );
    else if (binding.kind === 'custom_points') controls.push(
        <Field label="Values" hint="One value per line, or use semicolons.">
            <textarea class="dynamic-formula-input" rows="3" value={binding.pointsText || ''} onChange={e => set('pointsText', e.currentTarget.value)} />
        </Field>
    );
    return <div class="dynamic-binding-controls">{controls}</div>;
}

function SequenceBinding({ binding, index, aggregateParameter, result }) {
    const setKind = kind => updateBinding(index, (target, bindings) => {
        if (kind === 'parameter' || kind === 'parameter_real') {
            bindings.forEach(other => {
                if (other !== target && (other.kind === 'parameter' || other.kind === 'parameter_real')) {
                    other.kind = 'constant';
                    other.value = { ...aggregateParameter };
                }
            });
        }
        target.kind = kind;
        if (KIND_DEFAULTS[kind]) Object.assign(target, KIND_DEFAULTS[kind]);
    });
    const previewValues = result?.samples?.slice(0, 7).map(s => s.symbolValues?.[binding.symbol]).filter(Boolean).map(formatComplex) || [];
    return (
        <div class="dynamic-sequence-binding-card">
            <div class="dynamic-binding-heading">
                <div class="dynamic-binding-identity"><strong>{binding.symbol}_j</strong><span>{getBindingRuleLabel(binding)}</span></div>
                <Select value={binding.kind} options={SEQUENCE_BINDING_KINDS} onChange={setKind} />
            </div>
            <BindingControls binding={binding} index={index} />
            <div class="dynamic-binding-preview">{binding.symbol}_j = {previewValues.length ? previewValues.join(', ') : (result ? 'no generated values' : 'preview unavailable')}</div>
        </div>
    );
}

function SourceOptions({ source, update }) {
    const num = (id, key, label) => <NumberField id={id} label={label} value={source[key]} onChange={v => update(c => { c.source[key] = v; })} />;
    switch (source.kind) {
        case 'arithmetic': return <div id="dynamic_arithmetic_options" class="dynamic-options-card"><div class="dynamic-grid dynamic-grid-two">{num('dynamic_arithmetic_first', 'start', 'First term (a)')}{num('dynamic_arithmetic_difference', 'step', 'Common difference (Δ)')}</div></div>;
        case 'geometric': return <div id="dynamic_geometric_options" class="dynamic-options-card"><div class="dynamic-grid dynamic-grid-two">{num('dynamic_geometric_first', 'start', 'First term (a)')}{num('dynamic_geometric_ratio', 'ratio', 'Common ratio (r)')}</div></div>;
        case 'harmonic': return <div id="dynamic_harmonic_options" class="dynamic-options-card"><div class="dynamic-grid dynamic-grid-two">{num('dynamic_harmonic_first', 'start', 'First denominator (a)')}{num('dynamic_harmonic_difference', 'step', 'Denominator difference (Δ)')}</div></div>;
        case 'primes': return <div id="dynamic_prime_options" class="dynamic-options-card">
            <div class="dynamic-grid dynamic-grid-two">
                {num('dynamic_prime_min', 'min', 'Minimum')}
                <Field label="Maximum (optional)"><input id="dynamic_prime_max" class="dynamic-number-input" type="number" min="2" step="1"
                    value={source.max} onChange={e => update(c => { c.source.max = e.currentTarget.value === '' ? '' : Number(e.currentTarget.value); })} /></Field>
            </div>
            <CheckField id="dynamic_prime_include_negative" checked={source.includeNegative} onChange={v => update(c => { c.source.includeNegative = v; })} label="Include signed associates (±p)" />
        </div>;
        case 'gaussian_integers':
        case 'gaussian_primes': return <div id="dynamic_gaussian_options" class="dynamic-options-card">
            <div class="dynamic-grid dynamic-grid-three">
                <NumberField id="dynamic_gaussian_bound" label="Starting search radius" hint="Expands automatically until all N values are found." min="1" step="1"
                    value={source.bound} onChange={v => update(c => { c.source.bound = Math.max(1, Math.floor(v)); })} />
                <Field label="Bound type"><Select id="dynamic_gaussian_bound_type" value={source.boundType} options={[['norm', 'Norm radius'], ['square', 'Square']]} onChange={v => update(c => { c.source.boundType = v; })} /></Field>
                <Field label="Associates"><Select id="dynamic_gaussian_associate_policy" value={source.associatePolicy} options={[['all', 'All associates'], ['representatives', 'Representatives']]} onChange={v => update(c => { c.source.associatePolicy = v; })} /></Field>
            </div>
            <CheckField id="dynamic_gaussian_include_conjugates" checked={source.includeConjugates} onChange={v => update(c => { c.source.includeConjugates = v; })} label="Include conjugates" />
        </div>;
        case 'custom_points': return <div id="dynamic_custom_points_options" class="dynamic-options-card">
            <Field label="Points — one per line or semicolon-separated (re,im or a+bi)">
                <textarea id="dynamic_custom_points_text" class="dynamic-formula-input" rows="3" value={source.pointsText}
                    onChange={e => update(c => { c.source.pointsText = e.currentTarget.value; })} />
            </Field>
        </div>;
        case 'expression': return <div id="dynamic_expression_source_options" class="dynamic-options-card">
            <Field label={<span>Source formula d<sub>j</sub> =</span>} hint="Use j = 0, 1, 2, ...">
                <FormulaInput id="dynamic_generator_expression" class="dynamic-formula-input" type="text" spellcheck="false"
                    value={source.generatorExpression} update={v => update(c => { c.source.generatorExpression = v; })} />
            </Field>
            <Field label="Filter — keep when (optional)">
                <FormulaInput id="dynamic_filter_expression" class="dynamic-formula-input" type="text" spellcheck="false" placeholder="e.g. gcd(j, 6) == 1"
                    value={source.filterExpression} update={v => update(c => { c.source.filterExpression = v; })} />
            </Field>
        </div>;
        default: return null;
    }
}

function EquationHelp({ open, setOpen }) {
    const target = useRef(null);
    useEffect(() => { if (open) target.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); }, [open]);
    return <section ref={target} id="dynamic_equation_help" class={`dynamic-equation-help${open ? '' : ' hidden'}`} aria-label="Equation writing guide">
        <div class="dynamic-equation-help-heading">
            <div><div class="dynamic-card-title">Equation guide</div><p>Write ordinary mathematical expressions. New symbols automatically get their own sequence rule.</p></div>
            <button id="dynamic_formula_help_close_btn" type="button" class="dynamic-help-close" aria-label="Close equation guide" onClick={() => setOpen(false)}>Close</button>
        </div>
        <div class="dynamic-equation-help-grid">
            <div class="dynamic-help-section"><strong>Values you already have</strong><dl>
                <dt><code>j</code></dt><dd>term index: 0, 1, 2, ...</dd>
                <dt><code>c</code></dt><dd>current input-plane parameter</dd>
                <dt><code>d</code></dt><dd>current source value d<sub>j</sub></dd>
                <dt><code>z</code></dt><dd>current input-plane point z<sub>j</sub></dd>
                <dt><code>i, pi, e</code></dt><dd>mathematical constants</dd>
            </dl></div>
            <div class="dynamic-help-section"><strong>Writing expressions</strong>
                <p><code>+ - * / ^ !</code> are supported. Multiplication may be implicit: <code>2j</code>, <code>3i</code>, <code>2(n+1)</code>.</p>
                <p>Use conditions as <code>isPrime(j) ? 1/j : 0</code>.</p></div>
            <div class="dynamic-help-section"><strong>Complex functions</strong>
                <p><code>sin cos tan exp ln sqrt abs arg conj re im zeta selected</code></p>
                <p>Also: <code>floor ceil round mod gcd factorial isPrime min max complex</code>.</p></div>
            <div class="dynamic-help-section"><strong>Defined behavior</strong>
                <p>Division by zero, invalid factorials, overflow, and undefined function values are marked undefined instead of breaking the plot.</p>
                <p>Equations are bounded in size and complexity so live editing remains responsive.</p></div>
        </div>
    </section>;
}

export function DynamicPlottingStudio() {
    const dynamic = useAppState('dynamicPlotting');
    const currentFunction = useAppState('currentFunction');
    const [minimized, setMinimized] = useState(false);
    const [helpOpen, setHelpOpen] = useState(false);

    const bindings = getDynamicTermBindings();
    if (typeof dynamic.pointExpression !== 'string') throw new Error('Dynamic plotting requires a point expression.');
    const rawParams = getDynamicFreeParameterSymbols();
    const parameterSymbols = /(^|[^A-Za-z0-9_])s([^A-Za-z0-9_]|$)/.test(dynamic.pointExpression) && !rawParams.includes('s') ? ['s', ...rawParams] : rawParams;

    const reduction = dynamic.reduction.kind;
    const operation = OPERATION_COPY[reduction];
    const customExpression = dynamic.term.kind === 'expression';
    const termSource = customExpression ? dynamic.term.expression : 'selected(z)';
    const fnLabel = FUNCTION_LABELS[currentFunction];
    if (!customExpression && !fnLabel) throw new Error(`Unsupported selected function: ${currentFunction}`);
    const termLabel = customExpression ? dynamic.term.expression : `${fnLabel}(z_j)`;
    const srcLabel = SOURCE_LABELS[dynamic.source.kind];
    if (!srcLabel) throw new Error(`Unsupported dynamic source kind: ${dynamic.source.kind}`);

    const sequenceVariables = ['c', 'd', 'z', ...bindings.filter(b => b.kind !== 'parameter' && b.kind !== 'parameter_real').map(b => b.symbol)];

    const resultState = useMemo(() => {
        if (!dynamic.enabled) return { result: null, error: null };
        try { return { result: getDynamicPlotResult(), error: null }; }
        catch (error) { return { result: null, error: error?.message || String(error) }; }
    }, [dynamic, currentFunction]);

    const count = dynamic.enabled && resultState.result
        ? resultState.result.samples.length
        : Math.max(0, requireInteger(dynamic.source.count, 'Dynamic source count'));
    const visible = Math.max(0, Math.min(count, requireInteger(dynamic.playback.visibleCount, 'Dynamic visible count')));

    const preview = useMemo(() => {
        try { return { source: generateDiscreteSource({ ...dynamic.source, points: [...dynamic.source.points] }), error: null }; }
        catch (error) { return { source: null, error: error?.message || String(error) }; }
    }, [dynamic.source]);

    const feedback = resultState.error || resultState.result?.visibleSamples.find(s => s.error)?.error ||
        resultState.result?.bindingDiagnostics?.[0] || (resultState.result?.invalidCount
            ? `${resultState.result.invalidCount} visible term${resultState.result.invalidCount === 1 ? ' is' : 's are'} undefined for the current values.`
            : '');

    const update = (mutator, opts) => updateDynamicPlotting(mutator, opts);
    const setVisible = val => update(c => { c.playback.visibleCount = Math.max(0, Math.min(count, requireInteger(val, 'Dynamic visible count'))); });

    useEffect(() => {
        if (!dynamic.enabled || !dynamic.playback.playing) return undefined;
        let handle, prev = 0;
        const tick = now => {
            if (!prev) prev = now;
            const inc = (Math.max(0, now - prev) / 1000) * Math.max(0.1, dynamic.playback.speed);
            if (inc >= 1) {
                const step = Math.floor(inc);
                prev = now;
                update(c => {
                    let next = c.playback.visibleCount + step;
                    if (next > count) {
                        if (c.playback.loop) next = count > 0 ? 1 : 0;
                        else { next = count; c.playback.playing = false; }
                    }
                    c.playback.visibleCount = next;
                });
            }
            if (state.dynamicPlotting.playback.playing) handle = requestAnimationFrame(tick);
        };
        handle = requestAnimationFrame(tick);
        return () => cancelAnimationFrame(handle);
    }, [dynamic.enabled, dynamic.playback.playing, dynamic.playback.speed, dynamic.playback.loop, count]);

    const presets = getDynamicPlottingPresets().filter(p => p.id !== 'custom');
    const rule = sourceRule(dynamic.source);
    const sourceValues = preview.source?.records.slice(0, 8).map(r => formatComplex(r.domainValue)) || [];
    const sourceSuffix = preview.source?.records.length > sourceValues.length ? ', ...' : '';
    const parameterList = parameterSymbols.join(', ');
    let factors = null;
    if (customExpression) {
        try { factors = decomposeProductExpression(String(dynamic.term.expression || '1')); } catch { factors = null; }
    }

    return <div id="dynamic_plotting_controls_container"
        class={`dynamic-plotting-controls${dynamic.enabled ? '' : ' hidden'}${minimized ? ' is-minimized' : ''}`}
        role="dialog" aria-modal="false" aria-label="Dynamic Plotting Studio" aria-hidden={String(!dynamic.enabled)}>
        <div class="dynamic-studio-header">
            <div class="dynamic-studio-identity"><span class="dynamic-section-eyebrow">Dynamic Plotting Studio</span>
                <strong id="dynamic_studio_summary">{srcLabel} → {termLabel} → {operation[0]}</strong></div>
            <div class="dynamic-studio-actions">
                <button id="dynamic_minimize_studio_btn" type="button" class="dynamic-studio-action"
                    aria-expanded={String(!minimized)} onClick={() => setMinimized(!minimized)}>{minimized ? 'Open studio' : 'Minimize'}</button>
                <button id="dynamic_close_studio_btn" type="button" class="dynamic-studio-action dynamic-studio-close"
                    aria-label="Close Dynamic Plotting Studio" onClick={() => update(c => { c.enabled = false; c.playback.playing = false; }, { preservePreset: true })}>Close</button>
            </div>
        </div>
        <div class="dynamic-intro"><div><div class="dynamic-intro-title">Build a discrete complex plot</div>
            <div class="dynamic-intro-copy">Choose a sequence, write its general term, then map, add, or multiply.</div></div></div>
        <div class="dynamic-formula-banner">
            <div class="dynamic-formula-banner-heading"><span class="dynamic-formula-banner-label">What you are building</span>
                <span id="dynamic_formula_mode_badge" class="dynamic-formula-mode-badge">{operation[0]}</span></div>
            <div id="dynamic_formula_banner_content" class="dynamic-formula-banner-content">
                <MathNode class="dynamic-math-contents" build={() => [
                    createGeneralTermMathML(termSource, { parameterSymbols, sequenceVariables }),
                    createAggregateMathML(termSource, { count: visible, reduction, parameterSymbols, sequenceVariables })
                ]} />
                <div class="dynamic-formula-definitions">
                    <div class="dynamic-formula-definition">d_j: {sourceDescription(dynamic.source)}</div>
                    {bindings.map(b => <div key={b.symbol} class="dynamic-formula-definition">{b.symbol}_j: {getBindingRuleLabel(b)}</div>)}
                </div>
            </div>
            <div id="dynamic_formula_explanation" class={`dynamic-formula-explanation${resultState.error ? ' dynamic-formula-explanation-error' : ''}`}>
                {resultState.error ? `The formula cannot be evaluated yet: ${resultState.error}` : operation[2]}
            </div>
        </div>
        <div class="dynamic-pipeline">
            <Step number="1" title="Choose the sequence" subtitle={<span>Define d<sub>j</sub> and how many terms to generate</span>}>
                <div class="dynamic-grid dynamic-grid-two">
                    <Field label="Sequence"><Select id="dynamic_source_kind" value={dynamic.source.kind} options={SOURCE_OPTIONS}
                        onChange={kind => update(c => {
                            c.source.kind = kind;
                            if (KIND_DEFAULTS[kind]) Object.assign(c.source, KIND_DEFAULTS[kind]);
                            if (kind === 'expression' && !String(c.source.generatorExpression ?? '').trim()) c.source.generatorExpression = 'j';
                            c.playback.visibleCount = Math.min(c.playback.visibleCount, c.source.count);
                        })} /></Field>
                    <NumberField id="dynamic_source_count" label="Terms (N)" min="0" max={MAX_DYNAMIC_SOURCE_COUNT} step="1" value={dynamic.source.count}
                        onChange={v => update(c => { c.source.count = Math.max(0, Math.min(MAX_DYNAMIC_SOURCE_COUNT, Math.floor(v))); c.playback.visibleCount = c.source.count; })} />
                </div>
                <SourceOptions source={dynamic.source} update={update} />
                <div class="dynamic-source-definition"><span class="dynamic-source-definition-label">Source rule</span>
                    {rule.text
                        ? <div id="dynamic_source_definition_math" class="dynamic-source-definition-math">{rule.text}</div>
                        : <div id="dynamic_source_definition_math" class="dynamic-source-definition-math">
                            <span class="dynamic-source-definition-prefix">dⱼ =</span>
                            <MathNode class="dynamic-math-contents" errorClass="dynamic-source-definition-error" build={() => createExpressionMathML(rule.expression, { sequenceVariables: [] })} />
                            {rule.note && <small>{rule.note}</small>}
                        </div>}
                </div>
                <div class="dynamic-source-preview"><span class="dynamic-source-preview-label">First terms</span>
                    <span id="dynamic_source_preview_values" title={preview.source?.records.slice(0, 40).map(r => formatComplex(r.domainValue)).join(', ') || ''}>
                        {preview.error || (sourceValues.length ? `${sourceValues.join(', ')}${sourceSuffix}` : 'no values')}
                    </span></div>
                <div id="dynamic_source_feedback" class={`dynamic-inline-feedback${preview.error ? ' dynamic-inline-feedback-error' : preview.source?.diagnostics[0] ? ' dynamic-inline-feedback-warning' : ' hidden'}`}>
                    {preview.error || preview.source?.diagnostics[0] || ''}
                </div>
            </Step>
            <Step number="2" title="Place it on the input plane" subtitle={<span>Usually z<sub>j</sub> = d<sub>j</sub>; change it only for a transformed input path</span>}>
                <Field label={<span>Input point z<sub>j</sub> =</span>} hint={<span>Usually leave this as <code>d</code>. Example: <code>d * exp(i*k*j)</code> creates a spiral.</span>}>
                    <FormulaInput id="dynamic_point_expression" class="dynamic-formula-input" type="text" spellcheck="false"
                        value={dynamic.pointExpression} update={v => update(c => { c.pointExpression = v; })} />
                </Field>
            </Step>
            <Step number="3" title="Write the general term" subtitle={<span>Build a<sub>j</sub>, then define how each symbol changes with j</span>}
                action={<button id="dynamic_formula_help_btn" type="button" class="dynamic-help-button" aria-expanded={String(helpOpen)}
                    aria-controls="dynamic_equation_help" onClick={() => setHelpOpen(!helpOpen)}><span aria-hidden="true">?</span> Equation guide</button>}>
                <Field label="For each input point, compute"><Select id="dynamic_term_kind" value={dynamic.term.kind}
                    options={[['expression', 'A formula I write'], ['selected-function', 'The selected function f(z_j)']]}
                    onChange={v => update(c => { c.term.kind = v; })} /></Field>
                <div class="dynamic-general-term-display"><div class="dynamic-general-term-label">Current general term</div>
                    <MathNode class="dynamic-math-display" build={() => createGeneralTermMathML(termSource, { parameterSymbols, sequenceVariables })} /></div>
                {customExpression && <div id="dynamic_term_builder" class="dynamic-term-builder">
                    <div class="dynamic-card-heading-row"><div><div class="dynamic-card-title">Product-term composer</div>
                        <div class="dynamic-step-subtitle">Each factor can sit in the numerator or denominator, carry a power, or be wrapped in a function.</div></div></div>
                    <div id="dynamic_term_factors" class="dynamic-term-factors">
                        {factors?.map((f, i) => <ProductFactor key={i} factor={f} index={i} factors={factors} />)}
                    </div>
                    <div class="dynamic-factor-add-row">
                        <button id="dynamic_add_numerator_factor_btn" type="button" class="dynamic-small-button"
                            onClick={() => commitFactors([...decomposeProductExpression(dynamic.term.expression), createProductFactor(false)])}>+ Numerator factor</button>
                        <button id="dynamic_add_denominator_factor_btn" type="button" class="dynamic-small-button"
                            onClick={() => commitFactors([...decomposeProductExpression(dynamic.term.expression), createProductFactor(true)])}>+ Denominator factor</button>
                    </div>
                    <Field label="Complete formula" hint="Edit the equation directly, or use the factor composer above.">
                        <FormulaInput id="dynamic_term_expression" class="dynamic-formula-input" type="text" spellcheck="false" autocomplete="off"
                            value={dynamic.term.expression} update={v => update(c => { c.term.expression = v; })} />
                    </Field>
                    <div id="dynamic_formula_feedback" class={`dynamic-inline-feedback${resultState.error ? ' dynamic-inline-feedback-error' : feedback ? ' dynamic-inline-feedback-warning' : ' hidden'}`}>{feedback}</div>
                </div>}
                {customExpression && <div id="dynamic_expression_assistant" class="dynamic-expression-assistant">
                    <div class="dynamic-expression-assistant-title">Start from an expression</div>
                    <div class="dynamic-expression-chip-row">{EXPRESSION_STARTERS.map(([expr, label]) => <button key={expr} type="button"
                        data-dynamic-expression={expr} onClick={() => update(c => { c.term.expression = expr; })}>{label}</button>)}</div>
                    <div class="dynamic-expression-language"><code>d</code> source value <code>j</code> index <code>z</code> input point <code>s</code> free parameter <code>i</code> imaginary unit</div>
                    <button type="button" id="dynamic_open_reference_btn" class="dynamic-reference-link" onClick={() => setHelpOpen(true)}>Open the equation guide</button>
                </div>}
                <EquationHelp open={helpOpen} setOpen={setHelpOpen} />
                {customExpression && bindings.length > 0 && <div id="dynamic_sequence_bindings_card" class="dynamic-sequence-bindings">
                    <div class="dynamic-card-title">How each symbol changes</div>
                    <div class="dynamic-step-subtitle">At term j, every symbol below supplies its j-th value. Change each sequence independently.</div>
                    <div id="dynamic_sequence_bindings_list" class="dynamic-sequence-bindings-list">
                        {bindings.map((b, i) => <SequenceBinding key={b.id} binding={b} index={i} aggregateParameter={dynamic.aggregateParameter} result={resultState.result} />)}
                    </div>
                </div>}
            </Step>
            <Step number="4" title="Combine the terms" subtitle={operation[1]}>
                <div class="dynamic-operation-segmented">{['none', 'sum', 'product'].map(kind => <Fragment key={kind}>
                    <input type="radio" name="dynamic_reduction_kind_radio" id={`dynamic_reduction_${kind}`} value={kind}
                        checked={reduction === kind} onChange={() => update(c => { c.reduction.kind = kind; c.mode = kind === 'none' ? 'map' : 'aggregate'; })} />
                    <label for={`dynamic_reduction_${kind}`}><span class="dynamic-operation-symbol">{OPERATION_COPY[kind][3]}</span> {OPERATION_COPY[kind][0]}</label>
                </Fragment>)}</div>
                <div id="dynamic_operation_explanation" class="dynamic-operation-explanation">{operation[2]}</div>
                {reduction !== 'none' && <div id="dynamic_reduction_options" class="dynamic-options-card"><div class="dynamic-grid dynamic-grid-two">
                    <Field label="When a term is undefined"><Select id="dynamic_invalid_policy" value={dynamic.reduction.invalidPolicy}
                        options={[['stop', 'Stop the series'], ['skip', 'Skip and continue']]}
                        onChange={v => update(c => { c.reduction.invalidPolicy = v; })} /></Field>
                    {reduction === 'product' && <Field label="Product visualization"><Select id="dynamic_product_view" value={dynamic.productView}
                        options={[['orbit', 'Ordinary orbit'], ['normalized', 'Normalized orbit']]}
                        onChange={v => update(c => { c.productView = v; }, { domainDirty: false })} /></Field>}
                </div></div>}
                {parameterSymbols.length > 0 && <div id="dynamic_aggregate_parameter_row" class="dynamic-options-card">
                    <div id="dynamic_free_parameter_title" class="dynamic-card-title">Free parameter{parameterSymbols.length > 1 ? `s ${parameterList}` : ` ${parameterList}`}</div>
                    <div id="dynamic_free_parameter_copy" class="dynamic-step-subtitle compact-step-copy">{parameterSymbols.length > 1
                        ? 'These symbols share the plotted complex argument. Their value remains fixed while j advances.'
                        : `${parameterList} remains fixed while j advances and becomes the complex variable plotted by the aggregate.`}</div>
                    <div class="dynamic-s-param-group"><span id="dynamic_free_parameter_label" class="dynamic-s-label">{parameterList} =</span>
                        <input id="dynamic_s_re" class="dynamic-number-input" type="number" step="any" value={dynamic.aggregateParameter.re}
                            onChange={e => update(c => { c.aggregateParameter.re = Number(e.currentTarget.value); })} />
                        <span class="dynamic-s-sep">+</span>
                        <input id="dynamic_s_im" class="dynamic-number-input" type="number" step="any" value={dynamic.aggregateParameter.im}
                            onChange={e => update(c => { c.aggregateParameter.im = Number(e.currentTarget.value); })} />
                        <span class="dynamic-s-sep">i</span></div>
                </div>}
            </Step>
        </div>
        <details class="dynamic-quick-start"><summary class="dynamic-example-summary"><span><strong>Examples</strong>
            <small id="dynamic_example_count">{presets.length} ready-made constructions</small></span><span class="dynamic-example-summary-action">Browse</span></summary>
            <div class="dynamic-example-body"><div class="dynamic-step-subtitle">Choose an example, then change any part of it.</div>
                <div id="dynamic_example_gallery" class="dynamic-example-grid">{presets.map(preset => (
                    <button key={preset.id} type="button" class={`dynamic-example-button${dynamic.preset === preset.id ? ' is-active' : ''}`}
                        data-dynamic-preset={preset.id} onClick={e => { applyDynamicPlottingPresetFromUI(preset.id); e.currentTarget.closest('details')?.removeAttribute('open'); }}>
                        <span class="dynamic-example-category">{preset.category || 'Example'}</span>
                        <strong>{preset.label}</strong>
                        <span class="dynamic-example-description">{preset.description || ''}</span>
                    </button>
                ))}</div></div></details>
        <div class="dynamic-options-card"><div class="dynamic-card-title">Accumulation Playback</div>
            <div class="dynamic-step-subtitle compact-step-copy">Watch terms accumulate one by one. The slider controls how many terms are visible.</div>
            <div class="dynamic-playback-row">
                <button id="dynamic_reset_playback_btn" type="button" class="dynamic-small-button" onClick={() => setVisible(0)}>⟲</button>
                <button id="dynamic_step_back_btn" type="button" class="dynamic-small-button" onClick={() => setVisible(visible - 1)}>◂</button>
                <button id="dynamic_play_pause_btn" type="button" class="dynamic-play-button" onClick={() => update(c => { c.playback.playing = !c.playback.playing; }, { domainDirty: false })}>
                    {dynamic.playback.playing ? 'Pause' : 'Play terms'}
                </button>
                <button id="dynamic_step_forward_btn" type="button" class="dynamic-small-button" onClick={() => setVisible(visible + 1)}>▸</button>
            </div>
            <Field label={<span>Showing <output id="dynamic_visible_count_display">{visible} / {count}</output> terms</span>}>
                <input id="dynamic_visible_count_slider" type="range" min="0" max={Math.max(1, count)} step="1" value={visible} onInput={e => setVisible(e.currentTarget.value)} /></Field>
            <div class="dynamic-grid dynamic-grid-two">
                <NumberField id="dynamic_visible_count_number" label="Visible count" min="0" max={count} step="1" value={visible} onChange={setVisible} />
                <NumberField id="dynamic_playback_speed" label="Terms / second" min="0.1" max="1000" step="0.1" value={dynamic.playback.speed}
                    onChange={v => update(c => { c.playback.speed = Math.max(0.1, v); })} />
            </div>
            <CheckField id="dynamic_playback_loop" checked={dynamic.playback.loop} onChange={v => update(c => { c.playback.loop = v; }, { domainDirty: false })} label="Loop playback" />
        </div>
    </div>;
}
