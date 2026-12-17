import { clampContourInterval, sliderFromContourInterval } from './contour-scale.js';

const nativeValueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
let initialized = false;

function findPairedSlider(output) {
    if (!(output instanceof HTMLElement) || output.tagName !== 'OUTPUT') return null;
    const label = output.closest('label[for]');
    if (label) {
        const target = document.getElementById(label.getAttribute('for'));
        if (target instanceof HTMLInputElement && target.type === 'range') return target;
    }
    const row = output.closest('.control-group, .vector-flow-row, .algebraic-slider-row, .control-row, .dynamic-field');
    if (row) {
        const slider = row.querySelector('input[type="range"]');
        if (slider instanceof HTMLInputElement) return slider;
    }
    return null;
}

function sliderSpec(slider) {
    const min = Number.isFinite(parseFloat(slider.min)) ? parseFloat(slider.min) : -Infinity;
    const max = Number.isFinite(parseFloat(slider.max)) ? parseFloat(slider.max) : Infinity;
    const rawStep = parseFloat(slider.step);
    const step = Number.isFinite(rawStep) && rawStep > 0 ? rawStep : 0;
    const decimals = step ? Math.min(10, (String(step).split('.')[1] || '').length) : 4;
    return { min, max, step, decimals };
}

function commitSliderValue(slider, rawValue) {
    if (!Number.isFinite(rawValue)) return;
    const { min, max, step, decimals } = sliderSpec(slider);
    let val = Math.min(max, Math.max(min, rawValue));
    if (step > 0) {
        const base = Number.isFinite(min) ? min : 0;
        val = Number((base + Math.round((val - base) / step) * step).toFixed(decimals));
        val = Math.min(max, Math.max(min, val));
    }
    nativeValueSetter.call(slider, String(val));
    slider.dispatchEvent(new Event('input', { bubbles: true }));
    slider.dispatchEvent(new Event('change', { bubbles: true }));
}

function openInlineEditor(output, slider) {
    if (output.dataset.scrubEditing === '1') return;
    const isContourLog = slider.dataset.scale === 'contour-log';
    const isPercent = !isContourLog && output.textContent.trim().endsWith('%') && sliderSpec(slider).max <= 10;
    const current = parseFloat(slider.value);
    const initial = isContourLog
        ? output.textContent.trim()
        : Number.isFinite(current)
            ? (isPercent ? String(Math.round(current * 100)) : String(Number(current.toFixed(sliderSpec(slider).decimals))))
            : '';

    const rect = output.getBoundingClientRect();
    const input = document.createElement('input');
    input.type = 'text';
    input.inputMode = 'decimal';
    input.className = 'scrub-inline-input';
    input.value = initial;
    input.style.width = `${Math.max(48, Math.ceil(rect.width) + 12)}px`;
    input.setAttribute('aria-label', slider.id || 'Numeric value');

    output.dataset.scrubEditing = '1';
    output.style.display = 'none';
    output.parentNode.insertBefore(input, output.nextSibling);

    let closed = false;
    const close = (save) => {
        if (closed) return;
        closed = true;
        if (save) {
            const rawText = input.value.trim().replace(/%$/, '');
            const parsed = Number(rawText);
            if (isContourLog) {
                if (Number.isFinite(parsed) && parsed > 0) {
                    const exact = clampContourInterval(parsed);
                    slider.dataset.exactValue = String(exact);
                    commitSliderValue(slider, sliderFromContourInterval(exact));
                }
            } else if (Number.isFinite(parsed)) {
                commitSliderValue(slider, isPercent ? parsed / 100 : parsed);
            }
        }
        input.remove();
        output.style.display = '';
        delete output.dataset.scrubEditing;
    };

    input.addEventListener('keydown', e => {
        e.stopPropagation();
        if (e.key === 'Enter') { e.preventDefault(); close(true); }
        else if (e.key === 'Escape') { e.preventDefault(); close(false); }
    });
    input.addEventListener('pointerdown', e => e.stopPropagation());
    input.addEventListener('click', e => e.stopPropagation());
    input.addEventListener('blur', () => close(true));

    input.focus();
    input.select();
}

export function initScrubbableOutputs() {
    if (initialized || typeof document === 'undefined') return;
    initialized = true;

    document.addEventListener('click', e => {
        const output = e.target instanceof Element ? e.target.closest('output') : null;
        if (output && findPairedSlider(output)) {
            e.preventDefault();
            e.stopPropagation();
        }
    }, true);

    document.addEventListener('pointerdown', e => {
        if (e.button !== 0) return;
        const output = e.target instanceof Element ? e.target.closest('output') : null;
        if (!output) return;
        const slider = findPairedSlider(output);
        if (!slider || slider.disabled) return;

        e.preventDefault();
        e.stopPropagation();

        const startX = e.clientX;
        const startVal = parseFloat(slider.value) || 0;
        const { min, max, step } = sliderSpec(slider);
        const span = Number.isFinite(min) && Number.isFinite(max) && max > min ? (max - min) : 100;
        const baseStep = step || (span / 200);
        const deltaPerPx = Math.max(baseStep / 6, span / 240);
        let moved = false;

        const onMove = ev => {
            const dx = ev.clientX - startX;
            if (!moved && Math.abs(dx) < 3) return;
            if (!moved) {
                moved = true;
                document.body.classList.add('is-scrubbing-number');
                output.classList.add('is-scrubbing');
            }
            const mult = ev.shiftKey ? 0.1 : ev.altKey ? 5 : 1;
            commitSliderValue(slider, startVal + dx * deltaPerPx * mult);
        };

        const cleanup = () => {
            window.removeEventListener('pointermove', onMove, true);
            window.removeEventListener('pointerup', onUp, true);
            window.removeEventListener('pointercancel', onCancel, true);
            document.body.classList.remove('is-scrubbing-number');
            output.classList.remove('is-scrubbing');
        };

        const onUp = () => {
            cleanup();
            if (!moved) openInlineEditor(output, slider);
        };
        const onCancel = () => cleanup();

        window.addEventListener('pointermove', onMove, true);
        window.addEventListener('pointerup', onUp, true);
        window.addEventListener('pointercancel', onCancel, true);
    }, true);
}
