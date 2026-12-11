import test from 'node:test';
import assert from 'node:assert/strict';
import { state } from '../js/store/state.js';
import {
    BC_LIMITS,
    BC_OP,
    bytecodeSignature,
    compileAstToBytecode,
    compileStateToBytecode,
    evalBytecodeCPU
} from '../js/math/expression/gpu-bytecode.js';
import { parseExpression } from '../js/math/expression/parser.js';
import {
    buildUniversalComputeShader,
    compileMathExpression,
    compileStateToUnifiedExpression,
    evalAstCPU
} from '../js/rendering/domain-coloring.js';
import { getRiemannProgramSignature } from '../js/rendering/webgl-riemann-surface.js';
import { WebGLProgramPipeline } from '../js/rendering/webgl-shared.js';

const BASELINE = structuredClone(state);
const makeState = (patch = {}) => Object.assign(structuredClone(BASELINE), patch);

function assertComplexClose(actual, expected, tol = 1e-6, label = '') {
    assert.ok(
        Number.isFinite(actual.re) && Number.isFinite(actual.im),
        `${label}: expected finite complex, got (${actual.re}, ${actual.im})`
    );
    const err = Math.hypot(actual.re - expected.re, actual.im - expected.im);
    assert.ok(
        err <= tol,
        `${label}: got (${actual.re}, ${actual.im}), expected (${expected.re}, ${expected.im}), err=${err} > ${tol}`
    );
}

test('GPU stack bytecode VM matches evalAstCPU across elementary, special, and 2-variable expressions', () => {
    const z = { re: 0.75, im: -0.45 };
    const c = { re: -0.35, im: 0.62 };
    const exprs = [
        'z^2 + 1',
        'z^2 + c',
        'sin(z) + cos(z)',
        'tan(z) - sec(z)',
        'sinh(z) * cosh(z) + tanh(z)',
        'exp(z) / (z^3 - 1)',
        'ln(z^2 + 1) + asin(0.5 * z) + atan(z)',
        'sqrt(z + 2) + conj(z) + re(z) - im(z)',
        'gamma(z + 1.5) + loggamma(z + 2)',
        'bessel(z) + bessel(2, z)',
        'zeta(z + 2) + zeta_ac(z + 2)'
    ];

    for (const raw of exprs) {
        const ast = parseExpression(raw);
        const bc = compileAstToBytecode(ast);
        const expected = evalAstCPU(ast, z, c);
        const actual = evalBytecodeCPU(bc, z, c);
        assertComplexClose(actual, expected, 1e-5, raw);
        assert.equal(typeof bc.isHeavy, 'boolean', `${raw} exposes boolean isHeavy`);
    }
});

test('compileStateToBytecode evaluates built-ins, polynomial, mobius, power, taylor, and algebraic chaining accurately', () => {
    const z = { re: 0.8, im: 0.35 };

    // Polynomial: (1 + 0i) + (0 + 1i)z + (2 + 0i)z^2
    const polyState = makeState({
        currentFunction: 'polynomial',
        polynomialN: 2,
        polynomialCoeffs: [
            { re: 1, im: 0 },
            { re: 0, im: 1 },
            { re: 2, im: 0 }
        ]
    });
    const polyBc = compileStateToBytecode(polyState);
    assert.equal(polyBc.isHeavy, false);
    // 1 + i*(0.8+0.35i) + 2*(0.8+0.35i)^2 = 1 + (-0.35+0.8i) + 2*(0.5175+0.56i) = 1.685 + 1.92i
    assertComplexClose(evalBytecodeCPU(polyBc, z, z, polyState), { re: 1.685, im: 1.92 }, 1e-10, 'polynomial');

    // Mobius: (2z + 1) / (z + 3)
    const mobiusState = makeState({
        currentFunction: 'mobius',
        mobiusA: { re: 2, im: 0 },
        mobiusB: { re: 1, im: 0 },
        mobiusC: { re: 1, im: 0 },
        mobiusD: { re: 3, im: 0 }
    });
    const mobBc = compileStateToBytecode(mobiusState);
    const numRe = 2 * z.re + 1;
    const numIm = 2 * z.im;
    const denRe = z.re + 3;
    const denIm = z.im;
    const den2 = denRe * denRe + denIm * denIm;
    assertComplexClose(
        evalBytecodeCPU(mobBc, z, z, mobiusState),
        { re: (numRe * denRe + numIm * denIm) / den2, im: (numIm * denRe - numRe * denIm) / den2 },
        1e-10,
        'mobius'
    );

    // Fractional power z^2.5
    const powState = makeState({
        currentFunction: 'power',
        fractionalPowerN: 2.5
    });
    const powBc = compileStateToBytecode(powState);
    assert.equal(powBc.isHeavy, false);
    const r = Math.hypot(z.re, z.im);
    const theta = Math.atan2(z.im, z.re);
    assertComplexClose(
        evalBytecodeCPU(powBc, z, z, powState),
        { re: Math.pow(r, 2.5) * Math.cos(2.5 * theta), im: Math.pow(r, 2.5) * Math.sin(2.5 * theta) },
        1e-9,
        'power 2.5'
    );

    // Algebraic chaining: log(cos(z^2 + 1)^2) + 0.5 * sin(z^2 + 1)
    const algState = makeState({
        currentFunction: 'algebraic_chaining',
        algebraicChainingZExpr: 'z^2 + 1',
        algebraicChainingTerms: [
            {
                coeff: { re: 1, im: 0 },
                factors: [
                    {
                        func: 'cos',
                        chainedFunc: 'none',
                        power: 2,
                        reciprocal: false,
                        log: true,
                        exp: false
                    }
                ]
            },
            {
                coeff: { re: 0.5, im: 0 },
                factors: [
                    {
                        func: 'sin',
                        chainedFunc: 'none',
                        power: 1,
                        reciprocal: false,
                        log: false,
                        exp: false
                    }
                ]
            }
        ]
    });
    const algBc = compileStateToBytecode(algState);
    assert.equal(algBc.isHeavy, false);
    const expectedAlg = evalAstCPU(parseExpression('ln(cos(z^2 + 1)^2) + 0.5 * sin(z^2 + 1)'), z, z);
    assertComplexClose(evalBytecodeCPU(algBc, z, z, algState), expectedAlg, 1e-6, 'algebraic_chaining');

    // Bytecode signature changes when structure/constants change
    const algState2 = structuredClone(algState);
    algState2.algebraicChainingZExpr = 'z^3 - 1';
    assert.notEqual(bytecodeSignature(algBc), bytecodeSignature(compileStateToBytecode(algState2)));
});

