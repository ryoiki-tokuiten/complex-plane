/** @jsxImportSource preact */
import { state, mutateState } from '../../store/state.js';
import { useAppState } from '../ui-state.js';
import { requestDomainRedraw } from '../../rendering/redraw-scheduler.js';
import { BUILDER_FUNCTION_SET } from '../../math/expression/custom-sync.js';
import { Icon } from './icon.jsx';

const FUNCTION_OPTIONS = [
    ['none', 'None'], ['identity', 'z'], ['c', 'c'], ['sin', 'sin(z)'], ['cos', 'cos(z)'], ['tan', 'tan(z)'],
    ['sec', 'sec(z)'], ['exp', 'e^z'], ['ln', 'ln(z)'], ['sinh', 'sinh(z)'],
    ['tanh', 'tanh(z)'], ['power', 'z^n'],
    ['asin', 'asin(z)'], ['atan', 'atan(z)'], ['gamma', 'Γ(z)'], ['loggamma', 'log Γ(z)'],
    ['bessel', 'Jν(z)'], ['mobius', 'Möbius'], ['zeta', 'ζ(z)'], ['polynomial', 'Polynomial']
];

const SYMBOLS = new Map([
    ['identity', 'z'], ['c', 'c'], ['power', 'z^n'], ['zeta', 'ζ'], ['polynomial', 'P'],
    ['mobius', 'Möbius'], ['gamma', 'Γ'],
    ['loggamma', 'log Γ'], ['bessel', 'Jν']
]);

let builderChangeListener = null;
export function setBuilderChangeListener(fn) { builderChangeListener = typeof fn === 'function' ? fn : null; }

export const createAlgebraicFactor = (func = 'cos') => ({
    func, chainedFunc: 'none', power: 1, reciprocal: false, log: false, exp: false
});

function mutate(mutator, path) {
    mutateState('algebraicChainingTerms', mutator, path);
    if (builderChangeListener) builderChangeListener();
    else requestDomainRedraw();
}

export function appendAlgebraicTerm() {
    const defaultFn = BUILDER_FUNCTION_SET.has(state.selectedBaseFunction) ? state.selectedBaseFunction : 'cos';
    mutate(terms => terms.push({ coeff: { re: 1, im: 0 }, factors: [createAlgebraicFactor(defaultFn)] }), 'algebraicChainingTerms');
}

const nearZero = value => Math.abs(value) < 1e-9;

function coefficientText(term) {
    const re = Number(term.coeff?.re) || 0;
    const im = Number(term.coeff?.im) || 0;
    const hasFactors = (term.factors || []).some(factor => factor.func && factor.func !== 'none');
    if (nearZero(re) && nearZero(im)) return '0';
    if (nearZero(im)) {
        if (hasFactors && nearZero(re - 1)) return '';
        if (hasFactors && nearZero(re + 1)) return '-';
        return re.toFixed(1);
    }
    const real = nearZero(re) ? '' : re.toFixed(1);
    const magnitude = Math.abs(im);
    const imaginary = nearZero(magnitude - 1) ? 'i' : `${magnitude.toFixed(1)}i`;
    return real ? `(${real}${im >= 0 ? '+' : '-'}${imaginary})` : `${im < 0 ? '-' : ''}${imaginary}`;
}

function factorText(factor) {
    const symbol = value => SYMBOLS.get(value) || value;
    let text = factor.func === 'c' ? 'c'
        : factor.func === 'identity'
            ? (factor.chainedFunc && factor.chainedFunc !== 'none' ? `${symbol(factor.chainedFunc)}(z)` : 'z')
        : factor.chainedFunc && factor.chainedFunc !== 'none'
            ? `${symbol(factor.func)}(${symbol(factor.chainedFunc)}(z))`
            : `${symbol(factor.func)}(z)`;
    if (factor.power !== undefined && factor.power !== 1) text = `(${text})^${Number(factor.power).toFixed(1)}`;
    if (factor.reciprocal) text = `1/(${text})`;
    if (factor.log) text = `ln(${text})`;
    if (factor.exp) text = `e^(${text})`;
    return text;
}

function termPreview(term) {
    const coefficient = coefficientText(term);
    if (coefficient === '0') return '0';
    const factors = (term.factors || []).filter(factor => factor.func && factor.func !== 'none').map(factorText);
    if (!factors.length) return coefficient || '1';
    const product = factors.join('·');
    return coefficient === '' ? product : coefficient === '-' ? `-${product}` : `${coefficient}·${product}`;
}

