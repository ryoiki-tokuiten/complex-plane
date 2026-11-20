import test from 'node:test';
import assert from 'node:assert/strict';
import { state } from '../js/store/state.js';
import { resolveActiveMap } from '../js/math/active-map.js';
import {
    computeNativeTaylorCoefficients,
    evaluateNativeAlgebraic,
    evaluateNativePoints,
    evaluateNativeSheets,
    findNativePolynomialRoots,
    nativeMapOptions
} from '../js/native/complex-engine.js';
import {
    baseExpressionHasBranches,
    getVisibleBranchIndices
} from '../js/analysis/riemann-surface.js';
const createAlgebraicFactor = (func = 'cos') => ({
    func, chainedFunc: 'none', power: 1, reciprocal: false, log: false, exp: false
});

const BASELINE = structuredClone(state);
const resetState = () => Object.assign(state, structuredClone(BASELINE));

const cAdd = (a, b) => ({ re: a.re + b.re, im: a.im + b.im });
const cMul = (a, b) => ({ re: a.re * b.re - a.im * b.im, im: a.re * b.im + a.im * b.re });
const cAbs = z => Math.hypot(z.re, z.im);

function assertComplexClose(actual, expected, tol = 1e-6, label = '') {
    assert.ok(Number.isFinite(actual?.re) && Number.isFinite(actual?.im), `${label}: expected finite complex`);
    assert.ok(
        cAbs({ re: actual.re - expected.re, im: actual.im - expected.im }) <= tol,
        `${label}: got (${actual.re}, ${actual.im}), expected (${expected.re}, ${expected.im}) within ${tol}`
    );
}

function evalSingle(overrides, point) {
    const res = evaluateNativePoints(nativeMapOptions(state, overrides), [point]);
    assert.equal(res.valid[0], 1);
    return res.values[0];
}

test('analytic identities hold across core complex functions', () => {
    resetState();
    const samples = [
        { re: 0.7, im: 0.4 },
        { re: -1.1, im: 0.8 },
        { re: 1.5, im: -0.6 }
    ];

    for (const z of samples) {
        // sin^2(z) + cos^2(z) = 1
        const s = evalSingle({ functionKey: 'sin' }, z);
        const c = evalSingle({ functionKey: 'cos' }, z);
        assertComplexClose(cAdd(cMul(s, s), cMul(c, c)), { re: 1, im: 0 }, 1e-10, 'sin^2+cos^2');

        // exp(ln(z)) = z
        const lnz = evalSingle({ functionKey: 'ln' }, z);
        const explnz = evalSingle({ functionKey: 'exp' }, lnz);
        assertComplexClose(explnz, z, 1e-10, 'exp(ln(z))');

        // Gamma(z + 1) = z * Gamma(z)
        const gz = evalSingle({ functionKey: 'gamma' }, z);
        const gz1 = evalSingle({ functionKey: 'gamma' }, { re: z.re + 1, im: z.im });
        assertComplexClose(gz1, cMul(z, gz), 1e-8, 'Gamma(z+1)=zGamma(z)');

        // Mobius inversion: (az+b)/(cz+d) inverted by (dw-b)/(-cw+a) recovers z
        const a = { re: 2, im: 0.5 }, b = { re: -1, im: 1 }, mc = { re: 0.5, im: -0.25 }, d = { re: 1.5, im: 0.25 };
        const w = evalSingle({ functionKey: 'mobius', mobiusA: a, mobiusB: b, mobiusC: mc, mobiusD: d }, z);
        const zBack = evalSingle({
            functionKey: 'mobius',
            mobiusA: d,
            mobiusB: { re: -b.re, im: -b.im },
            mobiusC: { re: -mc.re, im: -mc.im },
            mobiusD: a
        }, w);
        assertComplexClose(zBack, z, 1e-10, 'Mobius inverse');
    }

    // Bessel ODE: z^2 J_v'' + z J_v' + (z^2 - v^2) J_v = 0
    const z0 = { re: 2.2, im: 0.5 };
    const v = { re: 1.5, im: 0 };
    const j0 = evalSingle({ functionKey: 'bessel', besselOrder: v, derivativeOrder: 0 }, z0);
    const j1 = evalSingle({ functionKey: 'bessel', besselOrder: v, derivativeOrder: 1 }, z0);
    const j2 = evalSingle({ functionKey: 'bessel', besselOrder: v, derivativeOrder: 2 }, z0);
    const z2 = cMul(z0, z0);
    const v2 = cMul(v, v);
    const lhs = cAdd(cAdd(cMul(z2, j2), cMul(z0, j1)), cMul({ re: z2.re - v2.re, im: z2.im - v2.im }, j0));
    assertComplexClose(lhs, { re: 0, im: 0 }, 1e-5, 'Bessel ODE');
});

test('polynomial root finder satisfies Vieta sum and product identities', () => {
    resetState();
    // p(z) = z^3 - 3z^2 + 4z - 2 = (z - 1)(z - (1+i))(z - (1-i))
    const coeffs = [
        { re: 1, im: 0 },
        { re: -3, im: 0 },
        { re: 4, im: 0 },
        { re: -2, im: 0 }
    ];
    const roots = findNativePolynomialRoots(coeffs, { maxIterations: 80, tolerance: 1e-10 });
    assert.equal(roots.length, 3);

    const sum = roots.reduce(cAdd, { re: 0, im: 0 });
    const prod = roots.reduce(cMul, { re: 1, im: 0 });
    assertComplexClose(sum, { re: 3, im: 0 }, 1e-7, 'Vieta root sum');
    assertComplexClose(prod, { re: 2, im: 0 }, 1e-7, 'Vieta root product');
});

