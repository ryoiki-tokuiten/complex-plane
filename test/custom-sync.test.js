import test from 'node:test';
import assert from 'node:assert/strict';
import {
    defaultExprForFunction, defaultTermsForFunction,
    expressionToTerms, isCleanFunctionState, termsToExpression
} from '../js/math/expression/custom-sync.js';
import { formatAxisTick } from '../js/rendering/canvas-primitives.js';

test('bidirectional custom expression <-> builder sync round-trips structured and arbitrary expressions', () => {
    // 1. Clean function defaults
    assert.equal(defaultExprForFunction('sin'), 'sin(z)');
    assert.equal(termsToExpression(defaultTermsForFunction('sin'), 'z'), 'sin(z)');
    assert.equal(isCleanFunctionState('sin', defaultTermsForFunction('sin'), 'z'), true);
    assert.equal(isCleanFunctionState('cos', defaultTermsForFunction('sin'), 'z'), false);

    // 2. Linear combination + coefficients + powers + chaining + modifiers
    const linear = expressionToTerms('2*sin(z) - cos(z)');
    assert.equal(linear.exact, true);
    assert.equal(linear.zExpr, 'z');
    assert.equal(linear.terms.length, 2);
    assert.equal(linear.terms[0].coeff.re, 2);
    assert.equal(linear.terms[0].factors[0].func, 'sin');
    assert.equal(linear.terms[1].coeff.re, -1);
    assert.equal(linear.terms[1].factors[0].func, 'cos');
    assert.equal(termsToExpression(linear.terms, linear.zExpr), '2*sin(z) - cos(z)');

    // 3. Mandelbrot-style polynomial + c
    const mandel = expressionToTerms('z^2 + c');
    assert.equal(mandel.exact, true);
    assert.equal(mandel.terms.length, 2);
    assert.equal(mandel.terms[0].factors[0].func, 'identity');
    assert.equal(mandel.terms[0].factors[0].power, 2);
    assert.equal(mandel.terms[1].factors[0].func, 'c');
    assert.equal(termsToExpression(mandel.terms, mandel.zExpr), 'z^2 + c');

    // 4. Nested chain & shared z substitution
    const chained = expressionToTerms('sin(cos(z))^2 + 1/exp(z)');
    assert.equal(chained.exact, true);
    assert.equal(chained.terms[0].factors[0].func, 'sin');
    assert.equal(chained.terms[0].factors[0].chainedFunc, 'cos');
    assert.equal(chained.terms[0].factors[0].power, 2);
    assert.equal(chained.terms[1].factors[0].func, 'exp');
    assert.equal(chained.terms[1].factors[0].reciprocal, true);

    const sharedZ = expressionToTerms('sin(z^2 + 1) + cos(z^2 + 1)');
    assert.equal(sharedZ.exact, true);
    assert.equal(sharedZ.zExpr, 'z^2 + 1');
    assert.equal(sharedZ.terms.length, 2);

    // 5. Arbitrary mixed expression lossless fallback via identity + zExpr
    const mixed = expressionToTerms('sin(z^2) + 1/z');
    assert.equal(mixed.exact, false);
    assert.equal(mixed.zExpr, 'sin(z^2) + 1/z');
    assert.equal(mixed.terms.length, 1);
    assert.equal(mixed.terms[0].factors[0].func, 'identity');
    assert.equal(termsToExpression(mixed.terms, mixed.zExpr), 'sin(z^2) + 1/z');
});

test('formatAxisTick formats normal, extreme large, and extreme small ticks cleanly without bloat', () => {
    assert.equal(formatAxisTick(0, 0.5), '0');
    assert.equal(formatAxisTick(1e-6, 1), '0');
    assert.equal(formatAxisTick(2.5, 0.5), '2.5');
    assert.equal(formatAxisTick(-3, 0.5), '-3');
    assert.equal(formatAxisTick(1000, 200), '1000');
    assert.equal(formatAxisTick(2e7, 2e6), '2e+7');
    assert.equal(formatAxisTick(-1.5e8, 5e7), '-1.5e+8');
    assert.equal(formatAxisTick(1.002e7, 2e4), '1.002e+7');
    assert.equal(formatAxisTick(2e-6, 2e-7), '2e-6');
    assert.equal(formatAxisTick(-4e-12, 2e-12), '-4e-12');
});
