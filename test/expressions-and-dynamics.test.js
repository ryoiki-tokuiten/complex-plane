import test from 'node:test';
import assert from 'node:assert/strict';
import { state, mutateState } from '../js/store/state.js';
import {
    validateExpression,
    parseExpression,
    ExpressionSyntaxError,
    decomposeProductExpression,
    composeProductExpression
} from '../js/math/expression/index.js';
import {
    compileNativeExpressionProgram,
    evaluateNativeExpressionProgram,
    nativeMapOptions
} from '../js/native/complex-engine.js';
import { generateDiscreteSource } from '../js/analysis/discrete-sources.js';
import {
    generateSequenceBindingSeries,
    synchronizeSequenceBindings
} from '../js/analysis/sequence-bindings.js';
import {
    getDynamicPlotResult,
    invalidateDynamicPlotting
} from '../js/analysis/dynamic-plotting.js';

const BASELINE = structuredClone(state);
const resetState = () => {
    Object.assign(state, structuredClone(BASELINE));
    invalidateDynamicPlotting();
};

function evalNativeExpr(source, env = {}) {
    const { ast, dependencies } = validateExpression(source);
    const vars = [...dependencies.variables].filter(v => !['i', 'pi', 'e', 'true', 'false'].includes(v));
    const program = compileNativeExpressionProgram(ast, vars);
    return evaluateNativeExpressionProgram(program, [env], nativeMapOptions(state, { chainingEnabled: false, chainCount: 1 }))[0];
}

function assertComplexClose(actual, expected, tol = 1e-6, label = '') {
    assert.ok(Number.isFinite(actual?.re) && Number.isFinite(actual?.im), `${label}: expected finite complex`);
    assert.ok(
        Math.hypot(actual.re - expected.re, actual.im - expected.im) <= tol,
        `${label}: got (${actual.re}, ${actual.im}), expected (${expected.re}, ${expected.im})`
    );
}

test('expression parser and native evaluator obey algebraic precedence, right-associative powers, and complex arithmetic', () => {
    assertComplexClose(evalNativeExpr('2^3^2'), { re: 512, im: 0 }, 1e-10, 'right-assoc pow');
    assertComplexClose(evalNativeExpr('exp(i*pi) + 1'), { re: 0, im: 0 }, 1e-10, 'Euler identity');
    assertComplexClose(evalNativeExpr('2z + 3i', { z: { re: 1, im: -1 } }), { re: 2, im: 1 }, 1e-10, 'implicit mult');

    for (const bad of ['', '1 + * 2', 'sin(', '2 + (3 * 4']) {
        assert.throws(() => parseExpression(bad), ExpressionSyntaxError, `reject "${bad}"`);
    }
    assert.throws(() => validateExpression('unknownFunc(z)'), 'reject unknown function');
});

test('product-term decomposition and recomposition preserve functional value', () => {
    const samples = [
        { z: { re: 1.3, im: 0.4 }, n: { re: 2, im: 0 } },
        { z: { re: -0.7, im: 1.1 }, n: { re: 3, im: 0 } }
    ];
    for (const expr of ['(z^2 + 1) * sin(z) / (n + 1)', '1 / (1 - z / n^2)', '(z - 1) * (z + 2)']) {
        const factors = decomposeProductExpression(expr);
        assert.ok(factors.length >= 2);
        const recomposed = composeProductExpression(factors);
        for (const env of samples) {
            assertComplexClose(evalNativeExpr(recomposed, env), evalNativeExpr(expr, env), 1e-9, `roundtrip ${expr}`);
        }
    }
});

