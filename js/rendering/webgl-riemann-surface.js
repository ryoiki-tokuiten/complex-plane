import { state, zPlaneParams, getEffectiveChainCount } from '../store/state.js';
import { getCanvasBackgroundColor } from '../frontend/theme.js';
import { computeTaylorSeriesCoefficients } from '../native/map-runtime.js';
import { ZETA_REFLECTION_POINT_RE } from '../constants/numerical.js';
import {
  buildComplexMathLibraryGLSL,
  createWebGLProgramShared,
  getWebGLFunctionIdShared,
  WebGLProgramPipeline
} from './webgl-shared.js';
import {
  buildDynamicAggregateGLSL,
  dynamicAggregateGLSLSignature,
  isDynamicAggregateGLSLActive,
  createGlslExpressionHelpers
} from '../math/expression/glsl.js';
import {
  BC_OP,
  BC_LIMITS,
  compileStateToBytecode,
  bytecodeSignature
} from '../math/expression/gpu-bytecode.js';
import {
  getBranchWindowLabel,
  getSurfaceComponentLabel,
  getVisibleBranchIndices,
  baseExpressionHasBranches
} from '../analysis/riemann-surface.js';
import { orbitColoringModeId } from '../constants/rendering.js';
import { createDomainPaletteGlslSource, getDomainPaletteShaderId } from '../constants/domain-palettes.js';
import {
  DOMAIN_DYNAMICS_GLSL,
  DOMAIN_DYNAMICS_MAX_CHAIN_LENGTH,
  normalizeDomainDynamicsChainCount
} from '../constants/domain-dynamics.js';
import {
  requireVisibleViewport,
  requireFiniteComplex,
  requireFiniteNumber,
  requireInteger
} from '../utils/numeric-contracts.js';
import { publishRiemannSurfaceHud } from '../frontend/ui-state.js';

const DEFAULT_CAMERA = Object.freeze({ rotX: -0.82, rotY: 0.62, distance: 3.8 });
const LIMITS = Object.freeze({
  minStage: 1,
  maxStage: DOMAIN_DYNAMICS_MAX_CHAIN_LENGTH,
  minResolution: 42,
  maxResolution: 1024,
  resolutionBase: 256,
  resolutionScale: 16,
  minDistance: 0.001,
  maxDistance: 100,
  maxPixelRatio: 4,
  branchCutPixels: 0.8,
  minBranchCutWidth: 1e-7,
  minHeightClip: 1e-7
});
const CHAIN_MODE_IDS = Object.freeze({ recursion: 1, zero_seed: 2 });
const SURFACE_COMPONENT_IDS = Object.freeze({ real: 1, imaginary: 2, magnitude: 3, phase: 4 });
const TAYLOR_MAX_ORDER = 15;
const TAYLOR_COEFFICIENT_COUNT = TAYLOR_MAX_ORDER + 1;
const SURFACE_PALETTE_GLSL = createDomainPaletteGlslSource('surfacePaletteColor');
const ZERO_COMPLEX = Object.freeze({ re: 0, im: 0 });
const UNIVERSAL_SIGNATURE = 'RIEMANN_UNIVERSAL';

// std140 UBO layout for Riemann Surface shared GPU Stack Bytecode VM:
// ivec4 u_bcMeta (4 words) + ivec4 u_bcInstr[MAX_OPS] + vec4 u_bcConst[MAX_CONSTS]
const RIEMANN_BC_UBO_WORDS = 4 + BC_LIMITS.MAX_OPS * 4 + BC_LIMITS.MAX_CONSTS * 4;
const RIEMANN_BC_UBO_BYTES = RIEMANN_BC_UBO_WORDS * 4;
const RIEMANN_BC_OFF = Object.freeze({
  META: 0,
  INSTR: 4,
  CONST: 4 + BC_LIMITS.MAX_OPS * 4
});

const UNIFORM_NAMES = Object.freeze({
  uViewBounds: 'u_viewBounds',
  uModelView: 'u_modelView',
  uProjection: 'u_projection',
  uFunctionParams: 'u_functionParams',
  uMobiusAB: 'u_mobiusAB',
  uMobiusCD: 'u_mobiusCD',
  uIntParams: 'u_intParams',
  uRenderParams: 'u_renderParams',
  uDomainParams: 'u_domainParams',
  uDomainIntParams: 'u_domainIntParams',
  uBranchParams: 'u_branchParams',
  uChainSeed: 'u_chainSeed',
  uTaylorCenter: 'u_taylorCenter',
  uExpBase: 'u_expBase',
  uLogBase: 'u_logBase',
  uBesselOrder: 'u_besselOrder',
  uBranchCutAngle: 'u_branchCutAngle',
  uContourParams: 'u_contourParams'
});

const PACKED_SURFACE_UNIFORMS_GLSL = `layout(std140) uniform RiemannBytecodeBlock {
  ivec4 u_bcMeta;
  ivec4 u_bcInstr[${BC_LIMITS.MAX_OPS}];
  vec4 u_bcConst[${BC_LIMITS.MAX_CONSTS}];
};
uniform vec4 u_functionParams;
uniform vec4 u_mobiusAB;
uniform vec4 u_mobiusCD;
uniform vec4 u_intParams;
uniform vec4 u_renderParams;
uniform vec4 u_domainParams;
uniform vec4 u_domainIntParams;
uniform vec4 u_branchParams;
uniform vec4 u_contourParams;
uniform vec2 u_polyCoeffs[11];
uniform vec2 u_chainSeed;
uniform vec2 u_taylorCenter;
uniform vec2 u_taylorCoefficients[${TAYLOR_COEFFICIENT_COUNT}];
#define u_functionId u_functionParams.x
#define u_zetaContinuationEnabled u_functionParams.y
#define u_zetaReflectionBoundary u_functionParams.z
#define u_fracPower u_functionParams.w
#define u_mobiusA u_mobiusAB.xy
#define u_mobiusB u_mobiusAB.zw
#define u_mobiusC u_mobiusCD.xy
#define u_mobiusD u_mobiusCD.zw
#define u_polyDegree int(u_intParams.x)
#define u_stage int(u_intParams.y)
#define u_chainMode int(u_intParams.z)
#define u_surfaceComponent int(u_intParams.w)
#define u_derivativeMode u_renderParams.x
#define u_heightScale u_renderParams.y
#define u_heightClip u_renderParams.z
#define u_useTaylor u_renderParams.w
#define u_domainBrightness u_domainParams.x
#define u_domainContrast u_domainParams.y
#define u_domainSaturation u_domainParams.z
#define u_domainLightnessCycles u_domainParams.w
#define u_domainPalette int(u_domainIntParams.x)
#define u_chainCount int(u_domainIntParams.y)
#define u_taylorOrder int(u_domainIntParams.z)
#define u_orbitColoringMode int(u_domainIntParams.w)
#define u_branchIndex u_branchParams.x
#define u_branchCutWidth u_branchParams.y
#define u_sheetTint u_branchParams.z
#define u_wirePass u_branchParams.w
#define u_contoursEnabled u_contourParams.x
#define u_contourInterval u_contourParams.y
#define u_contourThickness u_contourParams.z
#define u_taylorRadiusSq u_contourParams.w`;

const EMPTY_DYNAMIC_AGGREGATE_GLSL = `bool evaluateDynamicAggregate(vec2 s, vec2 c, vec2 mA, vec2 mB, vec2 mC, vec2 mD, int polyDeg, vec2 polyCoeffs[11], float zetaCont, float zetaRefl, float fracPower, out vec2 mapped) { mapped = vec2(0.0); return false; }
bool evaluateDynamicAggregateOnSheet(vec2 s, vec2 c, float branchIndex, float branchCutWidth, vec2 mA, vec2 mB, vec2 mC, vec2 mD, int polyDeg, vec2 polyCoeffs[11], float zetaCont, float zetaRefl, float fracPower, out vec2 mapped) { mapped = vec2(0.0); return false; }`;

const GRID_DATA_CACHE = new Map();
const SHADER_LIBRARY_CACHE = new Map();
const DYNAMIC_VALIDATION_CACHE = new Map();

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const remember = (cache, key, val, limit) => {
  if (cache.size >= limit) cache.delete(cache.keys().next().value);
  cache.set(key, val);
  return val;
};

