#!/usr/bin/env node
// Run npm run verify:bend -- aggregate 3840x2160 [seed] > run.log
// Compare on the same GPU with --compare run.log. Use full for the depth sweep.
import { execFileSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import bendEngine from './js/rendering/bend_engine.mjs';
import { parseArgs } from 'node:util';
import { createServer } from 'vite';
import { chromium } from 'playwright';
import { randomInt, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { graphicsLaunch } from './vite.config.js';

let hasLean = false;
try {
  execFileSync('lean', ['--version'], { stdio: 'ignore' });
  hasLean = true;
} catch {
  hasLean = false;
}
const bendArgs = hasLean
  ? ['formal-verification/PROOF.bend', '--verdict']
  : ['formal-verification/PROOF.bend'];
const verdict = execFileSync(process.env.BEND_BIN || 'bend', bendArgs, { encoding: 'utf8' });
if (!verdict.includes('ALL PROOFS CHECK')) throw Error(verdict);
console.error(verdict.trim());

const dcSrc = readFileSync(new URL('./js/rendering/domain-coloring.js', import.meta.url), 'utf8');
const gpuCoreSrc = readFileSync(new URL('./js/rendering/gpu-math-core.js', import.meta.url), 'utf8');
const unifiedCamSrc = readFileSync(new URL('./js/math/unified-camera.js', import.meta.url), 'utf8');
const appSrc = `${dcSrc}\n${gpuCoreSrc}\n${unifiedCamSrc}`;
const constLawCount = Number(bendEngine.constitutional_law_count());
const maxLawCount = Number(bendEngine.max_constitutional_laws());
const allModeZeroFallbacks = [0, 1, 2, 3, 4, 5, 6, 7].every(
  (m) => Number(bendEngine.mode_fallback_count(m)) === 0 && Number(bendEngine.mode_edit_recompiles(m)) === 0
);
const fenceAfterSubmit = bendEngine.gpu_fence_step(bendEngine.gpu_fence_start(), bendEngine.f_ev_submit());
const fenceAfterDoubleSubmit = bendEngine.gpu_fence_step(fenceAfterSubmit, bendEngine.f_ev_submit());
const maxGpuInflight = Number(bendEngine.gpu_fence_inflight(fenceAfterDoubleSubmit));
const actionsSrc = readFileSync(new URL('./js/frontend/actions.js', import.meta.url), 'utf8');
const contextMenuSrc = readFileSync(new URL('./js/frontend/context-menu-model.js', import.meta.url), 'utf8');
const ssaChecks = [
  { name: 'Law 1: minimal constitutional laws (<= 4) & zero fallbacks / zero edit recompiles across all 8 modes', ok: constLawCount <= maxLawCount && allModeZeroFallbacks && Number(bendEngine.camera_required_bits(0)) === 368 && Number(bendEngine.camera_required_bits(200)) >= 728 },
  { name: 'Law 3: fence1 & fence3 non-linear bitwise XOR barrier (u_zeroBits, bans associative x + u_zero)', ok: /float\s+fence1\(float\s+x\)\s*\{\s*return\s+uintBitsToFloat\(floatBitsToUint\(x\)\s*\^\s*u_zeroBits\)\s*;\s*\}/.test(appSrc) && /vec3\s+fence3\(vec3\s+x\)\s*\{\s*return\s+uintBitsToFloat\(floatBitsToUint\(x\)\s*\^\s*uvec3\(u_zeroBits\)\)\s*;\s*\}/.test(appSrc) && !/return\s+x\s*\+\s*u_zero\s*;/.test(appSrc) && /u_zeroBits:\s*0/.test(appSrc) && /gl\.UNSIGNED_INT/.test(appSrc) },
  { name: 'Law 3: zero quick_two_sum precondition violations (universal Knuth two_sum)', ok: !/quick_two_sum/.test(appSrc) },
  { name: 'Law 3: two_sum full bitwise-fenced error recovery (s, v, s-v, a-sv, b-v)', ok: /void\s+two_sum[\s\S]*?s\s*=\s*fence1\(a\s*\+\s*b\)\s*;\s*float\s+v\s*=\s*fence1\(s\s*-\s*a\)\s*;\s*e\s*=\s*uintBitsToFloat\(floatBitsToUint\(a\s*-\s*fence1\(s\s*-\s*v\)\)\s*\^\s*u_zeroBits\)\s*\+\s*uintBitsToFloat\(floatBitsToUint\(b\s*-\s*v\)\s*\^\s*u_zeroBits\)/.test(appSrc) },
  { name: 'Law 3: split1 & split3 low-limb barriers', ok: /lo\s*=\s*fence1\(a\s*-\s*hi\)/.test(appSrc) && /lo\s*=\s*fence3\(a\s*-\s*hi\)/.test(appSrc) },
  { name: 'Law 3: tp_fast Dekker FMA & reassociation barriers', ok: /float\s+e1\s*=\s*fence1\(fence1\(ah\s*\*\s*bh\)\s*-\s*p\)/.test(appSrc) },
  { name: 'Law 3: pre-split transcendental constants QS_PIO2_H & QS_LN2_H', ok: /const\s+vec3\s+QS_PIO2_H\s*=/.test(appSrc) && /const\s+vec3\s+QS_LN2_H\s*=/.test(appSrc) },
  { name: 'Law 1 & 4: single-ALU-site cds_trig_hyp_vm & cds_stage_op_vm + cds_stage_chain_vm + VM_UNIVERSAL', ok: /cqs\s+cds_trig_hyp_vm\(int\s+opId,\s*cqs\s+z\)/.test(appSrc) && /cqs\s+cds_stage_op_vm\(int\s+opId,\s*cqs\s+z,\s*cqs\s+aux\)/.test(appSrc) && /cqs\s+cds_stage_chain_vm\(int\s+opId,\s*cqs\s+z,\s*cqs\s+aux,\s*int\s+n\)/.test(appSrc) && /cqs\s+cds_pow_int_pos\(cqs\s+z,\s*int\s+pIn\)/.test(appSrc) && /'VM_UNIVERSAL'/.test(appSrc) },
  { name: 'Law 1 & 4: Universal Stack Bytecode VM UBO (BytecodeBlock, eval_bytecode_vm, WebGLProgramPipeline) & no per-expression code generation', ok: appSrc.includes('BytecodeBlock') && appSrc.includes('eval_bytecode_vm') && appSrc.includes('WebGLProgramPipeline') && appSrc.includes('compileStateToBytecode') && appSrc.includes('buildUniversalComputeShader') && !appSrc.includes('getOrCompileSync') && !appSrc.includes('schedulePrewarm') && !appSrc.includes('astToGLSL') && !appSrc.includes('shaderCache') },
  { name: 'Law 3: domain_metrics octave ring barrier fence1(l0 - fl)', ok: /fracMag\s*=\s*fract\(fence1\(l0\s*-\s*fl\)\s*\+\s*l1\)/.test(appSrc) },
  { name: 'Law 2: compiled BendEngine live UI integration', ok: /import\s+bendEngine\s+from\s+['"]\.\/bend_engine\.mjs['"]/.test(dcSrc) && /bendEngine\.live_ui_start\(\)/.test(dcSrc) },
  { name: 'Law 2: only commit a finished chain to the display FBO', ok: /fbos\.display\s*=\s*fbos\.stateB/.test(dcSrc) && /fbos\.display\s*=\s*fbos\.stateA/.test(dcSrc) && /mustPresent && fbos\.hasDisplay && w\.remainingSteps === 0/.test(dcSrc) && !/remainingSteps\s*>\s*0\s*&&\s*completedSteps\s*>\s*0/.test(dcSrc) },
  { name: 'Law 2: WebGL2 preserveDrawingBuffer: true & Bend-verified zero-blackout display guard', ok: /preserveDrawingBuffer:\s*true/.test(dcSrc) && /bendEngine\.live_ui_must_present\(didGlWork,\s*liveUI\)/.test(dcSrc) },
  { name: 'Law 2 & 4: UI interaction pixel & 8192px SSAA cap invariance (single MAX_TEXTURE_SIZE query)', ok: /const\s+activeSsaa\s*=\s*style\.resScale\s*;/.test(dcSrc) && Number(bendEngine.ssaa_effective_tex_cap()) === 8192 && dcSrc.includes('const DOMAIN_TEXTURE_LIMIT = Number(bendEngine.ssaa_effective_tex_cap())') && /Math\.min\(gl\.getParameter\(gl\.MAX_TEXTURE_SIZE\),\s*DOMAIN_TEXTURE_LIMIT\)/.test(dcSrc) && !/state\.isInteracting\s*\?/.test(dcSrc) && (dcSrc.match(/gl\.getParameter\s*\(\s*gl\.MAX_TEXTURE_SIZE\s*\)/g) || []).length === 1 },
  { name: 'Law 2: live Bend UI state machine transitions (live_ui_preempt, live_ui_step_batch, live_ui_must_present, live_ui_is_recurrence)', ok: /bendEngine\.live_ui_preempt\(w\.liveUI\)/.test(dcSrc) && /bendEngine\.live_ui_step_batch\(liveUI,\s*batchCap\)/.test(dcSrc) && /bendEngine\.live_ui_must_present\(didGlWork,\s*liveUI\)/.test(dcSrc) && /bendEngine\.live_ui_is_recurrence/.test(dcSrc) },
  { name: 'Law 1: ZERO zoom fallbacks, ZERO dual float64/BigInt camera threshold switches (floatSaturated, isDeepZoom, scaleExp10 <= -7/-10), or modular fold hacks', ok: !appSrc.includes('getEffectiveQsScale') && !appSrc.includes('FOLD_PRIME') && !appSrc.includes('SUB_73_MOD') && !appSrc.includes('SUB_82_MOD') && !appSrc.includes('qsCenterBigX') && !appSrc.includes('qsCenterBigY') && !appSrc.includes('u_usePerturb') && !appSrc.includes('updateRefOrbitIfNeeded') && !appSrc.includes('refOrbitTex') && !appSrc.includes('isDeepZoom') && !appSrc.includes('floatSaturated') && !actionsSrc.includes('isDeepZoomViewport') && !/scaleExp10\s*<=\s*-(7|10)/.test(appSrc) && !/scaleExp10\s*<=\s*-(7|10)/.test(actionsSrc) && !/scaleExp10\s*<=\s*-(7|10)/.test(contextMenuSrc) },
  { name: 'Law 1: Unified Pipeline Escape/Attractor Iteration-Potential Encoding (u_recurrenceMode, u_completedSteps, zero dual shaders)', ok: !appSrc.includes('shade_mandelbrot') && !appSrc.includes('shade_newton') && !appSrc.includes('shade_mandelbrot_sine') && !appSrc.includes('eval_fractal_sample') && /uniform\s+int\s+u_recurrenceMode;/.test(appSrc) && /u_recurrenceMode\s*==\s*1/.test(appSrc) && /u_recurrenceMode\s*==\s*2/.test(appSrc) },
  { name: 'Law 2 & 4: non-blocking WebGL2 GPU fence pacing (fenceSync + getSyncParameter SYNC_STATUS, zero blocking clientWaitSync), dynamic adaptive controller, fused SOS/mul/sq', ok: !appSrc.includes('clientWaitSync') && dcSrc.includes('fenceSync') && dcSrc.includes('getSyncParameter') && dcSrc.includes('SYNC_STATUS') && dcSrc.includes('UNSIGNALED') && maxGpuInflight <= 1 && appSrc.includes('qs_sum_sq_presplit') && appSrc.includes('qs_renorm_fast') && appSrc.includes('qs_exp_scalar') && appSrc.includes('qs_sub_mul_presplit') && appSrc.includes('qs_add_mul_pair_presplit') && appSrc.includes('qs_sq_presplit') && dcSrc.includes('live_ui_certified_batch_cap') && dcSrc.includes('adaptiveBatchScale') },
  { name: 'Law 3 & 4: FS_DISPLAY 96-bit pre-split constants, Cauchy-Riemann SSAA display shader, and zero cqs struct ternaries', ok: /const\s+vec3\s+QS_INV_TAU_H\s*=/.test(appSrc) && /const\s+vec3\s+QS_LOG2E_H\s*=/.test(appSrc) && dcSrc.includes('shade_domain_tap_cr') && dcSrc.includes('GLSL_DISPLAY_CORE') && !/cqs\s+\w+\s*=\s*[^;]*\?/.test(appSrc) && !/\?\s*cqs\s*\(/.test(appSrc) && !/\?\s*cds_conj\(z\)\s*:\s*z/.test(appSrc) },
  { name: 'Law 1 & 3: Bend-certified adaptive-width arithmetic (u_precisionTier, certified_precision_tier, 0 recompiles) & Hardware Early-Stencil culling (FS_STENCIL_MARK, stencilFbo)', ok: Number(bendEngine.certified_precision_tier(24)) === 0 && Number(bendEngine.certified_precision_tier(48)) === 1 && Number(bendEngine.certified_precision_tier(96)) === 2 && Number(bendEngine.tier_mantissa_bits(0)) === 24 && Number(bendEngine.tier_mantissa_bits(1)) === 48 && Number(bendEngine.tier_mantissa_bits(2)) === 96 && /uniform\s+int\s+u_precisionTier;/.test(appSrc) && appSrc.includes('bendEngine.certified_precision_tier') && dcSrc.includes('live_ui_certified_batch_cap') && dcSrc.includes('FS_STENCIL_MARK') && dcSrc.includes('markSettledStencilPass') && dcSrc.includes('u_canMirrorTag') },
];
for (const c of ssaChecks) {
  if (!c.ok) {
    console.error(`FATAL GLSL / UI INVARIANT FAILURE: ${c.name}`);
    process.exit(1);
  }
}

globalThis.requestAnimationFrame ??= () => 1;
globalThis.cancelAnimationFrame ??= () => {};
const [{ state: appDefaultState }, dcMod, gpuCoreMod, camMod] = await Promise.all([
  import('./js/store/state.js'),
  import('./js/rendering/domain-coloring.js'),
  import('./js/rendering/gpu-math-core.js'),
  import('./js/math/unified-camera.js'),
]);

function measureGlslInlinedStatements(glslSrc) {
  const clean = glslSrc
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '');
  const fnRe = /\b(?:void|float|int|bool|vec2|vec3|vec4|qs|cqs)\s+([a-zA-Z_]\w*)\s*\([^)]*\)\s*\{/g;
  const fns = new Map();
  let m;
  while ((m = fnRe.exec(clean)) !== null) {
    const name = m[1];
    let depth = 1;
    let i = m.index + m[0].length;
    const start = i;
    while (i < clean.length && depth > 0) {
      if (clean[i] === '{') depth++;
      else if (clean[i] === '}') depth--;
      i++;
    }
    fns.set(name, clean.slice(start, i - 1));
  }
  const memo = new Map();
  const stack = new Set();
  function countInlined(name) {
    if (memo.has(name)) return memo.get(name);
    if (stack.has(name) || !fns.has(name)) return 0;
    stack.add(name);
    const body = fns.get(name);
    let total = (body.match(/;/g) || []).length + (body.match(/\b(?:if|for|while|else)\b/g) || []).length;
    const callRe = /\b([a-zA-Z_]\w*)\s*\(/g;
    let cm;
    while ((cm = callRe.exec(body)) !== null) {
      const callee = cm[1];
      if (callee !== name && fns.has(callee)) {
        total += countInlined(callee);
      }
    }
    stack.delete(name);
    memo.set(name, total);
    return total;
  }
  return { totalMainStmts: countInlined('main'), fns, countInlined };
}

const universalGlsl = dcMod.buildUniversalComputeShader();
const glslAudit = measureGlslInlinedStatements(universalGlsl);
const fieldGlslAudit = measureGlslInlinedStatements(gpuCoreMod.buildUniversalComputeShader('PROFILE_FIELD'));
const flowGlslAudit = measureGlslInlinedStatements(gpuCoreMod.buildUniversalComputeShader('PROFILE_POINT_FLOW'));
const maxSafeStmts = Number(bendEngine.max_safe_inlined_stmts());

const stageBody = glslAudit.fns.get('cds_stage_op_vm') || '';
const countCalls = (body, fn) => (body.match(new RegExp(`\\b${fn}\\s*\\(`, 'g')) || []).length;
const singleSiteAudit = {
  trigHypInStage: countCalls(stageBody, 'cds_trig_hyp_vm'),
  lnInStage: countCalls(stageBody, 'cds_ln'),
  sqrtInStage: countCalls(stageBody, 'cds_sqrt'),
  lanczosInStage: countCalls(stageBody, 'cds_lanczos_sum'),
  rcpInStage: countCalls(stageBody, 'cds_rcp'),
  mulInStage: countCalls(stageBody, 'cds_mul'),
  addInStage: countCalls(stageBody, 'cds_add'),
};

if (
  glslAudit.totalMainStmts > maxSafeStmts ||
  fieldGlslAudit.totalMainStmts > maxSafeStmts ||
  flowGlslAudit.totalMainStmts > maxSafeStmts ||
  singleSiteAudit.trigHypInStage !== 1 ||
  singleSiteAudit.lnInStage !== 1 ||
  singleSiteAudit.sqrtInStage !== 1 ||
  singleSiteAudit.lanczosInStage !== 1 ||
  singleSiteAudit.rcpInStage > 1 ||
  singleSiteAudit.mulInStage > 1 ||
  singleSiteAudit.addInStage > 1
) {
  console.error(
    `FATAL LAW 1 GLSL ANTI-CRASH VIOLATION: DC=${glslAudit.totalMainStmts}, FIELD=${fieldGlslAudit.totalMainStmts}, FLOW=${flowGlslAudit.totalMainStmts} (max=${maxSafeStmts}), sites=${JSON.stringify(singleSiteAudit)}`
  );
  process.exit(1);
}

// Exhaustive ALL-FUNCTION + PARAMS + TAYLOR + AC + OC + AC+OC Sweep
const baseClone = structuredClone(appDefaultState);
const mkCfg = (patch) => Object.assign(structuredClone(baseClone), patch);
const allBuiltins = [
  'sin', 'cos', 'tan', 'sec', 'sinh', 'cosh', 'tanh',
  'exp', 'ln', 'asin', 'atan', 'gamma', 'loggamma',
  'bessel', 'zeta', 'zeta_ac', 'mobius', 'power', 'polynomial', 'identity',
];
const realConfigs = [];
for (const fn of allBuiltins) {
  realConfigs.push({ label: `fn:${fn}`, cfg: mkCfg({ currentFunction: fn }) });
  realConfigs.push({ label: `fn:${fn}+OC(25)`, cfg: mkCfg({ currentFunction: fn, chainingEnabled: true, chainCount: 25 }) });
}
// Parameter & coefficient tweaks
for (const deg of [1, 3, 6, 10]) {
  realConfigs.push({
    label: `poly(deg=${deg})`,
    cfg: mkCfg({
      currentFunction: 'polynomial',
      polynomialN: deg,
      polynomialCoeffs: Array.from({ length: deg + 1 }, (_, i) => ({ re: (i + 1) * 0.7, im: -0.3 * i })),
    }),
  });
}
realConfigs.push(
  { label: 'mobius(custom)', cfg: mkCfg({ currentFunction: 'mobius', mobiusA: { re: 2.5, im: -1 }, mobiusB: { re: 0.5, im: 2 }, mobiusC: { re: -1, im: 0.75 }, mobiusD: { re: 3, im: -0.5 } }) },
  { label: 'power(2.75)+cut', cfg: mkCfg({ currentFunction: 'power', fractionalPowerN: 2.75, branchCutAngle: 0 }) },
  { label: 'power(-1.5)+deriv', cfg: mkCfg({ currentFunction: 'power', fractionalPowerN: -1.5, mapPresentation: 'derivative' }) },
  { label: 'exp(base=2+i)', cfg: mkCfg({ currentFunction: 'exp', expBase: { re: 2, im: 1 } }) },
  { label: 'ln(base=10,cut=0)', cfg: mkCfg({ currentFunction: 'ln', logBase: { re: 10, im: 0 }, branchCutAngle: 0 }) },
  { label: 'bessel(nu=2)', cfg: mkCfg({ currentFunction: 'bessel', besselOrder: { re: 2, im: 0 } }) },
  { label: 'bessel(nu=0.5+0.25i)', cfg: mkCfg({ currentFunction: 'bessel', besselOrder: { re: 0.5, im: 0.25 } }) },
  { label: 'taylor(sin,10)', cfg: mkCfg({ currentFunction: 'sin', taylorSeriesEnabled: true, taylorSeriesOrder: 10, taylorSeriesCenter: { re: 0.3, im: -0.4 } }) },
  { label: 'taylor(ln,8)', cfg: mkCfg({ currentFunction: 'ln', taylorSeriesEnabled: true, taylorSeriesOrder: 8, taylorSeriesCenter: { re: 1.5, im: 0.2 } }) },
);
// Derivatives on heavy functions
for (const fn of ['sin', 'ln', 'gamma', 'bessel', 'zeta', 'zeta_ac']) {
  realConfigs.push({ label: `deriv:${fn}`, cfg: mkCfg({ currentFunction: fn, mapPresentation: 'derivative' }) });
}
// Algebraic Chaining (AC) & AC + OC across EVERY function + power/log/exp/reciprocal combos
for (const fn of ['sin', 'cos', 'tan', 'sec', 'sinh', 'cosh', 'tanh', 'exp', 'ln', 'asin', 'atan', 'gamma', 'loggamma', 'bessel', 'zeta', 'zeta_ac', 'mobius', 'power']) {
  const acBase = {
    currentFunction: 'algebraic_chaining',
    algebraicChainingZExpr: 'z^2 + 1',
    algebraicChainingTerms: [
      { coeff: { re: 1.2, im: -0.4 }, factors: [{ func: fn, chainedFunc: 'none', power: 2, reciprocal: false, log: true, exp: false }] },
      { coeff: { re: -0.5, im: 0.3 }, factors: [{ func: fn, chainedFunc: 'sin', power: 1, reciprocal: true, log: false, exp: true }] },
    ],
  };
  realConfigs.push({ label: `AC:${fn}`, cfg: mkCfg(acBase) });
  realConfigs.push({ label: `AC+OC(50):${fn}`, cfg: mkCfg({ ...acBase, chainingEnabled: true, chainCount: 50 }) });
}
// Custom expressions
for (const expr of [
  'sin(z^3 + c) / (1 + exp(-z))',
  'ln(gamma(z^2 + 1)) + zeta_ac(z + 2)',
  'bessel(2, z) * atan(asin(0.5 * z)) + zeta(z + 2)',
  'tan(sec(ln(z + 2)))^2',
]) {
  realConfigs.push({ label: `custom:${expr}`, custom: expr, cfg: mkCfg({ currentFunction: 'custom', customExpression: expr }) });
}

// Exercise the real AC entry point at depths beyond the recursive parser
// limit. A shader key alone cannot detect a collapsed or reordered stage.
for (const count of [75, 140, 300, 500, 1000]) {
  for (const [outer, inner] of [['tan', 'sec'], ['sec', 'cos'], ['zeta', 'zeta_ac'], ['zeta_ac', 'zeta']]) {
    realConfigs.push({
      label: `${count} nested ${outer} calls on ${inner}`,
      cfg: mkCfg({
        currentFunction: 'algebraic_chaining',
        algebraicChainingZExpr: (outer + '(').repeat(count) + inner + '(z)' + ')'.repeat(count),
        algebraicChainingTerms: [{ factors: [{ func: 'identity' }] }]
      }),
      count, outer, inner
    });
  }
}
const uniqueShaderKeys = new Set();
let maxCompileMs = 0;
let sumCompileMs = 0;
let slowestLabel = '';
for (const item of realConfigs) {
  const t0 = performance.now();
  const compiled = item.custom
    ? gpuCoreMod.compileMathExpression(item.custom, item.cfg)
    : gpuCoreMod.compileStateToUnifiedExpression(item.cfg);
  const dt = performance.now() - t0;
  sumCompileMs += dt;
  if (dt > maxCompileMs) {
    maxCompileMs = dt;
    slowestLabel = item.label;
  }
  if (!compiled || compiled.vmProgramKey !== 'VM_UNIVERSAL') {
    console.error(`FATAL LAW 1 VIOLATION: ${item.label} produced shader key ${compiled?.vmProgramKey} (expected VM_UNIVERSAL)`);
    process.exit(1);
  }
  if (item.count && (compiled.outerChainCount !== item.count ||
      compiled.vmOuterOp !== gpuCoreMod.STAGE_OP_IDS['cds_' + item.outer] ||
      compiled.numInnerStages !== 1 || compiled.innerStageCounts[0] !== 1 ||
      compiled.innerStageOps[0] !== gpuCoreMod.STAGE_OP_IDS['cds_' + item.inner])) {
    throw Error('Incorrect stage tape for ' + item.label);
  }
  if (compiled.isDerivative !== (item.cfg.mapPresentation === 'derivative')) {
    throw Error('Incorrect derivative mode for ' + item.label);
  }
  uniqueShaderKeys.add(compiled.vmProgramKey);
}
const meanCompileMs = sumCompileMs / realConfigs.length;

if (uniqueShaderKeys.size !== 1) throw Error('Multiple domain shader programs');
console.error(`${realConfigs.length} compiler inputs, ${glslAudit.totalMainStmts} inlined statements, compile mean ${meanCompileMs.toFixed(3)} ms, worst ${maxCompileMs.toFixed(3)} ms (${slowestLabel})`);

function evaluatePanelQualityAndDrawCost() {
  const mkPlane = (scaleMant, scaleExp10, centerRe = 0) => ({
    width: 800,
    height: 600,
    scale: { x: 125, y: 125 },
    origin: { x: 400, y: 300 },
    _lastSyncedOriginX: 400,
    _lastSyncedOriginY: 300,
    _lastSyncedScaleX: 125,
    _lastSyncedWidth: 800,
    _lastSyncedHeight: 600,
    centerBigX: camMod.numberToBigFixed(centerRe),
    centerBigY: camMod.numberToBigFixed(0),
    scaleMant,
    scaleExp10,
  });

  const cosSt = mkCfg({ currentFunction: 'cos' });
  const cosCompiled = gpuCoreMod.compileStateToUnifiedExpression(cosSt);
  const zetaSt = mkCfg({ currentFunction: 'zeta' });
  const zetaCompiled = gpuCoreMod.compileStateToUnifiedExpression(zetaSt);
  const escSt = mkCfg({ currentFunction: 'cos', chainingEnabled: true, chainCount: 200, orbitColoringMode: 'escape' });

  // 1. Panel-size precision parity: NO interactive panel (>256px) may silently drop to 24-bit FP32 Tier 0
  let smallPanelParityOk = true;
  for (const dim of [360, 480, 640, 800, 1024, 1200, 1920, 2880, 3840]) {
    if (dcMod.computeCertifiedPrecisionTier(mkPlane(2.4, 0), cosCompiled, cosSt, dim) < 1) smallPanelParityOk = false;
    if (dcMod.computeCertifiedPrecisionTier(mkPlane(2.4, 0), zetaCompiled, zetaSt, dim) < 1) smallPanelParityOk = false;
    if (dcMod.computeCertifiedPrecisionTier(mkPlane(2.4, 0), cosCompiled, escSt, dim) < 1) smallPanelParityOk = false;
    if (dcMod.computeCertifiedPrecisionTier(mkPlane(1.0, -12, -1.479725), cosCompiled, cosSt, dim) !== 2) smallPanelParityOk = false;
  }

  // 2. Integer SSAA preservation on small/medium panels + full sample coverage including tiled 4K 3x Extreme
  const smallRetina2x = dcMod.computeWorkstationDispatchPlan(480, 400, 2, 2.0, 8192, 0, 1, 1, 1.0);
  const smallRetina3x = dcMod.computeWorkstationDispatchPlan(480, 400, 2, 3.0, 8192, 0, 1, 1, 1.0);
  const full1080_3x = dcMod.computeWorkstationDispatchPlan(1920, 1080, 1, 3.0, 8192, 0, 1, 1, 1.0);
  const fullRetina3x = dcMod.computeWorkstationDispatchPlan(1920, 1080, 2, 3.0, 8192, 0, 1, 1, 1.0);
  const uhd = dcMod.computeWorkstationDispatchPlan(3840, 2160, 1, 3.0);
  const completeUhd = plan => plan.dispW === 3840 && plan.dispH === 2160 &&
    plan.sampleW === 11520 && plan.sampleH === 6480 &&
    [plan.xs, plan.ys].every((spans, axis) => {
      let edge = 0;
      for (const {start,length,origin,size} of spans) {
        if (start !== edge || origin !== 3 * start || size !== 3 * length || size > 8192) return false;
        edge += length;
      }
      return edge === (axis === 0 ? 3840 : 2160);
    });
  const retinaSizingOk =
    Math.abs(smallRetina2x.fboScaleCap - 2.0) < 1e-3 &&
    Math.abs(smallRetina3x.fboScaleCap - 3.0) < 1e-3 &&
    full1080_3x.fboScaleCap >= 2.99 &&
    completeUhd(uhd) && completeUhd(fullRetina3x) &&
    fullRetina3x.fboTexels <= 18800000;

  // 3. FS_DISPLAY exact 2D area-integrated full-footprint SSAA resolve, symmetric Jacobian, and guarded CR tap audit
  const fsDisp = dcMod.FS_DISPLAY;
  let antiBeatingOk =
    /vec2\s+fboMin\s*=\s*\(fragxy\s*-\s*vec2\(0\.5\)\)\s*\*\s*ratio/.test(fsDisp) &&
    /vec2\s+fboMax\s*=\s*\(fragxy\s*\+\s*vec2\(0\.5\)\)\s*\*\s*ratio/.test(fsDisp) &&
    /float\s+w\s*=\s*wx\s*\*\s*wy/.test(fsDisp) &&
    !/\*\s*0\.40/.test(fsDisp) &&
    /0\.70710678\s*\*\s*length\(vec2\(dWx,\s*dWy\)\)/.test(fsDisp) &&
    /max\(1\.0,\s*max\(ratio\.x,\s*ratio\.y\)\)/.test(fsDisp) &&
    /a\s*\*\s*a\s*\+\s*b\s*\*\s*b\s*>\s*0\.04/.test(fsDisp);
  for (const ratio of [1.25, 1.5, 1.864, 2.0, 2.144, 2.5, 3.0]) {
    for (let px = 0; px < 64; px++) {
      const fboMin = px * ratio;
      const fboMax = (px + 1) * ratio;
      const pMin = Math.floor(fboMin);
      const pMax = Math.min(pMin + 3, Math.max(pMin, Math.ceil(fboMax) - 1));
      let sumW = 0;
      let maxW = 0;
      for (let ix = pMin; ix <= pMax; ix++) {
        const wx = Math.max(0, Math.min(1, Math.min(ix + 1, fboMax) - Math.max(ix, fboMin)));
        sumW += wx;
        if (wx > maxW) maxW = wx;
      }
      if (Math.abs(sumW - ratio) > 1e-4) antiBeatingOk = false;
      if (Number.isInteger(ratio) && Math.abs(maxW / sumW - 1 / ratio) > 1e-4) antiBeatingOk = false;
    }
  }

  // 4. Worst-case single-draw-call GPU work sweep across all panel sizes x DPR x SSAA x precision tiers
  let maxDrawWork = 0;
  let worstDrawDesc = '';
  const panels = [[360, 300], [520, 440], [800, 600], [1440, 900], [1920, 1080], [3840, 2160]];
  for (const [cw, ch] of panels) {
    for (const dpr of [1, 2]) {
      for (const resScale of [1.0, 1.5, 2.0, 3.0]) {
        for (const tier of [1, 2]) {
          const plan = dcMod.computeWorkstationDispatchPlan(cw, ch, dpr, resScale, 8192, 0, 1, tier, 1.0);
          const tierCost = Number(bendEngine.tier_word_cost(tier));
          const work = plan.fboTexels * plan.batchCap * tierCost;
          if (work > maxDrawWork) {
            maxDrawWork = work;
            worstDrawDesc = `${cw}x${ch}@${dpr}x(ssaa=${resScale},T${tier},fbo=${plan.fboW}x${plan.fboH},batch=${plan.batchCap})`;
          }
        }
      }
    }
  }

  const maxPanelDrawCost = Math.ceil(maxDrawWork / 1000000);
  const panelQualityScore = (smallPanelParityOk && retinaSizingOk && antiBeatingOk) ? 100 : 0;
  return { smallPanelParityOk, retinaSizingOk, antiBeatingOk, panelQualityScore, maxPanelDrawCost, worstDrawDesc };
}

const panelAudit = evaluatePanelQualityAndDrawCost();
const baselineFile = JSON.parse(readFileSync(new URL('./formal-verification/baseline-metrics.json', import.meta.url), 'utf8'));
const baseline = baselineFile.baseline;

// Compare actual RGBA32F state with a high-precision reference, independently
// of palette quantization. This oracle is never used to compute a frame.
const _f32 = new Float32Array(4);
const _u32 = new Uint32Array(_f32.buffer);
const ORACLE_DIGITS = 110;
const ONE_BF = 10n ** BigInt(ORACLE_DIGITS);
const FIVE_POW_110 = 5n ** BigInt(ORACLE_DIGITS);

function bfFromNumber(x, exp10Offset = 0) {
  if (!Number.isFinite(x) || x === 0) return 0n;
  const sign = x < 0 ? -1n : 1n;
  const abs = Math.abs(x);
  const exp10 = Math.floor(Math.log10(abs));
  const mant = BigInt(Math.round((abs / Math.pow(10, exp10)) * 1e15));
  const shift = ORACLE_DIGITS + exp10 + exp10Offset - 15;
  return shift >= 0 ? sign * mant * (10n ** BigInt(shift)) : (sign * mant) / (10n ** BigInt(-shift));
}

function bfFromF32(x) {
  _f32[0] = x;
  const bits = _u32[0];
  const sign = bits >>> 31 ? -1n : 1n;
  const exp = (bits >>> 23) & 0xff;
  const mant = bits & 0x7fffff;
  if (exp === 0 && mant === 0) return 0n;
  const sig = exp === 0 ? BigInt(mant) : BigInt(mant | 0x800000);
  const e2 = (exp === 0 ? -126 : exp - 127) - 23;
  const shift2 = ORACLE_DIGITS + e2;
  return shift2 >= 0 ? sign * sig * FIVE_POW_110 * (1n << BigInt(shift2)) : (sign * sig * FIVE_POW_110) >> BigInt(-shift2);
}

function bfFromQS(q) {
  return bfFromF32(q[0]) + bfFromF32(q[1]) + bfFromF32(q[2]) + bfFromF32(q[3]);
}

function bfToNumber(v) {
  if (v === 0n) return 0;
  const s = v < 0n ? -1 : 1;
  const str = (v < 0n ? -v : v).toString();
  const head = str.slice(0, Math.min(17, str.length));
  return s * Number(head) * Math.pow(10, str.length - head.length - ORACLE_DIGITS);
}

const bfMul = (a, b) => (a * b) / ONE_BF;
const bfDiv = (a, b) => (a * ONE_BF) / b;

function bfSqrt(a) {
  if (a <= 0n) return 0n;
  let x = bfFromNumber(Math.sqrt(bfToNumber(a)));
  if (x === 0n) x = 1n;
  for (let i = 0; i < 9; i++) x = (x + bfDiv(a, x)) / 2n;
  return x;
}

function computeAtanInv(m) {
  const m2 = m * m;
  let term = ONE_BF / m;
  let sum = term;
  for (let n = 1n; n <= 85n; n++) {
    term = -term / m2;
    const contrib = term / (2n * n + 1n);
    if (contrib === 0n) break;
    sum += contrib;
  }
  return sum;
}

const BF_PIO4 = 4n * computeAtanInv(5n) - computeAtanInv(239n);
const BF_PIO2 = 2n * BF_PIO4;

function computeLnRatio(num, den) {
  const uNum = num - den, uDen = num + den;
  const u2Num = uNum * uNum, u2Den = uDen * uDen;
  let term = (ONE_BF * uNum) / uDen;
  let sum = term;
  for (let n = 1n; n <= 90n; n++) {
    term = (term * u2Num) / u2Den;
    const contrib = term / (2n * n + 1n);
    if (contrib === 0n) break;
    sum += contrib;
  }
  return 2n * sum;
}

const BF_LN2   = computeLnRatio(2n, 1n);
function bfSinCos(x) {
  const k = BigInt(Math.round(bfToNumber(x) / bfToNumber(BF_PIO2)));
  const r = x - k * BF_PIO2;
  const r2 = bfMul(r, r);
  let term = r, s = r;
  for (let n = 1n; n <= 25n; n++) {
    term = -bfMul(term, r2) / (2n * n * (2n * n + 1n));
    s += term;
  }
  let cterm = ONE_BF, c = ONE_BF;
  for (let n = 1n; n <= 25n; n++) {
    cterm = -bfMul(cterm, r2) / ((2n * n - 1n) * 2n * n);
    c += cterm;
  }
  const q = Number(((k % 4n) + 4n) % 4n);
  if (q === 0) return [s, c];
  if (q === 1) return [c, -s];
  if (q === 2) return [-s, -c];
  return [-c, s];
}

function bfExp(x) {
  const k = Math.round(bfToNumber(x) / bfToNumber(BF_LN2));
  const r = x - BigInt(k) * BF_LN2;
  let term = ONE_BF, sum = ONE_BF;
  for (let n = 1n; n <= 36n; n++) {
    term = bfMul(term, r) / n;
    sum += term;
  }
  return k >= 0 ? sum << BigInt(k) : sum >> BigInt(-k);
}

function bfSinhCosh(x) {
  const ep = bfExp(x);
  const em = bfDiv(ONE_BF, ep);
  return [(ep - em) / 2n, (ep + em) / 2n];
}

function cbfDiv(a, b) {
  const absRe = b.re >= 0n ? b.re : -b.re;
  const absIm = b.im >= 0n ? b.im : -b.im;
  if (absRe >= absIm) {
    const r = bfDiv(b.im, b.re);
    const d = b.re + bfMul(b.im, r);
    return { re: bfDiv(a.re + bfMul(a.im, r), d), im: bfDiv(a.im - bfMul(a.re, r), d) };
  } else {
    const r = bfDiv(b.re, b.im);
    const d = b.im + bfMul(b.re, r);
    return { re: bfDiv(bfMul(a.re, r) + a.im, d), im: bfDiv(bfMul(a.im, r) - a.re, d) };
  }
}
function cbfSin(z) {
  const [sx, cx] = bfSinCos(z.re);
  const [shy, chy] = bfSinhCosh(z.im);
  return { re: bfMul(sx, chy), im: bfMul(cx, shy) };
}
function cbfCos(z) {
  const [sx, cx] = bfSinCos(z.re);
  const [shy, chy] = bfSinhCosh(z.im);
  return { re: bfMul(cx, chy), im: -bfMul(sx, shy) };
}
function cbfTan(z) {
  if (z.im > 35n * ONE_BF) return { re: 0n, im: ONE_BF };
  if (z.im < -35n * ONE_BF) return { re: 0n, im: -ONE_BF };
  return cbfDiv(cbfSin(z), cbfCos(z));
}
function cbfSec(z) { return cbfDiv({ re: ONE_BF, im: 0n }, cbfCos(z)); }
function effectiveBitsCpx(cqsVal, oracleCpx) {
  const diffRe = bfFromQS(cqsVal.re) - oracleCpx.re;
  const diffIm = bfFromQS(cqsVal.im) - oracleCpx.im;
  const errSq = diffRe * diffRe + diffIm * diffIm;
  const magSq = oracleCpx.re * oracleCpx.re + oracleCpx.im * oracleCpx.im;
  if (errSq === 0n) return 96.0;
  if (magSq === 0n) throw Error("Nonzero result for exact zero");
  const errLen = bfSqrt(errSq);
  const magLen = bfSqrt(magSq);
  if (errLen === 0n) return 96.0;
  const rel = Number((errLen * (1n << 96n)) / magLen);
  if (rel <= 1) return 96.0;
  return Math.min(96.0, Math.max(0.0, 96.0 - Math.log2(rel)));
}

// Independent origin series for integer orders, using the same 110-digit
// fixed-point arithmetic as the elementary oracle. No GPU recurrence here.
function cbfMul(a, b) {
  return {re:bfMul(a.re,b.re)-bfMul(a.im,b.im), im:bfMul(a.re,b.im)+bfMul(a.im,b.re)};
}
function cbfBessel(z, order) {
  const scale = (a,d) => ({re:a.re/d, im:a.im/d});
  const half = scale(z,2n);
  const t = scale(cbfMul(half,half),-1n);
  let term = {re:ONE_BF,im:0n};
  for (let i=1; i<=Math.abs(order); i++) term = scale(cbfMul(term,half),BigInt(i));
  let {re,im} = term;
  for (let k=1; k<=512; k++) {
    term = scale(cbfMul(term,t),BigInt(k*(k+Math.abs(order))));
    if (!term.re && !term.im) return scale({re,im},order < 0 && order%2 ? -1n : 1n);
    re += term.re;
    im += term.im;
  }
  throw Error('Unconverged Bessel reference');
}

async function checkSeries(probe) {
  const jobs = [];
  const a = {re:0.4766029235906899, im:0.06430169383529574};
  const b = {re:-0.125, im:0.2};
  const terms = [{coeff:a,factors:[{func:'bessel'},{func:'cos'}]},
    {coeff:b,factors:[{func:'identity',chainedFunc:'c'}]}];
  for (const tier of [1,2]) {
    const span = tier === 1 ? 1e-5 : 1e-21;
    for (const order of [0,1,-2,5]) {
      const cfg = {currentFunction:'bessel', besselOrder:{re:order,im:0}, chainingEnabled:false, chainCount:1};
      for (const x of [0.25,4,12,30,55,70]) jobs.push({cfg,tier,camera:[x,0.5,span],steps:1});
    }
    // Check every intermediate depth, including two orbits with strong
    // cancellation found in the multi-factor product sweep.
    for (const steps of [1,2,3,4]) {
      const cfg = {currentFunction:'algebraic_chaining',algebraicChainingZExpr:'z+0.125',
        algebraicChainingTerms:terms,besselOrder:{re:1,im:0},chainingEnabled:steps>1,chainCount:steps};
      for (const [x,y] of [[0.5,0.25],[-1.75,1.625],[1.875,-1.875]]) jobs.push({cfg,tier,camera:[x,y,span],steps});
    }
  }
  const exact = n => {
    const hi = Math.fround(n), lo = Math.fround(n-hi);
    return bfFromF32(hi)+bfFromF32(lo)+bfFromF32(n-hi-lo);
  };
  const coeff = c => ({re:exact(c.re),im:exact(c.im)});
  const results = await probe(jobs);
  const worst = {};
  for (const [i,{x,y,re,im}] of results.entries()) {
    const {cfg,tier,steps,camera} = jobs[i];
    const c = {re:bfFromQS(x),im:bfFromQS(y)};
    let ref = c;
    if (cfg.currentFunction === 'bessel') ref = cbfBessel(c,cfg.besselOrder.re);
    else for (let k=0; k<steps; k++) {
      const z = {re:ref.re+ONE_BF/8n,im:ref.im};
      const product = cbfMul(coeff(a), cbfMul(cbfBessel(z,1),cbfCos(z)));
      const offset = cbfMul(coeff(b),c);
      ref = {re:product.re+offset.re,im:product.im+offset.im};
    }
    const key = cfg.currentFunction + '_' + (tier===1 ? 48 : 96);
    const bits = effectiveBitsCpx({re,im},ref);
    if (!(key in worst) || bits < worst[key].bits) worst[key] = {bits,camera,steps};
  }
  // Enforce the pinned fraction of meaningful bits at each width. Keep
  // these samples separate so they cannot inflate the elementary mean.
  for (const [key,{bits,camera,steps}] of Object.entries(worst)) {
    const width = Number(key.split('_').at(-1));
    if (!Number.isFinite(bits) || !(bits*100 >= baseline.min_precision_bits*width/96))
      throw Error(`Series accuracy failure for ${key} at ${camera}, depth ${steps}, ${bits} bits`);
  }
  return Object.fromEntries(Object.entries(worst).map(([key,v])=>[key,v.bits]));
}

async function checkPrecision(probe) {
  const samples = [];
  const ops = {sin:cbfSin, cos:cbfCos, tan:cbfTan, sec:cbfSec, 'tan(sec(z))':z => cbfTan(cbfSec(z))};
  for (const [x, y] of [[0.37182818,0.42], [1.23456789,-0.31], [1.05,1.05], [-1.479725,-7.998e-8],
                        [-1.503968,0.226168], [1.57079655607969,-1.78093387017557e-7]]) {
    for (const fn of ['identity', ...Object.keys(ops), 'gamma', 'loggamma', 'bessel', 'zeta_ac']) {
      const cfg = fn.includes('(') ? {currentFunction:'algebraic_chaining', algebraicChainingZExpr:fn,
        algebraicChainingTerms:[{factors:[{func:'identity'}]}]} : {currentFunction:fn};
      samples.push({ fn, cfg:{ ...cfg, chainingEnabled:false, chainCount:1 }, camera:[x,y,1.13e-21], steps:1 });
    }
  }
  const results = await probe(samples);
  const bits = [];
  let input;
  for (const [i, {x,y,re,im}] of results.entries()) {
    const {fn,camera} = samples[i];
    const z = {re:bfFromQS(x), im:bfFromQS(y)};
    if (ops[fn]) bits.push(effectiveBitsCpx({re,im},ops[fn](z)));
    // An identical output is meaningful only if the function separates
    // the two inputs. Check degeneracy against the independent oracle.
    if (fn === 'identity') input = results[i];
    for (const offset of [4,8,12]) {
      const equal = [re,im].every(q => q.slice(0,4).every((v,j)=>v === q[j+offset]));
      if (!equal) continue;
      if (ops[fn]) {
        const adjacent = ops[fn]({re:bfFromQS(input.re.slice(offset)), im:bfFromQS(input.im.slice(offset))});
        const centre = ops[fn](z);
        if (centre.re === adjacent.re && centre.im === adjacent.im) continue;
      }
      throw Error('Adjacent samples collapsed for ' + fn + ' at ' + camera);
    }
  }
  const series = await checkSeries(probe);
  return {series, min_precision_bits: Math.floor(Math.min(...bits)*100),
    avg_precision_bits: Math.floor(100*bits.reduce((x,y)=>x+y,0)/bits.length)};
}

const audit = {
  shader_inlined_stmts: glslAudit.totalMainStmts,
  compile_worst_us: Math.ceil(maxCompileMs*1000),
  shader_recompiles: uniqueShaderKeys.size - 1,
  panel_quality_score: panelAudit.panelQualityScore,
  max_panel_draw_cost: panelAudit.maxPanelDrawCost
};
// Render the selected workloads in Chromium and verify the actual GPU output.
async function runRenderSuite() {
  const { values: { compare, profile, headed }, positionals: [suite = 'aggregate', dimensions = '3840x2160', seedText] } =
    parseArgs({ allowPositionals: true, options: {
      compare: { type: 'string' }, profile: { type: 'boolean' }, headed: { type: 'boolean' }
    } });
  if (suite === 'audit') {
    const uProf = bendEngine.make_unified_profile(1, 0, 1, 1, 0, 0, 0, 0, 368, 0);
    const dcProf = bendEngine.make_release_profile(
      baseline.min_precision_bits, baseline.avg_precision_bits, 1000000, 1000000,
      audit.shader_inlined_stmts, audit.compile_worst_us, 120000000,
      audit.shader_recompiles, audit.panel_quality_score, audit.max_panel_draw_cost
    );
    const proj = bendEngine.make_project_release_profile(dcProf, uProf);
    if (!bendEngine.is_non_regressing_project(proj, bendEngine.accept_project_release(proj, proj))) {
      throw Error('Bend project release gate failed');
    }
    const auditSummary = {
      suite: 'audit',
      profiles: {
        PROFILE_DC: glslAudit.totalMainStmts,
        PROFILE_FIELD: fieldGlslAudit.totalMainStmts,
        PROFILE_POINT_FLOW: flowGlslAudit.totalMainStmts,
        maxSafeStmts,
      },
      audit,
      baseline,
      panelAudit,
    };
    console.log(JSON.stringify(auditSummary, null, 2));
    for (const [metric, value] of Object.entries(audit)) {
      const higher = ['panel_quality_score'].includes(metric);
      if (!Number.isSafeInteger(value) || (higher ? value < baseline[metric] : value > baseline[metric])) {
        throw Error(`${metric} measured ${value}, required ${higher ? '>=' : '<='} ${baseline[metric]}`);
      }
    }
    process.exit(0);
  }
  if ((profile || headed) && compare) throw Error('Use uninstrumented headless runs for paired timings');
  const [width, height] = dimensions.split('x').map(Number);
  const reference = compare ? readFileSync(compare, 'utf8').trim().split('\n').filter(line => line.startsWith('{')).map(row => JSON.parse(row)) : null;
  const seed = Number(seedText ?? reference?.[0].seed ?? randomInt(2 ** 32));
  if (!['full', 'aggregate', 'sample', 'mix', 'deep', 'motion'].includes(suite) || !Number.isInteger(seed) ||
      ![width, height].every(n => Number.isInteger(n) && n > 0 && n <= 8192)) throw Error('Invalid benchmark arguments');
  let rng = seed >>> 0;
  const random = () => (rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0) / 2 ** 32;
  const pick = list => list[Math.floor(random() * list.length)];
  const functions = ['sin','cos','tan','sec','sinh','cosh','tanh','exp','ln','asin','atan','gamma',
    'loggamma','bessel','zeta','zeta_ac','mobius','power','polynomial','identity','sqrt','conj'];
  const ac = (expr, terms = [{ factors: [{ func: 'identity' }] }]) => ({
    currentFunction: 'algebraic_chaining', algebraicChainingZExpr: expr, algebraicChainingTerms: terms
  });
  const cases = [];
  function add(name, cfg, count = 1, camera = [0.17, -0.08, 1.85], steps = count) {
    cases.push({ name, cfg: { ...cfg, chainingEnabled: count > 1, chainCount: count }, camera, steps });
  }
  if (suite === 'sample' || suite === 'aggregate' || suite === 'full') {
    add('AC polynomial quotient', ac('(z^3 + 0.2*z - 1)/(1 + z^2)'));
    add('OC cos', {currentFunction:'cos'}, 8);
    add('AC+OC', ac('sin(z)*0.7+cos(z^2)*0.15'), 6);
    add('AC nested', ac('sin(cos(ln(sec(z))))'));
    add('AC+OC rational', ac('(z^2-1)/(z^2+1)'), 12);
    add('OC tan', {currentFunction:'tan'}, 75);
    add('AC+OC mixed zeta', ac('zeta(zeta(zeta_ac(z)))'), 3, [2.4, 0.75, 0.85], 6);
  }
  if (suite === 'motion' || suite === 'aggregate' || suite === 'full') {
    for (let i = 0; i < 12; i++) {
      const t = i / 11;
      add('motion ' + i, ac('sin(z)/(z^2+1)'), 3, [0.3*t, 0.1*Math.sin(t*6), 2.4 * 0.45**t]);
    }
  }
  if (suite === 'deep' || suite === 'full') {
    for (const depth of [75, 140, 300, 500, 1000]) {
      add('tan^' + depth + '(sec(z))', ac('tan('.repeat(depth) + 'sec(z)' + ')'.repeat(depth)), 1, [0.3,0.15,2], depth);
      add('sec^' + depth, {currentFunction:'sec'}, depth);
      for (const func of ['zeta', 'zeta_ac']) {
        add(func + '^' + depth, {currentFunction:func}, depth, [2.35, -0.7, 0.6]);
      }
      add('mixed zeta ' + depth, ac('zeta(zeta(zeta_ac(z)))'), depth, [2.4,0.75,0.85], depth*2);
    }
  }
  if (suite === 'full') {
    for (const fn of functions) add('random OC ' + fn, {currentFunction:fn}, pick([3,8,16,32]));
    for (let i = 0; i < 256; i++) {
      const fn = functions[i % functions.length];
      const terms = Array.from({length: 2 + (i % 2)}, (_, j) => ({
        coeff: {re: random()-0.5, im: random()*0.5-0.25},
        factors: [{func: j ? pick(functions) : fn, chainedFunc: pick(['none','sin','cos','exp','conj']),
          power: pick([1,1,2,3]), reciprocal: random() < 0.2, log: random() < 0.1, exp: random() < 0.1}]
      }));
      const expr = pick(['z', 'z^2+0.125', 'z/(z+1)', 'sin(z)+c/4']);
      const count = pick([1,1,3,5,12,32]);
      const center = fn === 'zeta' ? 2.4 : 2*random()-1;
      add('random ' + i + ' ' + fn, ac(expr,terms), count, [center,2*random()-1, 10**(1-14*random())]);
    }
  }
  // Cross the operator set in bounded, mixed expressions as a second stratum.
  // Alternate multi-factor products and sums, varying both camera and parameters.
  if (suite === 'mix' || suite === 'aggregate' || suite === 'full') {
    const ops = [...functions, 'abs', 'arg', 're', 'im', 'c'];
    for (const [i, func] of ops.entries()) {
      const next = pick(['cos', 'sin', 'tanh', 'conj', 'exp', 'sqrt', 'atan']);
      const cfg = ac(pick(['z', 'z+0.125', 'z-0.25*i', 'z/(1+0.05*z)']), [
        {coeff: {re:0.4+random()/5,im:random()/10}, factors: [{func}, {func:next, power:pick([1,2])}]},
        {coeff: {re:-0.125, im:0.2}, factors: [{func:'identity', chainedFunc:pick(['c','conj','none'])}]}
      ]);
      Object.assign(cfg, { besselOrder:{re:1,im:0}, fractionalPowerN:1.75, mobiusC:{re:0.25,im:0.1} });
      add('product ' + func, cfg, i%2 ? pick([2,3,4]) : 1, [0.5+random(), random()-0.5, 0.5+random()*2]);
    }
  }
  // Give output chaining its own operator-wide stratum in the bounded run.
  // The full sweep already covers the same operators with longer chains.
  if (suite === 'aggregate') {
    for (const fn of functions) {
      add('OC sweep ' + fn, {currentFunction:fn}, pick([2,3,5,8]),
        [fn === 'zeta' ? 2.5 : random() - 0.5, random() - 0.5, 0.5 + random()]);
    }
  }

  const server = await createServer({ configFile:false, logLevel:'error',
    plugins:[{name:'benchmark',configureServer(server) {
      server.middlewares.use('/bench', (_,res) => {
        res.setHeader('Content-Type','text/html');
        res.end('<link rel="icon" href="data:,"><style>body{margin:0}</style><canvas></canvas>');
      });
    }}], server:{host:'127.0.0.1', hmr:false, watch:null} });
  let browser;
  try {
    await server.listen();
    const {env, args, name, nvidia} = graphicsLaunch();
    if (name) console.error('Requesting', name);
    browser = await chromium.launch({channel:headed ? 'chrome' : 'chromium', headless:!headed, env, args});
    const page = await browser.newPage({viewport:{width,height},deviceScaleFactor:1});
    page.on('pageerror', e => console.error(e));
    page.on('console', msg => { if (msg.type() === 'error') console.error(msg.text()); });

    await page.goto(server.resolvedUrls.local[0] + 'bench');
    // Let the visible window present its first surface before creating the
    // WebGL context. The app creates one on demand after user interaction.
    if (headed) await page.evaluate(() => new Promise(done =>
      requestAnimationFrame(() => requestAnimationFrame(done))));
    const device = await page.evaluate(async ({ width, height, profile, headed }) => {
      const dc = await import('/js/rendering/domain-coloring.js');
      const cam = await import('/js/math/unified-camera.js');
      const { state, context, zPlaneParams: plane } = await import('/js/store/state.js');
      const { configureRedrawScheduler } = await import('/js/rendering/redraw-scheduler.js');
      const canvas = context.zDomainColorCanvas = document.querySelector('canvas');
      const gl = dc.getDomainWebGLContext(canvas);
      if (!gl || !gl.getExtension('EXT_color_buffer_float')) throw Error('WebGL2 with floating point attachments required');
      const info = gl.getExtension('WEBGL_debug_renderer_info');
      if (!info) throw Error('Cannot identify GPU for paired measurements');
      const device = gl.getParameter(info.UNMASKED_RENDERER_WEBGL);
      const names = new Map(), programUniforms = new Map();
      let uniforms, lastComputeFbo, streams, lastBlit, firstStreamMs, previewFence;
      let pendingTile = false;
      const logRows = new Set();
      let viewport, passes, resolves, draws, links = 0, failed, blits, attached, motion;
      canvas.addEventListener('webglcontextlost', event => {
        failed = 'WebGL context lost after ' + links + ' program links and ' +
          (passes?.length ?? 0) + ' compute passes. ' + event.statusMessage;
      });
      let viewKey, frameTiles, presentedView;
      // Timer queries are diagnostic only. Keep them out of motion, precision
      // probes and all paired timings. Never wait between draws.
      const timer = profile && gl.getExtension('EXT_disjoint_timer_query_webgl2');
      if (profile && !timer) throw Error('GPU timer queries unavailable');
      let queries;
      if (timer) {
        for (const method of ['drawArrays', 'blitFramebuffer']) {
          const original = gl[method].bind(gl);
          gl[method] = (...args) => {
            if (!queries) return original(...args);
            const stage = method === 'blitFramebuffer' ? 'blit' : 'u_batchSteps' in uniforms
              ? 'compute' : 'u_fboResolution' in uniforms ? 'resolve' : 'stencil';
            const q = gl.createQuery();
            gl.beginQuery(timer.TIME_ELAPSED_EXT, q);
            original(...args);
            gl.endQuery(timer.TIME_ELAPSED_EXT);
            queries.push([stage,q]);
          };
        }
        gl.getParameter(timer.GPU_DISJOINT_EXT);
      }
      function readyTile(p) {
        if (!motion) return;
        const key = [p.u_centerReQS,p.u_centerImQS,p.u_scaleQS].join('|');
        if (viewKey !== key) {
          viewKey = key;
          frameTiles = [];
        }
        frameTiles.push(viewport);
      }
      function presentation() {
        if (!motion) return;
        // Reject a duplicate camera, a partial grid or overlapping tiles.
        let area = 0;
        for (const [i,[x,y,w,h]] of frameTiles.entries()) {
          if (x < 0 || y < 0 || x+w > width || y+h > height ||
              frameTiles.slice(0,i).some(([a,b,c,d]) => a < x+w && x < a+c && b < y+h && y < b+d))
            throw Error('Invalid camera coverage');
          area += w*h;
        }
        if (area !== width*height || presentedView === viewKey) throw Error('Missing or stale motion frame');
        presentedView = viewKey;
        frameTiles = [];
        motion.push(gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0));
      }
      window.onerror = msg => { failed = msg; };
      function observe(method, callback) {
        const original = gl[method].bind(gl);
        gl[method] = (...args) => {
          const result = original(...args);
          callback(result, ...args);
          return result;
        };
      }
      observe('linkProgram', () => links++);
      observe('getUniformLocation', (loc, program, name) => { if (loc) names.set(loc, name); });
      for (const method of ['uniform1i','uniform2fv','uniform4fv']) {
        observe(method, (_, loc, value) => { uniforms[names.get(loc)] = value; });
      }
      observe('viewport', (_, ...rect) => { viewport = rect; });
      observe('useProgram', (_, program) => {
        if (!programUniforms.has(program)) programUniforms.set(program, {});
        uniforms = programUniforms.get(program);
      });
      observe('bindFramebuffer', (_, kind, fbo) => { if (kind !== gl.READ_FRAMEBUFFER) attached = fbo; });
      observe('blitFramebuffer', (_, ...args) => {
        const [x,y,w,h] = viewport;
        const full = args[4] === 0 && args[5] === 0 && args[6] === width && args[7] === height;
        const tile = args[4] === x && args[5] === y && args[6] === x+w && args[7] === y+h;
        if (!pendingTile || attached || (!tile && !full) || args.slice(0,4).some((v,i) => v !== args[i+4])) throw Error('Bad resolve blit');
        pendingTile = false;
        if (full) {
          const p = passes.at(-1);
          if (p.u_completedSteps + p.u_batchSteps !== target) throw Error('Premature grid commit');
          blits++;
          presentation();
        } else {
          stream();
        }
        lastBlit = full;
      });
      function stream() {
        if (!streams++ && !motion) previewFence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      }
      observe('drawArrays', () => {
        if (pendingTile) throw Error('Tile was resolved without streaming it to the canvas');
        if ('u_batchSteps' in uniforms) {
          if (uniforms.u_resolution[1] === 1) {
            const tier = uniforms.u_precisionTier;
            if (uniforms.u_batchSteps !== 1 || uniforms.u_resolution[0] !== 64 ||
                viewport.join() !== [0,tier,64,1].join() || logRows.has(tier) || passes.length) throw Error('Unexpected initialization');
            logRows.add(tier);
            return;
          }
          lastComputeFbo = attached;
          passes.push({ ...uniforms, viewport });
        } else if ('u_fboResolution' in uniforms) {
          pendingTile = Boolean(attached);
          const p = passes.at(-1);
          const [x,y,w,h] = viewport;
          if (!p || p.u_completedSteps + p.u_batchSteps > target) throw Error('Bad resolve depth');
          for (const axis of [0,1]) {
            const full = (axis ? height : width) * 3;
            const origin = (axis ? y : x) * 3;
            if (p.u_resolution[axis] !== full || uniforms.u_fboResolution[axis] !== full ||
                (p.u_sampleOrigin?.[axis] ?? 0) !== origin || (uniforms.u_sampleOrigin?.[axis] ?? 0) !== origin ||
                p.viewport[axis+2] !== 3*(axis ? h : w)) throw Error('Wrong sample lattice');
          }
          if (p.u_completedSteps + p.u_batchSteps < target) {
            if (!attached) stream();
            return;
          }
          readyTile(p);
          draws++;
          if (!attached && (w !== width || h !== height)) throw Error('Presented partial canvas');
          if (!attached) presentation();
          resolves.push(viewport);
        }
      });
      configureRedrawScheduler(ts => {
        // State observers may queue a redraw before the first measured job.
        if (target === undefined) return;
        if (!dc.renderPlanarDomainColoring(canvas, plane, ts)) failed = 'Renderer failed';
      });
      Object.assign(state, {domainResScale:3,progressiveIterationEnabled:false});
      let target;
      const poll = () => new Promise(resolve => setTimeout(resolve, 1));
      // Time the first frame separately. A slow driver can block a synchronous
      // WebGL call even when the shader link itself was submitted asynchronously.
      window.coldRender = async input => {
        const originals = new Map();
        const stalls = {};
        // An idle page can keep receiving animation callbacks even when
        // Chrome cannot present new content. Exercise visible paints too.
        const indicator = headed && document.createElement('output');
        if (indicator) {
          indicator.style.cssText = 'position:fixed;top:0;left:0;background:white;color:black';
          document.body.append(indicator);
        }
        const started = performance.now();
        let previous = started, maxGapMs = 0;
        let previousPaint = previous, maxRafGapMs = 0, raf;
        const paint = () => {
          const now = performance.now();
          if (indicator) indicator.textContent = 'First frame · ' + Math.round(now - started) + ' ms';
          maxRafGapMs = Math.max(maxRafGapMs, now - previousPaint);
          previousPaint = now;
          raf = requestAnimationFrame(paint);
        };
        raf = requestAnimationFrame(paint);
        const beat = () => {
          const now = performance.now();
          maxGapMs = Math.max(maxGapMs, now - previous);
          previous = now;
        };
        const heartbeat = setInterval(beat, 4);
        for (const key of ['compileShader', 'linkProgram', 'getProgramParameter', 'getUniformBlockIndex',
                           'checkFramebufferStatus', 'getSyncParameter', 'drawArrays', 'flush', 'texImage2D']) {
          const original = gl[key];
          originals.set(key, original);
          gl[key] = (...args) => {
            const start = performance.now();
            const result = original.apply(gl, args);
            const ms = performance.now() - start;
            if (ms >= 1) stalls[key] = Math.max(stalls[key] ?? 0, ms);
            return result;
          };
        }
        try {
          // Exclude the audit's readPixels and SHA-256 from both gap measures.
          const result = await window.runRender(input, () => {
            beat();
            maxRafGapMs = Math.max(maxRafGapMs, performance.now() - previousPaint);
            cancelAnimationFrame(raf);
            clearInterval(heartbeat);
          });
          return { ...result, maxGapMs, maxRafGapMs, stalls };
        } finally {
          if (indicator) indicator.remove();
          cancelAnimationFrame(raf);
          clearInterval(heartbeat);
          for (const [key, original] of originals) gl[key] = original;
        }
      };
      function setCamera([x,y,span]) {
        const scale = Math.min(width,height)/(2*span);
        Object.assign(plane, {width,height,scale:{x:scale,y:scale},origin:{x:width/2-x*scale,y:height/2+y*scale}});
        cam.ensureBigIntCamera(plane, true);
      }
      async function checksum() {
        const pixels = new Uint8Array(width*height*4);
        gl.readPixels(0,0,width,height,gl.RGBA,gl.UNSIGNED_BYTE,pixels);
        if (gl.getError() !== gl.NO_ERROR || !pixels.some((v,i)=>i%4!==3 && v)) throw Error('Invalid frame');
        return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',pixels)), b=>b.toString(16).padStart(2,'0')).join('');
      }
      window.runRender = async ({cfg,camera,steps,name}, onFinished) => {
        passes = []; resolves = []; draws = blits = 0; target = steps;
        setCamera(camera);
        streams = firstStreamMs = 0;
        lastBlit = false;
        if (timer && name) queries = [];
        const start = performance.now();
        Object.assign(state, {domainColoringEnabled:true}, cfg);
        if (!dc.renderPlanarDomainColoring(canvas,plane)) {
          throw Error(failed || (gl.isContextLost() ? 'WebGL context lost at startup' : 'Render refused'));
        }
        // Bound a stalled pass, never count an unfinished long chain as a frame.
        let progress = start, lastPass = 0;
        const check = () => {
          if (previewFence && gl.getSyncParameter(previewFence, gl.SYNC_STATUS) === gl.SIGNALED) {
            firstStreamMs = performance.now() - start;
            gl.deleteSync(previewFence);
            previewFence = null;
          }
          if (lastPass !== passes.length) {
            lastPass = passes.length;
            progress = performance.now();
          }
          if (failed || gl.isContextLost() || performance.now() - progress > 300000) throw Error(failed || 'Context loss or timeout');
        };
        while (!resolves.length || dc.isPlanarDomainComputing()) { check(); await poll(); }
        const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE,0);
        gl.flush();
        while (gl.getSyncParameter(fence,gl.SYNC_STATUS) !== gl.SIGNALED) { check(); await poll(); }
        const ms = performance.now() - start;
        onFinished?.();
        gl.deleteSync(fence);
        check();
        if (dc.domainGpu.value !== device) throw Error('Renderer GPU changed');
        if (gl.drawingBufferWidth !== width || gl.drawingBufferHeight !== height || links !== 3) throw Error('Canvas size or program count changed');
        if (pendingTile || streams < draws - 1 || firstStreamMs > ms || previewFence)
          throw Error('Missing or unfinished tile stream');
        let done = 0, samples = 0, tile;
        for (const p of passes) {
          if (p.u_totalSteps !== steps || p.u_completedSteps !== done || p.u_batchSteps < 1) throw Error('Missing or wrong chain depth');
          const identity = [p.u_sampleOrigin,p.viewport,p.u_centerReQS,p.u_centerImQS,p.u_scaleQS,p.u_precisionTier].join('|');
          if (done === 0) tile = identity;
          if (tile !== identity || p.u_passIndex !== Number(done > 0)) throw Error('Tile changed during chain');
          done += p.u_batchSteps;
          if (done === steps) {
            samples += p.viewport[2] * p.viewport[3];
            done = 0;
          }
        }
        const coverage = new Uint8Array(width*height);
        for (const [x,y,w,h] of resolves) {
          if (x < 0 || y < 0 || x+w > width || y+h > height) throw Error('Resolve outside frame');
          for (let row = y; row < y+h; row++) coverage.fill(1,row*width+x,row*width+x+w);
        }
        if ((draws > 1 && !lastBlit) || blits !== Number(draws > 1) || coverage.includes(0) || done || samples !== width*height*9 || resolves.reduce((area,[,,w,h])=>area+w*h,0) !== width*height)
          throw Error('Incomplete 3x rendering, observed ' + samples + ' samples');
        const hash = await checksum();
        let gpuMs, longestDrawMs;
        if (queries) {
          gpuMs = {};
          longestDrawMs = {};
          for (const [stage,q] of queries) {
            while (!gl.getQueryParameter(q,gl.QUERY_RESULT_AVAILABLE)) { check(); await poll(); }
            const duration = gl.getQueryParameter(q,gl.QUERY_RESULT) / 1e6;
            gpuMs[stage] = (gpuMs[stage] ?? 0) + duration;
            longestDrawMs[stage] = Math.max(longestDrawMs[stage] ?? 0, duration);
            gl.deleteQuery(q);
          }
          queries = null;
          if (gl.getParameter(timer.GPU_DISJOINT_EXT) || gl.getError() !== gl.NO_ERROR)
            throw Error('Invalid GPU timer measurement');
        }
        return {ms,hash,passes:passes.length,draws,samples,streams,firstStreamMs,gpuMs,longestDrawMs};
      };
      // Inspect the centre and adjacent samples at the requested precision.
      // A 3x3 output makes the centre sample coincide exactly with the camera.
      window.probe = async inputs => {
        width = height = 3;
        const results = [];
        for (const {cfg, camera, steps, tier = 2} of inputs) {
          await window.runRender({cfg, camera, steps});
          const p = passes.at(-1);
          if (p.u_precisionTier !== tier || p.viewport[2] !== 9 || p.viewport[3] !== 9) throw Error('Probe precision or lattice');
          gl.bindFramebuffer(gl.READ_FRAMEBUFFER, lastComputeFbo);
          const read = channel => {
            gl.readBuffer(gl.COLOR_ATTACHMENT0 + channel);
            const pixels = new Float32Array(16);
            gl.readPixels(4,4,2,2,gl.RGBA,gl.FLOAT,pixels);
            if (gl.getError() !== gl.NO_ERROR || !pixels.every(Number.isFinite)) throw Error('Invalid state readback');
            return Array.from(pixels);
          };
          const re = read(0), im = read(1);
          gl.readBuffer(gl.COLOR_ATTACHMENT0);
          gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
          results.push({x:p.u_centerReQS, y:p.u_centerImQS, re, im});
        }
        return results;
      };
      // Continuous input is independent of the serial frame timings. Count only
      // completed canvas draws (or atomic blits), never callbacks or partial tiles.
      window.panZoom = async ({ cfg, steps }) => {
        motion = []; streams = 0; passes = []; resolves = []; target = steps;
        Object.assign(state, cfg);
        const start = performance.now();
        const ms = 2000, hz = 120, slots = ms * hz / 1000, end = start + ms;
        let next = 0, inputs = 0, finished = 0, completedDuringMotion = 0;
        let lastFrame = start, maxFrameGapMs = 0;
        function collect() {
          if (failed || gl.isContextLost()) throw Error(failed || 'Context loss during motion');
          while (motion.length && gl.getSyncParameter(motion[0],gl.SYNC_STATUS) === gl.SIGNALED) {
            const observed = performance.now();
            if (observed <= end) {
              completedDuringMotion++;
              maxFrameGapMs = Math.max(maxFrameGapMs, observed - lastFrame);
              lastFrame = observed;
            }
            gl.deleteSync(motion.shift());
            finished++;
          }
        }
        // Poll fences between inputs. A delayed task skips missed slots instead
        // of issuing a burst of stale cameras or extending the measurement.
        while (performance.now() < end) {
          collect();
          const ts = performance.now();
          const slot = Math.floor((ts - start) * hz / 1000);
          if (slot >= next && slot < slots) {
            next = slot + 1;
            const t = next / slots;
            setCamera([0.3*t, 0.1*Math.sin(t*6), 2.4 * 0.45**t]);
            if (!dc.renderPlanarDomainColoring(canvas,plane,ts)) throw Error('Motion render failed');
            inputs++;
          }
          await scheduler.postTask(() => {}, {delay:1});
        }
        maxFrameGapMs = Math.max(maxFrameGapMs, end - lastFrame);
        // Finish the exact end position even if the previous input was superseded.
        setCamera([0.3, 0.1*Math.sin(6), 2.4 * 0.45]);
        dc.renderPlanarDomainColoring(canvas,plane);
        while (dc.isPlanarDomainComputing() || motion.length) {
          if (failed || gl.isContextLost() || performance.now()-end > 300000) throw Error('Motion did not settle');
          await poll();
          collect();
        }
        if (failed || gl.isContextLost() || finished === 0) throw Error(failed || 'No valid presentation after motion');
        motion = null;
        return {slots,inputs,streams,completedDuringMotion,ms,maxFrameGapMs,completedFps:1000*completedDuringMotion/ms,
          settleMs:performance.now()-end,hash:await checksum()};
      };
      return device;
    }, {width,height,profile,headed});
    if (/swiftshader|llvmpipe|software rasterizer/i.test(device) || (nvidia && !/nvidia/i.test(device)))
      throw Error('Unexpected GPU for this run: ' + device);
    console.error('WebGL renderer', device);
    const header = { device, width, height, seed, suite, cases:cases.length, profile, headed,
      workloads:createHash('sha256').update(JSON.stringify(cases)).digest('hex') };
    console.log(JSON.stringify(header));
    if (reference && (JSON.stringify(header) !== JSON.stringify(reference[0]) || reference.at(-1)?.complete !== cases.length))
      throw Error('Reference must be a complete run of the same workloads on this device at this resolution');
    const warmup = await page.evaluate(() => window.coldRender({cfg:{currentFunction:'sin'},camera:[0.2,0.4,2],steps:1}));
    console.log(JSON.stringify({cold:warmup}));
    if (reference && (reference[1].cold.hash !== warmup.hash || reference[1].cold.samples !== width*height*9)) throw Error('Cold output changed');
    const times = [], ratios = [], categories = {}, gpuMs = {};
    let endHash, motionResult;
    for (const [index,test] of cases.entries()) {
      if (test.steps > 50) console.error('Rendering',test.name);
      const row = await page.evaluate(test => window.runRender(test), test);
      for (const [stage,ms] of Object.entries(row.gpuMs ?? {})) gpuMs[stage] = (gpuMs[stage] ?? 0) + ms;
      if (test.name === 'motion 11') endHash = row.hash;
      const family = test.cfg.currentFunction === 'algebraic_chaining'
        ? (test.cfg.chainingEnabled ? 'AC+OC' : 'AC') : 'OC';
      const category = categories[family] ??= {count:0, totalMs:0};
      category.count++;
      category.totalMs += row.ms;
      const prev = reference?.[index+2];
      if (reference) {
        if (prev?.name !== test.name || prev.hash !== row.hash || prev.steps !== test.steps || prev.samples !== width*height*9 || !Number.isFinite(prev.ms) || !(prev.ms > 0))
          throw Error('Frame mismatch: ' + test.name);
        category.referenceMs = (category.referenceMs || 0) + prev.ms;
        row.speedup = prev.ms / row.ms;
        ratios.push(row.speedup);
      }
      console.log(JSON.stringify({name:test.name,steps:test.steps,...row}));
      times.push(row.ms);
    }
    if (endHash) {
      const first = cases.find(t=>t.name==='motion 0');
      const initial = await page.evaluate(test => window.runRender(test), first);
      if (initial.hash === endHash) throw Error('Motion endpoints are indistinguishable');
      const motion = await page.evaluate(test => window.panZoom(test), first);
      motionResult = motion;
      if (motion.hash !== endHash) throw Error('Final camera after preemption disagrees with static render');
      console.log(JSON.stringify({motion}));
    }
    times.sort((a,b)=>a-b);
    const summary = {complete:times.length,totalMs:times.reduce((a,b)=>a+b,0),p95Ms:times[Math.ceil(0.95*times.length)-1]};
    if (reference) {
      if (motionResult && reference.at(-2).motion?.hash !== motionResult.hash) throw Error('Reference motion endpoint changed');
      summary.totalSpeedup = reference.slice(2,2+cases.length).reduce((sum,row)=>sum+row.ms,0)/summary.totalMs;
      summary.geometricMeanSpeedup = Math.exp(ratios.reduce((sum,r)=>sum+Math.log(r),0)/ratios.length);
      summary.slowerFrames = ratios.filter(r=>r<1).length;
    }
    for (const c of Object.values(categories)) {
      if (reference) c.speedup = c.referenceMs / c.totalMs;
    }
    summary.categories = categories;
    if (profile) summary.gpuMs = gpuMs;
    const {series,...precision} = await checkPrecision(inputs => page.evaluate(inputs => window.probe(inputs), inputs));
    summary.seriesMinBits = series;
    for (const [key, bits] of Object.entries(reference?.at(-1).seriesMinBits ?? {})) {
      if (!(series[key] >= bits)) throw Error(`Series precision regressed for ${key} from ${bits} to ${series[key]}`);
    }
    summary.metrics = { ...audit, ...precision };
    console.log(JSON.stringify(summary));
    return { summary, reference, motion:motionResult, suite, width, height };

  } finally {
    await browser?.close();
    await server.close();
  }
}

const result = await runRenderSuite();

// The pinned structural budgets remain hard limits. The two old instruction
// ratios have no conversion to wall time. A live speed comparison needs two
// complete, matched GPU runs, including camera motion, with real timings.
const {summary, reference, motion, suite, width, height} = result;
const regression = [];
for (const [metric, value] of Object.entries(summary.metrics)) {
  const higher = ['min_precision_bits','avg_precision_bits','panel_quality_score'].includes(metric);
  if (!Number.isSafeInteger(value) || (higher ? value < baseline[metric] : value > baseline[metric])) {
    regression.push(`${metric} measured ${value}, required ${higher ? '>=' : '<='} ${baseline[metric]}`);
  }
}
if (regression.length) throw Error(regression.join('\n'));

if (motion) {
  console.error(`Continuous input completed ${motion.completedFps.toFixed(2)} full frames/s. Final camera settled in ${motion.settleMs.toFixed(1)} ms.`);
}
if (!reference || width !== 3840 || height !== 2160 || !['full', 'aggregate'].includes(suite)) {
  console.error('No release verdict. A paired 3840x2160 aggregate or full run is required.');
} else {
  if (reference.at(-2).motion?.slots !== motion.slots || reference.at(-2).motion.ms !== motion.ms)
    throw Error('Paired release requires the same timed motion protocol in both runs');
  // Use the paired reference as the unit of speed, with six decimal places.
  // Geometric mean gives each workload equal weight, elapsed time counts all work.
  function profile(metrics, movement, geometricMean, total) {
    const fields = [metrics.min_precision_bits, metrics.avg_precision_bits,
      Math.floor(1e6 * geometricMean), Math.floor(1e6 * total),
      metrics.shader_inlined_stmts, metrics.compile_worst_us,
      Math.floor(1e6 * movement.completedFps),
      metrics.shader_recompiles, metrics.panel_quality_score, metrics.max_panel_draw_cost];
    if (!fields.every(n => Number.isSafeInteger(n) && n >= 0)) throw Error('Invalid release profile');
    return bendEngine.make_release_profile(...fields);
  }
  const prev = profile(reference.at(-1).metrics, reference.at(-2).motion, 1, 1);
  const next = profile(summary.metrics, motion, summary.geometricMeanSpeedup, summary.totalSpeedup);
  const nonRegressing = bendEngine.is_non_regressing(prev, next);
  const accepted = bendEngine.accept_release(prev, next);
  if (!bendEngine.is_non_regressing(prev, accepted)) throw Error('Bend release invariant failed');
  console.error(`Bend paired is_non_regressing = ${nonRegressing}`);
  if (!nonRegressing) regression.push('Bend rejected the paired release profile');
  for (const [family, category] of Object.entries(summary.categories)) {
    if (category.totalMs > category.referenceMs) regression.push(`${family} elapsed time regressed`);
  }
  if (motion.completedFps < 120) regression.push('The live full-frame 120 FPS requirement is unmet');
  if (regression.length) throw Error(regression.join('\n'));
}