test('Domain Coloring achieves strict 1-shader VM_UNIVERSAL closure across all 20 functions, params, Taylor, AC, OC, AC+OC, and custom expressions', () => {
    const allBuiltins = [
        'sin', 'cos', 'tan', 'sec', 'sinh', 'cosh', 'tanh',
        'exp', 'ln', 'asin', 'atan', 'gamma', 'loggamma',
        'bessel', 'zeta', 'zeta_ac', 'mobius', 'power', 'polynomial', 'identity'
    ];
    const configs = [
        // All 20 built-in functions (plain + Output Chaining)
        ...allBuiltins.map(fn => makeState({ currentFunction: fn })),
        ...allBuiltins.map(fn => makeState({ currentFunction: fn, chainEnabled: true, chainCount: 30 })),
        // Polynomial coefficient & degree edits
        makeState({ currentFunction: 'polynomial', polynomialN: 5, polynomialCoeffs: Array.from({ length: 6 }, (_, i) => ({ re: i + 1, im: -i * 0.5 })) }),
        makeState({ currentFunction: 'polynomial', polynomialN: 8, polynomialCoeffs: Array.from({ length: 9 }, (_, i) => ({ re: i * 0.25, im: 1 })) }),
        // Mobius coefficient edits
        makeState({ currentFunction: 'mobius', mobiusA: { re: 2.5, im: -1 }, mobiusB: { re: 0.5, im: 2 }, mobiusC: { re: -1, im: 0.75 }, mobiusD: { re: 3, im: -0.5 } }),
        // Fractional powers & derivative mode
        makeState({ currentFunction: 'power', fractionalPowerN: 2.3 }),
        makeState({ currentFunction: 'power', fractionalPowerN: -1.75, showDerivative: true }),
        makeState({ currentFunction: 'sin', showDerivative: true }),
        makeState({ currentFunction: 'ln', showDerivative: true }),
        makeState({ currentFunction: 'gamma', showDerivative: true }),
        makeState({ currentFunction: 'bessel', besselOrder: { re: 1.5, im: 0.25 }, showDerivative: true }),
        makeState({ currentFunction: 'zeta', showDerivative: true }),
        makeState({ currentFunction: 'zeta_ac', showDerivative: true }),
        // Taylor series toggle, order, and center edits
        makeState({ currentFunction: 'sin', taylorSeriesEnabled: true, taylorSeriesOrder: 6, taylorSeriesCenter: { re: 0.25, im: -0.5 } }),
        makeState({ currentFunction: 'exp', taylorSeriesEnabled: true, taylorSeriesOrder: 12, taylorSeriesCenter: { re: -1, im: 0.5 } }),
        // Custom log/exp bases and branch cut edits
        makeState({ currentFunction: 'exp', expBase: { re: 2, im: 0.5 } }),
        makeState({ currentFunction: 'ln', logBase: { re: 10, im: 0 }, branchCutAngle: 0 }),
        // Algebraic Chaining (AC) and AC + OC across heavy functions
        ...['sin', 'ln', 'gamma', 'bessel', 'zeta', 'zeta_ac', 'mobius', 'power'].flatMap(fn => {
            const ac = {
                currentFunction: 'algebraic_chaining',
                algebraicChainingZExpr: 'z^2 + 1',
                algebraicChainingTerms: [
                    { coeff: { re: 1, im: 0.5 }, factors: [{ func: fn, chainedFunc: 'none', power: 2.5, reciprocal: false, log: true, exp: false }] },
                    { coeff: { re: -0.5, im: 0 }, factors: [{ func: fn, chainedFunc: 'cos', power: 1, reciprocal: true, log: false, exp: true }] }
                ]
            };
            return [
                makeState(ac),
                makeState({ ...ac, chainEnabled: true, chainCount: 50 })
            ];
        }),
        // Custom arbitrary expression strings
        makeState({ currentFunction: 'custom', customExpression: 'sin(z^3 + c) / (1 + exp(-z))' }),
        makeState({ currentFunction: 'custom', customExpression: 'ln(gamma(z^2 + 1)) + zeta_ac(z + 2) + bessel(2, z)' })
    ];

    const seenKeys = new Set();
    let maxMs = 0;
    for (let i = 0; i < configs.length; i++) {
        const cfg = configs[i];
        const t0 = performance.now();
        const compiled = cfg.currentFunction === 'custom'
            ? compileMathExpression(cfg.customExpression, cfg)
            : compileStateToUnifiedExpression(cfg);
        const dt = performance.now() - t0;
        if (dt > maxMs) maxMs = dt;
        assert.ok(compiled && compiled.vmProgramKey, `config #${i} must produce vmProgramKey`);
        assert.equal(
            compiled.vmProgramKey,
            'VM_UNIVERSAL',
            `config #${i} (${cfg.currentFunction}) must map to VM_UNIVERSAL, got: ${compiled.vmProgramKey}`
        );
        seenKeys.add(compiled.vmProgramKey);
    }

    assert.equal(seenKeys.size, 1, `expected exactly 1 universal GPU shader program, got ${seenKeys.size}: ${[...seenKeys].join(', ')}`);
    assert.ok(maxMs < 5.0, `CPU compile latency must stay < 5.0 ms (got ${maxMs.toFixed(3)} ms)`);

    // Verify VM_UNIVERSAL produces a valid GLSL ES 3.00 shader containing the BytecodeBlock UBO
    const src = buildUniversalComputeShader();
    assert.ok(src.includes('#version 300 es'), 'VM_UNIVERSAL missing #version 300 es');
    assert.ok(src.includes('uniform BytecodeBlock'), 'VM_UNIVERSAL missing BytecodeBlock UBO');
    assert.ok(src.includes('eval_bytecode_vm'), 'VM_UNIVERSAL missing eval_bytecode_vm');
});