function buildRiemannBytecodeEvaluatorGLSL() {
  return `
vec2 complexPowIntSimple(vec2 z, int n) {
  if (n == 0) return vec2(1.0, 0.0);
  vec2 base = n < 0 ? complexDiv(vec2(1.0, 0.0), z) : z;
  int e = n < 0 ? -n : n;
  vec2 acc = vec2(1.0, 0.0);
  for (int bit = 0; bit < 8; bit++) {
    if (e <= 0) break;
    if ((e & 1) == 1) acc = complexMul(acc, base);
    e >>= 1;
    if (e > 0) base = complexMul(base, base);
  }
  return acc;
}`;
}

function buildSurfaceMathGLSL(appState, isDynamic) {
  const allFuncs = { usedFids: null, useZeta: true, useGamma: true, useBessel: true, usePoly: true };
  const dynamic = isDynamic
    ? buildDynamicAggregateGLSL(appState, fn => getWebGLFunctionIdShared(fn, true))
    : { source: '' };
  return `const int RIEMANN_SURFACE_MAX_ITER = ${DOMAIN_DYNAMICS_MAX_CHAIN_LENGTH};
${buildComplexMathLibraryGLSL(allFuncs)}
${DOMAIN_DYNAMICS_GLSL}
bool pointTouchesActiveBranchCut(vec2 z, float branchCutWidth) {
  if (branchCutWidth <= 0.0) return false;
  vec2 ray = vec2(cos(u_branchCutAngle), sin(u_branchCutAngle));
  vec2 rotated = vec2(dot(z, ray), -z.x * ray.y + z.y * ray.x);
  return rotated.x > 0.0 && abs(rotated.y) < branchCutWidth;
}
bool complexNaturalLnOnSheet(vec2 z, float branchIndex, float branchCutWidth, out vec2 value) {
  float magnitude = length(z);
  if (magnitude == 0.0 || pointTouchesActiveBranchCut(z, branchCutWidth)) return false;
  float argument = atan(z.y, z.x);
  if (argument > u_branchCutAngle) argument -= TWO_PI;
  if (argument <= u_branchCutAngle - TWO_PI) argument += TWO_PI;
  value = vec2(log(magnitude), argument + branchIndex * TWO_PI);
  return isFiniteVec2Compat(value);
}
bool complexLnOnSheet(vec2 z, float branchIndex, float branchCutWidth, out vec2 value) {
  if (!complexNaturalLnOnSheet(z, branchIndex, branchCutWidth, value)) return false;
  value = complexDiv(value, complexLn(u_logBase));
  return isFiniteVec2Compat(value);
}
${createGlslExpressionHelpers({ drawnBranchCuts: true })}
${dynamic.source || EMPTY_DYNAMIC_AGGREGATE_GLSL}
vec2 evaluateTaylorSurface(vec2 z, vec2 center, int order, vec2 coefficients[${TAYLOR_COEFFICIENT_COUNT}]) {
  vec2 delta = z - center; vec2 power = vec2(1.0, 0.0); vec2 sum = vec2(0.0);
  for (int i = 0; i <= ${TAYLOR_MAX_ORDER}; i++) { if (i <= order) sum += complexMul(coefficients[i], power); power = complexMul(power, delta); }
  return sum;
}
bool complexPowRealOnSheet(vec2 z, float exponent, float branchIndex, float branchCutWidth, out vec2 value) {
  if (dot(z, z) == 0.0) { if (exponent > 0.0) { value = vec2(0.0); return true; } if (exponent == 0.0) { value = vec2(1.0, 0.0); return true; } return false; }
  vec2 lg = vec2(0.0);
  if (!complexNaturalLnOnSheet(z, branchIndex, branchCutWidth, lg)) return false;
  value = complexExp(vec2(exponent * lg.x, exponent * lg.y));
  return isFiniteVec2Compat(value);
}
${buildRiemannBytecodeEvaluatorGLSL()}
bool evaluateBasicOnSheet(float functionId, vec2 z, float branchIndex, float branchCutWidth, vec2 mA, vec2 mB, vec2 mC, vec2 mD, int polyDeg, vec2 polyCoeffs[11], float zetaCont, float zetaRefl, float fracPower, out vec2 mapped) {
  float fId = floor(functionId + 0.5);
  if (abs(fId - 6.0) < 0.5) return complexLnOnSheet(z, branchIndex, branchCutWidth, mapped);
  if (abs(fId - 15.0) < 0.5) return complexPowRealOnSheet(z, fracPower, branchIndex, branchCutWidth, mapped);
  if (abs(fId - 18.0) < 0.5) { float p = mod(abs(branchIndex), 2.0) < 0.5 ? 1.0 : -1.0; mapped = p * complexArcsin(z) + vec2(branchIndex * PI, 0.0); return isFiniteVec2Compat(mapped); }
  if (abs(fId - 19.0) < 0.5) { mapped = complexArctan(z) + vec2(branchIndex * PI, 0.0); return isFiniteVec2Compat(mapped); }
  if (abs(fId - 21.0) < 0.5) { mapped = complexLogGamma(z) + vec2(0.0, branchIndex * TWO_PI); return isFiniteVec2Compat(mapped); }
  if (abs(fId - 22.0) < 0.5) { mapped = complexMul(complexBesselJ(z, u_besselOrder), complexExp(complexMul(vec2(0.0, branchIndex * TWO_PI), u_besselOrder))); return isFiniteVec2Compat(mapped); }
  return evaluateBasicFuncShared(fId, z, mA, mB, mC, mD, polyDeg, polyCoeffs, zetaCont, zetaRefl, fracPower, mapped);
}
bool evaluateSurfaceBase(vec2 z, vec2 c, float functionId, float branchIndex, float branchCutWidth, vec2 mA, vec2 mB, vec2 mC, vec2 mD, int polyDeg, vec2 polyCoeffs[11], float zetaCont, float zetaRefl, float fracPower, float useTaylor, vec2 taylorCenter, int taylorOrder, vec2 taylorCoefficients[${TAYLOR_COEFFICIENT_COUNT}], out vec2 mapped) {
  if (useTaylor > 0.5) {
    if (u_taylorRadiusSq > 0.0 && dot(z - taylorCenter, z - taylorCenter) > u_taylorRadiusSq) return false;
    mapped = evaluateTaylorSurface(z, taylorCenter, taylorOrder, taylorCoefficients);
    return isFiniteVec2Compat(mapped);
  }
  float fId = floor(functionId + 0.5);
  if (abs(fId - 17.0) < 0.5) return evaluateDynamicAggregateOnSheet(z, c, branchIndex, branchCutWidth, mA, mB, mC, mD, polyDeg, polyCoeffs, zetaCont, zetaRefl, fracPower, mapped);
  bool isBc = abs(fId - 16.0) < 0.5;
  int totalIters = isBc ? min(u_bcMeta.x, ${BC_LIMITS.MAX_OPS}) : 1;
  vec2 acc = z;
  vec2 zReg = z;
  vec2 s0 = vec2(0.0); vec2 s1 = vec2(0.0); vec2 s2 = vec2(0.0); vec2 s3 = vec2(0.0);
  vec2 s4 = vec2(0.0); vec2 s5 = vec2(0.0); vec2 s6 = vec2(0.0); vec2 s7 = vec2(0.0);
  int sp = 0;
  int hasAcc = isBc ? 0 : 1;
  vec2 tmp = vec2(0.0);

  for (int pc = 0; pc < ${BC_LIMITS.MAX_OPS}; pc++) {
    if (pc >= totalIters) break;
    float callFid = -1.0;
    float callZetaCont = zetaCont;

    if (!isBc) {
      callFid = fId;
    } else {
      ivec4 inst = u_bcInstr[pc];
      int op = inst.x;
      int arg = inst.y;
      if (op == ${BC_OP.PUSH_Z} || op == ${BC_OP.PUSH_C} || op == ${BC_OP.PUSH_CONST} || op == ${BC_OP.PUSH_Z_REG}) {
        if (hasAcc == 1) {
          if (sp == 0) s0 = acc;
          else if (sp == 1) s1 = acc;
          else if (sp == 2) s2 = acc;
          else if (sp == 3) s3 = acc;
          else if (sp == 4) s4 = acc;
          else if (sp == 5) s5 = acc;
          else if (sp == 6) s6 = acc;
          else s7 = acc;
          sp++;
        }
        if (op == ${BC_OP.PUSH_Z}) acc = z;
        else if (op == ${BC_OP.PUSH_C}) acc = c;
        else if (op == ${BC_OP.PUSH_Z_REG}) acc = zReg;
        else acc = u_bcConst[clamp(arg, 0, ${BC_LIMITS.MAX_CONSTS - 1})].xy;
        hasAcc = 1;
      } else if (op == ${BC_OP.STORE_Z_REG}) {
        zReg = acc;
        if (sp > 0) {
          sp--;
          if (sp == 0) acc = s0;
          else if (sp == 1) acc = s1;
          else if (sp == 2) acc = s2;
          else if (sp == 3) acc = s3;
          else if (sp == 4) acc = s4;
          else if (sp == 5) acc = s5;
          else if (sp == 6) acc = s6;
          else acc = s7;
        } else {
          hasAcc = 0;
        }
      } else if (op == ${BC_OP.ADD} || op == ${BC_OP.SUB} || op == ${BC_OP.MUL} || op == ${BC_OP.DIV} || op == ${BC_OP.POW_COMPLEX} || op == ${BC_OP.BESSEL_2}) {
        sp--;
        vec2 lhs = s0;
        if (sp == 1) lhs = s1;
        else if (sp == 2) lhs = s2;
        else if (sp == 3) lhs = s3;
        else if (sp == 4) lhs = s4;
        else if (sp == 5) lhs = s5;
        else if (sp == 6) lhs = s6;
        else if (sp == 7) lhs = s7;
        if (op == ${BC_OP.ADD}) acc = lhs + acc;
        else if (op == ${BC_OP.SUB}) acc = lhs - acc;
        else if (op == ${BC_OP.MUL}) acc = complexMul(lhs, acc);
        else if (op == ${BC_OP.DIV}) {
          if (dot(acc, acc) == 0.0) return false;
          acc = complexDiv(lhs, acc);
        } else if (op == ${BC_OP.POW_COMPLEX}) {
          if (abs(acc.y) < 1.0e-6) {
            bool isInt = abs(acc.x - floor(acc.x + 0.5)) < 1.0e-6;
            if (!complexPowRealOnSheet(lhs, acc.x, isInt ? 0.0 : branchIndex, isInt ? 0.0 : branchCutWidth, tmp)) return false;
            acc = tmp;
          } else {
            if (!complexNaturalLnOnSheet(lhs, branchIndex, branchCutWidth, tmp)) return false;
            acc = complexExp(complexMul(acc, tmp));
          }
        } else if (op == ${BC_OP.BESSEL_2}) {
          acc = complexMul(complexBesselJ(acc, lhs), complexExp(complexMul(vec2(0.0, branchIndex * TWO_PI), lhs)));
        }
      } else if (op == ${BC_OP.NEG}) {
        acc = -acc;
      } else if (op == ${BC_OP.SQ}) {
        acc = complexMul(acc, acc);
      } else if (op == ${BC_OP.RCP}) {
        if (dot(acc, acc) == 0.0) return false;
        acc = complexDiv(vec2(1.0, 0.0), acc);
      } else if (op == ${BC_OP.POW_INT}) {
        acc = complexPowIntSimple(acc, arg);
      } else if (op == ${BC_OP.COS}) { callFid = 1.0;
      } else if (op == ${BC_OP.SIN}) { callFid = 2.0;
      } else if (op == ${BC_OP.TAN}) { callFid = 3.0;
      } else if (op == ${BC_OP.SEC}) { callFid = 4.0;
      } else if (op == ${BC_OP.EXP_BASE}) { callFid = 5.0;
      } else if (op == ${BC_OP.LN_CONFIG}) { callFid = 6.0;
      } else if (op == ${BC_OP.MOBIUS}) { callFid = 8.0;
      } else if (op == ${BC_OP.POLYNOMIAL}) { callFid = 9.0;
      } else if (op == ${BC_OP.ZETA}) { callFid = 11.0; callZetaCont = 0.0;
      } else if (op == ${BC_OP.ZETA_AC}) { callFid = 11.0; callZetaCont = 1.0;
      } else if (op == ${BC_OP.SINH}) { callFid = 12.0;
      } else if (op == ${BC_OP.TANH}) { callFid = 14.0;
      } else if (op == ${BC_OP.POW_REAL_PARAM}) { callFid = 15.0;
      } else if (op == ${BC_OP.ASIN}) { callFid = 18.0;
      } else if (op == ${BC_OP.ATAN}) { callFid = 19.0;
      } else if (op == ${BC_OP.GAMMA}) { callFid = 20.0;
      } else if (op == ${BC_OP.LOGGAMMA}) { callFid = 21.0;
      } else if (op == ${BC_OP.BESSEL}) { callFid = 22.0;
      } else if (op == ${BC_OP.COSH}) {
        acc = complexCosh(acc);
      } else if (op == ${BC_OP.EXP}) {
        acc = complexExp(acc);
      } else if (op == ${BC_OP.SQRT}) {
        if (!complexPowRealOnSheet(acc, 0.5, branchIndex, branchCutWidth, tmp)) return false;
        acc = tmp;
      } else if (op == ${BC_OP.CONJ}) {
        acc = vec2(acc.x, -acc.y);
      } else if (op == ${BC_OP.ABS}) {
        acc = vec2(length(acc), 0.0);
      } else if (op == ${BC_OP.RE}) {
        acc = vec2(acc.x, 0.0);
      } else if (op == ${BC_OP.IM}) {
        acc = vec2(acc.y, 0.0);
      } else if (op == ${BC_OP.ARG}) {
        acc = vec2(atan(acc.y, acc.x), 0.0);
      } else if (op == ${BC_OP.LN}) {
        if (!complexNaturalLnOnSheet(acc, branchIndex, branchCutWidth, tmp)) return false;
        acc = tmp;
      } else if (op == ${BC_OP.TAYLOR}) {
        acc = evaluateTaylorSurface(acc, taylorCenter, taylorOrder, taylorCoefficients);
      }
    }

    if (callFid > 0.0) {
      if (!evaluateBasicOnSheet(callFid, acc, branchIndex, branchCutWidth, mA, mB, mC, mD, polyDeg, polyCoeffs, callZetaCont, zetaRefl, fracPower, tmp)) return false;
      acc = tmp;
    }
    if (hasAcc == 1 && !isFiniteVec2Compat(acc)) return false;
  }
  mapped = hasAcc == 1 ? acc : vec2(0.0);
  return isFiniteVec2Compat(mapped);
}
bool evaluateSurfaceStage(vec2 z, vec2 c, int stage, int chainMode, float functionId, float branchIndex, float branchCutWidth, vec2 mA, vec2 mB, vec2 mC, vec2 mD, int polyDeg, vec2 polyCoeffs[11], float zetaCont, float zetaRefl, float fracPower, float useTaylor, vec2 taylorCenter, int taylorOrder, vec2 taylorCoefficients[${TAYLOR_COEFFICIENT_COUNT}], out vec2 mapped) {
  mapped = (chainMode == 2) ? u_chainSeed : z;
  int totalIters = (chainMode == 2) ? stage : max(stage, 1);
  for (int i = 0; i < RIEMANN_SURFACE_MAX_ITER; i++) {
    if (i >= totalIters) break;
    if (!evaluateSurfaceBase(mapped, c, functionId, branchIndex, branchCutWidth, mA, mB, mC, mD, polyDeg, polyCoeffs, zetaCont, zetaRefl, fracPower, useTaylor, taylorCenter, taylorOrder, taylorCoefficients, mapped) || !isFiniteVec2Compat(mapped)) return false;
  }
  return isFiniteVec2Compat(mapped);
}`;
}