test('active map derivatives match central finite differences and Taylor coefficients match f^(k)(z0)/k!', () => {
    resetState();
    const z0 = { re: 0.6, im: -0.4 };
    const h = 1e-5;

    for (const fn of ['sin', 'exp', 'sinh', 'tanh']) {
        Object.assign(state, {
            currentFunction: fn,
            mapPresentation: 'function',
            chainingEnabled: false
        });
        const active = resolveActiveMap();
        const fp = active.derivative(z0.re, z0.im);
        const fPlus = active.evaluate(z0.re + h, z0.im);
        const fMinus = active.evaluate(z0.re - h, z0.im);
        const fd = { re: (fPlus.re - fMinus.re) / (2 * h), im: (fPlus.im - fMinus.im) / (2 * h) };
        assertComplexClose(fp, fd, 1e-6, `${fn} first derivative`);

        // Cauchy-Riemann check: df/dx = -i * df/dy
        const fPlusY = active.evaluate(z0.re, z0.im + h);
        const fMinusY = active.evaluate(z0.re, z0.im - h);
        const dfdy = { re: (fPlusY.re - fMinusY.re) / (2 * h), im: (fPlusY.im - fMinusY.im) / (2 * h) };
        assertComplexClose(fp, { re: dfdy.im, im: -dfdy.re }, 1e-6, `${fn} Cauchy-Riemann`);

        const coeffs = computeNativeTaylorCoefficients(active.evaluate.nativeMapOptions, z0, 0.2, 3);
        assert.equal(coeffs.length, 4);
        assertComplexClose(coeffs[0], active.evaluate(z0.re, z0.im), 1e-3, `${fn} Taylor c0`);
        assertComplexClose(coeffs[1], fp, 1e-3, `${fn} Taylor c1`);
    }
});

test('chaining modes follow recursive orbit and zero-seed dynamical laws', () => {
    resetState();
    // Mandelbrot orbit z_{n+1} = z_n^2 + c seeded at z_0 = 0
    const c = { re: -0.5, im: 0.25 };
    Object.assign(state, {
        currentFunction: 'algebraic_chaining',
        algebraicChainingEnabled: true,
        algebraicChainingTerms: [
            { coeff: { re: 1, im: 0 }, factors: [{ ...createAlgebraicFactor('identity'), power: 2 }] },
            { coeff: { re: 1, im: 0 }, factors: [{ ...createAlgebraicFactor('c'), power: 1 }] }
        ],
        chainingEnabled: true,
        chainingMode: 'recursion',
        chainSeed: { re: 0, im: 0 },
        chainCount: 3
    });
    const activeRec = resolveActiveMap();
    const expectedRec = (() => {
        let z = c;
        for (let i = 0; i < 3; i++) z = cAdd(cMul(z, z), c);
        return z;
    })();
    assertComplexClose(activeRec.evaluate(c.re, c.im), expectedRec, 1e-10, 'recursive 3-step orbit');

    state.chainingMode = 'zero_seed';
    const activeSeed = resolveActiveMap();
    const expectedSeed = (() => {
        let z = { re: 0, im: 0 };
        for (let i = 0; i < 3; i++) z = cAdd(cMul(z, z), c);
        return z;
    })();
    assertComplexClose(activeSeed.evaluate(c.re, c.im), expectedSeed, 1e-10, 'zero-seed 3-step orbit');

    assert.throws(() => evaluateNativeAlgebraic(
        nativeMapOptions(state, {
            functionKey: 'algebraic_chaining',
            algebraicChainingTerms: [{ coeff: { re: 1, im: 0 }, factors: [{ ...createAlgebraicFactor('nonexistent_fn') }] }]
        }),
        [{ re: 1, im: 0 }]
    ));
});

test('Riemann branch sheets satisfy 2*pi*i jumps for ln and odd-centered sheet indexing', () => {
    resetState();
    const z = { re: 1.2, im: 0.8 };
    const sheets = evaluateNativeSheets(nativeMapOptions(state, { functionKey: 'ln' }), [z, z, z], [-1, 0, 1]);
    assert.equal(sheets.values.length, 3);
    assert.ok(sheets.valid.every(v => v === 1));
    assertComplexClose(
        { re: sheets.values[2].re - sheets.values[1].re, im: sheets.values[2].im - sheets.values[1].im },
        { re: 0, im: 2 * Math.PI },
        1e-10,
        'ln sheet jump +1'
    );
    assertComplexClose(
        { re: sheets.values[0].re - sheets.values[1].re, im: sheets.values[0].im - sheets.values[1].im },
        { re: 0, im: -2 * Math.PI },
        1e-10,
        'ln sheet jump -1'
    );

    assert.equal(baseExpressionHasBranches({ ...state, currentFunction: 'ln' }), true);
    assert.equal(baseExpressionHasBranches({ ...state, currentFunction: 'sin' }), false);
    assert.equal(baseExpressionHasBranches({ ...state, currentFunction: 'power', fractionalPowerN: 0.5 }), true);
    assert.equal(baseExpressionHasBranches({ ...state, currentFunction: 'power', fractionalPowerN: 3 }), false);
    assert.deepEqual(getVisibleBranchIndices(5, 1, true), [-1, 0, 1, 2, 3]);
    assert.deepEqual(getVisibleBranchIndices(5, 1, false), [0]);
});