test('Riemann Surface collapses all function switches, chainCount changes, and algebraic edits into 1 universal GPU shader', () => {
    const configs = [
        makeState({ currentFunction: 'sin', chainCount: 1 }),
        makeState({ currentFunction: 'cos', chainCount: 1 }),
        makeState({ currentFunction: 'tan', chainCount: 1 }),
        makeState({ currentFunction: 'tan', chainCount: 8 }),
        makeState({ currentFunction: 'tan', chainCount: 64 }),
        makeState({ currentFunction: 'gamma', chainCount: 3 }),
        makeState({ currentFunction: 'zeta', chainCount: 2 }),
        makeState({ currentFunction: 'bessel', chainCount: 4 }),
        makeState({ currentFunction: 'polynomial', polynomialN: 7, chainCount: 2 }),
        makeState({ currentFunction: 'power', fractionalPowerN: 2.3, chainCount: 5 }),
        makeState({ currentFunction: 'mobius', chainCount: 12 }),
        makeState({ currentFunction: 'sin', taylorSeriesEnabled: true, taylorSeriesOrder: 10 }),
        makeState({
            currentFunction: 'algebraic_chaining',
            chainCount: 6,
            algebraicChainingZExpr: 'z^2 + 1',
            algebraicChainingTerms: [
                { coeff: { re: 1, im: 0 }, factors: [{ func: 'cos', chainedFunc: 'none', power: 2.5, reciprocal: false, log: true, exp: false }] }
            ]
        })
    ];

    const sigs = new Set(configs.map(cfg => getRiemannProgramSignature(cfg)));
    assert.equal(sigs.size, 1, `expected 1 universal Riemann shader signature, got ${sigs.size}: ${[...sigs].join(', ')}`);
    assert.equal([...sigs][0], 'RIEMANN_UNIVERSAL');
});

test('Bytecode compiler fails loudly on syntax errors, unknown symbols/functions, and capacity overflow', () => {
    assert.throws(() => compileAstToBytecode('sin('), /Unexpected|parse|Expected|token|end/i);
    assert.throws(() => compileAstToBytecode('foo_unknown_fn(z)'), /Unsupported|unknown/i);
    assert.throws(() => compileAstToBytecode('z + unknown_var'), /Unsupported|unknown/i);
    assert.throws(() => compileAstToBytecode('sin(z, 2)'), /arity|argument/i);

    // Overflow MAX_OPS (64) using a balanced binary tree (depth 5 -> 95 ops > 64)
    let balanced = 'sin(z)';
    for (let d = 0; d < 5; d++) balanced = `(${balanced} + ${balanced})`;
    assert.throws(() => compileAstToBytecode(balanced), /exceeds|limit|overflow|64/i);

    // Sethi-Ullman reordering collapses right-nested commutative sums to stack depth 2
    const deepRightSum = 'z + (z + (z + (z + (z + (z + (z + (z + (z + z))))))))';
    const sumBc = compileAstToBytecode(deepRightSum);
    assert.ok(sumBc.maxStackDepth <= 2, `Sethi-Ullman should keep right-nested sum at depth <= 2, got ${sumBc.maxStackDepth}`);

    // Overflow MAX_STACK (9) using a non-commutative right-nested subtraction of 10 operands
    const deepRightSub = 'z - (z - (z - (z - (z - (z - (z - (z - (z - z))))))))';
    assert.throws(() => compileAstToBytecode(deepRightSub), /stack|depth|overflow|exceeds|9/i);
});