export function getRiemannProgramSignature(appState = state) {
  if (!appState || typeof appState !== 'object') {
    throw new TypeError('Riemann surface program generation requires application state.');
  }
  if (isDynamicAggregateGLSLActive(appState)) {
    return `RIEMANN_DYNAMIC:${dynamicAggregateGLSLSignature(appState)}`;
  }
  return UNIVERSAL_SIGNATURE;
}

function buildMathLibrary(appState, signature = getRiemannProgramSignature(appState)) {
  const cached = SHADER_LIBRARY_CACHE.get(signature);
  if (cached) return cached;
  const isDynamic = signature !== UNIVERSAL_SIGNATURE;
  return remember(SHADER_LIBRARY_CACHE, signature, buildSurfaceMathGLSL(appState, isDynamic), 32);
}

function buildVertexShader(appState, signature) {
  return `#version 300 es
precision highp float;
precision highp int;
in vec2 a_grid;
uniform vec4 u_viewBounds;
uniform mat4 u_modelView;
uniform mat4 u_projection;
${PACKED_SURFACE_UNIFORMS_GLSL}
out vec3 v_color;
out vec3 v_normal;
out vec3 v_viewPosition;
out float v_valid;
out vec2 v_z;
out float v_heightVal;
${buildMathLibrary(appState, signature)}
${SURFACE_PALETTE_GLSL}
float surfaceHeight(vec2 value) {
  if (u_surfaceComponent == 1) return value.x;
  if (u_surfaceComponent == 3) return length(value);
  if (u_surfaceComponent == 4) return atan(value.y, value.x);
  return value.y;
}
vec3 surfaceColor(vec2 value) {
  float hue = fract(atan(value.y, value.x) / TWO_PI + u_sheetTint);
  float tone = atan(domainDynamicsLogMagnitude(value) * (0.72 + max(0.05, u_domainLightnessCycles) * 0.28)) / 1.5707963267948966;
  float magL = u_domainLightnessCycles <= 0.0001 ? 0.5 : mix(0.34, 0.72, clamp(tone, 0.0, 1.0));
  float l = clamp((0.5 + (magL - 0.5) * u_domainContrast) * u_domainBrightness, 0.08, 0.92);
  vec3 c = surfacePaletteColor(u_domainPalette, hue);
  c = l < 0.5 ? c * (l / 0.5) : mix(c, vec3(1.0), (l - 0.5) / 0.5);
  return mix(vec3(dot(c, vec3(0.299, 0.587, 0.114))), c, clamp(u_domainSaturation, 0.0, 1.0));
}
bool mapSurfacePoint(vec2 z, out vec2 mapped, out float height) {
  if (pointTouchesActiveBranchCut(z, u_branchCutWidth)) return false;
  float h = 1.0e-3 * max(1.0, max(abs(z.x), abs(z.y)));
  vec2 rv = vec2(0.0);
  bool deriv = u_derivativeMode > 0.5;
  for (int d = 0; d < 2; d++) {
    vec2 zArg = deriv ? (z + vec2(d == 0 ? h : -h, 0.0)) : z;
    vec2 val = vec2(0.0);
    bool ok = evaluateSurfaceStage(zArg, zArg, u_stage, u_chainMode, u_functionId, u_branchIndex, u_branchCutWidth, u_mobiusA, u_mobiusB, u_mobiusC, u_mobiusD, u_polyDegree, u_polyCoeffs, u_zetaContinuationEnabled, u_zetaReflectionBoundary, u_fracPower, u_useTaylor, u_taylorCenter, u_taylorOrder, u_taylorCoefficients, val);
    if (!ok) return false;
    if (!deriv) {
      mapped = val;
      break;
    }
    if (d == 0) {
      rv = val;
    } else {
      mapped = (rv - val) / (2.0 * h);
    }
  }
  height = clamp(surfaceHeight(mapped) / max(u_heightClip, 1.0e-4), -1.0, 1.0) * u_heightScale;
  return isFiniteFloatCompat(height);
}
void main() {
  vec2 z = vec2(mix(u_viewBounds.x, u_viewBounds.y, a_grid.x), mix(u_viewBounds.z, u_viewBounds.w, a_grid.y));
  v_z = z;
  vec2 mapped = vec2(0.0); float height = 0.0;
  bool ok = mapSurfacePoint(z, mapped, height);
  vec4 vp = u_modelView * vec4(mix(-1.18, 1.18, a_grid.x), height, mix(-1.0, 1.0, a_grid.y), 1.0);
  v_viewPosition = vp.xyz;
  v_normal = normalize(mat3(u_modelView) * vec3(0.0, 1.0, 0.0));
  v_color = surfaceColor(mapped);
  v_valid = ok ? 1.0 : 0.0;
  v_heightVal = ok ? surfaceHeight(mapped) : 0.0;
  gl_Position = u_projection * vp;
}`;
}