test('discrete sources satisfy mathematical definitions across arithmetic, geometric, prime, Gaussian prime, and filtered formula families', () => {
    const arith = generateDiscreteSource({ kind: 'arithmetic', count: 5, start: 2, step: 3 });
    assert.deepEqual(arith.records.map(r => r.domainValue.re), [2, 5, 8, 11, 14]);

    const geom = generateDiscreteSource({ kind: 'geometric', count: 4, start: 3, ratio: 2 });
    assert.deepEqual(geom.records.map(r => r.domainValue.re), [3, 6, 12, 24]);

    const primes = generateDiscreteSource({ kind: 'primes', count: 6, min: 2, max: '' });
    assert.deepEqual(primes.records.map(r => r.domainValue.re), [2, 3, 5, 7, 11, 13]);

    const gPrimes = generateDiscreteSource({
        kind: 'gaussian_primes',
        count: 16,
        bound: 20,
        boundType: 'norm',
        associatePolicy: 'first_quadrant',
        includeConjugates: true
    });
    assert.ok(gPrimes.records.length > 0);
    const isIntPrime = n => {
        if (n < 2) return false;
        for (let k = 2; k * k <= n; k++) if (n % k === 0) return false;
        return true;
    };
    for (const { domainValue: g } of gPrimes.records) {
        const a = Math.round(g.re), b = Math.round(g.im);
        if (a === 0 || b === 0) {
            const p = Math.abs(a + b);
            assert.ok(isIntPrime(p) && p % 4 === 3, `axis Gaussian prime (${a},${b})`);
        } else {
            assert.ok(isIntPrime(a * a + b * b), `norm Gaussian prime (${a},${b})`);
        }
    }

    const filtered = generateDiscreteSource({
        kind: 'expression',
        count: 4,
        generatorExpression: 'j',
        filterExpression: 'j > 2'
    });
    assert.deepEqual(filtered.records.map(r => r.domainValue.re), [3, 4, 5, 6]);
});

test('sequence bindings synchronize free symbols and generate independent series', () => {
    const bindings = synchronizeSequenceBindings('a * n + b', [], ['n']);
    assert.deepEqual(bindings.map(b => b.symbol).sort(), ['a', 'b']);

    const customBindings = [
        { symbol: 'a', kind: 'arithmetic', start: 1, step: 2 },
        { symbol: 'b', kind: 'geometric', start: 1, ratio: 3 }
    ];
    const { series } = generateSequenceBindingSeries(customBindings, 4);
    assert.deepEqual(series.a.map(v => v.re), [1, 3, 5, 7]);
    assert.deepEqual(series.b.map(v => v.re), [1, 3, 9, 27]);
});

test('dynamic plotting aggregates converge to analytical limits and honor invalid policies', () => {
    resetState();
    // Exponential Maclaurin series: sum_{n=0}^{24} s^n / n! -> exp(s)
    mutateState('dynamicPlotting', dp => {
        dp.enabled = true;
        dp.mode = 'aggregate';
        dp.source = { ...dp.source, kind: 'integers', count: 25, start: 0, step: 1, includeZero: true, includeNegative: false };
        dp.pointExpression = 'd';
        dp.term = { kind: 'expression', expression: 's^z / gamma(z + 1)', bindings: [] };
        dp.reduction = { kind: 'sum', invalidPolicy: 'stop' };
        dp.aggregateParameter = { re: 1, im: 0.5 };
        dp.playback.visibleCount = 25;
    });
    invalidateDynamicPlotting();
    const expRes = getDynamicPlotResult();
    assert.equal(expRes.validCount, 25);
    const expectedExp = { re: Math.E * Math.cos(0.5), im: Math.E * Math.sin(0.5) };
    assertComplexClose(expRes.reduction.finalValue, expectedExp, 1e-6, 'Maclaurin exp(1+0.5i)');

    // Skip-invalid policy skips division by zero at d = 0 and still sums remaining terms (1/1 + 1/2 + 1/3)
    mutateState('dynamicPlotting', dp => {
        dp.source = { ...dp.source, kind: 'integers', count: 4, start: 0, step: 1, includeZero: true, includeNegative: false };
        dp.term = { kind: 'expression', expression: '1 / z', bindings: [] };
        dp.reduction = { kind: 'sum', invalidPolicy: 'skip' };
        dp.playback.visibleCount = 4;
    });
    invalidateDynamicPlotting();
    const skipRes = getDynamicPlotResult();
    assert.equal(skipRes.validCount, 3);
    assertComplexClose(skipRes.reduction.finalValue, { re: 1 + 0.5 + 1 / 3, im: 0 }, 1e-6, 'skip-invalid sum');
});