test('lowerConfiguredOps accurately lowers mobius, exp, ln, and power without redundant opcodes or zReg conflicts', () => {
    const z = { re: 0.7, im: -0.4 };

    // 1. Mobius lowered to DUP/MUL/ADD/SWAP/DIV
    const mobState = makeState({
        currentFunction: 'mobius',
        mobiusA: { re: 2, im: 1 },
        mobiusB: { re: -0.5, im: 0.25 },
        mobiusC: { re: 1, im: -0.5 },
        mobiusD: { re: 3, im: 0.5 }
    });
    const mobLow = compileStateToBytecode(mobState, { lowerConfiguredOps: true });
    const mobLeg = compileStateToBytecode(mobState, { lowerConfiguredOps: false });
    assert.equal(mobLow.isHeavy, false);
    assert.equal(Array.from(mobLow.ops).includes(BC_OP.MOBIUS), false);
    assertComplexClose(evalBytecodeCPU(mobLow, z, z, mobState), evalBytecodeCPU(mobLeg, z, z, mobState), 1e-12, 'lowered mobius');

    // 2. Custom-base exp lowered to PUSH_CONST(ln(base)), MUL, EXP
    const expState = makeState({ currentFunction: 'exp', expBase: { re: 2, im: 0.5 } });
    const expLow = compileStateToBytecode(expState, { lowerConfiguredOps: true });
    const expLeg = compileStateToBytecode(expState, { lowerConfiguredOps: false });
    assert.equal(expLow.isHeavy, false);
    assert.equal(Array.from(expLow.ops).includes(BC_OP.EXP_BASE), false);
    assertComplexClose(evalBytecodeCPU(expLow, z, z, expState), evalBytecodeCPU(expLeg, z, z, expState), 1e-12, 'lowered exp custom base');

    // 3. Custom-base & custom-branch-cut ln lowered to LN_BRANCH + MUL(1/ln(base))
    const lnState = makeState({ currentFunction: 'ln', logBase: { re: 10, im: 0 }, branchCutAngle: 0 });
    const lnLow = compileStateToBytecode(lnState, { lowerConfiguredOps: true });
    const lnLeg = compileStateToBytecode(lnState, { lowerConfiguredOps: false });
    assert.equal(lnLow.isHeavy, false);
    assert.equal(Array.from(lnLow.ops).includes(BC_OP.LN_CONFIG), false);
    assert.equal(Array.from(lnLow.ops).includes(BC_OP.LN_BRANCH), true);
    assertComplexClose(evalBytecodeCPU(lnLow, z, z, lnState), evalBytecodeCPU(lnLeg, z, z, lnState), 1e-12, 'lowered ln custom base + cut');

    // 4. Integer power (3) and square root (0.5) lower without LN
    const powIntState = makeState({ currentFunction: 'power', fractionalPowerN: 3 });
    const powIntLow = compileStateToBytecode(powIntState, { lowerConfiguredOps: true });
    assert.equal(powIntLow.isHeavy, false);
    assertComplexClose(evalBytecodeCPU(powIntLow, z, z, powIntState), evalAstCPU(parseExpression('z^3'), z, z), 1e-12, 'lowered integer power');

    const powSqrtState = makeState({ currentFunction: 'power', fractionalPowerN: 0.5 });
    const powSqrtLow = compileStateToBytecode(powSqrtState, { lowerConfiguredOps: true });
    assert.equal(powSqrtLow.isHeavy, false);
    assertComplexClose(evalBytecodeCPU(powSqrtLow, z, z, powSqrtState), evalAstCPU(parseExpression('sqrt(z)'), z, z), 1e-12, 'lowered sqrt power');

    // 5. Fractional power with custom branch cut lowers cleanly to LN_BRANCH * p -> EXP
    const powFracCutState = makeState({ currentFunction: 'power', fractionalPowerN: 2.5, branchCutAngle: 0 });
    const powFracLow = compileStateToBytecode(powFracCutState, { lowerConfiguredOps: true });
    const powFracLeg = compileStateToBytecode(powFracCutState, { lowerConfiguredOps: false });
    assert.equal(powFracLow.isHeavy, false);
    assertComplexClose(evalBytecodeCPU(powFracLow, z, z, powFracCutState), evalBytecodeCPU(powFracLeg, z, z, powFracCutState), 1e-11, 'lowered frac power cut');

    // 6. Algebraic chaining with mobius + custom zExpr preserves zReg across terms
    const algMobState = makeState({
        currentFunction: 'algebraic_chaining',
        algebraicChainingZExpr: 'z^2 + 1',
        mobiusA: { re: 2, im: 0 },
        mobiusB: { re: 1, im: 0 },
        mobiusC: { re: 1, im: 0 },
        mobiusD: { re: 3, im: 0 },
        algebraicChainingTerms: [
            { coeff: { re: 1, im: 0 }, factors: [{ func: 'mobius', chainedFunc: 'none', power: 1, reciprocal: false, log: false, exp: false }] },
            { coeff: { re: 1, im: 0 }, factors: [{ func: 'sin', chainedFunc: 'none', power: 1, reciprocal: false, log: false, exp: false }] }
        ]
    });
    const algMobLow = compileStateToBytecode(algMobState, { lowerConfiguredOps: true });
    assert.equal(algMobLow.isHeavy, false);
    const expectedAlgMob = evalAstCPU(parseExpression('(2*(z^2 + 1) + 1)/((z^2 + 1) + 3) + sin(z^2 + 1)'), z, z);
    assertComplexClose(evalBytecodeCPU(algMobLow, z, z, algMobState), expectedAlgMob, 1e-11, 'lowered algebraic chaining mobius + sin');
    // 7. Lowered Bessel J_nu(z) across nu = 0, 2, -1, 0.5+0.25i and 2-arg bessel(2, z)
    for (const nu of [{ re: 0, im: 0 }, { re: 2, im: 0 }, { re: -1, im: 0 }, { re: 0.5, im: 0.25 }]) {
        const besState = makeState({ currentFunction: 'bessel', besselOrder: nu });
        const besLow = compileStateToBytecode(besState, { lowerConfiguredOps: true });
        const besLeg = compileStateToBytecode(besState, { lowerConfiguredOps: false });
        assert.equal(Array.from(besLow.ops).includes(BC_OP.BESSEL), false, `lowered bessel(nu=${nu.re}+${nu.im}i) must not emit legacy BC_OP.BESSEL`);
        assert.equal(Array.from(besLow.ops).includes(BC_OP.BESSEL_SERIES), true, `lowered bessel(nu=${nu.re}+${nu.im}i) must emit BC_OP.BESSEL_SERIES`);
        assertComplexClose(evalBytecodeCPU(besLow, z, z, besState), evalBytecodeCPU(besLeg, z, z, besState), 1e-6, `lowered bessel nu=${nu.re}+${nu.im}i`);
    }
    const bes2ArgAst = parseExpression('bessel(2, z)');
    const bes2ArgLow = compileAstToBytecode(bes2ArgAst, { lowerConfiguredOps: true });
    assertComplexClose(evalBytecodeCPU(bes2ArgLow, z, z), evalAstCPU(bes2ArgAst, z, z), 1e-6, 'lowered 2-arg bessel(2, z)');

    // 8. Lowered binary a ^ b (including 0^2.5, 0^0, z^2.5, z^(1+i))
    for (const expr of ['z^2.5', 'z^(1 + i)', '(0 + 0*i)^2.5', '(0 + 0*i)^0']) {
        const ast = parseExpression(expr);
        const low = compileAstToBytecode(ast, { lowerConfiguredOps: true });
        assert.equal(Array.from(low.ops).includes(BC_OP.POW), false, `lowered ${expr} must not emit legacy BC_OP.POW`);
        assertComplexClose(evalBytecodeCPU(low, z, z), evalAstCPU(ast, z, z), 1e-10, `lowered ${expr}`);
    }
});