function buildFragmentShader(appState, signature) {
  return `#version 300 es
precision highp float;
precision highp int;
${PACKED_SURFACE_UNIFORMS_GLSL}
in vec3 v_color;
in vec3 v_normal;
in vec3 v_viewPosition;
in float v_valid;
in vec2 v_z;
in float v_heightVal;
out vec4 outColor;
${buildMathLibrary(appState, signature)}
${SURFACE_PALETTE_GLSL}
vec4 applySurfaceTone(vec3 baseColor, float lightnessBase, float bf) {
  float l = clamp((0.5 + (lightnessBase - 0.5) * u_domainContrast) * u_domainBrightness * bf, 0.05, 0.95);
  vec3 lit = l < 0.5 ? baseColor * (l / 0.5) : mix(baseColor, vec3(1.0), (l - 0.5) / 0.5);
  return vec4(mix(vec3(dot(lit, vec3(0.299, 0.587, 0.114))), lit, clamp(u_domainSaturation, 0.0, 1.0)), 1.0);
}
vec4 dynamicsEscapeColor(float si, float bf) {
  float t = clamp(si / max(float(u_chainCount), 1.0), 0.0, 1.0);
  return applySurfaceTone(surfacePaletteColor(u_domainPalette, min(t, 0.9999)), 0.22 + 0.58 * pow(t, 0.65), bf);
}
vec4 dynamicsPhaseEventColor(vec2 v, float intensity, float bf) {
  return applySurfaceTone(surfacePaletteColor(u_domainPalette, fract(atan(v.y, v.x) / TWO_PI)), 0.24 + 0.58 * pow(clamp(intensity, 0.0, 1.0), 0.55), bf);
}
vec4 dynamicsValueColor(vec2 v, float bf) {
  float tone = atan(domainDynamicsLogMagnitude(v) * (0.72 + max(0.05, u_domainLightnessCycles) * 0.28)) / 1.5707963267948966;
  float lb = u_domainLightnessCycles <= 0.0001 ? 0.5 : mix(0.34, 0.72, clamp(tone, 0.0, 1.0));
  return applySurfaceTone(surfacePaletteColor(u_domainPalette, fract(atan(v.y, v.x) / TWO_PI)), lb, bf);
}
float convergenceIntensity(float it) { return 1.0 - clamp((it - 1.0) / max(float(u_chainCount), 1.0), 0.0, 1.0); }
vec4 iteratedDynamicsColor(vec2 param, int chainMode, float bf) {
  int om = u_orbitColoringMode;
  vec2 cur = chainMode == 2 ? u_chainSeed : param, lastF = cur, ev = cur;
  float si = float(u_chainCount), ei = float(u_chainCount);
  bool escaped = false, converged = false;
  for (int i = 0; i < RIEMANN_SURFACE_MAX_ITER; i++) {
    if (i >= u_chainCount) break;
    vec2 nxt = vec2(0.0);
    bool ok = evaluateSurfaceBase(cur, param, u_functionId, u_branchIndex, u_branchCutWidth, u_mobiusA, u_mobiusB, u_mobiusC, u_mobiusD, u_polyDegree, u_polyCoeffs, u_zetaContinuationEnabled, u_zetaReflectionBoundary, u_fracPower, u_useTaylor, u_taylorCenter, u_taylorOrder, u_taylorCoefficients, nxt);
    if (!ok || domainDynamicsEscapes(nxt)) {
      si = ok && isFiniteDomainDynamicsValue(nxt) ? domainDynamicsSmoothIteration(float(i), float(u_chainCount), nxt) : float(i) + 1.0;
      escaped = true; ev = ok && isFiniteDomainDynamicsValue(nxt) ? nxt : lastF; ei = float(i) + 1.0; break;
    }
    if (om == 2 && dot(nxt - cur, nxt - cur) <= 1.0e-14 * max(1.0, dot(nxt, nxt))) {
      converged = true; ev = nxt; ei = float(i) + 1.0; break;
    }
    cur = nxt; lastF = cur;
  }
  if (om == 1) return escaped ? dynamicsEscapeColor(si, bf) : vec4(0.0, 0.0, 0.0, 1.0);
  if (om == 2) return converged ? dynamicsPhaseEventColor(ev, convergenceIntensity(ei), bf) : vec4(0.0, 0.0, 0.0, 1.0);
  return dynamicsValueColor(cur, bf);
}
vec3 shadeSurface(vec3 color, vec3 normal, vec3 vp) {
  vec3 albedo = max(color, vec3(0.0)), viewDir = normalize(-vp);
  vec3 keyDir = vec3(0.565685, 0.707107, 0.424264), fillDir = vec3(-0.588348, 0.196116, -0.784465);
  float key = max(dot(normal, keyDir), 0.0), fill = max(dot(normal, fillDir), 0.0);
  float rim = 1.0 - max(dot(normal, viewDir), 0.0); rim *= rim;
  float h = max(dot(normal, normalize(keyDir + viewDir)), 0.0);
  h *= h; h *= h; h *= h; h *= h;
  vec3 lit = albedo * (0.16 + key * 1.18 + fill * 0.34) + vec3(1.0, 0.92, 0.82) * h * 0.82 + mix(albedo, vec3(0.42, 0.58, 0.92), 0.55) * rim * 0.28;
  lit *= mix(0.72, 1.0, smoothstep(-0.2, 0.85, normal.y));
  return lit / (lit + vec3(0.72));
}
void main() {
  if (v_valid < 0.995) discard;
  if (u_wirePass > 0.5) { outColor = vec4(mix(v_color, vec3(0.92, 0.88, 1.0), 0.7), 0.42); return; }
  vec3 baseColor = v_color;
  if (u_chainCount > 1 && u_orbitColoringMode != 0 && (u_chainMode == 1 || u_chainMode == 2)) {
    baseColor = iteratedDynamicsColor(v_z, u_chainMode, 1.0).rgb;
  }
  vec3 n = normalize(cross(dFdx(v_viewPosition), dFdy(v_viewPosition)));
  if (dot(n, normalize(v_normal)) < 0.0) n = -n;
  vec3 finalColor = shadeSurface(baseColor, n, v_viewPosition);
  if (u_contoursEnabled > 0.5) {
    float d = length(vec2(dFdx(v_heightVal), dFdy(v_heightVal)));
    if (d > 1.0e-6) {
      float iv = max(u_contourInterval, 1.0e-6);
      float dist = abs(v_heightVal / iv - floor(v_heightVal / iv + 0.5)) * iv / d;
      float line = 1.0 - smoothstep(max(0.0, u_contourThickness - 0.5), u_contourThickness + 0.5, dist);
      vec3 ink = dot(finalColor, vec3(0.2126, 0.7152, 0.0722)) < 0.45 ? vec3(0.96, 0.97, 1.0) : vec3(0.04, 0.05, 0.08);
      finalColor = mix(finalColor, ink, line * 0.85);
    }
  }
  outColor = vec4(finalColor, 0.88);
}`;
}