function AlgebraicRange({ label, value, onValue }) {
    return (
        <div class="algebraic-slider-row">
            <label class="algebraic-slider-label">{label}<output class="algebraic-slider-value">{Number(value).toFixed(1)}</output></label>
            <div class="algebraic-slider-container">
                <input type="range" min="-5" max="5" step="0.1" value={value}
                    onInput={event => onValue(Number.parseFloat(event.currentTarget.value))} />
            </div>
        </div>
    );
}

function FunctionSelect({ value, onChange }) {
    return (
        <select value={value} onChange={event => onChange(event.currentTarget.value)}>
            {FUNCTION_OPTIONS.map(([optionValue, label]) => <option key={optionValue} value={optionValue}>{label}</option>)}
        </select>
    );
}

function Modifier({ factor, name, children }) {
    return (
        <label class="algebraic-checkbox-label">
            <input type="checkbox" checked={Boolean(factor[name])} onChange={event => {
                mutate(() => { factor[name] = event.currentTarget.checked; }, `algebraicChainingTerms.factor.${name}`);
            }} />
            <span class="custom-checkbox-visual" />{children}
        </label>
    );
}

function Factor({ term, factor, index }) {
    const setFunction = func => mutate(() => {
        if (index < term.factors.length) term.factors[index].func = func;
        else term.factors.push(createAlgebraicFactor(func));
        if (func === 'c') term.factors[index].chainedFunc = 'none';
        const stop = term.factors.findIndex(item => item.func === 'none');
        if (stop >= 0) term.factors = term.factors.slice(0, stop + 1);
    }, 'algebraicChainingTerms.factor.func');

    return (
        <div class="algebraic-factor-card">
            <div class="algebraic-factor-main-row">
                <span class="algebraic-factor-label">Factor {index + 1}</span>
                <FunctionSelect value={factor.func} onChange={setFunction} />
            </div>
            {factor.func !== 'none' && (
                <div class="algebraic-factor-details">
                    {factor.func !== 'c' && (
                        <div class="algebraic-factor-detail-row">
                            <span class="algebraic-factor-label">Chain f(g(z))</span>
                            <FunctionSelect value={factor.chainedFunc || 'none'} onChange={value => {
                                mutate(() => { factor.chainedFunc = value; }, 'algebraicChainingTerms.factor.chainedFunc');
                            }} />
                        </div>
                    )}
                    <AlgebraicRange label="Power " value={factor.power ?? 1} onValue={value => {
                        mutate(() => { factor.power = value; }, 'algebraicChainingTerms.factor.power');
                    }} />
                    <div class="algebraic-checkbox-row">
                        <Modifier factor={factor} name="reciprocal">1/f</Modifier>
                        <Modifier factor={factor} name="log">ln(f)</Modifier>
                        <Modifier factor={factor} name="exp">e^f</Modifier>
                    </div>
                </div>
            )}
        </div>
    );
}

function Term({ term, index, termCount }) {
    const factors = [...(term.factors || [])];
    if (factors.length < 5 && (!factors.length || factors.at(-1).func !== 'none')) {
        factors.push(createAlgebraicFactor('none'));
    }
    const coefficient = term.coeff || { re: 0, im: 0 };

    return (
        <div class="algebraic-term-card">
            <div class="algebraic-term-header">
                <div class="algebraic-term-title-wrapper">
                    <span class="algebraic-term-title">Term {index + 1}</span>
                    <div class="algebraic-term-formula">{termPreview(term)}</div>
                </div>
                {termCount > 1 && <button type="button" class="algebraic-term-remove-btn" aria-label={`Remove term ${index + 1}`} onClick={() => {
                    mutate(terms => terms.splice(index, 1), 'algebraicChainingTerms');
                }}><Icon name="x" size={14} /><span>Remove</span></button>}
            </div>
            <div class="algebraic-coeff-grid">
                <AlgebraicRange label="Re coeff " value={coefficient.re} onValue={value => {
                    mutate(() => {
                        term.coeff ||= { re: 0, im: 0 };
                        term.coeff.re = value;
                    }, 'algebraicChainingTerms.coeff.re');
                }} />
                <AlgebraicRange label="Im coeff " value={coefficient.im} onValue={value => {
                    mutate(() => {
                        term.coeff ||= { re: 0, im: 0 };
                        term.coeff.im = value;
                    }, 'algebraicChainingTerms.coeff.im');
                }} />
            </div>
            <div class="algebraic-factors-container">
                <div class="algebraic-factors-title">Factors</div>
                {factors.map((factor, factorIndex) => (
                    <Factor key={factorIndex} term={term} factor={factor} index={factorIndex} />
                ))}
            </div>
        </div>
    );
}

export function AlgebraicTermEditor() {
    const terms = useAppState('algebraicChainingTerms');
    return terms.map((term, index) => <Term key={index} term={term} index={index} termCount={terms.length} />);
}