test('GLSL universal compute shader enforces <= 24,000 inlined stmts, single call sites, zero unrolled loops, zero dead uniforms, non-blocking compile, and zero local stack arrays', async () => {
    const fs = await import('node:fs');
    const dcSrc = fs.readFileSync(new URL('../js/rendering/domain-coloring.js', import.meta.url), 'utf8');
    const wsSrc = fs.readFileSync(new URL('../js/rendering/webgl-shared.js', import.meta.url), 'utf8');
    const rsSrc = fs.readFileSync(new URL('../js/rendering/webgl-riemann-surface.js', import.meta.url), 'utf8');

    assert.equal(dcSrc.includes('schedulePrewarm'), false, 'domain-coloring.js must not schedule speculative prewarm storms');
    assert.equal(wsSrc.includes('schedulePrewarm'), false, 'webgl-shared.js must not contain schedulePrewarm');
    assert.equal(dcSrc.includes('getOrCompileSync'), false, 'domain-coloring.js must use non-blocking startCompile/poll instead of getOrCompileSync');
    assert.equal((dcSrc.match(/gl\.getParameter\s*\(\s*gl\.MAX_TEXTURE_SIZE\s*\)/g) || []).length, 1, 'MAX_TEXTURE_SIZE must be queried only once in ensureWorkstation');

    const bcSrc = fs.readFileSync(new URL('../js/math/expression/gpu-bytecode.js', import.meta.url), 'utf8');
    for (const deadSymbol of ['astToGLSL', 'GLSL_CDS_CHAIN_MACRO', 'CHAINABLE_OPS', 'u_vmInnerOp', 'shaderCache', 'pendingTierKey', 'pendingCompiled', 'buildTierComputeShader', 'classifyTapeVmFamily', 'getTotalChainSteps']) {
        assert.equal(dcSrc.includes(deadSymbol), false, `domain-coloring.js must not contain removed legacy symbol ${deadSymbol}`);
    }
    for (const deadTierSym of ['GPU_SHADER_TIER', 'TIER_BY_INDEX', 'OP_MIN_TIER']) {
        assert.equal(bcSrc.includes(deadTierSym), false, `gpu-bytecode.js must not contain removed 4-tier symbol ${deadTierSym}`);
    }
    for (const deadUniform of ['u_mobiusA', 'u_expBaseLn', 'u_logBaseInvLn', 'u_powerExpReQS', 'u_polyCoeffRe']) {
        assert.equal(dcSrc.includes(deadUniform), false, `domain-coloring.js must not contain removed uniform ${deadUniform}`);
    }

    const glsl = buildUniversalComputeShader();
    assert.equal(/\bcqs\s+stack\s*\[/.test(glsl), false, 'VM_UNIVERSAL must not allocate a dynamically-indexed cqs stack[] array');
    assert.equal(/for\s*\(\s*int\s+d\s*=\s*0\s*;\s*d\s*<\s*2\b/.test(glsl), false, 'VM_UNIVERSAL eval_full derivative loop must be unroll-guarded with u_zero');
    assert.equal(/for\s*\(\s*int\s+pc\s*=\s*0\s*;\s*pc\s*<\s*64\b/.test(glsl), false, 'VM_UNIVERSAL eval_bytecode_vm loop must use dynamic pcLim, not constant 64');
    assert.equal(/for\s*\(\s*int\s+k\s*=\s*(9|14)\s*;/.test(glsl), false, 'VM_UNIVERSAL Horner loop must not use constant unrollable bounds (9 or 14)');
    assert.equal(/cqs\s+\w+\s*=\s*[^;]*\?/.test(glsl), false, 'VM_UNIVERSAL must not contain cqs struct ternaries');

    const evalFullMatch = glsl.match(/cqs\s+eval_full\([\s\S]*?(?=void\s+main\s*\()/);
    assert.ok(evalFullMatch, 'VM_UNIVERSAL missing eval_full');
    assert.equal((evalFullMatch[0].match(/\beval_base\s*\(/g) || []).length, 1, 'eval_full must call eval_base exactly once');

    const vmMatch = glsl.match(/cqs\s+eval_bytecode_vm\([\s\S]*?(?=cqs\s+eval_base\s*\()/);
    assert.ok(vmMatch, 'VM_UNIVERSAL missing eval_bytecode_vm body');
    assert.equal((vmMatch[0].match(/\bcds_stage_chain_vm\s*\(/g) || []).length, 1, 'eval_bytecode_vm must have exactly 1 cds_stage_chain_vm call site');
    assert.equal((vmMatch[0].match(/\bcds_pow_int_pos\s*\(/g) || []).length, 1, 'eval_bytecode_vm must have exactly 1 cds_pow_int_pos call site');
    for (const fn of ['cds_sin', 'cds_cos', 'cds_tan', 'cds_sec', 'cds_sinh', 'cds_cosh', 'cds_tanh', 'cds_exp', 'cds_ln', 'cds_asin', 'cds_atan', 'cds_gamma', 'cds_loggamma', 'cds_zeta', 'cds_zeta_ac']) {
        const dupCount = (vmMatch[0].match(new RegExp(`\\b${fn}\\s*\\(`, 'g')) || []).length;
        assert.equal(dupCount, 0, `eval_bytecode_vm must not duplicate ${fn}() (found ${dupCount})`);
    }

    // Real GLSL call-graph inliner statement budget check (Bend Law 1: <= 24,000 inlined statements)
    const clean = glsl.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    const fnRe = /\b(?:void|float|int|bool|vec2|vec3|vec4|qs|cqs)\s+([a-zA-Z_]\w*)\s*\([^)]*\)\s*\{/g;
    const fns = new Map();
    let m;
    while ((m = fnRe.exec(clean)) !== null) {
        let depth = 1, i = m.index + m[0].length, start = i;
        while (i < clean.length && depth > 0) {
            if (clean[i] === '{') depth++;
            else if (clean[i] === '}') depth--;
            i++;
        }
        fns.set(m[1], clean.slice(start, i - 1));
    }
    const memo = new Map();
    const visiting = new Set();
    const countInlined = (name) => {
        if (memo.has(name)) return memo.get(name);
        if (visiting.has(name) || !fns.has(name)) return 0;
        visiting.add(name);
        const body = fns.get(name);
        let total = (body.match(/;/g) || []).length + (body.match(/\b(?:if|for|while|else)\b/g) || []).length;
        const callRe = /\b([a-zA-Z_]\w*)\s*\(/g;
        let cm;
        while ((cm = callRe.exec(body)) !== null) {
            if (cm[1] !== name && fns.has(cm[1])) total += countInlined(cm[1]);
        }
        visiting.delete(name);
        memo.set(name, total);
        return total;
    };
    const mainInlined = countInlined('main');
    assert.ok(mainInlined <= 24000, `VM_UNIVERSAL main() inlined statements (${mainInlined}) exceeded Law 1 safety cap of 24000`);
    const stageBody = fns.get('cds_stage_op_vm') || '';
    assert.equal((stageBody.match(/\bcds_trig_hyp_vm\s*\(/g) || []).length, 1, 'cds_stage_op_vm must have 1 cds_trig_hyp_vm call site');
    assert.equal((stageBody.match(/\bcds_ln\s*\(/g) || []).length, 1, 'cds_stage_op_vm must have 1 cds_ln call site');
    assert.equal((stageBody.match(/\bcds_sqrt\s*\(/g) || []).length, 1, 'cds_stage_op_vm must have 1 cds_sqrt call site');
    assert.equal((stageBody.match(/\bcds_lanczos_sum\s*\(/g) || []).length, 1, 'cds_stage_op_vm must have 1 cds_lanczos_sum call site');

    // Verify Riemann Surface vertex/fragment shaders have zero local stack arrays and single call sites
    assert.equal(/\bvec2\s+stack\s*\[/.test(rsSrc), false, 'webgl-riemann-surface.js must not allocate a dynamically-indexed vec2 stack[] array');
    const stageMatch = rsSrc.match(/bool\s+evaluateSurfaceStage\([\s\S]*?\n\}/);
    assert.ok(stageMatch, 'missing evaluateSurfaceStage');
    assert.equal((stageMatch[0].match(/\bevaluateSurfaceBase\s*\(/g) || []).length, 1, 'evaluateSurfaceStage must call evaluateSurfaceBase exactly once');
    const mapMatch = rsSrc.match(/bool\s+mapSurfacePoint\([\s\S]*?\n\}/);
    assert.ok(mapMatch, 'missing mapSurfacePoint');
    assert.equal((mapMatch[0].match(/\bevaluateSurfaceStage\s*\(/g) || []).length, 1, 'mapSurfacePoint must call evaluateSurfaceStage exactly once');
});

test('WebGLProgramPipeline supports KHR_parallel_shader_compile async polling, caching, and fail-fast errors', () => {
    let compileCount = 0;
    let linkCount = 0;
    let completionReady = false;
    let linkShouldFail = false;

    const mockGL = {
        VERTEX_SHADER: 0x8b31,
        FRAGMENT_SHADER: 0x8b30,
        COMPILE_STATUS: 0x8b81,
        LINK_STATUS: 0x8b82,
        getExtension(name) {
            if (name === 'KHR_parallel_shader_compile') {
                return { COMPLETION_STATUS_KHR: 0x91b1 };
            }
            return null;
        },
        createShader(type) { return { type }; },
        shaderSource(sh, src) { sh.src = src; },
        compileShader() { compileCount++; },
        createProgram() { return { id: ++linkCount }; },
        attachShader() {},
        linkProgram() {},
        deleteShader() {},
        deleteProgram() {},
        getShaderParameter(sh, p) {
            if (p === this.COMPILE_STATUS) return true;
            return true;
        },
        getShaderInfoLog() { return ''; },
        getProgramParameter(prog, p) {
            if (p === 0x91b1) return completionReady;
            if (p === this.LINK_STATUS) return !linkShouldFail;
            return true;
        },
        getProgramInfoLog() { return linkShouldFail ? 'Mock link failure' : ''; },
        isContextLost() { return false; }
    };

    const pipeline = new WebGLProgramPipeline(mockGL);
    assert.ok(pipeline.parallelExt);

    // Non-blocking startCompile should not finalize until COMPLETION_STATUS_KHR is true
    pipeline.startCompile('TIER_A', 'vs', 'fs');
    assert.equal(pipeline.has('TIER_A'), false);
    assert.equal(pipeline.isPending('TIER_A'), true);
    assert.equal(pipeline.poll('TIER_A'), null);

    // Once driver marks completion true, poll finalizes and caches
    completionReady = true;
    const entry = pipeline.poll('TIER_A');
    assert.ok(entry && entry.program && entry.program.id === 1);
    assert.equal(pipeline.has('TIER_A'), true);

    // Subsequent getOrCompileSync returns cached program with 0 extra compiles
    const beforeCompiles = compileCount;
    assert.equal(pipeline.getOrCompileSync('TIER_A', ['vs', 'fs']), entry);
    assert.equal(compileCount, beforeCompiles);

    // Fail-fast on link failure
    linkShouldFail = true;
    assert.throws(() => pipeline.getOrCompileSync('TIER_FAIL', ['vs', 'fs']), /Mock link failure/);

    pipeline.dispose();
});

test('Domain coloring enforces Law 1 single unified BigInt camera (zero threshold switches), Law 2 non-blocking GPU fence pacing, and Law 3 bitwise XOR precision fences', async () => {
    const fs = await import('node:fs');
    const dcSrc = fs.readFileSync(new URL('../js/rendering/domain-coloring.js', import.meta.url), 'utf8');
    const actionsSrc = fs.readFileSync(new URL('../js/frontend/actions.js', import.meta.url), 'utf8');
    const contextMenuSrc = fs.readFileSync(new URL('../js/frontend/context-menu-model.js', import.meta.url), 'utf8');
    const { state } = await import('../js/store/state.js');
    const { ensureBigIntCamera, syncBigIntCameraFromPlaneParams, numberToBigFixed, bigFixedToQS, FS_DISPLAY } = await import('../js/rendering/domain-coloring.js');

    // 1. Verify bitwise XOR barrier replaces broken associative x + u_zero in both compute & display shaders
    const computeGlsl = buildUniversalComputeShader();
    for (const [label, src] of [['VM_UNIVERSAL', computeGlsl], ['FS_DISPLAY', FS_DISPLAY]]) {
        assert.match(src, /uniform\s+uint\s+u_zeroBits\s*;/, `${label} must declare uniform uint u_zeroBits`);
        assert.match(src, /float\s+fence1\(float\s+x\)\s*\{\s*return\s+uintBitsToFloat\(floatBitsToUint\(x\)\s*\^\s*u_zeroBits\)\s*;\s*\}/, `${label} fence1 must use bitwise XOR barrier`);
        assert.match(src, /vec3\s+fence3\(vec3\s+x\)\s*\{\s*return\s+uintBitsToFloat\(floatBitsToUint\(x\)\s*\^\s*uvec3\(u_zeroBits\)\)\s*;\s*\}/, `${label} fence3 must use bitwise XOR barrier`);
        assert.equal(/return\s+x\s*\+\s*u_zero\s*;/.test(src), false, `${label} must NOT use associative additive x + u_zero fence`);
        assert.match(src, /e\s*=\s*uintBitsToFloat\(floatBitsToUint\(a\s*-\s*fence1\(s\s*-\s*v\)\)\s*\^\s*u_zeroBits\)\s*\+\s*uintBitsToFloat\(floatBitsToUint\(b\s*-\s*v\)\s*\^\s*u_zeroBits\)\s*;/, `${label} two_sum must fence both (a - sv) and (b - v) with bitwise XOR`);
    }

    // 2. Verify u_zeroBits is uploaded in both compute & display passes and gl.UNSIGNED_INT is handled
    assert.ok((dcSrc.match(/u_zeroBits:\s*0/g) || []).length >= 2, 'u_zeroBits: 0 must be uploaded to both compute and display passes');
    assert.match(dcSrc, /type\s*===\s*gl\.UNSIGNED_INT/, 'setProgramUniforms must upload gl.UNSIGNED_INT via gl.uniform1ui');

    // 3. Verify Law 1: ZERO dual float64/BigInt camera threshold switches anywhere in camera/pan/zoom/readout
    assert.equal(dcSrc.includes('isDeepZoom'), false, 'domain-coloring.js must not contain isDeepZoom dual camera threshold');
    assert.equal(dcSrc.includes('floatSaturated'), false, 'domain-coloring.js must not contain floatSaturated dual camera threshold');
    assert.equal(actionsSrc.includes('isDeepZoomViewport'), false, 'actions.js must not contain isDeepZoomViewport dual camera threshold');
    assert.equal(/scaleExp10\s*<=\s*-(7|10)/.test(dcSrc), false, 'domain-coloring.js must not branch on scaleExp10 <= -7/-10');
    assert.equal(/scaleExp10\s*<=\s*-(7|10)/.test(actionsSrc), false, 'actions.js must not branch on scaleExp10 <= -7/-10');
    assert.equal(/scaleExp10\s*<=\s*-(7|10)/.test(contextMenuSrc), false, 'context-menu-model.js must not branch on scaleExp10 <= -7/-10');

    // 4. Verify Law 2: non-blocking WebGL2 GPU fence pacing (zero clientWaitSync) & balanced default 1.5x SSAA
    assert.equal(dcSrc.includes('clientWaitSync'), false, 'domain-coloring.js must never call blocking gl.clientWaitSync');
    assert.equal(dcSrc.includes('fenceSync'), true, 'domain-coloring.js must pace GPU submission with gl.fenceSync');
    assert.equal(dcSrc.includes('getSyncParameter'), true, 'domain-coloring.js must poll fence status non-blockingly with gl.getSyncParameter');
    assert.equal(dcSrc.includes('SYNC_STATUS'), true, 'domain-coloring.js must inspect gl.SYNC_STATUS');
    assert.equal(state.domainResScale, 1.5, 'default domainResScale must be balanced 1.5x SSAA');

    // 5. Verify sub-ULP coordinate preservation at reported pole neighborhood (1.57079655607969, -1.78093387017557e-7)
    const p = {
        width: 870,
        height: 570,
        scale: { x: 8.7e7, y: 8.7e7 },
        origin: {
            x: 870 * 0.5 - 1.57079655607969 * 8.7e7,
            y: 570 * 0.5 + (-1.78093387017557e-7) * 8.7e7
        }
    };
    ensureBigIntCamera(p, true);
    assert.equal(typeof p.centerBigX, 'bigint', 'ensureBigIntCamera must initialize centerBigX without allocating QS limbs');
    assert.equal(typeof p.centerBigY, 'bigint', 'ensureBigIntCamera must initialize centerBigY without allocating QS limbs');
    const cam = syncBigIntCameraFromPlaneParams(p);
    const reSum = cam.centerReQS[0] + cam.centerReQS[1] + cam.centerReQS[2] + cam.centerReQS[3];
    const imSum = cam.centerImQS[0] + cam.centerImQS[1] + cam.centerImQS[2] + cam.centerImQS[3];
    assert.ok(Math.abs(reSum - 1.57079655607969) < 1e-15, 'centerReQS must preserve full sub-ULP precision near pi/2');
    assert.ok(Math.abs(imSum - (-1.78093387017557e-7)) < 1e-20, 'centerImQS must preserve full sub-ULP precision near 0');
    assert.ok(Math.abs(cam.centerReQS[1]) > 1e-9, 'centerReQS limb 1 must carry sub-float32 residual');

    // Verify 110-digit precision persists without threshold discontinuity when shifting by 1e-25
    const delta = numberToBigFixed(1e-25);
    p.centerBigX += delta;
    const camShifted = syncBigIntCameraFromPlaneParams(p);
    const qsDirect = bigFixedToQS(p.centerBigX);
    assert.deepEqual(Array.from(camShifted.centerReQS), Array.from(qsDirect), 'unified BigInt camera must preserve sub-1e-25 shifts');
});

test('Certified Adaptive-Width Arithmetic (Laws 1 & 3) and Hardware Early-Stencil culling invariants', async () => {
    const fs = await import('node:fs');
    const dcSrc = fs.readFileSync(new URL('../js/rendering/domain-coloring.js', import.meta.url), 'utf8');
    const bendEngine = (await import('../js/rendering/bend_engine.mjs')).default;
    const {
        FS_DISPLAY,
        FS_STENCIL_MARK,
        computeCertifiedPrecisionTier,
        computeCertifiedBatchSize,
        numberToBigFixed
    } = await import('../js/rendering/domain-coloring.js');

    // 1. Bend 2 formal exports: adequacy, strict cost dominance, zero recompiles, Early-Stencil zero cost
    for (let bits = 1; bits <= 120; bits++) {
        const tier = Number(bendEngine.certified_precision_tier(bits));
        const mantissa = Number(bendEngine.tier_mantissa_bits(tier));
        const cost = Number(bendEngine.tier_word_cost(tier));
        assert.ok(mantissa >= Math.min(bits, 96), `tier ${tier} mantissa ${mantissa} < min(${bits}, 96)`);
        assert.ok(cost <= Number(bendEngine.qs96_unconditional_cost()), `tier ${tier} cost ${cost} > 16`);
        if (bits <= 24) {
            assert.equal(tier, 0, `bits=${bits} must select Tier 0 (FP32)`);
            assert.equal(cost, 1, `Tier 0 word cost must be 1`);
        } else if (bits <= 48) {
            assert.equal(tier, 1, `bits=${bits} must select Tier 1 (DF48)`);
            assert.equal(cost, 4, `Tier 1 word cost must be 4`);
        } else {
            assert.equal(tier, 2, `bits=${bits} must select Tier 2 (QS96)`);
            assert.equal(cost, 16, `Tier 2 word cost must be 16`);
        }
    }
    assert.equal(Number(bendEngine.adaptive_precision_recompiles(0)), 0);
    assert.equal(Number(bendEngine.adaptive_precision_recompiles(2)), 0);
    assert.equal(Number(bendEngine.early_stencil_settled_cost()), 0);
    assert.ok(Number(bendEngine.early_stencil_settled_cost()) < Number(bendEngine.unculled_settled_cost(10)));

    // 2. Tier-scaled certified batch caps monotonically decrease with width
    assert.equal(computeCertifiedBatchSize(0, 1, 0), 64);
    assert.equal(computeCertifiedBatchSize(0, 1, 1), 32);
    assert.equal(computeCertifiedBatchSize(0, 1, 2), 16);
    assert.ok(computeCertifiedBatchSize(1, 4, 0) > computeCertifiedBatchSize(1, 4, 2));

    // 3. computeCertifiedPrecisionTier selects optimal certified tier across zooms, offsets, and modes
    const makePlane = (centerRe, centerIm, scaleMant, scaleExp10) => ({
        width: 800,
        height: 600,
        scale: { x: 125, y: 125 },
        origin: { x: 400, y: 300 },
        _lastSyncedOriginX: 400,
        _lastSyncedOriginY: 300,
        _lastSyncedScaleX: 125,
        _lastSyncedWidth: 800,
        _lastSyncedHeight: 600,
        centerBigX: numberToBigFixed(centerRe),
        centerBigY: numberToBigFixed(centerIm),
        scaleMant,
        scaleExp10
    });
    const cosCompiled = compileStateToUnifiedExpression(makeState({ currentFunction: 'cos' }));
    const cosDerivCompiled = compileStateToUnifiedExpression(makeState({ currentFunction: 'cos', mapPresentation: 'derivative' }));
    const zetaCompiled = compileStateToUnifiedExpression(makeState({ currentFunction: 'zeta' }));

    // Low-res preview (256px) cos(z) -> Tier 0 (FP32 hardware)
    assert.equal(computeCertifiedPrecisionTier(makePlane(0, 0, 2.4, 0), cosCompiled, makeState(), 256), 0);
    // HD / SSAA default zoom cos(z) -> Tier 1 (DF48, eliminates GPU SFU & Jacobian quantization)
    assert.equal(computeCertifiedPrecisionTier(makePlane(0, 0, 2.4, 0), cosCompiled, makeState(), 1200), 1);
    // Default zoom Escape / Attractor with 200 steps -> Tier 1 (DF48, protects chaotic orbits)
    assert.equal(
        computeCertifiedPrecisionTier(
            makePlane(0, 0, 2.4, 0),
            cosCompiled,
            makeState({ chainingEnabled: true, chainCount: 200, orbitColoringMode: 'escape' }),
            1200
        ),
        1
    );
    // Derivative mode at default zoom -> Tier 1 (DF48, protects finite-diff h=2^-16 cancellation)
    assert.equal(computeCertifiedPrecisionTier(makePlane(0, 0, 2.4, 0), cosDerivCompiled, makeState(), 1200), 1);
    // Special function (zeta/gamma) at default zoom -> Tier 1 (DF48)
    assert.equal(computeCertifiedPrecisionTier(makePlane(0, 0, 2.4, 0), zetaCompiled, makeState(), 1200), 1);
    // Moderate zoom (scale = 7.52e-7 at -1.479725) -> Tier 1 (DF48)
    assert.equal(computeCertifiedPrecisionTier(makePlane(-1.479725, -7.998e-8, 7.52, -7), cosCompiled, makeState(), 1200), 1);
    // Far-panned viewport (center = 10000, scale = 2.4) -> Tier 1 (DF48)
    assert.equal(computeCertifiedPrecisionTier(makePlane(10000, 0, 2.4, 0), cosCompiled, makeState(), 1200), 1);
    // Deep zoom (scale = 1e-12 and 1e-22) -> Tier 2 (QS96)
    assert.equal(computeCertifiedPrecisionTier(makePlane(-1.479725, 0, 1.0, -12), cosCompiled, makeState(), 1200), 2);
    assert.equal(computeCertifiedPrecisionTier(makePlane(0, 0, 1.0, -22), cosCompiled, makeState(), 1200), 2);

    // 4. Shader & Hardware Early-Stencil invariants
    const vmSrc = buildUniversalComputeShader();
    assert.match(vmSrc, /uniform\s+int\s+u_precisionTier\s*;/);
    assert.match(vmSrc, /uniform\s+int\s+u_canMirrorTag\s*;/);
    assert.equal(/\bdiscard\b/.test(vmSrc), false, 'VM_UNIVERSAL must never use discard (preserves fixed-function hardware Early-Stencil)');
    assert.equal(/\bgl_FragDepth\b/.test(vmSrc), false, 'VM_UNIVERSAL must never write gl_FragDepth');
    assert.match(FS_DISPLAY, /uniform\s+int\s+u_precisionTier\s*;/);
    assert.equal(/==\s*1e30/.test(FS_DISPLAY), false, 'FS_DISPLAY must use >= 1e30 (not == 1e30) so 2e30 mirrored pixels display identically');
    assert.equal(/!=\s*1e30/.test(FS_DISPLAY), false, 'FS_DISPLAY must use < 1e30 (not != 1e30) so 2e30 mirrored pixels display identically');
    assert.match(FS_STENCIL_MARK, /1\.5e30/);
    assert.ok((dcSrc.match(/u_precisionTier:/g) || []).length >= 2, 'u_precisionTier must be uploaded to both compute and display passes');
    assert.ok(dcSrc.includes('STENCIL_INDEX8') && dcSrc.includes('stencilFbo') && dcSrc.includes('markSettledStencilPass'));
});