const CONTINUATION_VS = `#version 300 es
precision highp float;
in vec3 a_position;
uniform mat4 u_modelView;
uniform mat4 u_projection;
void main() { gl_Position = u_projection * u_modelView * vec4(a_position, 1.0); gl_PointSize = 6.0; }`;
const CONTINUATION_FS = `#version 300 es
precision highp float;
out vec4 outColor;
void main() { outColor = vec4(0.133, 0.827, 0.933, 1.0); }`;

function writeModelViewMatrix(out, cam) {
  const cx = Math.cos(cam.rotX), sx = Math.sin(cam.rotX), cy = Math.cos(cam.rotY), sy = Math.sin(cam.rotY);
  out.set([cy, sx * sy, -cx * sy, 0, 0, cx, sx, 0, sy, -sx * cy, cx * cy, 0, 0, -0.08, -cam.distance, 1]);
  return out;
}

function writeProjectionMatrix(out, canvas) {
  const f = 1 / Math.tan(Math.PI / 8), aspect = Math.max(canvas.width / Math.max(1, canvas.height), 1e-6);
  const near = 0.1, far = 30, ri = 1 / (near - far);
  out.set([f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, (near + far) * ri, -1, 0, 0, near * far * 2 * ri, 0]);
  return out;
}

function getGridData(resolution = LIMITS.resolutionBase) {
  const res = clamp(requireInteger(resolution, 'Riemann grid resolution'), LIMITS.minResolution, LIMITS.maxResolution);
  let data = GRID_DATA_CACHE.get(res);
  if (data) return data;

  const side = res + 1, inv = 1 / res;
  const IndexType = side * side > 0xffff ? Uint32Array : Uint16Array;
  const vertices = new Float32Array(side * side * 2);
  for (let y = 0, o = 0; y <= res; y++) {
    for (let x = 0; x <= res; x++, o += 2) { vertices[o] = x * inv; vertices[o + 1] = y * inv; }
  }
  const triangles = new IndexType(res * res * 6);
  for (let y = 0, o = 0; y < res; y++) {
    for (let x = 0; x < res; x++, o += 6) {
      const tl = y * side + x, bl = tl + side;
      triangles[o] = tl; triangles[o + 1] = bl; triangles[o + 2] = tl + 1;
      triangles[o + 3] = tl + 1; triangles[o + 4] = bl; triangles[o + 5] = bl + 1;
    }
  }
  const stride = Math.max(1, Math.round(res / 18));
  const lineCols = Math.floor(res / stride) + 1;
  const lines = new IndexType(lineCols * 2 * res * 2);
  let lo = 0;
  for (let x = 0; x <= res; x += stride) {
    for (let y = 0; y < res; y++, lo += 2) { lines[lo] = y * side + x; lines[lo + 1] = (y + 1) * side + x; }
  }
  for (let y = 0; y <= res; y += stride) {
    for (let x = 0; x < res; x++, lo += 2) { lines[lo] = y * side + x; lines[lo + 1] = y * side + x + 1; }
  }
  data = Object.freeze({ vertices, triangles, lines });
  GRID_DATA_CACHE.set(res, data);
  return data;
}

class RiemannSurfaceRenderer {
  constructor(baseCanvas) {
    const canvas = document.createElement('canvas');
    canvas.className = 'riemann-surface-canvas hidden';
    canvas.setAttribute('aria-label', 'Interactive GPU Riemann surface');
    const gl = canvas.getContext('webgl2', {
      antialias: true,
      alpha: false,
      depth: true,
      premultipliedAlpha: false,
      preserveDrawingBuffer: true,
      powerPreference: 'high-performance'
    });
    if (!gl) throw new Error('WebGL2 context unavailable for Riemann surface.');
    baseCanvas.parentElement.appendChild(canvas);

    this.baseCanvas = baseCanvas;
    this.canvas = canvas;
    this.gl = gl;
    this.pipeline = new WebGLProgramPipeline(gl);
    this.meshCache = new Map();
    this.bcUboBuf = new ArrayBuffer(RIEMANN_BC_UBO_BYTES);
    this.bcUboI32 = new Int32Array(this.bcUboBuf);
    this.bcUboF32 = new Float32Array(this.bcUboBuf);
    this.modelViewMatrix = new Float32Array(16);
    this.projectionMatrix = new Float32Array(16);
    this.polyCoeffData = new Float32Array(22);
    this.taylorCoeffData = new Float32Array(TAYLOR_COEFFICIENT_COUNT * 2);
    this.continuationData = new Float32Array(4096 * 3);
    this.frameOptions = { stage: 1, derivativeMode: 0 };
    this.camera = { ...DEFAULT_CAMERA };
    this.visible = false;
    this.contextLost = false;
    this.dragging = false;
    this.lastPointerX = 0;
    this.lastPointerY = 0;
    this.lastOptions = null;
    this.disposers = [];
    this.#resetGpuState();
    this.#installEvents();
    if (!this.#rebuildProgram()) {
      this.dispose();
      throw new Error('Failed to compile initial Riemann surface WebGL2 program.');
    }
  }

  #on(target, type, fn, opts) {
    target.addEventListener(type, fn, opts);
    this.disposers.push(() => target.removeEventListener(type, fn, opts));
  }

  #installEvents() {
    const endDrag = e => {
      this.dragging = false;
      if (e && this.canvas.hasPointerCapture?.(e.pointerId)) this.canvas.releasePointerCapture(e.pointerId);
    };
    this.#on(this.canvas, 'pointerdown', e => {
      this.dragging = true;
      this.lastPointerX = e.clientX;
      this.lastPointerY = e.clientY;
      this.canvas.setPointerCapture?.(e.pointerId);
    });
    this.#on(this.canvas, 'pointermove', e => {
      if (!this.dragging) return;
      this.camera.rotY += (e.clientX - this.lastPointerX) * 0.008;
      this.camera.rotX += (e.clientY - this.lastPointerY) * 0.008;
      this.lastPointerX = e.clientX;
      this.lastPointerY = e.clientY;
      this.modelViewDirty = true;
      this.draw();
    });
    this.#on(this.canvas, 'pointerup', endDrag);
    this.#on(this.canvas, 'pointercancel', endDrag);
    this.#on(this.canvas, 'wheel', e => {
      e.preventDefault();
      this.camera.distance = clamp(this.camera.distance * Math.exp(e.deltaY * 0.001), LIMITS.minDistance, LIMITS.maxDistance);
      this.modelViewDirty = true;
      this.draw();
    }, { passive: false });
    this.#on(this.canvas, 'webglcontextlost', e => { e.preventDefault(); this.contextLost = true; this.hide(); });
    this.#on(this.canvas, 'webglcontextrestored', () => {
      this.contextLost = false;
      this.pipeline = new WebGLProgramPipeline(this.gl);
      this.#resetGpuState();
      if (state.riemannSurfaceEnabled && this.lastOptions) {
        this.show();
        if (!this.draw()) this.hide();
      }
    });
  }

  #resetGpuState() {
    const gl = this.gl;
    this.meshCache.clear();
    this.pipeline?.dispose();
    this.pipeline = new WebGLProgramPipeline(gl);
    this.bcUbo = gl.createBuffer();
    gl.bindBufferBase(gl.UNIFORM_BUFFER, 0, this.bcUbo);
    gl.bufferData(gl.UNIFORM_BUFFER, this.bcUboBuf, gl.DYNAMIC_DRAW);
    this.program = this.locations = this.mesh = null;
    this.continuationProgram = this.continuationLocations = this.continuationBuffer = null;
    this.drawStateConfigured = false;
    this.activeProgram = this.boundGridMesh = this.boundGridProgram = this.programSignature = this.lastBcSig = null;
    this.forceUniformRefresh = this.modelViewDirty = this.projectionDirty = true;
    this.viewportWidth = this.viewportHeight = 0;
  }

  #buildLocations(gl, program) {
    const blockIdx = gl.getUniformBlockIndex(program, 'RiemannBytecodeBlock');
    if (blockIdx !== gl.INVALID_INDEX) {
      gl.uniformBlockBinding(program, blockIdx, 0);
    }
    const locations = { aGrid: gl.getAttribLocation(program, 'a_grid') };
    for (const [k, name] of Object.entries(UNIFORM_NAMES)) {
      locations[k] = gl.getUniformLocation(program, name);
    }
    locations.uPolyCoeffs = gl.getUniformLocation(program, 'u_polyCoeffs[0]');
    locations.uTaylorCoefficients = gl.getUniformLocation(program, 'u_taylorCoefficients[0]');
    return { program, locations };
  }

  #rebuildProgram(signature = getRiemannProgramSignature(state)) {
    const gl = this.gl;
    if (this.contextLost || gl.isContextLost()) { this.contextLost = true; return false; }
    const entry = this.pipeline.getOrCompileSync(
      signature,
      () => [buildVertexShader(state, signature), buildFragmentShader(state, signature)],
      (ctx, prog) => this.#buildLocations(ctx, prog)
    );
    if (!entry) return false;
    this.program = entry.program;
    this.locations = entry.locations;
    this.programSignature = signature;
    this.forceUniformRefresh = this.modelViewDirty = this.projectionDirty = true;
    this.boundGridMesh = this.boundGridProgram = this.activeProgram = null;
    return true;
  }

  #ensureMesh() {
    const res = clamp(
      LIMITS.resolutionBase + requireInteger(state.riemannSurfaceResolution, 'Riemann surface resolution') * LIMITS.resolutionScale,
      LIMITS.minResolution,
      LIMITS.maxResolution
    );
    if (this.mesh?.resolution === res) return true;
    let mesh = this.meshCache.get(res);
    if (!mesh) {
      const gl = this.gl;
      const { vertices, triangles, lines } = getGridData(res);
      const upload = (target, data) => {
        const buf = gl.createBuffer();
        if (!buf) return null;
        gl.bindBuffer(target, buf);
        gl.bufferData(target, data, gl.STATIC_DRAW);
        return buf;
      };
      const vb = upload(gl.ARRAY_BUFFER, vertices);
      const tb = upload(gl.ELEMENT_ARRAY_BUFFER, triangles);
      const lb = upload(gl.ELEMENT_ARRAY_BUFFER, lines);
      if (!vb || !tb || !lb) { gl.deleteBuffer(vb); gl.deleteBuffer(tb); gl.deleteBuffer(lb); return false; }
      mesh = {
        resolution: res,
        invResolution: 1 / res,
        vertexBuffer: vb,
        triangleBuffer: tb,
        lineBuffer: lb,
        triangleCount: triangles.length,
        triangleIndexType: triangles instanceof Uint32Array ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT,
        lineCount: lines.length,
        lineIndexType: lines instanceof Uint32Array ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT
      };
      this.meshCache.set(res, mesh);
    }
    this.mesh = mesh;
    return true;
  }

  #resize() {
    const parent = this.canvas.parentElement;
    if (!parent) return false;
    const dpr = clamp(window.devicePixelRatio || 1, 1, LIMITS.maxPixelRatio);
    const w = Math.max(1, Math.round(Math.max(1, parent.clientWidth || this.baseCanvas.width || 1) * dpr));
    const h = Math.max(1, Math.round(Math.max(1, parent.clientHeight || this.baseCanvas.height || 1) * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
      this.projectionDirty = true;
    }
    if (this.viewportWidth !== w || this.viewportHeight !== h) {
      this.gl.viewport(0, 0, w, h);
      this.viewportWidth = w;
      this.viewportHeight = h;
    }
    return true;
  }

  #uploadBytecodeUbo() {
    if (state.currentFunction !== 'algebraic_chaining' || isDynamicAggregateGLSLActive(state)) {
      return;
    }
    const bc = compileStateToBytecode(state, { taylorActive: false });
    const sig = bytecodeSignature(bc);
    if (sig === this.lastBcSig) return;
    this.lastBcSig = sig;
    this.bcUboI32[RIEMANN_BC_OFF.META] = bc.opCount;
    this.bcUboI32[RIEMANN_BC_OFF.META + 1] = bc.constCount;
    this.bcUboI32[RIEMANN_BC_OFF.META + 2] = 0;
    this.bcUboI32[RIEMANN_BC_OFF.META + 3] = 0;
    for (let i = 0; i < bc.opCount; i++) {
      const base = RIEMANN_BC_OFF.INSTR + i * 4;
      this.bcUboI32[base] = bc.ops[i];
      this.bcUboI32[base + 1] = bc.args[i];
      this.bcUboI32[base + 2] = 0;
      this.bcUboI32[base + 3] = 0;
    }
    for (let i = 0; i < bc.constCount; i++) {
      const base = RIEMANN_BC_OFF.CONST + i * 4;
      this.bcUboF32[base] = bc.constRe[i];
      this.bcUboF32[base + 1] = bc.constIm[i];
      this.bcUboF32[base + 2] = 0;
      this.bcUboF32[base + 3] = 0;
    }
    const gl = this.gl;
    gl.bindBufferBase(gl.UNIFORM_BUFFER, 0, this.bcUbo);
    gl.bufferSubData(gl.UNIFORM_BUFFER, 0, this.bcUboBuf);
  }

  #setUniforms(options) {
    const { gl, locations: loc, mesh } = this;
    requireVisibleViewport(zPlaneParams, 'Riemann surface viewport');
    const [xMin, xMax] = zPlaneParams.currentVisXRange;
    const [yMin, yMax] = zPlaneParams.currentVisYRange;
    this.branchCutScale = Math.min(Math.abs(xMax - xMin), Math.abs(yMax - yMin)) * mesh.invResolution * LIMITS.branchCutPixels;

    this.#uploadBytecodeUbo();

    gl.uniform4f(loc.uViewBounds, xMin, xMax, yMin, yMax);
    if (this.forceUniformRefresh || this.modelViewDirty) {
      gl.uniformMatrix4fv(loc.uModelView, false, writeModelViewMatrix(this.modelViewMatrix, this.camera));
      this.modelViewDirty = false;
    }
    if (this.forceUniformRefresh || this.projectionDirty) {
      gl.uniformMatrix4fv(loc.uProjection, false, writeProjectionMatrix(this.projectionMatrix, this.canvas));
      this.projectionDirty = false;
    }

    gl.uniform4f(
      loc.uFunctionParams,
      getWebGLFunctionIdShared(state.currentFunction),
      state.zetaContinuationEnabled ? 1 : 0,
      ZETA_REFLECTION_POINT_RE,
      requireFiniteNumber(state.fractionalPowerN, 'Riemann fractional power')
    );
    const expB = requireFiniteComplex(state.expBase, 'Riemann exponential base');
    const logB = requireFiniteComplex(state.logBase, 'Riemann logarithm base');
    const besO = requireFiniteComplex(state.besselOrder, 'Riemann Bessel order');
    gl.uniform2f(loc.uExpBase, expB.re, expB.im);
    gl.uniform2f(loc.uLogBase, logB.re, logB.im);
    gl.uniform2f(loc.uBesselOrder, besO.re, besO.im);
    gl.uniform1f(loc.uBranchCutAngle, requireFiniteNumber(state.branchCutAngle, 'Riemann branch-cut angle'));

    const mA = requireFiniteComplex(state.mobiusA, 'Riemann Möbius a');
    const mB = requireFiniteComplex(state.mobiusB, 'Riemann Möbius b');
    const mC = requireFiniteComplex(state.mobiusC, 'Riemann Möbius c');
    const mD = requireFiniteComplex(state.mobiusD, 'Riemann Möbius d');
    gl.uniform4f(loc.uMobiusAB, mA.re, mA.im, mB.re, mB.im);
    gl.uniform4f(loc.uMobiusCD, mC.re, mC.im, mD.re, mD.im);

    const degree = requireInteger(state.polynomialN, 'Riemann polynomial degree');
    if (!Array.isArray(state.polynomialCoeffs) || degree < 0 || degree > 10 || state.polynomialCoeffs.length !== degree + 1) {
      throw new Error('Riemann polynomial coefficients must exactly match the degree.');
    }
    for (let i = 0; i <= 10; i++) {
      const c = i <= degree ? requireFiniteComplex(state.polynomialCoeffs[i], `Riemann polynomial coefficient ${i}`) : ZERO_COMPLEX;
      this.polyCoeffData[i * 2] = c.re;
      this.polyCoeffData[i * 2 + 1] = c.im;
    }
    if (loc.uPolyCoeffs) gl.uniform2fv(loc.uPolyCoeffs, this.polyCoeffData);

    const tOrder = requireInteger(state.taylorSeriesOrder, 'Riemann Taylor order');
    if (tOrder < 0 || tOrder > TAYLOR_MAX_ORDER) throw new Error(`Riemann Taylor order must be between zero and ${TAYLOR_MAX_ORDER}.`);
    const tCoeffs = state.taylorSeriesEnabled && !isDynamicAggregateGLSLActive(state)
      ? computeTaylorSeriesCoefficients(state.currentFunction, state.taylorSeriesCenter, tOrder)
      : null;
    const useTaylor = Boolean(tCoeffs);
    const tCenter = requireFiniteComplex(state.taylorSeriesCenter, 'Riemann Taylor center');
    if (useTaylor) {
      if (!Array.isArray(tCoeffs) || tCoeffs.length < tOrder + 1) throw new Error('Native Taylor coefficient generation returned incomplete data.');
      gl.uniform2f(loc.uTaylorCenter, tCenter.re, tCenter.im);
      for (let i = 0; i < TAYLOR_COEFFICIENT_COUNT; i++) {
        const c = i <= tOrder ? requireFiniteComplex(tCoeffs[i], `Riemann Taylor coefficient ${i}`) : ZERO_COMPLEX;
        this.taylorCoeffData[i * 2] = c.re;
        this.taylorCoeffData[i * 2 + 1] = c.im;
      }
      if (loc.uTaylorCoefficients) gl.uniform2fv(loc.uTaylorCoefficients, this.taylorCoeffData);
    }

    const nums = [
      state.riemannSurfaceHeightScale, state.riemannSurfaceHeightClip, state.domainBrightness,
      state.domainContrast, state.domainSaturation, state.domainLightnessCycles,
      state.contourInterval, state.contourThickness
    ].map(Number);
    if (!nums.every(Number.isFinite)) throw new Error('Riemann surface rendering requires finite visual parameters.');
    const [hScale, hClip, bright, contrast, sat, cycles, cInt, cThick] = nums;

    const chaining = Boolean(state.chainingEnabled);
    const chainCount = chaining ? normalizeDomainDynamicsChainCount(getEffectiveChainCount(state)) : 1;
    const chainMode = chaining ? CHAIN_MODE_IDS[state.chainingMode] : 0;
    if (chaining && !chainMode) throw new Error(`Unsupported Riemann chain mode: ${state.chainingMode}.`);
    const seed = requireFiniteComplex(state.chainSeed ?? ZERO_COMPLEX, 'Riemann chain seed');
    gl.uniform2f(loc.uChainSeed, seed.re, seed.im);
    const surfComp = SURFACE_COMPONENT_IDS[state.riemannSurfaceComponent];
    if (!surfComp) throw new Error(`Unsupported Riemann surface component: ${state.riemannSurfaceComponent}.`);

    gl.uniform4f(loc.uIntParams, degree, options.stage, chainMode, surfComp);
    gl.uniform4f(loc.uRenderParams, options.derivativeMode, hScale, Math.max(LIMITS.minHeightClip, hClip), useTaylor ? 1 : 0);
    gl.uniform4f(loc.uDomainParams, bright, contrast, sat, cycles);
    gl.uniform4f(loc.uDomainIntParams, getDomainPaletteShaderId(state.domainPalette), chainCount, useTaylor ? tOrder : 0, chaining ? orbitColoringModeId(state.orbitColoringMode) : 0);
    const tRadius = Number(state.taylorSeriesConvergenceRadius);
    const tRadiusSq = useTaylor && Number.isFinite(tRadius) && tRadius > 0 ? tRadius * tRadius : 0.0;
    gl.uniform4f(loc.uContourParams, state.contoursEnabled ? 1.0 : 0.0, cInt, cThick, tRadiusSq);
  }

  #drawContinuationTrace() {
    const path = state.continuationPath, values = state.continuationValues;
    if (!Array.isArray(path) || path.length < 2) return;
    if (!Array.isArray(values)) throw new Error('Riemann continuation values must be an array.');
    requireVisibleViewport(zPlaneParams, 'Riemann continuation viewport');
    const [x0, x1] = zPlaneParams.currentVisXRange, [y0, y1] = zPlaneParams.currentVisYRange;
    const hClip = requireFiniteNumber(state.riemannSurfaceHeightClip, 'Riemann continuation height clip');
    const hScale = requireFiniteNumber(state.riemannSurfaceHeightScale, 'Riemann continuation height scale');

    let count = 0;
    for (let i = 0; i < path.length && count < this.continuationData.length / 3; i++) {
      const z = path[i], v = values[i];
      if (!Number.isFinite(v?.re) || !Number.isFinite(v?.im)) continue;
      const comp = state.riemannSurfaceComponent === 'real' ? v.re
        : state.riemannSurfaceComponent === 'magnitude' ? Math.hypot(v.re, v.im)
        : state.riemannSurfaceComponent === 'phase' ? Math.atan2(v.im, v.re) : v.im;
      this.continuationData[count * 3] = -1.18 + 2.36 * (z.re - x0) / (x1 - x0);
      this.continuationData[count * 3 + 1] = clamp(comp / hClip, -1, 1) * hScale + 0.012;
      this.continuationData[count * 3 + 2] = -1 + 2 * (z.im - y0) / (y1 - y0);
      count++;
    }
    if (count < 2) return;

    const gl = this.gl;
    if (!this.continuationProgram) {
      this.continuationProgram = createWebGLProgramShared(gl, CONTINUATION_VS, CONTINUATION_FS);
      this.continuationLocations = {
        aPosition: gl.getAttribLocation(this.continuationProgram, 'a_position'),
        uModelView: gl.getUniformLocation(this.continuationProgram, 'u_modelView'),
        uProjection: gl.getUniformLocation(this.continuationProgram, 'u_projection')
      };
      this.continuationBuffer = gl.createBuffer();
      if (!this.continuationBuffer) throw new Error('WebGL failed to allocate the continuation buffer.');
    }
    gl.useProgram(this.continuationProgram);
    this.activeProgram = this.continuationProgram;
    gl.uniformMatrix4fv(this.continuationLocations.uModelView, false, this.modelViewMatrix);
    gl.uniformMatrix4fv(this.continuationLocations.uProjection, false, this.projectionMatrix);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.continuationBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, this.continuationData.subarray(0, count * 3), gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(this.continuationLocations.aPosition);
    gl.vertexAttribPointer(this.continuationLocations.aPosition, 3, gl.FLOAT, false, 0, 0);
    gl.disable(gl.DEPTH_TEST);
    gl.lineWidth(3);
    gl.drawArrays(gl.LINE_STRIP, 0, count);
    gl.drawArrays(gl.POINTS, 0, count);
    gl.enable(gl.DEPTH_TEST);
    this.boundGridMesh = this.boundGridProgram = null;
  }

  draw(options = this.lastOptions, signature = getRiemannProgramSignature(state)) {
    if (!options || !this.visible) return false;
    if (this.contextLost || this.gl.isContextLost()) { this.contextLost = true; return false; }
    this.lastOptions = options;
    if (!this.#resize() || !(this.programSignature === signature || this.#rebuildProgram(signature)) || !this.#ensureMesh()) return false;

    const gl = this.gl, mesh = this.mesh, loc = this.locations;
    if (this.activeProgram !== this.program) { gl.useProgram(this.program); this.activeProgram = this.program; }
    if (!this.drawStateConfigured) {
      gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LEQUAL);
      gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.disable(gl.CULL_FACE);
      this.drawStateConfigured = true;
    }
    const hex = getCanvasBackgroundColor();
    gl.clearColor(parseInt(hex.slice(1, 3), 16) / 255, parseInt(hex.slice(3, 5), 16) / 255, parseInt(hex.slice(5, 7), 16) / 255, 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    if (this.boundGridMesh !== mesh || this.boundGridProgram !== this.program) {
      gl.bindBuffer(gl.ARRAY_BUFFER, mesh.vertexBuffer);
      gl.enableVertexAttribArray(loc.aGrid);
      gl.vertexAttribPointer(loc.aGrid, 2, gl.FLOAT, false, 0, 0);
      this.boundGridMesh = mesh;
      this.boundGridProgram = this.program;
    }
    this.#setUniforms(options);

    const hasBranches = baseExpressionHasBranches(state);
    const branchIndices = getVisibleBranchIndices(
      requireInteger(state.riemannSurfaceSheets, 'Riemann sheet count'),
      requireInteger(state.riemannSurfaceBranchCenter, 'Riemann branch center'),
      hasBranches
    );
    const cutWidth = hasBranches ? Math.max(LIMITS.minBranchCutWidth, this.branchCutScale) : 0;
    const tintStep = branchIndices.length > 1 ? 0.12 / branchIndices.length : 0;
    const wire = Boolean(state.riemannSurfaceWireframe);

    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, mesh.triangleBuffer);
    branchIndices.forEach((bIdx, sIdx) => {
      gl.uniform4f(loc.uBranchParams, bIdx, cutWidth, sIdx * tintStep, 0);
      gl.drawElements(gl.TRIANGLES, mesh.triangleCount, mesh.triangleIndexType, 0);
      if (wire) {
        gl.uniform4f(loc.uBranchParams, bIdx, cutWidth, sIdx * tintStep, 1);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, mesh.lineBuffer);
        gl.drawElements(gl.LINES, mesh.lineCount, mesh.lineIndexType, 0);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, mesh.triangleBuffer);
      }
    });
    this.#drawContinuationTrace();
    this.forceUniformRefresh = false;

    const stageLabel = state.chainingEnabled
      ? (state.progressiveIterationEnabled && state.chainCount > 1 ? `iteration ${options.stage}/${state.chainCount}` : `iteration ${options.stage}`)
      : 'output';
    const branchLabel = hasBranches ? getBranchWindowLabel(branchIndices) : 'single-valued sheet';
    publishRiemannSurfaceHud({ text: `${stageLabel} | ${getSurfaceComponentLabel(state.riemannSurfaceComponent)} | ${branchLabel}` });
    return true;
  }

  show() {
    if (this.visible) return;
    this.visible = true;
    this.canvas.classList.remove('hidden');
    publishRiemannSurfaceHud({ visible: true });
  }

  hide() {
    if (!this.visible) return;
    this.visible = false;
    this.canvas.classList.add('hidden');
    publishRiemannSurfaceHud({ visible: false });
  }

  resetCamera() {
    Object.assign(this.camera, DEFAULT_CAMERA);
    this.modelViewDirty = true;
    this.draw();
  }

  dispose() {
    while (this.disposers.length) this.disposers.pop()();
    const gl = this.gl;
    this.meshCache.forEach(m => { gl.deleteBuffer(m.vertexBuffer); gl.deleteBuffer(m.triangleBuffer); gl.deleteBuffer(m.lineBuffer); });
    this.meshCache.clear();
    this.pipeline?.dispose();
    if (this.bcUbo) gl.deleteBuffer(this.bcUbo);
    if (this.continuationProgram) gl.deleteProgram(this.continuationProgram);
    if (this.continuationBuffer) gl.deleteBuffer(this.continuationBuffer);
    this.canvas.remove();
    publishRiemannSurfaceHud({ visible: false, text: '' });
  }
}

const rendererByBase = new WeakMap();
const activeRenderers = new Set();

function disposeRenderer(baseCanvas) {
  const r = baseCanvas && rendererByBase.get(baseCanvas);
  if (!r) return;
  r.dispose();
  activeRenderers.delete(r);
  rendererByBase.delete(baseCanvas);
}

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => Array.from(activeRenderers).forEach(r => disposeRenderer(r.baseCanvas)), { once: true });
}

export function renderRiemannSurface(baseCanvas, options = {}) {
  if (!baseCanvas) throw new Error('Riemann surface rendering requires a target canvas.');
  const signature = getRiemannProgramSignature(state);
  if (isDynamicAggregateGLSLActive(state)) {
    let valid = DYNAMIC_VALIDATION_CACHE.get(signature);
    if (valid === undefined) {
      const dyn = buildDynamicAggregateGLSL(state, fn => getWebGLFunctionIdShared(fn, true));
      valid = remember(DYNAMIC_VALIDATION_CACHE, signature, Boolean(dyn.source && !dyn.error), 32);
    }
    if (!valid) throw new Error('The active dynamic aggregate cannot be compiled for the Riemann surface GPU pipeline.');
  }

  let renderer = rendererByBase.get(baseCanvas);
  if (!renderer) {
    if (!baseCanvas.parentElement) return false;
    renderer = new RiemannSurfaceRenderer(baseCanvas);
    rendererByBase.set(baseCanvas, renderer);
    activeRenderers.add(renderer);
  }
  renderer.show();
  const stage = requireInteger(options.stage, 'Riemann surface stage');
  if (stage < LIMITS.minStage || stage > LIMITS.maxStage) throw new Error(`Riemann surface stage must be between ${LIMITS.minStage} and ${LIMITS.maxStage}.`);
  renderer.frameOptions.stage = stage;
  renderer.frameOptions.derivativeMode = options.map?.presentation === 'derivative' ? 1 : 0;
  renderer.lastOptions = renderer.frameOptions;
  const rendered = renderer.draw(renderer.frameOptions, signature);
  if (!rendered) renderer.hide();
  return rendered;
}

export function hideRiemannSurface(baseCanvas) {
  baseCanvas && rendererByBase.get(baseCanvas)?.hide();
}

export function resetRiemannSurfaceViews() {
  activeRenderers.forEach(r => r.resetCamera());
}
