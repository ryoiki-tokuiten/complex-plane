import { signal } from '@preact/signals';
import bendEngine from './bend_engine.mjs';
import { state, context, subscribeState, zPlaneParams, getEffectiveChainCount } from '../store/state.js';
import { DOMAIN_DYNAMICS_MAX_CHAIN_LENGTH } from '../constants/domain-dynamics.js';
import { domainPalettes, getDomainPaletteStops } from '../constants/domain-palettes.js';
import { parseExpression } from '../math/expression/parser.js';
import {
    BC_OP,
    BC_LIMITS,
    compileAstToBytecode,
    compileStateToBytecode,
    bytecodeSignature,
    preprocessCustomExpression,
    unwrapGroup,
    getCallName,
    extractRealLiteral,
    isComplexBaseE,
    hasCustomBranchCut
} from '../math/expression/gpu-bytecode.js';
import { computeTaylorSeriesCoefficients } from '../native/map-runtime.js';
import { requireFiniteNumber } from '../utils/numeric-contracts.js';
import { requestDomainRedraw } from './redraw-scheduler.js';
import { WebGLProgramPipeline } from './webgl-shared.js';

// ============================================================================
// 1. 384-BIT / 115-DIGIT DETACHED-EXPONENT BIGINT + 96-BIT QUAD-SINGLE CAMERA
// ============================================================================
const f32 = Math.fround;
const BIG_DIGITS = 110;
const FIVE_POW_110 = 5n ** 110n;
const _f32Buf = new Float32Array(1);
const _u32Buf = new Uint32Array(_f32Buf.buffer);

export function numberToBigFixed(val, exp10Offset = 0) {
    if (!Number.isFinite(val) || val === 0) return 0n;
    const sign = val < 0 ? -1n : 1n;
    const abs = Math.abs(val);
    const log10 = Math.floor(Math.log10(abs));
    const norm = abs / Math.pow(10, log10); // [1, 10)
    const scaledMant = BigInt(Math.round(norm * 1e15));
    const totalShift = BIG_DIGITS + log10 + exp10Offset - 15;
    if (totalShift >= 0) {
        return sign * scaledMant * (10n ** BigInt(totalShift));
    } else {
        const divShift = -totalShift;
        if (divShift > BIG_DIGITS + 20) return 0n;
        return (sign * scaledMant) / (10n ** BigInt(divShift));
    }
}

function float32ToBigFixed(val) {
    _f32Buf[0] = val;
    const bits = _u32Buf[0];
    const sign = bits >>> 31 ? -1n : 1n;
    const exp = (bits >>> 23) & 0xff;
    const mant = bits & 0x7fffff;
    if (exp === 0 && mant === 0) return 0n;
    const sig = exp === 0 ? BigInt(mant) : BigInt(mant | 0x800000);
    const e2 = (exp === 0 ? -126 : exp - 127) - 23;
    const shift2 = BIG_DIGITS + e2;
    if (shift2 >= 0) {
        return sign * sig * FIVE_POW_110 * (1n << BigInt(shift2));
    } else {
        const rshift = -shift2;
        if (rshift > 240) return 0n;
        return (sign * sig * FIVE_POW_110) >> BigInt(rshift);
    }
}

export function bigFixedToNumber(bigVal) {
    if (bigVal === 0n) return 0.0;
    const sign = bigVal < 0n ? -1.0 : 1.0;
    const absStr = (bigVal < 0n ? -bigVal : bigVal).toString();
    const len = absStr.length;
    const head = absStr.slice(0, Math.min(17, len));
    const headNum = Number(head);
    const exp10 = len - head.length - BIG_DIGITS;
    return sign * headNum * Math.pow(10, exp10);
}

export function bigFixedToString(bigVal, maxFracDigits = 36) {
    if (typeof bigVal !== 'bigint' || bigVal === 0n) return '0';
    const neg = bigVal < 0n;
    const absVal = neg ? -bigVal : bigVal;
    const raw = absVal.toString().padStart(BIG_DIGITS + 1, '0');
    const intPart = raw.slice(0, raw.length - BIG_DIGITS) || '0';
    let fracPart = raw.slice(raw.length - BIG_DIGITS, raw.length - BIG_DIGITS + Math.max(1, Math.min(BIG_DIGITS, maxFracDigits)));
    fracPart = fracPart.replace(/0+$/, '');
    const signPrefix = neg ? '-' : '';
    return fracPart.length > 0 ? `${signPrefix}${intPart}.${fracPart}` : `${signPrefix}${intPart}`;
}

export function stringToBigFixed(str) {
    if (typeof str !== 'string') return null;
    const s = str.trim();
    const m = s.match(/^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/);
    if (!m) return null;
    const sign = m[1] === '-' ? -1n : 1n;
    const intDigits = m[2] || '0';
    const fracDigits = m[3] !== undefined ? m[3] : (m[4] || '');
    const exp10 = m[5] ? parseInt(m[5], 10) : 0;
    if (!Number.isFinite(exp10) || Math.abs(exp10) > 300) return null;
    const combined = (intDigits + fracDigits).replace(/^0+/, '') || '0';
    if (combined === '0') return 0n;
    const shift = BIG_DIGITS - fracDigits.length + exp10;
    if (shift >= 0) {
        return sign * BigInt(combined) * (10n ** BigInt(shift));
    }
    const cut = -shift;
    if (cut >= combined.length) return 0n;
    return sign * BigInt(combined.slice(0, combined.length - cut));
}

// Law 55 & Law 57: Pure Monotonic 4-Limb IEEE-754 Extraction (Zero Fallbacks, Zero Modular Wraps)
export function bigFixedToQS(bigVal) {
    let rem = bigVal;
    const w0 = f32(bigFixedToNumber(rem));
    rem -= float32ToBigFixed(w0);
    const w1 = f32(bigFixedToNumber(rem));
    rem -= float32ToBigFixed(w1);
    const w2 = f32(bigFixedToNumber(rem));
    rem -= float32ToBigFixed(w2);
    const w3 = f32(bigFixedToNumber(rem));
    return new Float32Array([w0, w1, w2, w3]);
}

function splitDoubleToQS(val) {
    const w0 = f32(val);
    const r1 = val - w0;
    const w1 = f32(r1);
    const r2 = r1 - w1;
    const w2 = f32(r2);
    const w3 = f32(r2 - w2);
    return new Float32Array([w0, w1, w2, w3]);
}

export function qsToNumber(a) {
    return a[0] + a[1] + a[2] + a[3];
}

export function glslFloat(v) {
    if (!Number.isFinite(v) || v === 0) return '0.0';
    const s = v.toString();
    return s.includes('.') || s.includes('e') || s.includes('E') ? s : `${s}.0`;
}

function glslQS(words) {
    return `vec4(${Array.from(words, glslFloat).join(', ')})`;
}

// Split the full decimal value once. Both the shader literal and Dekker's
// high/low products must use the very same rounded FP32 words.
function preSplitVec3GLSL(decimal) {
    const words = bigFixedToQS(stringToBigFixed(decimal));
    const hs = [];
    const ls = [];
    for (const v of words.subarray(0, 3)) {
        _f32Buf[0] = v;
        const full = _f32Buf[0];
        _u32Buf[0] &= 0xfffff000;
        const h = _f32Buf[0];
        _f32Buf[0] = full - h;
        const l = _f32Buf[0];
        hs.push(glslFloat(h));
        ls.push(glslFloat(l));
    }
    return { value: glslQS(words), hi: `vec3(${hs.join(', ')})`, lo: `vec3(${ls.join(', ')})` };
}

const SPLIT_PIO2    = preSplitVec3GLSL('1.570796326794896619231321691639751442099');
const SPLIT_PI      = preSplitVec3GLSL('3.141592653589793238462643383279502884197');
const SPLIT_INV_TAU = preSplitVec3GLSL('0.1591549430918953357688837633725143620345');
const SPLIT_LN2     = preSplitVec3GLSL('0.6931471805599453094172321214581765680755');
const SPLIT_LOG2E   = preSplitVec3GLSL('1.442695040888963407359924681001892137427');

function reciprocalFactorial(n) {
    let f = 1n;
    for (let i = 2n; i <= n; i++) f *= i;
    return glslQS(bigFixedToQS(10n ** BigInt(BIG_DIGITS) / f));
}

// ============================================================================
// 2. 96-BIT QUAD-SINGLE (FP96 EMULATED) SIMD COMPLEX & TRANSCENDENTAL ENGINE
// ============================================================================
const VS_QUAD = `#version 300 es
  layout(location = 0) in vec2 a_pos;
  void main() {
    gl_Position = vec4(a_pos, 0.0, 1.0);
  }
`;

const GLSL_CDS_CORE = `
  const float PI = 3.14159265358979323846;
  const float TAU = 6.28318530717958647692;
  uniform float u_zero;
  uniform uint u_zeroBits;
  uniform int u_precisionTier;

  const vec4 QS_ONE       = vec4(1.0, 0.0, 0.0, 0.0);
  const vec4 QS_PIO2      = ${SPLIT_PIO2.value};
  const vec3 QS_PIO2_H    = ${SPLIT_PIO2.hi};
  const vec3 QS_PIO2_L    = ${SPLIT_PIO2.lo};
  const vec4 QS_PI        = ${SPLIT_PI.value};
  const vec3 QS_PI_H      = ${SPLIT_PI.hi};
  const vec3 QS_PI_L      = ${SPLIT_PI.lo};
  const vec4 QS_TAU       = QS_PI * 2.0;
  const vec4 QS_INV_TAU   = ${SPLIT_INV_TAU.value};
  const vec3 QS_INV_TAU_H = ${SPLIT_INV_TAU.hi};
  const vec3 QS_INV_TAU_L = ${SPLIT_INV_TAU.lo};
  const vec4 QS_LN2       = ${SPLIT_LN2.value};
  const vec3 QS_LN2_H     = ${SPLIT_LN2.hi};
  const vec3 QS_LN2_L     = ${SPLIT_LN2.lo};
  const vec4 QS_LOG2E     = ${SPLIT_LOG2E.value};
  const vec3 QS_LOG2E_H   = ${SPLIT_LOG2E.hi};
  const vec3 QS_LOG2E_L   = ${SPLIT_LOG2E.lo};

  struct cqs {
    vec4 re;
    vec4 im;
  };

  bool cds_invalid(cqs z) {
    return any(isnan(z.re)) || any(isnan(z.im)) || isinf(z.re.x) || isinf(z.im.x);
  }

  float fence1(float x) {
    return uintBitsToFloat(floatBitsToUint(x) ^ u_zeroBits);
  }

  vec3 fence3(vec3 x) {
    return uintBitsToFloat(floatBitsToUint(x) ^ uvec3(u_zeroBits));
  }

  void two_sum(float a, float b, out float s, out float e) {
    s = fence1(a + b);
    float v = fence1(s - a);
    e = uintBitsToFloat(floatBitsToUint(a - fence1(s - v)) ^ u_zeroBits) + uintBitsToFloat(floatBitsToUint(b - v) ^ u_zeroBits);
  }

  // Independent columns use the same Knuth transform on each lane.
  void three_sums(vec3 a, vec3 b, out vec3 s, out vec3 e) {
    s = fence3(a + b);
    vec3 v = fence3(s - a);
    e = fence3(a - fence3(s - v)) + fence3(b - v);
  }

  void split1(float a, out float hi, out float lo) {
    hi = uintBitsToFloat(floatBitsToUint(a) & 0xFFFFF000u);
    lo = fence1(a - hi);
  }

  void split3(vec3 a, out vec3 hi, out vec3 lo) {
    hi = uintBitsToFloat(floatBitsToUint(a) & uvec3(0xFFFFF000u));
    lo = fence3(a - hi);
  }

  void tp_fast(float a, float ah, float al, float b, float bh, float bl, out float p, out float err) {
    p = fence1(a * b);
    float e1 = fence1(fence1(ah * bh) - p);
    float e2 = fence1(e1 + ah * bl);
    float e3 = fence1(e2 + al * bh);
    err = e3 + al * bl;
  }

  // Three independent products from the same diagonal of a limb product.
  // Preserve the scalar error recovery and the order of the final sums.
  void three_products(vec3 a, vec3 ah, vec3 al, vec3 b, vec3 bh, vec3 bl, out vec3 p, out vec3 err) {
    p = fence3(a * b);
    vec3 e1 = fence3(fence3(ah * bh) - p);
    vec3 e2 = fence3(e1 + ah * bl);
    vec3 e3 = fence3(e2 + al * bh);
    err = e3 + al * bl;
  }

  // Fast 2-Pass Pre-Ordered Limb Renormalization (Tier 1 DF48: 1 two_sum; Tier 2 QS96: 6 two_sum)
  vec4 qs_renorm_fast(float c0, float c1, float c2, float c3) {
    float s2 = 0.0, t3 = 0.0, s1 = c1, t2 = 0.0, r0, t1, u1, e2, u2, e3, r1, d2, r2;
    if (u_precisionTier > 1) {
      two_sum(c2, c3, s2, t3);
      two_sum(c1, s2, s1, t2);
    }
    two_sum(c0, s1, r0, t1);
    if (u_precisionTier <= 1) return vec4(r0, t1, 0.0, 0.0);
    two_sum(t1, t2, u1, e2);
    two_sum(e2, t3, u2, e3);
    two_sum(u1, u2, r1, d2);
    r2 = fence1(d2 + e3);
    return vec4(r0, r1, r2, e3 - fence1(r2 - d2));
  }

  vec4 qs_add(vec4 a, vec4 b) {
    if (u_precisionTier <= 1) {
      float s0, e0, hi, lo;
      two_sum(a.x, b.x, s0, e0);
      two_sum(s0, a.y + b.y + e0, hi, lo);
      return vec4(hi, lo, 0.0, 0.0);
    }
    vec3 s, e;
    three_sums(a.xyz, b.xyz, s, e);
    float t1, c1, ce1, ce1_err, t2, c2;
    two_sum(s.y, e.x, t1, c1);
    two_sum(c1, e.y, ce1, ce1_err);
    two_sum(s.z, ce1, t2, c2);
    float t3 = a.w + b.w + e.z + c2 + ce1_err;
    return qs_renorm_fast(s.x, t1, t2, t3);
  }

  vec4 qs_sub(vec4 a, vec4 b) {
    return qs_add(a, -b);
  }

  void qs_add_sub(vec4 a, vec4 b, out vec4 sum_ab, out vec4 diff_ab) {
    sum_ab = qs_add(a, b);
    diff_ab = qs_add(a, -b);
  }

  vec4 qs_add_f(float a, vec4 b) {
    float s0, e0, e1, e2, s1, s2 = 0.0, s3 = 0.0;
    two_sum(a, b.x, s0, e0);
    s1 = b.y + e0;
    if (u_precisionTier > 1) {
      two_sum(b.y, e0, s1, e1);
      two_sum(b.z, e1, s2, e2);
      s3 = b.w + e2;
    }
    return qs_renorm_fast(s0, s1, s2, s3);
  }

  // Law 73: Unrenormalized 4-Limb Product & Single-Renorm Fused Sum/Diff of Products
  void qs_mul_raw4(vec4 a, vec3 ah, vec3 al, vec4 b, vec3 bh, vec3 bl, out float p00, out float t1, out float t2, out float t3) {
    float e00;
    tp_fast(a.x, ah.x, al.x, b.x, bh.x, bl.x, p00, e00);
    // Round the cross products and their sum before the next add.
    // A driver can contract different terms after specializing the
    // precision uniform, changing the low limb during a long chain.
    if (u_precisionTier <= 1) {
      t1 = fence1(fence1(a.x * b.y) + fence1(a.y * b.x) + e00);
      t2 = t3 = 0.0;
    } else {
      float p01, e01, p10, e10;
      tp_fast(a.x, ah.x, al.x, b.y, bh.y, bl.y, p01, e01);
      tp_fast(a.y, ah.y, al.y, b.x, bh.x, bl.x, p10, e10);
      vec3 diagonal, residual;
      three_products(a.xyz, ah.xyz, al.xyz, b.zyx, bh.zyx, bl.zyx, diagonal, residual);
      vec3 first, carry;
      three_sums(vec3(p01, diagonal.x, e01), vec3(p10, diagonal.y, e10), first, carry);
      float c1b, t2b, c2b, ec1, err_c1, e1s, c2d, c2c;
      two_sum(first.x, e00, t1, c1b);
      two_sum(first.y, diagonal.z, t2b, c2b);
      two_sum(carry.x, c1b, ec1, err_c1);
      two_sum(first.z, ec1, e1s, c2d);
      two_sum(t2b, e1s, t2, c2c);
      t3 = a.x * b.w + a.y * b.z + a.z * b.y + a.w * b.x + residual.x + residual.y + residual.z + carry.y + c2b + c2c + c2d + carry.z + err_c1;
    }
  }

  vec4 qs_sub_mul_presplit(vec4 a, vec3 ah, vec3 al, vec4 b, vec3 bh, vec3 bl, vec4 c, vec3 ch, vec3 cl, vec4 d, vec3 dh, vec3 dl) {
    float a0, a1, a2, a3, b0, b1, b2, b3;
    qs_mul_raw4(a, ah, al, b, bh, bl, a0, a1, a2, a3);
    qs_mul_raw4(c, ch, cl, d, dh, dl, b0, b1, b2, b3);
    return qs_add(vec4(a0, a1, a2, a3), vec4(-b0, -b1, -b2, -b3));
  }

  vec4 qs_add_mul_pair_presplit(vec4 a, vec3 ah, vec3 al, vec4 b, vec3 bh, vec3 bl, vec4 c, vec3 ch, vec3 cl, vec4 d, vec3 dh, vec3 dl) {
    float a0, a1, a2, a3, b0, b1, b2, b3;
    qs_mul_raw4(a, ah, al, b, bh, bl, a0, a1, a2, a3);
    qs_mul_raw4(c, ch, cl, d, dh, dl, b0, b1, b2, b3);
    return qs_add(vec4(a0, a1, a2, a3), vec4(b0, b1, b2, b3));
  }

  vec4 qs_mul_presplit_both(vec4 a, vec3 ah, vec3 al, vec4 b, vec3 bh, vec3 bl) {
    float p00, t1, t2, t3;
    qs_mul_raw4(a, ah, al, b, bh, bl, p00, t1, t2, t3);
    return qs_renorm_fast(p00, t1, t2, t3);
  }

  vec4 qs_mul_presplit_lhs(vec4 a, vec3 ah, vec3 al, vec4 b) {
    vec3 bh, bl;
    split3(b.xyz, bh, bl);
    return qs_mul_presplit_both(a, ah, al, b, bh, bl);
  }

  vec4 qs_mul(vec4 a, vec4 b) {
    vec3 ah, al, bh, bl;
    split3(a.xyz, ah, al);
    split3(b.xyz, bh, bl);
    return qs_mul_presplit_both(a, ah, al, b, bh, bl);
  }

  vec4 qs_add_mul_tail2_presplit(vec4 c, vec4 u, float uxh, float uxl, vec4 p) {
    float pxh, pxl, p0, e0, s0, ce0, r0, r1;
    split1(p.x, pxh, pxl);
    tp_fast(u.x, uxh, uxl, p.x, pxh, pxl, p0, e0);
    two_sum(c.x, p0, s0, ce0);
    two_sum(s0, c.y + u.x * p.y + u.y * p.x + e0 + ce0, r0, r1);
    return vec4(r0, r1, 0.0, 0.0);
  }

  vec4 qs_add_mul_tail3_presplit(vec4 c, vec4 u, float uxh, float uxl, float uyh, float uyl, vec4 p) {
    float t1a, c1a, t1, c1b, s0, ce0, s1, ce1, m1, mc1, r0, e_0, r1, r2;
    vec3 ph, pl, prod, err;
    split3(p.xyx, ph, pl);
    three_products(u.xxy, vec3(uxh, uxh, uyh), vec3(uxl, uxl, uyl), p.xyx, ph, pl, prod, err);
    two_sum(prod.y, prod.z, t1a, c1a);
    two_sum(t1a, err.x, t1, c1b);
    two_sum(c.x, prod.x, s0, ce0);
    two_sum(c.y, t1, s1, ce1);
    two_sum(s1, ce0, m1, mc1);
    two_sum(s0, m1, r0, e_0);
    two_sum(e_0, c.z + u.x * p.z + u.y * p.y + u.z * p.x + err.y + err.z + c1a + c1b + ce1 + mc1, r1, r2);
    return vec4(r0, r1, r2, 0.0);
  }

  vec4 qs_add_mul_presplit4(vec4 c, vec4 u, vec3 uh, vec3 ul, vec4 p) {
    vec3 ph, pl;
    split3(p.xyz, ph, pl);
    float p00, t1, t2, t3;
    qs_mul_raw4(u, uh, ul, p, ph, pl, p00, t1, t2, t3);
    return qs_add(c, vec4(p00, t1, t2, t3));
  }

  vec4 qs_sq_presplit(vec4 a, vec3 ah, vec3 al) {
    float p00, e00, c1, t1, t2a, c2a, e1s, err_e1, t2 = 0.0, c2b, t3 = 0.0;
    tp_fast(a.x, ah.x, al.x, a.x, ah.x, al.x, p00, e00);
    if (u_precisionTier <= 1) {
      t1 = fence1(2.0 * a.x * a.y) + e00;
    } else {
      vec3 pProd, pErr;
      three_products(a.xxy, ah.xxy, al.xxy, a.yzy, ah.yzy, al.yzy, pProd, pErr);
      two_sum(2.0 * pProd.x, e00, t1, c1);
      two_sum(2.0 * pProd.y, pProd.z, t2a, c2a);
      two_sum(2.0 * pErr.x, c1, e1s, err_e1);
      two_sum(t2a, e1s, t2, c2b);
      t3 = 2.0 * (a.x * a.w + a.y * a.z + pErr.y) + pErr.z + c2a + c2b + err_e1;
    }
    return qs_renorm_fast(p00, t1, t2, t3);
  }

  vec4 qs_sq(vec4 a) {
    vec3 ah, al;
    split3(a.xyz, ah, al);
    return qs_sq_presplit(a, ah, al);
  }

  // Law 64: Fused Single-Renorm Sum-of-Squares & Difference-of-Squares (qs_sum_sq_presplit / qs_diff_sq_presplit)
  vec4 qs_sum_sq_presplit(vec4 a, vec3 ah, vec3 al, vec4 b, vec3 bh, vec3 bl) {
    float a00, ae00, b00, be00, s0, e0, u1a, c1a, u1b, c1b, u1c, c1c, c1d, c1s1, ec1s1, c1s2, ec1s2, c1all, ec1all, m2a, em2a, m2b, em2b, em2c, t1, t2 = 0.0, t3 = 0.0;
    tp_fast(a.x, ah.x, al.x, a.x, ah.x, al.x, a00, ae00);
    tp_fast(b.x, bh.x, bl.x, b.x, bh.x, bl.x, b00, be00);
    two_sum(a00, b00, s0, e0);
    if (u_precisionTier <= 1) {
      t1 = fence1(2.0 * (fence1(a.x * a.y) + fence1(b.x * b.y))) + ae00 + be00 + e0;
    } else {
      vec3 aProd, aErr;
      three_products(a.xxy, ah.xxy, al.xxy, a.yzy, ah.yzy, al.yzy, aProd, aErr);
      vec3 bProd, bErr;
      three_products(b.xxy, bh.xxy, bl.xxy, b.yzy, bh.yzy, bl.yzy, bProd, bErr);
      two_sum(2.0 * aProd.x, 2.0 * bProd.x, u1a, c1a);
      two_sum(ae00, be00, u1b, c1b);
      two_sum(u1a, u1b, u1c, c1c);
      two_sum(u1c, e0, t1, c1d);
      vec3 u2, c2;
      three_sums(vec3(2.0 * aProd.y, aProd.z, 2.0 * aErr.x),
                 vec3(2.0 * bProd.y, bProd.z, 2.0 * bErr.x), u2, c2);
      two_sum(c1a, c1b, c1s1, ec1s1);
      two_sum(c1c, c1d, c1s2, ec1s2);
      two_sum(c1s1, c1s2, c1all, ec1all);
      two_sum(u2.x, u2.y, m2a, em2a);
      two_sum(u2.z, c1all, m2b, em2b);
      two_sum(m2a, m2b, t2, em2c);
      t3 = 2.0 * (a.x * a.w + a.y * a.z + aErr.y + b.x * b.w + b.y * b.z + bErr.y) + aErr.z + bErr.z + c2.x + c2.y + c2.z + ec1s1 + ec1s2 + ec1all + em2a + em2b + em2c;
    }
    return qs_renorm_fast(s0, t1, t2, t3);
  }

  vec4 qs_sum_sq(vec4 a, vec4 b) {
    vec3 ah, al, bh, bl;
    split3(a.xyz, ah, al);
    split3(b.xyz, bh, bl);
    return qs_sum_sq_presplit(a, ah, al, b, bh, bl);
  }

  vec4 qs_mul_f_presplit(vec4 a, vec3 ah, vec3 al, float b) {
    float bh, bl, p0, e0, p1, e1, p2, e2, c1, ec1, err_ec1, c2, t1, t2 = 0.0, t3 = 0.0;
    split1(b, bh, bl);
    tp_fast(a.x, ah.x, al.x, b, bh, bl, p0, e0);
    t1 = fence1(a.y * b) + e0;
    if (u_precisionTier > 1) {
      tp_fast(a.y, ah.y, al.y, b, bh, bl, p1, e1);
      tp_fast(a.z, ah.z, al.z, b, bh, bl, p2, e2);
      two_sum(p1, e0, t1, c1);
      two_sum(e1, c1, ec1, err_ec1);
      two_sum(p2, ec1, t2, c2);
      t3 = a.w * b + e2 + c2 + err_ec1;
    }
    return qs_renorm_fast(p0, t1, t2, t3);
  }

  vec4 qs_mul_f(vec4 a, float b) {
    vec3 ah, al;
    split3(a.xyz, ah, al);
    return qs_mul_f_presplit(a, ah, al, b);
  }

  vec4 qs_rcp(vec4 b) {
    float yn = 1.0 / b.x;
    if (u_precisionTier == 0) return vec4(yn, 0.0, 0.0, 0.0);
    vec3 bh, bl;
    split3(b.xyz, bh, bl);
    float q0 = yn, q0h, q0l, p0, e0, d0, q1, q2 = 0.0, q3 = 0.0;
    split1(q0, q0h, q0l);
    tp_fast(b.x, bh.x, bl.x, q0, q0h, q0l, p0, e0);
    d0 = fence1(1.0 - p0);
    q1 = fence1((d0 - e0 - fence1(b.y * q0)) * yn);
    if (u_precisionTier > 1) {
      float p1, e1, p2, e2, t1, c1, ec1, err_ec1, t2, c2, t3, r0a, r1a, r1b, r2a, r0, rt1, r1, r2, q1h, q1l, g0, ge0, g1, ge1, h0, s1, s1e, u0, u0e, r1_0a, r1_1a, r1_0, r1_1, q2h, q2l, m0, me0, k0;
      tp_fast(b.y, bh.y, bl.y, q0, q0h, q0l, p1, e1);
      tp_fast(b.z, bh.z, bl.z, q0, q0h, q0l, p2, e2);
      two_sum(p1, e0, t1, c1);
      two_sum(e1, c1, ec1, err_ec1);
      two_sum(p2, ec1, t2, c2);
      t3 = b.w * q0 + e2 + c2 + err_ec1;
      two_sum(d0, -t1, r0a, r1a);
      two_sum(r1a, -t2, r1b, r2a);
      two_sum(r0a, r1b, r0, rt1);
      two_sum(rt1, r2a - t3, r1, r2);
      q1 = r0 * yn;
      split1(q1, q1h, q1l);
      tp_fast(b.x, bh.x, bl.x, q1, q1h, q1l, g0, ge0);
      tp_fast(b.y, bh.y, bl.y, q1, q1h, q1l, g1, ge1);
      h0 = fence1(r0 - g0);
      two_sum(r1, -g1, s1, s1e);
      two_sum(h0, s1, u0, u0e);
      two_sum(u0, -ge0, r1_0a, r1_1a);
      two_sum(r1_0a, r1_1a + (r2 - b.z * q1 + s1e - ge1 + u0e), r1_0, r1_1);
      q2 = r1_0 * yn;
      split1(q2, q2h, q2l);
      tp_fast(b.x, bh.x, bl.x, q2, q2h, q2l, m0, me0);
      k0 = fence1(r1_0 - m0);
      q3 = (k0 + (r1_1 - b.y * q2 - me0)) * yn;
    }
    return qs_renorm_fast(q0, q1, q2, q3);
  }

  // Law 46: Sterbenz-Exact Incremental Limb-by-Limb Remainder qs_sqrt (single qs_renorm)
  vec4 qs_sqrt(vec4 a) {
    if (a.x <= 0.0) return vec4(0.0);
    float q0 = sqrt(a.x);
    if (u_precisionTier == 0) return vec4(q0, 0.0, 0.0, 0.0);
    float inv2q0 = 0.5 / q0, q0h, q0l, p0, e0, d0, q1, q2 = 0.0, q3 = 0.0;
    split1(q0, q0h, q0l);
    tp_fast(q0, q0h, q0l, q0, q0h, q0l, p0, e0);
    d0 = fence1(a.x - p0);
    q1 = fence1(((d0 + a.y) - e0) * inv2q0);
    if (u_precisionTier > 1) {
      float u0, u0e, v0, v0e, r0, r1a, r1, r2a, r2, b0 = 2.0 * q0, b0h = 2.0 * q0h, b0l = 2.0 * q0l, q1h, q1l, m0, me0, s1, se1, k0, w0, w0e, n0, n0e, r1_0, r1_1a, r1_1, q2h, q2l, g0, ge0, h0;
      two_sum(d0, a.y, u0, u0e);
      two_sum(u0, -e0, r0, r1a);
      two_sum(u0e, a.z, v0, v0e);
      two_sum(r1a, v0, r1, r2a);
      r2 = r2a + v0e + a.w;
      q1 = r0 * inv2q0;
      split1(q1, q1h, q1l);
      tp_fast(b0, b0h, b0l, q1, q1h, q1l, m0, me0);
      tp_fast(q1, q1h, q1l, q1, q1h, q1l, s1, se1);
      k0 = fence1(r0 - m0);
      two_sum(r1, -me0, w0, w0e);
      two_sum(k0, w0, n0, n0e);
      two_sum(n0, -s1, r1_0, r1_1a);
      r1_1 = r1_1a + (r2 + n0e + w0e - se1);
      q2 = r1_0 * inv2q0;
      split1(q2, q2h, q2l);
      tp_fast(b0, b0h, b0l, q2, q2h, q2l, g0, ge0);
      h0 = fence1(r1_0 - g0);
      q3 = (h0 + (r1_1 - ge0 - 2.0 * q1 * q2)) * inv2q0;
    }
    return qs_renorm_fast(q0, q1, q2, q3);
  }

  vec4 qs_hypot(vec4 x, vec4 y) {
    float m = max(abs(x.x), abs(y.x));
    if (m == 0.0) return vec4(0.0);
    uint expBits = clamp(floatBitsToUint(m) & 0x7F800000u, 0x00800000u, 0x7E800000u);
    float scale = uintBitsToFloat(expBits);
    float invScale = uintBitsToFloat(0x7F000000u - expBits);
    if (u_precisionTier == 0) {
      return vec4(length(vec2(x.x * invScale, y.x * invScale)) * scale, 0.0, 0.0, 0.0);
    }
    vec4 xs = x * invScale;
    vec4 ys = y * invScale;
    return qs_sqrt(qs_sum_sq(xs, ys)) * scale;
  }

  cqs cds_neg(cqs z)  { return cqs(-z.re, -z.im); }
  cqs cds_conj(cqs z) { return cqs(z.re, -z.im); }
  cqs cds_scale(cqs z, float s) { return cqs(z.re * s, z.im * s); }

  cqs cds_add(cqs a, cqs b) {
    if (u_precisionTier == 0) {
      return cqs(vec4(a.re.x + b.re.x, 0.0, 0.0, 0.0), vec4(a.im.x + b.im.x, 0.0, 0.0, 0.0));
    }
    return cqs(qs_add(a.re, b.re), qs_add(a.im, b.im));
  }

  cqs cds_sub(cqs a, cqs b) {
    return cds_add(a, cds_neg(b));
  }

  cqs cds_add_f(cqs z, float a) {
    if (u_precisionTier == 0) {
      return cqs(vec4(a + z.re.x, 0.0, 0.0, 0.0), z.im);
    }
    return cqs(qs_add_f(a, z.re), z.im);
  }

  // Fused Single-Renorm Complex Multiplication (Certified Adaptive-Width: Tier 0 FP32 / Tier 1 DF48 / Tier 2 QS96)
  cqs cds_mul(cqs a, cqs b) {
    if (u_precisionTier == 0) {
      return cqs(
        vec4(a.re.x * b.re.x - a.im.x * b.im.x, 0.0, 0.0, 0.0),
        vec4(a.re.x * b.im.x + a.im.x * b.re.x, 0.0, 0.0, 0.0)
      );
    }
    vec3 arh, arl, aih, ail, brh, brl, bih, bil;
    split3(a.re.xyz, arh, arl);
    split3(a.im.xyz, aih, ail);
    split3(b.re.xyz, brh, brl);
    split3(b.im.xyz, bih, bil);
    return cqs(
      qs_sub_mul_presplit(a.re, arh, arl, b.re, brh, brl, a.im, aih, ail, b.im, bih, bil),
      qs_add_mul_pair_presplit(a.re, arh, arl, b.im, bih, bil, a.im, aih, ail, b.re, brh, brl)
    );
  }

  // Pre-Split Exponent-Scaled Fused Sum-of-Squares Complex Reciprocal
  cqs cds_rcp(cqs b) {
    float m = max(abs(b.re.x), abs(b.im.x));
    if (m == 0.0) return cqs(vec4(1.0 / u_zero, 0.0, 0.0, 0.0), vec4(0.0));
    uint expBits = clamp(floatBitsToUint(m) & 0x7F800000u, 0x00800000u, 0x7E800000u);
    float invScale = uintBitsToFloat(0x7F000000u - expBits);
    if (u_precisionTier == 0) {
      float brx = b.re.x * invScale;
      float bix = b.im.x * invScale;
      float invD0 = invScale / (brx * brx + bix * bix);
      return cqs(vec4(brx * invD0, 0.0, 0.0, 0.0), vec4(-bix * invD0, 0.0, 0.0, 0.0));
    }
    vec4 br = b.re * invScale;
    vec4 bi = b.im * invScale;
    vec3 brh, brl, bih, bil, dh, dl;
    split3(br.xyz, brh, brl);
    split3(bi.xyz, bih, bil);
    vec4 invD = qs_rcp(qs_sum_sq_presplit(br, brh, brl, bi, bih, bil)) * invScale;
    split3(invD.xyz, dh, dl);
    return cqs(
      qs_mul_presplit_both(br, brh, brl, invD, dh, dl),
      -qs_mul_presplit_both(bi, bih, bil, invD, dh, dl)
    );
  }

  cqs cds_pow_int_pos(cqs z, int pIn) {
    if (pIn == 0) return cqs(QS_ONE, vec4(0.0));
    if (pIn == 1) return z;
    int p = min(pIn, 64);
    int stepLim = 14 + int(u_zero);
    cqs res = cqs(QS_ONE, vec4(0.0)), base = z;
    int phase = 0;
    for (int it = 0; it < stepLim; it++) {
      if (p <= 0) break;
      bool doMul = (phase == 1) || ((p & 1) == 1);
      if (doMul) {
        cqs ma = base;
        if (phase == 0) ma = res;
        cqs prod = cds_mul(ma, base);
        if (phase == 0) res = prod;
        else base = prod;
      }
      if (phase == 0) {
        p >>= 1;
        phase = 1;
      } else {
        phase = 0;
      }
    }
    return res;
  }

  cqs cds_sqrt(cqs z) {
    vec4 r = qs_hypot(z.re, z.im);
    if (r.x == 0.0) return cqs(vec4(0.0), vec4(0.0));
    if (u_precisionTier == 0) {
      float re0 = sqrt(max(0.0, (r.x + z.re.x) * 0.5));
      float im0 = sqrt(max(0.0, (r.x - z.re.x) * 0.5));
      if (z.im.x < 0.0) im0 = -im0;
      return cqs(vec4(re0, 0.0, 0.0, 0.0), vec4(im0, 0.0, 0.0, 0.0));
    }
    vec4 re = qs_sqrt(qs_add(r, z.re) * 0.5);
    vec4 im = qs_sqrt(qs_sub(r, z.re) * 0.5);
    if (z.im.x < 0.0) im = -im;
    return cqs(re, im);
  }

  cqs cds_mask_radius(cqs val, cqs z, float cx, float cy, float r2) {
    float dx = z.re.x + z.re.y - cx;
    float dy = z.im.x + z.im.y - cy;
    if (dx * dx + dy * dy > r2) return cqs(vec4(0.0 / u_zero), vec4(0.0 / u_zero));
    return val;
  }
`;

const GLSL_QS_SINCOS = `
  // Law 71 & Law 74: Graded-Limb Pre-Split 96-Bit qs_sincos (tail2 at S13/S11, tail3 at S9/S7/S5, presplit4 at S3)
  void qs_sincos(vec4 x, out vec4 s, out vec4 c) {
    if (u_precisionTier == 0) {
      s = vec4(sin(x.x), 0.0, 0.0, 0.0);
      c = vec4(cos(x.x), 0.0, 0.0, 0.0);
      return;
    }
    if (abs(x.x) <= 1.7763568e-15) {
      s = x;
      c = QS_ONE;
      return;
    }
    float k = round(x.x * 0.6366197723675814);
    vec4 r = (k == 0.0) ? x : qs_sub(x, qs_mul_f_presplit(QS_PIO2, QS_PIO2_H, QS_PIO2_L, k));

    const vec4 C_S3  = -${reciprocalFactorial(3)};
    const vec4 C_S5  = ${reciprocalFactorial(5)};
    const vec4 C_S7  = -${reciprocalFactorial(7)};
    const vec4 C_S9  = ${reciprocalFactorial(9)};
    const vec4 C_S11 = -${reciprocalFactorial(11)};
    const vec4 C_S13 = ${reciprocalFactorial(13)};
    const vec4 C_S15 = -${reciprocalFactorial(15)};

    vec4 sr, cr;
    if (abs(r.x) <= 1.7763568e-15) {
      sr = r;
      cr = QS_ONE;
    } else {
      vec4 u = r * 0.5;
      vec3 uh, ul, uxh, uxl;
      split3(u.xyz, uh, ul);
      vec4 u2 = qs_sq_presplit(u, uh, ul);
      split3(u2.xyz, uxh, uxl);

      vec4 ps7;
      if (u_precisionTier <= 1) {
        float s9_t = 2.7557318844628753e-6 + fence1(u2.x * (-2.505210838544172e-8 + fence1(1.60590438e-10 * u2.x)));
        float p7_0, p7_1;
        two_sum(C_S7.x, C_S7.y + fence1(u2.x * s9_t), p7_0, p7_1);
        ps7 = vec4(p7_0, p7_1, 0.0, 0.0);
      } else {
        const vec4 C_S17 = ${reciprocalFactorial(17)};
        vec4 ps17 = vec4(C_S17.x, C_S17.y + u2.x * (-8.22063525e-18 + 1.9572941e-20 * u2.x), 0.0, 0.0);
        vec4 ps15 = qs_add_mul_tail2_presplit(C_S15, u2, uxh.x, uxl.x, ps17);
        vec4 ps13 = qs_add_mul_tail2_presplit(C_S13, u2, uxh.x, uxl.x, ps15);
        vec4 ps11 = qs_add_mul_tail2_presplit(C_S11, u2, uxh.x, uxl.x, ps13);
        vec4 ps9  = qs_add_mul_tail3_presplit(C_S9,  u2, uxh.x, uxl.x, uxh.y, uxl.y, ps11);
        ps7       = qs_add_mul_tail3_presplit(C_S7,  u2, uxh.x, uxl.x, uxh.y, uxl.y, ps9);
      }
      vec4 ps5  = qs_add_mul_presplit4(C_S5, u2, uxh, uxl, ps7);
      vec4 ps3  = qs_add_mul_presplit4(C_S3, u2, uxh, uxl, ps5);
      vec4 t_poly = qs_mul_presplit_lhs(u2, uxh, uxl, ps3);
      vec4 su = qs_add(u, qs_mul_presplit_lhs(u, uh, ul, t_poly));

      vec3 suh, sul;
      split3(su.xyz, suh, sul);
      vec4 s2 = qs_sq_presplit(su, suh, sul);
      cr = qs_add_f(1.0, s2 * -2.0);
      vec4 cu = qs_sqrt(qs_add_f(1.0, -s2));
      sr = qs_mul_presplit_lhs(su, suh, sul, cu) * 2.0;
    }

    int q = int(k) & 3;
    if (q == 0)      { s = sr;  c = cr; }
    else if (q == 1) { s = cr;  c = -sr; }
    else if (q == 2) { s = -sr; c = -cr; }
    else             { s = -cr; c = sr; }
  }
`;

const GLSL_CDS_TRIG_EXP = `
  // Law 64 & Law 74: Graded-Limb Pre-Split Hyperbolic Core qs_sinh_cosh_unit (tail2 at E9, tail3 at E7/E5, presplit4 at E3)
  void qs_sinh_cosh_unit(vec4 r, out vec4 shr, out vec4 chm1) {
    if (abs(r.x) <= 1.7763568e-15) {
      shr = r;
      chm1 = vec4(0.0);
      return;
    }
    const vec4 C_E3  = ${reciprocalFactorial(3)};
    const vec4 C_E5  = ${reciprocalFactorial(5)};
    const vec4 C_E7  = ${reciprocalFactorial(7)};
    const vec4 C_E9  = ${reciprocalFactorial(9)};
    const vec4 C_E11 = ${reciprocalFactorial(11)};

    vec4 u = r * 0.5;
    vec3 uh, ul, uxh, uxl;
    split3(u.xyz, uh, ul);
    vec4 u2 = qs_sq_presplit(u, uh, ul);
    split3(u2.xyz, uxh, uxl);

    vec4 ps5;
    if (u_precisionTier <= 1) {
      float e7_t = 1.9841270113829523e-4 + fence1(u2.x * (2.7557318844628753e-6 + fence1(2.505210838544172e-8 * u2.x)));
      float p5_0, p5_1;
      two_sum(C_E5.x, C_E5.y + fence1(u2.x * e7_t), p5_0, p5_1);
      ps5 = vec4(p5_0, p5_1, 0.0, 0.0);
    } else {
      const vec4 C_E13 = ${reciprocalFactorial(13)};
      vec4 ps13 = vec4(C_E13.x, C_E13.y + u2.x * (7.6471637e-13 + 2.81145725e-15 * u2.x), 0.0, 0.0);
      vec4 ps11 = qs_add_mul_tail2_presplit(C_E11, u2, uxh.x, uxl.x, ps13);
      vec4 ps9 = qs_add_mul_tail2_presplit(C_E9, u2, uxh.x, uxl.x, ps11);
      vec4 ps7 = qs_add_mul_tail3_presplit(C_E7, u2, uxh.x, uxl.x, uxh.y, uxl.y, ps9);
      ps5 = qs_add_mul_presplit4(C_E5, u2, uxh, uxl, ps7);
    }
    vec4 ps3 = qs_add_mul_presplit4(C_E3, u2, uxh, uxl, ps5);
    vec4 t_poly = qs_mul_presplit_lhs(u2, uxh, uxl, ps3);
    vec4 shu = qs_add(u, qs_mul_presplit_lhs(u, uh, ul, t_poly));

    vec3 shuh, shul;
    split3(shu.xyz, shuh, shul);
    vec4 sh2 = qs_sq_presplit(shu, shuh, shul);
    chm1 = sh2 * 2.0;
    vec4 chu = qs_sqrt(qs_add_f(1.0, sh2));
    shr = qs_mul_presplit_lhs(shu, shuh, shul, chu) * 2.0;
  }

  // Division-Free qs_sinh_cosh_exp (single qs_sinh_cosh_unit shared across exp, sinh, cosh, tanh, sin, cos, tan, sec)
  void qs_sinh_cosh_exp(vec4 x, bool expOnly, out vec4 sh, out vec4 ch, out vec4 ex) {
    if (abs(x.x) <= 1.7763568e-15) {
      sh = x;
      ch = QS_ONE;
      ex = qs_add_f(1.0, x);
      return;
    }
    if (abs(x.x) > 88.722839) {
      float infv = 1.0 / u_zero;
      sh = vec4(x.x > 0.0 ? infv : -infv, 0.0, 0.0, 0.0);
      ch = vec4(infv, 0.0, 0.0, 0.0);
      ex = vec4(x.x > 0.0 ? infv : 0.0, 0.0, 0.0, 0.0);
      return;
    }
    if (u_precisionTier == 0) {
      sh = vec4(sinh(x.x), 0.0, 0.0, 0.0);
      ch = vec4(cosh(x.x), 0.0, 0.0, 0.0);
      ex = vec4(exp(x.x), 0.0, 0.0, 0.0);
      return;
    }
    float k = round(x.x * 1.4426950408889634);
    vec4 r = (k == 0.0) ? x : qs_sub(x, qs_mul_f_presplit(QS_LN2, QS_LN2_H, QS_LN2_L, k));
    vec4 shr, chm1;
    qs_sinh_cosh_unit(r, shr, chm1);
    vec4 chr = qs_add_f(1.0, chm1);
    ex = qs_add(chr, shr) * exp2(k);
    sh = shr;
    ch = chr;
    if (!expOnly && k != 0.0) {
      vec4 em = qs_sub(chr, shr) * exp2(-k);
      vec4 s2, d2;
      qs_add_sub(ex, em, s2, d2);
      sh = d2 * 0.5;
      ch = s2 * 0.5;
    }
  }

  // Unified Single-Call-Site Trig/Hyperbolic/Exp/SinPi Micro-Kernel (1 qs_sincos + 1 qs_sinh_cosh_unit + 2 qs_mul)
  cqs cds_trig_hyp_vm(int opId, cqs z) {
    if (opId == 8) {
      if (z.re.x > 88.722839) return cqs(vec4(1.0 / u_zero, 0.0, 0.0, 0.0), vec4(0.0));
      if (z.re.x < -87.0) return cqs(vec4(0.0), vec4(0.0));
    }
    bool isHyp = (opId >= 5 && opId <= 7);
    bool isExp = (opId == 8);
    bool isSinPi = (opId == 18);
    float parity = 1.0;
    cqs arg = z;
    if (isHyp) {
      arg = cqs(-z.im, z.re);
    } else if (isExp) {
      arg = cqs(z.im, z.re);
    } else if (isSinPi) {
      float k = round(z.re.x);
      parity = (abs(k) < 16777216.0 && mod(abs(k), 2.0) == 1.0) ? -1.0 : 1.0;
      if (u_precisionTier == 0) {
        arg = cqs(vec4((z.re.x - k) * PI, 0.0, 0.0, 0.0), vec4(z.im.x * PI, 0.0, 0.0, 0.0));
      } else {
        arg = cqs(
          qs_mul_presplit_lhs(QS_PI, QS_PI_H, QS_PI_L, qs_add_f(-k, z.re)),
          qs_mul_presplit_lhs(QS_PI, QS_PI_H, QS_PI_L, z.im)
        );
      }
    }
    int baseOp = isSinPi ? 1 : ((opId == 5) ? 1 : ((opId == 6) ? 2 : ((opId == 7) ? 3 : opId)));
    if (baseOp == 3 && abs(arg.im.x) > 28.0) {
      cqs wAsym = cqs(vec4(0.0), vec4(sign(arg.im.x), 0.0, 0.0, 0.0));
      if (isHyp) return cqs(wAsym.im, -wAsym.re);
      return wAsym;
    }
    if (baseOp == 4 && abs(arg.im.x) > 88.722839) {
      return cqs(vec4(0.0), vec4(0.0));
    }
    vec4 sx, cx, shy, chy, ex;
    qs_sincos(arg.re, sx, cx);
    qs_sinh_cosh_exp(arg.im, isExp, shy, chy, ex);

    if (u_precisionTier == 0) {
      float rx, ry;
      if (isExp) {
        rx = ex.x * cx.x;
        ry = ex.x * sx.x;
      } else if (baseOp == 1) {
        rx = sx.x * chy.x * parity;
        ry = cx.x * shy.x * parity;
      } else if (baseOp == 2) {
        rx = cx.x * chy.x;
        ry = -sx.x * shy.x;
      } else {
        float m0 = max(abs(cx.x), abs(shy.x));
        if (m0 == 0.0) return cqs(vec4(1.0 / u_zero, 0.0, 0.0, 0.0), vec4(0.0));
        float invM = 1.0 / m0;
        float cxs0 = cx.x * invM;
        float shys0 = shy.x * invM;
        float invD0 = invM / (cxs0 * cxs0 + shys0 * shys0);
        float b1_0 = cxs0 * invD0;
        float b2_0 = shys0 * invD0;
        if (baseOp == 3) { rx = sx.x * b1_0; ry = chy.x * b2_0; }
        else             { rx = chy.x * b1_0; ry = sx.x * b2_0; }
      }
      if (opId == 5 || opId == 7) return cqs(vec4(ry, 0.0, 0.0, 0.0), vec4(-rx, 0.0, 0.0, 0.0));
      return cqs(vec4(rx, 0.0, 0.0, 0.0), vec4(ry, 0.0, 0.0, 0.0));
    }

    vec4 a1 = sx, b1 = chy, a2 = cx, b2 = shy;
    float s1 = parity, s2 = parity;
    if (isExp) {
      a1 = ex; b1 = cx; a2 = ex; b2 = sx; s1 = 1.0; s2 = 1.0;
    } else if (baseOp == 2) {
      a1 = cx; b1 = chy; a2 = sx; b2 = shy; s1 = 1.0; s2 = -1.0;
    } else if (baseOp == 3 || baseOp == 4) {
      float m = max(abs(cx.x), abs(shy.x));
      if (m == 0.0) return cqs(vec4(1.0 / u_zero, 0.0, 0.0, 0.0), vec4(0.0));
      uint expBits = clamp(floatBitsToUint(m) & 0x7F800000u, 0x00800000u, 0x7E800000u);
      float invScale = uintBitsToFloat(0x7F000000u - expBits);
      vec4 cxs = cx * invScale;
      vec4 shys = shy * invScale;
      vec3 cxsh, cxsl, shysh, shysl, dh, dl;
      split3(cxs.xyz, cxsh, cxsl);
      split3(shys.xyz, shysh, shysl);
      vec4 invD = qs_rcp(qs_sum_sq_presplit(cxs, cxsh, cxsl, shys, shysh, shysl)) * invScale;
      split3(invD.xyz, dh, dl);
      b1 = qs_mul_presplit_both(cxs, cxsh, cxsl, invD, dh, dl);
      b2 = qs_mul_presplit_both(shys, shysh, shysl, invD, dh, dl);
      if (baseOp == 3) { a1 = sx; a2 = chy; }
      else             { a1 = chy; a2 = sx; }
      s1 = 1.0; s2 = 1.0;
    }
    cqs res = cqs(qs_mul(a1, b1) * s1, qs_mul(a2, b2) * s2);
    if (opId == 5 || opId == 7) return cqs(res.im, -res.re);
    return res;
  }
`;

const GLSL_CDS_LN_POW = `
  // Law 74: Fast Scalar-Seeded 2-Limb u2 qs_exp_scalar for qs_ln (seed has limbs 1..3 == 0, |r0| <= 0.3466)
  vec4 qs_exp_scalar(float r0) {
    if (r0 == 0.0) return QS_ONE;
    float u0 = r0 * 0.5;
    float u0h, u0l, p0, e0, e0h, e0l;
    split1(u0, u0h, u0l);
    tp_fast(u0, u0h, u0l, u0, u0h, u0l, p0, e0);
    split1(e0, e0h, e0l);
    vec4 u2 = vec4(p0, e0, 0.0, 0.0);
    vec3 uxh = vec3(0.0, e0h, 0.0);
    vec3 uxl = vec3(0.0, e0l, 0.0);
    split1(p0, uxh.x, uxl.x);

    const vec4 C_E3  = ${reciprocalFactorial(3)};
    const vec4 C_E5  = ${reciprocalFactorial(5)};
    const vec4 C_E7  = ${reciprocalFactorial(7)};
    const vec4 C_E9  = ${reciprocalFactorial(9)};
    const vec4 C_E11 = ${reciprocalFactorial(11)};

    vec4 ps5;
    if (u_precisionTier <= 1) {
      float e7_t = 1.9841270113829523e-4 + fence1(p0 * (2.7557318844628753e-6 + fence1(2.505210838544172e-8 * p0)));
      float p5_0, p5_1;
      two_sum(C_E5.x, C_E5.y + fence1(p0 * e7_t), p5_0, p5_1);
      ps5 = vec4(p5_0, p5_1, 0.0, 0.0);
    } else {
      const vec4 C_E13 = ${reciprocalFactorial(13)};
      vec4 ps13 = vec4(C_E13.x, C_E13.y + u2.x * (7.6471637e-13 + 2.81145725e-15 * u2.x), 0.0, 0.0);
      vec4 ps11 = qs_add_mul_tail2_presplit(C_E11, u2, uxh.x, uxl.x, ps13);
      vec4 ps9 = qs_add_mul_tail2_presplit(C_E9, u2, uxh.x, uxl.x, ps11);
      vec4 ps7 = qs_add_mul_tail3_presplit(C_E7, u2, uxh.x, uxl.x, uxh.y, uxl.y, ps9);
      ps5 = qs_add_mul_presplit4(C_E5, u2, uxh, uxl, ps7);
    }
    vec4 ps3 = qs_add_mul_presplit4(C_E3, u2, uxh, uxl, ps5);
    vec4 t_poly = qs_mul_presplit_lhs(u2, uxh, uxl, ps3);
    vec4 shu = qs_add_f(u0, qs_mul_f(t_poly, u0));
    vec3 shuh, shul;
    split3(shu.xyz, shuh, shul);
    vec4 sh2 = qs_sq_presplit(shu, shuh, shul);
    vec4 chu = qs_sqrt(qs_add_f(1.0, sh2));
    vec4 shr = qs_mul_presplit_lhs(shu, shuh, shul, chu) * 2.0;
    return qs_add_f(1.0, qs_add(shr, sh2 * 2.0));
  }

  // Division-Free Scalar-Seeded 95-Bit qs_ln
  vec4 qs_ln(vec4 x) {
    if (x.x <= 0.0) return vec4(-1.0 / u_zero, 0.0, 0.0, 0.0);
    if (u_precisionTier == 0) return vec4(log(x.x), 0.0, 0.0, 0.0);
    uint bits = floatBitsToUint(x.x);
    int exp2 = int((bits >> 23u) & 0xFFu) - 127;
    uint mantBits = (bits & 0x007FFFFFu) | 0x3F800000u;
    float mScale = uintBitsToFloat(uint(clamp(127 - exp2, 1, 254)) << 23u);
    if (uintBitsToFloat(mantBits) > 1.41421356) {
      exp2 += 1;
      mScale *= 0.5;
    }
    vec4 m = x * mScale;
    float y0 = log(m.x);
    vec4 exponentTerm = (exp2 == 0) ? vec4(0.0) : qs_mul_f_presplit(QS_LN2, QS_LN2_H, QS_LN2_L, float(exp2));
    if (y0 == 0.0 && m.y == 0.0 && m.z == 0.0 && m.w == 0.0) return exponentTerm;
    vec4 em = qs_exp_scalar(-y0);
    vec4 w = qs_add_f(-1.0, qs_mul(m, em));
    vec4 corr;
    if (u_precisionTier <= 1) {
      corr = vec4(fence1(-0.5 * w.x * w.x), 0.0, 0.0, 0.0);
    } else {
      float w0h, w0l, p0, e0;
      split1(w.x, w0h, w0l);
      tp_fast(w.x, w0h, w0l, w.x, w0h, w0l, p0, e0);
      float c3 = w.x * p0 * 0.3333333432674408;
      float t1, t1e, w2_1, w2_2;
      two_sum(-0.5 * e0, -w.x * w.y, t1, t1e);
      two_sum(t1, c3, w2_1, w2_2);
      corr = vec4(-0.5 * p0, w2_1, w2_2 + t1e - w.x * w.z - 0.5 * w.y * w.y, 0.0);
    }
    vec4 lnM = qs_add_f(y0, qs_add(w, corr));
    return (exp2 == 0) ? lnM : qs_add(lnM, exponentTerm);
  }

  // Law 73: Fused Single-Renorm 3-Limb Residual qs_atan2 (Knuth two_sum invariant)
  vec4 qs_atan2(vec4 y, vec4 x) {
    if (y.x == 0.0) return (x.x >= 0.0) ? vec4(0.0) : QS_PI;
    if (x.x == 0.0) return (y.x > 0.0) ? QS_PIO2 : -QS_PIO2;
    if (u_precisionTier == 0) return vec4(atan(y.x, x.x), 0.0, 0.0, 0.0);
    float m = max(abs(x.x), abs(y.x));
    uint expBits = clamp(floatBitsToUint(m) & 0x7F800000u, 0x00800000u, 0x7E800000u);
    float invScale = uintBitsToFloat(0x7F000000u - expBits);
    vec4 xs = x * invScale;
    vec4 ys = y * invScale;
    float a0 = atan(ys.x, xs.x);
    vec4 s0, c0;
    qs_sincos(vec4(a0, 0.0, 0.0, 0.0), s0, c0);
    vec3 xsh, xsl, ysh, ysl, s0h, s0l, c0h, c0l;
    split3(xs.xyz, xsh, xsl);
    split3(ys.xyz, ysh, ysl);
    split3(s0.xyz, s0h, s0l);
    split3(c0.xyz, c0h, c0l);
    vec4 u = qs_sub_mul_presplit(ys, ysh, ysl, c0, c0h, c0l, xs, xsh, xsl, s0, s0h, s0l);
    vec4 v = qs_add_mul_pair_presplit(xs, xsh, xsl, c0, c0h, c0l, ys, ysh, ysl, s0, s0h, s0l);

    float yn = 1.0 / v.x;
    float q0 = fence1(u.x * yn);
    if (u_precisionTier == 1) {
      float a1, a2;
      two_sum(a0, q0, a1, a2);
      return vec4(a1, a2, 0.0, 0.0);
    }
    float v0h, v0l, v1h, v1l, q0h, q0l, p0, e0, p1, e1;
    split1(v.x, v0h, v0l);
    split1(v.y, v1h, v1l);
    split1(q0, q0h, q0l);
    tp_fast(v.x, v0h, v0l, q0, q0h, q0l, p0, e0);
    tp_fast(v.y, v1h, v1l, q0, q0h, q0l, p1, e1);
    float d0 = fence1(u.x - p0);
    float s1, s1e, u0, u0e, r1_0, r1_1a;
    two_sum(u.y, -p1, s1, s1e);
    two_sum(d0, s1, u0, u0e);
    two_sum(u0, -e0, r1_0, r1_1a);
    float r1_1 = r1_1a + (u.z - v.z * q0 + s1e - e1 + u0e);

    float q1 = r1_0 * yn;
    float q1h, q1l, m0, me0;
    split1(q1, q1h, q1l);
    tp_fast(v.x, v0h, v0l, q1, q1h, q1l, m0, me0);
    float k0 = fence1(r1_0 - m0);
    float r2_top = k0 + (r1_1 - v.y * q1 - me0);
    float t3 = q0 * q0 * q0 * 0.33333334;
    float q2 = (r2_top * yn) - t3;
    vec4 corr = qs_renorm_fast(q0, q1, q2, 0.0);
    return qs_add_f(a0, corr);
  }

  // Direct Half-Log Fused Norm-Squared cds_ln (single call site shared by ln, ln_branch, arg, asin, atan, pow, gamma, loggamma, zeta_ac)
  cqs cds_ln(cqs z) {
    float m = max(abs(z.re.x), abs(z.im.x));
    if (m == 0.0) return cqs(vec4(-1.0 / u_zero, 0.0, 0.0, 0.0), vec4(0.0));
    uint expBits = clamp(floatBitsToUint(m) & 0x7F800000u, 0x00800000u, 0x7E800000u);
    int exp2 = int((expBits >> 23u) & 0xFFu) - 127;
    float invScale = uintBitsToFloat(0x7F000000u - expBits);
    if (u_precisionTier == 0) {
      float xs0 = z.re.x * invScale;
      float ys0 = z.im.x * invScale;
      float ln0 = 0.5 * log(xs0 * xs0 + ys0 * ys0) + float(exp2) * 0.6931471824645996;
      return cqs(vec4(ln0, 0.0, 0.0, 0.0), vec4(atan(z.im.x, z.re.x), 0.0, 0.0, 0.0));
    }
    vec4 xs = z.re * invScale;
    vec4 ys = z.im * invScale;
    vec4 norm2 = qs_sum_sq(xs, ys);
    vec4 lnNorm = qs_add(qs_ln(norm2) * 0.5, qs_mul_f_presplit(QS_LN2, QS_LN2_H, QS_LN2_L, float(exp2)));
    return cqs(lnNorm, qs_atan2(z.im, z.re));
  }
`;

// Pure-Arithmetic Special-Function Series Helpers (ZERO ln, ZERO exp, ZERO sincos calls -> zero IR explosion)
const GLSL_CDS_SPECIAL_ARITH = `
  const vec4 QS_HALF_LN2PI_G = vec4(0.9189385175704956, 1.563136243269908e-8, -7.59732863278564e-16, 0.0);
  const vec4 QS_LNPI_G = vec4(1.1447298526763916, 3.3167379188546396e-8, -1.542566595456794e-15, 0.0);
  const vec4 LANCZOS_C[8] = vec4[8](
    vec4(676.5203857421875, -1.762030234822305e-5, 0.0, 0.0),
    vec4(-1259.13916015625, -5.656615278124809e-5, 0.0, 0.0),
    vec4(771.3234252929688, 3.484684369963943e-6, 0.0, 0.0),
    vec4(-176.6150360107422, 6.848601592801025e-6, 0.0, 0.0),
    vec4(12.507343292236328, -1.3549422546141148e-8, 0.0, 0.0),
    vec4(-0.138571098446846, 3.181125864310665e-9, 0.0, 0.0),
    vec4(9.984369578019572e-6, 0.0, 0.0, 0.0),
    vec4(1.5056327351493116e-7, 0.0, 0.0, 0.0)
  );

  // Pure 8-term Lanczos arithmetic sum (zero transcendentals; callers feed result to the single cds_ln site)
  cqs cds_lanczos_sum(cqs z) {
    if (u_precisionTier == 0) {
      float im2_0 = z.im.x * z.im.x;
      float sumRe0 = 0.99999999999980993;
      float sumW0 = 0.0;
      for (int k = 0; k < 8; k++) {
        float dx0 = z.re.x + float(k);
        float w0 = LANCZOS_C[k].x / (dx0 * dx0 + im2_0);
        sumRe0 += w0 * dx0;
        sumW0 += w0;
      }
      return cqs(vec4(sumRe0, 0.0, 0.0, 0.0), vec4(-z.im.x * sumW0, 0.0, 0.0, 0.0));
    }
    vec4 im2 = qs_sq(z.im);
    vec4 sumRe = vec4(0.99999999999980993, 0.0, 0.0, 0.0);
    vec4 sumW = vec4(0.0);
    int kLim = 8 + int(u_zero);
    for (int k = 0; k < kLim; k++) {
      vec4 dx = qs_add_f(float(k), z.re);
      vec4 d2 = qs_add(qs_sq(dx), im2);
      vec4 w = qs_mul(qs_rcp(d2), LANCZOS_C[k]);
      sumRe = qs_add(sumRe, qs_mul(w, dx));
      sumW = qs_add(sumW, w);
    }
    return cqs(sumRe, -qs_mul(z.im, sumW));
  }
`;

export const STAGE_OP_IDS = Object.freeze({
    none: 0,
    cds_sin: 1,
    cds_cos: 2,
    cds_tan: 3,
    cds_sec: 4,
    cds_sinh: 5,
    cds_cosh: 6,
    cds_tanh: 7,
    cds_exp: 8,
    cds_ln: 9,
    cds_asin: 10,
    cds_atan: 11,
    cds_sqrt: 12,
    cds_conj: 13,
    cds_zeta: 14,
    cds_zeta_ac: 15,
    cds_gamma: 16,
    cds_loggamma: 17
});

const BC_UBO_OFF = Object.freeze({
    META: 0,                                                       // ivec4: bcLen, repeatPC, isDerivative, usesCCoord
    HORNER_META: 4,                                                // vec4: radiusSq, hasRadius, hornerOrder, hasCenter
    HORNER_CENTER_RE: 8,
    HORNER_CENTER_IM: 12,
    INSTR: 16,                                                     // ivec4[MAX_OPS]
    CONST_RE: 16 + BC_LIMITS.MAX_OPS * 4,                          // vec4[MAX_CONSTS]
    CONST_IM: 16 + BC_LIMITS.MAX_OPS * 4 + BC_LIMITS.MAX_CONSTS * 4, // vec4[MAX_CONSTS]
    HORNER_RE: 16 + BC_LIMITS.MAX_OPS * 4 + BC_LIMITS.MAX_CONSTS * 8, // vec4[16]
    HORNER_IM: 16 + BC_LIMITS.MAX_OPS * 4 + BC_LIMITS.MAX_CONSTS * 8 + 64 // vec4[16]
});
const BC_UBO_SLOT_COUNT = BC_UBO_OFF.HORNER_IM + 64;
const BC_UBO_BYTES = BC_UBO_SLOT_COUNT * 4;

function buildBytecodeVmGLSL() {
    return `
    cqs eval_bytecode_vm(cqs z_in, cqs c_coord, int stepInCycle) {
      cqs acc = z_in, zReg = z_in;
      cqs stack[${BC_LIMITS.MAX_STACK - 1}];
      int vmLim = min(u_bcMeta.x, ${BC_LIMITS.MAX_OPS}) + int(u_zero);
      int start = (stepInCycle == 0) ? 0 : u_bcMeta.y;
      for (int pc = start; pc < vmLim; pc++) {
        int callStageOp = 0, callStageCount = 1, callPowInt = 1, postLnMode = 0;
        bool doRcp = false, doMul = false, doAdd = false;
        cqs aux = cqs(vec4(0.0), vec4(0.0));

        ivec4 inst = u_bcInstr[pc];
        int op = inst.x;
        int arg = inst.y;

        // A load immediately consumed by an operator travels in the
        // instruction's spare lanes. A binary operation takes its left
        // operand straight from acc, without a stack round trip.
        int load = inst.z & 255;
        int depth = inst.z >> 8;
        bool binary = op >= ${BC_OP.ADD} && op <= ${BC_OP.BESSEL_SERIES};
        cqs lhs = acc;
        if (load != 0) {
          if (depth > 0 && !binary) stack[depth - 1] = acc;
          depth++;
          if (load == ${BC_OP.PUSH_Z}) acc = z_in;
          else if (load == ${BC_OP.PUSH_C}) acc = c_coord;
          else if (load == ${BC_OP.PUSH_Z_REG}) acc = zReg;
          else if (load == ${BC_OP.PUSH_CONST}) {
            int ci = clamp(inst.w, 0, ${BC_LIMITS.MAX_CONSTS - 1});
            acc = cqs(u_bcConstRe[ci], u_bcConstIm[ci]);
          }
        }
        if (op <= ${BC_OP.LOGGAMMA}) {
          callStageOp = op;
          if (arg > 0 && load == 0) {
            callStageCount = arg;
            if (pc + 1 < vmLim || stepInCycle + 1 == u_outerChainCount) callPowInt = inst.w;
          }
        } else if (binary) {
          if (load == 0) lhs = stack[depth - 2];
          if (op == ${BC_OP.ADD}) {
            doAdd = true; aux = lhs;
          } else if (op == ${BC_OP.SUB}) {
            doAdd = true; aux = lhs; acc = cds_neg(acc);
          } else if (op == ${BC_OP.MUL} || op == ${BC_OP.MUL_POW}) {
            if (op == ${BC_OP.MUL_POW} && lhs.re.x < -1e30 && lhs.im.x == 0.0) {
              if (acc.re.x > 0.0) acc = cqs(vec4(-100.0, 0.0, 0.0, 0.0), vec4(0.0));
              else if (acc.re.x == 0.0 && acc.im.x == 0.0) acc = cqs(vec4(0.0), vec4(0.0));
              else acc = cqs(vec4(100.0, 0.0, 0.0, 0.0), vec4(0.0));
            } else {
              doMul = true; aux = lhs;
            }
          } else if (op == ${BC_OP.DIV}) {
            doRcp = true; doMul = true; aux = lhs;
          } else {
            aux = acc;
            acc = lhs;
            callStageOp = 19;
          }
        } else {
          switch (op) {
            case ${BC_OP.SWAP}: {
              cqs tmp = acc;
              acc = stack[depth - 2];
              stack[depth - 2] = tmp;
              break;
            }
            case ${BC_OP.STORE_Z_REG}:
              zReg = acc;
              if (depth > 1) acc = stack[depth - 2];
              break;
            case ${BC_OP.NEG}: acc = cds_neg(acc); break;
            case ${BC_OP.SQ}: doMul = true; aux = acc; break;
            case ${BC_OP.RCP}: doRcp = true; break;
            case ${BC_OP.POW_INT}: callPowInt = arg; break;
            case ${BC_OP.LN_BRANCH}: callStageOp = 9; postLnMode = 1; break;
            case ${BC_OP.ARG}: callStageOp = 9; postLnMode = 2; break;
            case ${BC_OP.ABS}: acc = cqs(qs_hypot(acc.re, acc.im), vec4(0.0)); break;
            case ${BC_OP.RE}: acc = cqs(acc.re, vec4(0.0)); break;
            case ${BC_OP.IM}: acc = cqs(acc.im, vec4(0.0)); break;
            case ${BC_OP.POLYNOMIAL}:
            case ${BC_OP.TAYLOR}: {
              int hOrd = clamp(int(u_hornerMeta.z), 0, ${BC_LIMITS.MAX_TAYLOR_ORDER});
              cqs hOrig = acc;
              cqs hDz = acc;
              if (u_hornerMeta.w > 0.5) {
                hDz = cds_sub(acc, cqs(u_hornerCenterRe, u_hornerCenterIm));
              }
              cqs hAcc = cqs(u_hornerCoeffRe[hOrd], u_hornerCoeffIm[hOrd]);
              int hLim = hOrd + int(u_zero);
              for (int hk = 0; hk < hLim; hk++) {
                int idx = hOrd - 1 - hk;
                hAcc = cds_add(cds_mul(hAcc, hDz), cqs(u_hornerCoeffRe[idx], u_hornerCoeffIm[idx]));
              }
              if (u_hornerMeta.y > 0.5) {
                hAcc = cds_mask_radius(hAcc, hOrig, u_hornerCenterRe.x, u_hornerCenterIm.x, u_hornerMeta.x);
              }
              acc = hAcc;
              break;
            }
          }
        }

        if (callStageOp > 0) {
          acc = cds_stage_chain_vm(callStageOp, acc, aux, callStageCount);
          if (postLnMode == 1) {
            float a0 = acc.im.x;
            float sh = 0.0;
            if (a0 > u_branchCutAngle) sh = -ceil((a0 - u_branchCutAngle) / TAU);
            else if (a0 <= u_branchCutAngle - TAU) sh = floor((u_branchCutAngle - a0) / TAU);
            if (sh != 0.0) acc.im = qs_add(acc.im, qs_mul_f(QS_TAU, sh));
          } else if (postLnMode == 2) {
            acc = cqs(acc.im, vec4(0.0));
          }
        }
        if (callPowInt < 0) doRcp = true;
        if (doRcp) acc = cds_rcp(acc);
        if (callPowInt != 1) {
          acc = cds_pow_int_pos(acc, abs(callPowInt));
        }
        if (doMul) acc = cds_mul(aux, acc);
        if (doAdd) acc = cds_add(aux, acc);
      }
      return acc;
    }`;
}

// Single-Call-Site Universal 96-Bit Compute Shader Builder (1 shader covers ALL 20 functions,
// parameters, Taylor, AC, OC, AC+OC, and custom expressions with <= 1 static call site per op)
export function buildUniversalComputeShader() {
    const vmDispatcherGLSL = `
    cqs cds_stage_op_vm(int opId, cqs z, cqs aux) {
      if (opId == 13) return cds_conj(z);
      if (opId == 14 && z.re.x <= 1.0) return cqs(vec4(0.0 / u_zero), vec4(0.0 / u_zero));
      if (opId == 15 && z.re.x == 0.0 && z.im.x == 0.0) return cqs(vec4(-0.5, 0.0, 0.0, 0.0), vec4(0.0));
      if (opId == 15 && z.im.x == 0.0 && z.re.x < 0.0 && floor(z.re.x) == z.re.x && mod(abs(z.re.x), 2.0) == 0.0) return cqs(vec4(0.0), vec4(0.0));
      if (opId == 16 && z.im.x == 0.0 && z.re.x <= 0.0 && floor(z.re.x) == z.re.x) return cqs(vec4(0.0 / u_zero), vec4(0.0 / u_zero));
      if (opId == 19 && z.re.x == 0.0 && z.im.x == 0.0) return cqs(QS_ONE, vec4(0.0));

      const vec4 ZETA_B[4] = vec4[4](
        vec4(0.0833333358168602, -2.4835268656582607e-9, 8.270454847999707e-17, 0.0),
        vec4(-0.0013888889225199819, 3.363109267312602e-11, 5.3927803e-19, 0.0),
        vec4(3.3068783523049206e-5, -4.533423134683499e-13, 0.0, 0.0),
        vec4(-8.267195880762301e-7, 1.1333557836708748e-14, 0.0, 0.0)
      );
      cqs r0 = cqs(vec4(0.0), vec4(0.0));
      cqs r1 = r0; cqs r2 = r0; cqs r3 = r0; cqs r4 = r0; cqs r5 = r0;
      bool reflect = false;
      int bK = 1;
      int bSub = 0;
      int lift = 0;
      float normalization = 1.0;
      int zM = 16;
      int zPhase = 0;
      int spLim = 1 + int(u_zero);

      if (opId == 10 || opId == 11) {
        spLim = 5 + int(u_zero);
      } else if (opId == 14 || opId == 15) {
        reflect = (opId == 15) && (z.re.x < 0.5);
        zM = clamp(int(ceil(abs(z.im.x) * 1.25)) + 16, 16, 64);
        spLim = (zM + (reflect ? 44 : 28)) + int(u_zero);
      } else if (opId == 16 || opId == 17) {
        reflect = (z.re.x < 0.5);
        spLim = (reflect ? 12 : 8) + int(u_zero);
      } else if (opId == 19) {
        // F_v(t) = 0F1(;v+1;t), t = -z^2/4. Increase the starting
        // order to bound cancellation along the oscillatory (real) axis.
        // The same series and descending recurrence apply to complex v.
        float x = abs(z.re.x);
        // Keep x^2 / (4 * (Re(v) + 1)) <= 4 for the starting series.
        // This bounds the absolute term sum on the real axis by exp(4)
        // within the recurrence budget, independently of camera scale.
        lift = int(clamp(ceil(x*x / 16.0 - aux.re.x - 1.0), 0.0, 384.0));
        spLim = 1 + 4 * 96 + 3 * lift + int(u_zero);
      }

      for (int sp = 0; sp < spLim; sp++) {
        int doTrig = 0;
        bool doLn = false;
        bool doLanczos = false;
        bool doSqrt = false;
        bool doRcp = false;
        bool doMul = false;
        bool doAdd = false;
        // Each stage step issues at most one unary operation. Keep its
        // input and result in the same slot across the shared ALU sites.
        cqs unary = z;
        cqs product = z; cqs mB = z;
        cqs sum = z; cqs aB = z;

        if (opId <= 8) {
          doTrig = opId;
        } else if (opId == 9) {
          doLn = true;
        } else if (opId == 12) {
          doSqrt = true;
        } else if (opId == 10) {
          if (sp == 0) { doMul = true; product = z; mB = z; }
          else if (sp == 1) { doAdd = true; sum = cqs(QS_ONE, vec4(0.0)); aB = cds_neg(r0); }
          else if (sp == 2) { doSqrt = true; unary = r0; }
          else if (sp == 3) { doAdd = true; sum = r0; aB = cqs(-z.im, z.re); }
          else { doLn = true; unary = r0; }
        } else if (opId == 11) {
          if (sp == 0) { doAdd = true; sum = cqs(QS_ONE, vec4(0.0)); aB = cqs(-z.im, z.re); }
          else if (sp == 1) { doAdd = true; sum = cqs(QS_ONE, vec4(0.0)); aB = cqs(z.im, -z.re); }
          else if (sp == 2) { doRcp = true; unary = r1; }
          else if (sp == 3) { doMul = true; product = r0; mB = r1; }
          else { doLn = true; unary = r0; }
        } else if (opId == 14 || opId == 15) {
          if (zPhase == 0) {
            if (reflect) { doAdd = true; sum = cqs(QS_ONE, vec4(0.0)); aB = cds_neg(z); }
          } else if (zPhase == 1) {
            doMul = true; product = cds_neg(r0);
            mB = cqs(texelFetch(u_integerLogs, ivec2(bK - 1, u_precisionTier), 0), vec4(0.0));
            doTrig = 8;
            doAdd = bK < zM; sum = r1;
          } else if (zPhase == 2) {
            if (bSub == 0) { doAdd = true; sum = r0; aB = cqs(vec4(-1.0, 0.0, 0.0, 0.0), vec4(0.0)); }
            else if (bSub == 1) { doRcp = true; unary = r5; doAdd = true; sum = r1; aB = cds_scale(r2, 0.5); }
            else if (bSub == 2) { doMul = true; product = cds_scale(r2, float(zM)); mB = r5; }
            else { doAdd = true; sum = r1; aB = r4; doMul = true; product = r0; mB = cds_scale(r2, 1.0 / float(zM)); }
          } else if (zPhase == 3) {
            if (bSub == 0) { doMul = true; product = r3; mB = cqs(ZETA_B[bK], vec4(0.0)); }
            else if (bSub == 1) { doAdd = true; sum = r1; aB = r4; }
            else if (bSub == 2) { doAdd = true; sum = r0; aB = cqs(vec4(float(2 * bK + 1), 0.0, 0.0, 0.0), vec4(0.0)); }
            else if (bSub == 3) { doAdd = true; sum = r0; aB = cqs(vec4(float(2 * bK + 2), 0.0, 0.0, 0.0), vec4(0.0)); doMul = true; product = r3; mB = r4; }
            else { doMul = true; product = r3; mB = cds_scale(r5, 1.0 / float(zM * zM)); }
          } else {
            if (bSub == 0) { doAdd = true; sum = r0; aB = cqs(vec4(6.5, 0.0, 0.0, 0.0), vec4(0.0)); }
            else if (bSub == 1) { doLn = true; unary = r4; doAdd = true; sum = r0; aB = cqs(vec4(-0.5, 0.0, 0.0, 0.0), vec4(0.0)); }
            else if (bSub == 2) { doMul = true; product = r3; mB = r5; doLanczos = true; doLn = true; }
            else if (bSub == 3) { doAdd = true; sum = r3; aB = cqs(QS_HALF_LN2PI_G, vec4(0.0)); }
            else if (bSub == 4) { doAdd = true; sum = r3; aB = cds_neg(r4); }
            else if (bSub == 5) { doAdd = true; sum = r3; aB = r5; doMul = true; product = z; mB = cqs(QS_LN2, vec4(0.0)); }
            else if (bSub == 6) { doAdd = true; sum = r3; aB = r4; }
            else if (bSub == 7) { doAdd = true; sum = z; aB = cqs(vec4(-1.0, 0.0, 0.0, 0.0), vec4(0.0)); }
            else if (bSub == 8) { doMul = true; product = r4; mB = cqs(QS_LNPI_G, vec4(0.0)); }
            else if (bSub == 9) {
              doAdd = true; sum = r3; aB = r4;
              cqs hz = cds_scale(z, 0.5);
              if (abs(hz.im.x) <= 15.0) { doTrig = 18; unary = hz; }
              else {
                float sgn = (hz.im.x > 0.0) ? 1.0 : -1.0;
                float xr = hz.re.x - 2.0 * floor(hz.re.x * 0.5);
                doMul = true; product = cqs(QS_PI, vec4(0.0));
                mB = cqs((hz.im.x > 0.0) ? hz.im : -hz.im, vec4(sgn * (0.5 - xr), 0.0, 0.0, 0.0));
              }
            } else if (bSub == 10) {
              if (abs(z.im.x) <= 30.0) { doLn = true; unary = r4; }
              else { doAdd = true; sum = r4; aB = cqs(-QS_LN2, vec4(0.0)); }
            } else if (bSub == 11) { doAdd = true; sum = r3; aB = r4; }
            else if (bSub == 12) { doTrig = 8; unary = r3; }
            else { doMul = true; product = r3; mB = r2; }
          }
        } else if (opId == 16 || opId == 17) {
          if (sp == 0) {
            if (reflect) { doAdd = true; sum = cqs(QS_ONE, vec4(0.0)); aB = cds_neg(z); }
          } else if (sp == 1) {
            doAdd = true; sum = r0; aB = cqs(vec4(6.5, 0.0, 0.0, 0.0), vec4(0.0));
          } else if (sp == 2) {
            doLn = true; unary = r4;
            doAdd = true; sum = r0; aB = cqs(vec4(-0.5, 0.0, 0.0, 0.0), vec4(0.0));
          } else if (sp == 3) {
            doMul = true; product = r2; mB = r1;
            doLanczos = true; doLn = true;
          } else if (sp == 4) {
            doAdd = true; sum = r1; aB = cqs(QS_HALF_LN2PI_G, vec4(0.0));
          } else if (sp == 5) {
            doAdd = true; sum = r1; aB = cds_neg(r4);
          } else if (sp == 6) {
            doAdd = true; sum = r1; aB = r2;
          } else if (sp == 7) {
            if (!reflect) { doTrig = 8; unary = r2; }
            else if (abs(z.im.x) <= 15.0) { doTrig = 18; unary = z; }
            else {
              float sgn = (z.im.x > 0.0) ? 1.0 : -1.0;
              float xr = z.re.x - 2.0 * floor(z.re.x * 0.5);
              doMul = true; product = cqs(QS_PI, vec4(0.0));
              mB = cqs((z.im.x > 0.0) ? z.im : -z.im, vec4(sgn * (0.5 - xr), 0.0, 0.0, 0.0));
            }
          } else if (sp == 8) {
            if (abs(z.im.x) <= 15.0) { doLn = true; unary = r3; }
            else { doAdd = true; sum = r3; aB = cqs(-QS_LN2, vec4(0.0)); }
          } else if (sp == 9) {
            doAdd = true; sum = r1; aB = r2;
          } else if (sp == 10) {
            doAdd = true; sum = cqs(QS_LNPI_G, vec4(0.0)); aB = cds_neg(r1);
          } else {
            doTrig = 8; unary = r1;
          }
        } else if (opId == 19) {
          if (sp == 0) {
            doMul = true; product = z; mB = z;
          } else if (bSub == 0) {
            doMul = true; product = r0; mB = r1;
            doAdd = true; sum = aux; aB = cqs(vec4(float(bK + lift), 0.0, 0.0, 0.0), vec4(0.0));
          } else if (bSub == 1) {
            doMul = true; product = r3; mB = cqs(vec4(float(bK), 0.0, 0.0, 0.0), vec4(0.0));
          } else if (bSub == 2) {
            doRcp = true; unary = r3;
            doMul = true; product = r1;
            doAdd = true; sum = r2;
          } else if (bSub == 3) {
            // Accumulate D_v = t F'_v with the series.
            doMul = true; product = r1; mB = cqs(vec4(float(bK), 0.0, 0.0, 0.0), vec4(0.0));
            doAdd = true; sum = r4;
          } else if (bSub == 4) {
            doMul = true; product = r0; mB = r2;
            doAdd = true; sum = aux; aB = cqs(vec4(float(lift), 0.0, 0.0, 0.0), vec4(0.0));
          } else if (bSub == 5) {
            // F_(v-1) = F_v + D_v / v
            doRcp = true; unary = r3;
            doMul = true; product = r4;
            doAdd = true; sum = r2;
          } else {
            // D_(v-1) = t F_v / v
            doMul = true; product = r1; mB = r5;
          }
        }

        // Forward results within an iteration while retaining one call site
        // per operation and the original order of all rounded operations.
        if (doLanczos) unary = cds_lanczos_sum(r0);
        if (doLn) unary = cds_ln(unary);
        else if (doSqrt) unary = cds_sqrt(unary);
        else if (doRcp) unary = cds_rcp(unary);
        if (doRcp && doMul) mB = unary;
        if (doMul) product = cds_mul(product, mB);
        if (zPhase == 1) unary = product;
        if (doTrig > 0) unary = cds_trig_hyp_vm(doTrig, unary);
        if (opId <= 9 || opId == 12) return unary;
        if (zPhase == 1) aB = unary;
        if ((doRcp && doMul) || (opId == 19 && bSub == 3)) aB = product;
        if (doAdd) sum = cds_add(sum, aB);

        if (opId == 10) {
          if (sp == 0) r0 = product;
          else if (sp == 1) r0 = sum;
          else if (sp == 2) r0 = unary;
          else if (sp == 3) r0 = sum;
          else return cqs(unary.im, -unary.re);
        } else if (opId == 11) {
          if (sp == 0) r0 = sum;
          else if (sp == 1) r1 = sum;
          else if (sp == 2) r1 = unary;
          else if (sp == 3) r0 = product;
          else return cqs(unary.im * 0.5, -unary.re * 0.5);
        } else if (opId == 14 || opId == 15) {
          if (zPhase == 0) {
            if (reflect) r0 = sum; else r0 = z;
            r1 = cqs(QS_ONE, vec4(0.0));
            bK = 2; bSub = 0; zPhase = 1;
          } else if (zPhase == 1) {
            if (bK < zM) { r1 = sum; bK++; }
            else { r2 = unary; zPhase = 2; }
          } else if (zPhase == 2) {
            if (bSub == 0) { r5 = sum; bSub = 1; }
            else if (bSub == 1) { r5 = unary; r1 = sum; bSub = 2; }
            else if (bSub == 2) { r4 = product; bSub = 3; }
            else { r1 = sum; r3 = product; bK = 0; bSub = 0; zPhase = 3; }
          } else if (zPhase == 3) {
            if (bSub == 0) { r4 = product; bSub = 1; }
            else if (bSub == 1) {
              r1 = sum;
              if (bK >= 3) {
                if (!reflect) return r1;
                r2 = r1; bSub = 0; zPhase = 4;
              } else { bSub = 2; }
            } else if (bSub == 2) { r4 = sum; bSub = 3; }
            else if (bSub == 3) { r5 = sum; r3 = product; bSub = 4; }
            else { r3 = product; bK++; bSub = 0; }
          } else {
            if (bSub == 0) { r4 = sum; bSub = 1; }
            else if (bSub == 1) { r5 = unary; r3 = sum; bSub = 2; }
            else if (bSub == 2) { r3 = product; r5 = unary; bSub = 3; }
            else if (bSub == 3) { r3 = sum; bSub = 4; }
            else if (bSub == 4) { r3 = sum; bSub = 5; }
            else if (bSub == 5) { r3 = sum; r4 = product; bSub = 6; }
            else if (bSub == 6) { r3 = sum; bSub = 7; }
            else if (bSub == 7) { r4 = sum; bSub = 8; }
            else if (bSub == 8) { r4 = product; bSub = 9; }
            else if (bSub == 9) { r3 = sum; if (abs(z.im.x) <= 30.0) r4 = unary; else r4 = product; bSub = 10; }
            else if (bSub == 10) { if (abs(z.im.x) <= 30.0) r4 = unary; else r4 = sum; bSub = 11; }
            else if (bSub == 11) { r3 = sum; bSub = 12; }
            else if (bSub == 12) { r3 = unary; bSub = 13; }
            else { return product; }
          }
        } else if (opId == 16 || opId == 17) {
          if (sp == 0) { if (reflect) r0 = sum; else r0 = z; }
          else if (sp == 1) { r4 = sum; }
          else if (sp == 2) { r1 = unary; r2 = sum; }
          else if (sp == 3) { r1 = product; r2 = unary; }
          else if (sp == 4) { r1 = sum; }
          else if (sp == 5) { r1 = sum; }
          else if (sp == 6) { r2 = sum; if (opId == 17 && !reflect) return r2; }
          else if (sp == 7) {
            if (!reflect) return unary;
            if (abs(z.im.x) <= 15.0) r3 = unary; else r3 = product;
          } else if (sp == 8) { if (abs(z.im.x) <= 15.0) r1 = unary; else r1 = sum; }
          else if (sp == 9) { r1 = sum; }
          else if (sp == 10) { r1 = sum; if (opId == 17) return r1; }
          else { return unary; }
        } else if (opId == 19) {
          if (sp == 0) {
            r0 = cds_scale(cds_neg(product), 0.25);
            r1 = cqs(QS_ONE, vec4(0.0));
            r2 = r1;
            bK = 1;
            bSub = 0;
          } else if (bSub == 0) {
            r1 = product; r3 = sum; bSub = 1;
          } else if (bSub == 1) {
            r3 = product; bSub = 2;
          } else if (bSub == 2 || bSub == 3) {
            if (bSub == 2) {
              r1 = product;
              r2 = sum;
              if (lift > 0) { bSub = 3; continue; }
            } else {
              r4 = sum;
            }
            float tm = max(abs(r1.re.x), abs(r1.im.x));
            float sm = max(abs(r2.re.x), abs(r2.im.x));
            float bTol = (u_precisionTier == 0) ? 1e-8 : ((u_precisionTier == 1) ? 1e-15 : 1e-29);
            if (tm <= bTol * sm) {
              if (lift == 0) return r2;
              bSub = 4;
              continue;
            }
            if (bK >= 96) return cqs(vec4(0.0 / u_zero), vec4(0.0 / u_zero));
            bK++;
            bSub = 0;
          } else if (bSub == 4) {
            r1 = product; r3 = sum; bSub = 5;
          } else if (bSub == 5) {
            r2 = sum; r5 = unary;
            if (--lift == 0) return cds_scale(r2, normalization);
            bSub = 6;
          } else {
            // Rescale both coordinates together before the low limbs
            // underflow. Powers of two leave the mantissas unchanged.
            float amplitude = max(max(abs(r2.re.x), abs(r2.im.x)), max(abs(product.re.x), abs(product.im.x)));
            float scale = 1.0;
            if (amplitude < 0.0009765625 && normalization > 1e-28) scale = 4294967296.0;
            if (amplitude > 1024.0 && normalization < 1.0) scale = 1.0 / 4294967296.0;
            r2 = cds_scale(r2, scale);
            r4 = cds_scale(product, scale);
            normalization /= scale;
            bSub = 4;
          }
        }
      }
      return z;
    }

    cqs cds_stage_chain_vm(int opId, cqs z, cqs aux, int n) {
      cqs w = z;
      int lim = n + int(u_zero);
      for (int i = 0; i < lim; i++) {
        if (cds_invalid(w)) break;
        cqs wn = cds_stage_op_vm(opId, w, aux);
        if (i + 1 == lim || (floatBitsToUint(wn.re) == floatBitsToUint(w.re) && floatBitsToUint(wn.im) == floatBitsToUint(w.im))) return wn;
        w = wn;
      }
      return w;
    }
    ${buildBytecodeVmGLSL()}`;

    const baseBody = `return eval_bytecode_vm(z, c_coord, stepInCycle);`;

    const evalBody = `float h = 0.0;
      float inv2h = 0.0;
      if (u_bcMeta.z == 1) {
        h = 0.0000152587890625 * max(1.0, max(abs(c_coord.re.x), abs(c_coord.im.x)));
        inv2h = 0.5 / h;
      }
      cqs wp = cqs(vec4(0.0), vec4(0.0));
      int dLim = 1 + u_bcMeta.z + int(u_zero);
      for (int d = 0; d < dLim; d++) {
        cqs zArg = z;
        cqs cArg = c_coord;
        if (u_bcMeta.z == 1) {
          float dh = (d == 0) ? h : -h;
          cArg = cds_add_f(c_coord, dh);
          if (u_useChainSeed == 0) zArg = cds_add_f(z, dh);
        }
        cqs val = zArg;
        int sLim = steps + int(u_zero);
        for (int s = 0; s < sLim; s++) {
          int cyc = s == 0 ? stepInCycle : (s % u_outerChainCount);
          val = eval_base(val, cArg, cyc);
          if (s + 1 == sLim || cds_invalid(val)) break;
        }
        if (u_bcMeta.z == 0) return val;
        if (d == 0) {
          wp = val;
        } else {
          return cds_scale(cds_sub(wp, val), inv2h);
        }
      }
      return wp;`;

    return `#version 300 es
    precision highp float;
    precision highp int;
    layout(location = 0) out vec4 outRe;
    layout(location = 1) out vec4 outIm;

    layout(std140) uniform BytecodeBlock {
      ivec4 u_bcMeta;
      vec4 u_hornerMeta;
      vec4 u_hornerCenterRe;
      vec4 u_hornerCenterIm;
      ivec4 u_bcInstr[${BC_LIMITS.MAX_OPS}];
      vec4 u_bcConstRe[${BC_LIMITS.MAX_CONSTS}];
      vec4 u_bcConstIm[${BC_LIMITS.MAX_CONSTS}];
      vec4 u_hornerCoeffRe[16];
      vec4 u_hornerCoeffIm[16];
    };

    uniform highp sampler2D u_integerLogs;
    uniform highp sampler2D u_prevRe;
    uniform highp sampler2D u_prevIm;
    uniform vec2 u_resolution;
    uniform vec2 u_sampleOrigin;
    uniform vec4 u_centerReQS;
    uniform vec4 u_centerImQS;
    uniform vec4 u_scaleQS;
    uniform int u_passIndex;
    uniform int u_batchSteps;
    uniform int u_completedSteps;
    uniform int u_totalSteps;
    uniform int u_recurrenceMode;
    uniform int u_outerChainCount;
    uniform int u_outerPowExp;
    uniform int u_useChainSeed;
    uniform vec4 u_chainSeedReQS;
    uniform vec4 u_chainSeedImQS;
    uniform float u_branchCutAngle;
    uniform int u_canMirrorTag;

    ${GLSL_CDS_CORE}
    ${GLSL_QS_SINCOS}
    ${GLSL_CDS_TRIG_EXP}
    ${GLSL_CDS_LN_POW}
    ${GLSL_CDS_SPECIAL_ARITH}
    ${vmDispatcherGLSL}

    cqs eval_base(cqs z, cqs c_coord, int stepInCycle) {
      ${baseBody}
    }

    cqs eval_full(cqs z, cqs c_coord, int stepInCycle, int steps) {
      ${evalBody}
    }

    void main() {
      cqs w;
      cqs c_coord = cqs(vec4(0.0), vec4(0.0));
      if (u_passIndex > 0) {
        ivec2 px = ivec2(gl_FragCoord.xy);
        w = cqs(texelFetch(u_prevRe, px, 0), texelFetch(u_prevIm, px, 0));
        // Law 60: Unified Cross-Pass Settled Sentinel (1e30 = settled in 1 FBO, 2e30 = mirrored in both ping-pong FBOs for Hardware Early-Stencil culling).
        // Checked BEFORE any coordinate math so settled pixels exit in 1 texture fetch.
        if (w.re.w >= 1e30) {
          outRe = vec4(w.re.xyz, (u_canMirrorTag == 1) ? 2e30 : 1e30);
          outIm = w.im;
          return;
        }
      }
      if (u_passIndex == 0 || u_bcMeta.w == 1) {
        vec2 uv = (gl_FragCoord.xy + u_sampleOrigin - 0.5 * u_resolution) / min(u_resolution.x, u_resolution.y);
        if (u_precisionTier == 0) {
          c_coord = cqs(
            vec4(u_centerReQS.x + u_scaleQS.x * (uv.x * 2.0), 0.0, 0.0, 0.0),
            vec4(u_centerImQS.x + u_scaleQS.x * (uv.y * 2.0), 0.0, 0.0, 0.0)
          );
        } else {
          vec3 scH, scL;
          split3(u_scaleQS.xyz, scH, scL);
          vec4 dx = qs_mul_f_presplit(u_scaleQS, scH, scL, uv.x * 2.0);
          vec4 dy = qs_mul_f_presplit(u_scaleQS, scH, scL, uv.y * 2.0);
          c_coord = cqs(qs_add(u_centerReQS, dx), qs_add(u_centerImQS, dy));
        }
        if (u_passIndex == 0) {
          if (u_useChainSeed == 1) {
            w = cqs(u_chainSeedReQS, u_chainSeedImQS);
          } else {
            w = c_coord;
          }
        }
      }

      float prevDiff2 = 1.0;
      bool derivChain = (u_bcMeta.z == 1 && u_recurrenceMode == 0);
      for (int i = 0; i < u_batchSteps; i++) {
        if (cds_invalid(w)) break;
        int globalStep = u_completedSteps + i;
        int stepInCycle = (u_outerChainCount > 1) ? (globalStep % u_outerChainCount) : 0;
        int efStep = derivChain ? 0 : stepInCycle;
        int efCount = derivChain ? u_totalSteps : 1;
        cqs wNext = eval_full(w, c_coord, efStep, efCount);
        if (derivChain) {
          w = wNext;
          break;
        }
        if (u_recurrenceMode == 0 && cds_invalid(wNext)) {
          w = wNext;
          // Invalid results are absorbing. Keep their invalid leading lane,
          // allowing the same early stencil rejection as fixed points.
          if (isnan(w.re.x) || isnan(w.im.x) || isinf(w.re.x) || isinf(w.im.x)) w.re.w = 1e30;
          break;
        }

        if (u_recurrenceMode == 1) {
          // Smooth Escape-Time Iteration Potential:
          // Pure iteration-potential coloring (zero final-value escAngle radial slices, zero modulus sawtooth jumps)
          float mag2Next = wNext.re.x * wNext.re.x + wNext.im.x * wNext.im.x;
          if (cds_invalid(wNext) || mag2Next > 65536.0) {
            float stepNum = float(globalStep + 1);
            float prevMag2 = w.re.x * w.re.x + w.im.x * w.im.x;
            float safeMag2 = cds_invalid(wNext) ? max(prevMag2 * prevMag2, 65536.001) : max(mag2Next, 65536.001);
            float log2Zn = 0.5 * log2(safeMag2);
            float nu = max(0.0, stepNum + 4.0 - log2(max(1.0, log2Zn)));
            float phaseTurn = fract(0.22 * log2(nu + 1.0));
            float phi = phaseTurn * TAU - PI;
            float R = 5.6568542;
            w = cqs(vec4(R * cos(phi), 0.0, 0.0, 1e30), vec4(R * sin(phi), 0.0, 0.0, 0.0));
            break;
          }
          w = wNext;
        } else if (u_recurrenceMode == 2) {
          // Smooth Attractor Convergence Iteration Potential
          float dRe = wNext.re.x - w.re.x;
          float dIm = wNext.im.x - w.im.x;
          float diff2 = dRe * dRe + dIm * dIm;
          if (diff2 < 1e-8) {
            float stepNum = float(globalStep + 1);
            float logPrev = 0.5 * log(max(1e-20, prevDiff2));
            float logCur = 0.5 * log(max(1e-24, diff2));
            float frac = clamp((-9.21034 - logPrev) / min(-1e-4, logCur - logPrev), 0.0, 1.0);
            float nu = max(0.0, stepNum - 1.0 + frac);
            float rootAngle = atan(wNext.im.x, wNext.re.x);
            float phi = rootAngle + 0.55 * sin(nu * 0.32);
            float R = 5.6568542;
            w = cqs(vec4(R * cos(phi), 0.0, 0.0, 1e30), vec4(R * sin(phi), 0.0, 0.0, 0.0));
            break;
          }
          prevDiff2 = max(1e-20, diff2);
          w = wNext;
        } else {
          bool homStep = (u_outerChainCount == 1) || (stepInCycle > 0 && u_totalSteps == u_outerChainCount && u_outerPowExp == 1);
          if (homStep) {
            if (floatBitsToUint(wNext.re) == floatBitsToUint(w.re) && floatBitsToUint(wNext.im) == floatBitsToUint(w.im)) {
              w = wNext;
              if (w.re.w == 0.0 && u_outerChainCount == 1) w.re.w = 1e30;
              break;
            }
          }
          w = wNext;
        }
      }

      outRe = w.re;
      outIm = w.im;
    }
  `;
}

// Law 77: Stripped Display Core (only 96-bit core + atan2/ln; zero unused trig/hyperbolic bodies in FS_DISPLAY)
export const GLSL_DISPLAY_CORE = `
  ${GLSL_CDS_CORE}
  ${GLSL_QS_SINCOS}
  ${GLSL_CDS_LN_POW}
`;

// Hardware Early-Stencil Settled-Pixel Marker (writes stencil=1 into stencil-only FBO for mirrored 2e30 pixels)
export const FS_STENCIL_MARK = `#version 300 es
  precision highp float;
  precision highp int;
  uniform highp sampler2D u_stateReTex;
  void main() {
    if (!(texelFetch(u_stateReTex, ivec2(gl_FragCoord.xy), 0).w >= 1.5e30)) discard;
  }
`;

// Law 55, Law 56, Law 70 & Law 77: Single Unified Domain Coloring Display Shader with Cauchy-Riemann Differential SSAA
export const FS_DISPLAY = `#version 300 es
  precision highp float;
  precision highp int;
  out vec4 fragColor;

  uniform highp sampler2D u_stateReTex;
  uniform highp sampler2D u_stateImTex;
  uniform sampler2D u_paletteLUT;
  uniform vec2 u_resolution;
  uniform vec2 u_fboResolution;
  uniform vec2 u_sampleOrigin;
  uniform int u_palette;
  uniform int u_paletteCount;
  uniform int u_showModulus;
  uniform int u_showPhase;
  uniform int u_recurrenceMode;
  uniform float u_ssaa;
  uniform vec3 u_bcs;

  ${GLSL_DISPLAY_CORE}

  vec3 lut(float t) {
    float v = (float(u_palette) + 0.5) / float(max(1, u_paletteCount));
    return texture(u_paletteLUT, vec2(fract(t), v)).rgb;
  }

  cqs sanitize_settled(cqs w) {
    float rw3 = (w.re.w >= 1e30) ? 0.0 : w.re.w;
    return cqs(vec4(w.re.xyz, rw3), w.im);
  }

  // Law 54 & Law 55: 96-Bit 4-Limb Exponent-Scaled Display Metrics with Sub-Ring Exact Distance
  void domain_metrics(cqs wRaw, out float normPhase, out float fracMag, out float log2Mag, out float magApprox, out float distToRing, out float distToRay) {
    if (u_recurrenceMode > 0) {
      if (wRaw.re.w >= 1e30 || (u_recurrenceMode == 2 && (wRaw.re.x != 0.0 || wRaw.im.x != 0.0))) {
        float phase = atan(wRaw.im.x, wRaw.re.x);
        normPhase = fract((phase + PI) / TAU);
        fracMag = 0.5;
        log2Mag = 2.5;
        magApprox = 5.6568542;
        distToRing = 0.5;
        float np12 = normPhase * 12.0;
        distToRay = (wRaw.re.w >= 1e30) ? min(0.5, abs(np12 - round(np12))) : 0.5;
        return;
      }
      normPhase = 0.0;
      fracMag = 0.0;
      log2Mag = -126.0;
      magApprox = 0.0;
      distToRing = 0.5;
      distToRay = 0.5;
      return;
    }
    cqs w = sanitize_settled(wRaw);
    float m = max(abs(w.re.x), abs(w.im.x));
    if (m == 0.0) {
      normPhase = 0.0;
      fracMag = 0.0;
      log2Mag = -126.0;
      magApprox = 0.0;
      distToRing = 0.5;
      distToRay = 0.5;
      return;
    }
    uint expBits = clamp(floatBitsToUint(m) & 0x7F800000u, 0x00800000u, 0x7E800000u);
    float exp2 = float(int(expBits >> 23u) - 127);
    float invScale = uintBitsToFloat(0x7F000000u - expBits);
    vec4 xs = w.re * invScale;
    vec4 ys = w.im * invScale;

    vec4 ph = qs_atan2(ys, xs);
    vec4 npQS = qs_mul_presplit_lhs(QS_INV_TAU, QS_INV_TAU_H, QS_INV_TAU_L, qs_add(ph, QS_PI));
    vec4 npPos = qs_add_f(-floor(npQS.x), npQS);
    normPhase = fract(fence1(npPos.x - floor(npPos.x)) + ((npPos.y + npPos.z) + npPos.w));
    vec4 np12 = npQS * 12.0;
    vec4 dRayQS = qs_add_f(-round(np12.x), np12);
    distToRay = min(0.5, abs(dRayQS.x + dRayQS.y));

    vec4 norm2 = qs_sum_sq(xs, ys);
    vec4 lg2 = qs_mul_presplit_lhs(QS_LOG2E, QS_LOG2E_H, QS_LOG2E_L, qs_ln(norm2)) * 0.5;
    vec4 lg2Pos = qs_add_f(-floor(lg2.x), lg2);
    float l0 = lg2Pos.x;
    float l1 = (lg2Pos.y + lg2Pos.z) + lg2Pos.w;
    float fl = floor(l0);
    fracMag = fract(fence1(l0 - fl) + l1);
    vec4 dRingQS = qs_add_f(-round(lg2.x), lg2);
    distToRing = min(0.5, abs(dRingQS.x + dRingQS.y));
    log2Mag = lg2.x + exp2;
    magApprox = (exp2 >= 6.0) ? 64.0 : ((exp2 <= -20.0) ? 0.0 : sqrt(max(0.0, norm2.x)) * uintBitsToFloat(expBits));
  }

  vec3 shade_from_metrics(float normPhase, float fracMag, float log2Mag, float magApprox, float distToRing, float distToRay, float fwMod, float fwPhase) {
    if (log2Mag <= -125.0) return vec3(0.03, 0.03, 0.04);

    vec3 col = lut(normPhase);

    if (u_showModulus == 1 && u_recurrenceMode == 0) {
      float nyquistFade = 1.0 - smoothstep(0.24, 0.52, fwMod);
      float ringLine = 1.0 - (1.0 - smoothstep(0.0, 1.15, distToRing / max(fwMod, 1e-30))) * nyquistFade;

      float octaveSaw = fracMag - 0.5;
      float harmonicWave = sin(TAU * fracMag);
      float bandShade = 1.0 + 0.17 * octaveSaw * (0.45 + 0.55 * nyquistFade) - 0.095 * harmonicWave * (0.38 + 0.62 * nyquistFade);
      col *= mix(1.0, 0.62, 1.0 - ringLine) * bandShade;
    }

    if (u_showPhase == 1 && u_recurrenceMode == 0) {
      float nyquistFadeP = 1.0 - smoothstep(0.24, 0.52, fwPhase);
      float rayLine = 1.0 - (1.0 - smoothstep(0.0, 1.15, distToRay / max(fwPhase, 1e-30))) * nyquistFadeP;
      col *= mix(1.0, 0.68, 1.0 - rayLine);
    }

    float zeroDark = 1.0 - 0.86 * exp(-magApprox * 1.85);
    float poleGlow = smoothstep(4.0, 10.5, log2Mag);
    col *= zeroDark;
    return mix(col, vec3(0.97, 0.96, 0.93), poleGlow * 0.34);
  }

  vec3 shade_domain_point(cqs w, float fwMod, float fwPhase) {
    if (cds_invalid(w)) {
      return vec3(0.95, 0.94, 0.91);
    }
    float normPhase, fracMag, log2Mag, magApprox, distToRing, distToRay;
    domain_metrics(w, normPhase, fracMag, log2Mag, magApprox, distToRing, distToRay);
    return shade_from_metrics(normPhase, fracMag, log2Mag, magApprox, distToRing, distToRay, fwMod, fwPhase);
  }

  // Law 77: Guarded Cauchy-Riemann Complex Logarithm Differential SSAA Tap Evaluator
  vec3 shade_domain_tap_cr(
    cqs wTapRaw, bool useCrTap,
    cqs w00s,
    float invScale0,
    float u0,
    float v0,
    float invNorm0,
    float normPhase0,
    float fracMag0,
    float log2Mag0,
    float fwMod,
    float fwPhase
  ) {
    if (cds_invalid(wTapRaw)) {
      return vec3(0.95, 0.94, 0.91);
    }
    float a = 0.0, b = 0.0;
    if (useCrTap) {
      cqs wTap = sanitize_settled(wTapRaw);
      vec4 dReQS = qs_sub(wTap.re * invScale0, w00s.re * invScale0);
      vec4 dImQS = qs_sub(wTap.im * invScale0, w00s.im * invScale0);
      float du = dReQS.x + dReQS.y;
      float dv = dImQS.x + dImQS.y;
      a = (du * u0 + dv * v0) * invNorm0;
      b = (dv * u0 - du * v0) * invNorm0;
    }
    if (!useCrTap || a * a + b * b > 0.04) {
      return shade_domain_point(wTapRaw, fwMod, fwPhase);
    }
    float dlnMag = a - 0.5 * (a * a - b * b) + 0.33333333 * a * (a * a - 3.0 * b * b);
    float dArg = b * (1.0 - a + a * a - 0.33333333 * b * b);
    float dLog2 = dlnMag * 1.4426950408889634;
    float dPhaseNorm = dArg * (1.0 / TAU);

    float normPhase = fract(normPhase0 + dPhaseNorm);
    float np12 = normPhase * 12.0;
    float distToRay = min(0.5, abs(np12 - round(np12)));

    float fracMag = fract(fracMag0 + dLog2);
    float distToRing = min(0.5, abs(fracMag - round(fracMag)));
    float log2Mag = log2Mag0 + dLog2;
    float magApprox = (log2Mag >= 6.0) ? 64.0 : ((log2Mag <= -20.0) ? 0.0 : exp2(log2Mag));
    return shade_from_metrics(normPhase, fracMag, log2Mag, magApprox, distToRing, distToRay, fwMod, fwPhase);
  }

  cqs fetch_state_clamped(ivec2 px) {
    ivec2 cpx = clamp(px, ivec2(0), ivec2(u_fboResolution) - ivec2(1)) - ivec2(u_sampleOrigin);
    return cqs(texelFetch(u_stateReTex, cpx, 0), texelFetch(u_stateImTex, cpx, 0));
  }

  // Exact 2D Area-Integrated Full-Footprint SSAA Resolve + Symmetric Sub-Pixel Jacobian
  vec3 shade_domain_ssaa(vec2 fragxy) {
    vec2 ratio = u_fboResolution / u_resolution;
    vec2 fboMin = (fragxy - vec2(0.5)) * ratio;
    vec2 fboMax = (fragxy + vec2(0.5)) * ratio;
    ivec2 pMin = ivec2(floor(fboMin));
    ivec2 pMax = min(pMin + ivec2(3), max(pMin, ivec2(ceil(fboMax)) - ivec2(1)));
    ivec2 pCenter = clamp(ivec2(floor(fragxy * ratio)), pMin, pMax);

    cqs w00 = fetch_state_clamped(pCenter);
    bool inv00 = cds_invalid(w00);

    float fwMod = 0.5;
    float fwPhase = 0.5;
    float dLnW = 1.0;
    float m0 = 0.0;
    float invScale0 = 1.0;
    float u0 = 0.0;
    float v0 = 0.0;
    float invNorm0 = 1.0;
    cqs w00s = cqs(vec4(0.0), vec4(0.0));
    bool canEarlySkip = false;

    if (u_recurrenceMode == 0 && !inv00) {
      cqs w10 = fetch_state_clamped(pCenter + ivec2(1, 0));
      cqs w01 = fetch_state_clamped(pCenter + ivec2(0, 1));
      cqs wm10 = fetch_state_clamped(pCenter + ivec2(-1, 0));
      cqs w0m1 = fetch_state_clamped(pCenter + ivec2(0, -1));
      bool inv10 = cds_invalid(w10);
      bool inv01 = cds_invalid(w01);
      bool invM10 = cds_invalid(wm10);
      bool inv0M1 = cds_invalid(w0m1);

      w00s = sanitize_settled(w00);
      m0 = max(abs(w00s.re.x), abs(w00s.im.x));
      invScale0 = (m0 > 0.0)
        ? uintBitsToFloat(0x7F000000u - clamp(floatBitsToUint(m0) & 0x7F800000u, 0x00800000u, 0x7E800000u))
        : 1.0;

      cqs w10s = w00s;
      if (!inv10) w10s = sanitize_settled(w10);
      cqs w01s = w00s;
      if (!inv01) w01s = sanitize_settled(w01);
      cqs wm10s = w00s;
      if (!invM10) wm10s = sanitize_settled(wm10);
      cqs w0m1s = w00s;
      if (!inv0M1) w0m1s = sanitize_settled(w0m1);

      vec4 dwReXp = qs_sub(w10s.re * invScale0, w00s.re * invScale0);
      vec4 dwImXp = qs_sub(w10s.im * invScale0, w00s.im * invScale0);
      vec4 dwReXm = qs_sub(w00s.re * invScale0, wm10s.re * invScale0);
      vec4 dwImXm = qs_sub(w00s.im * invScale0, wm10s.im * invScale0);
      vec4 dwReYp = qs_sub(w01s.re * invScale0, w00s.re * invScale0);
      vec4 dwImYp = qs_sub(w01s.im * invScale0, w00s.im * invScale0);
      vec4 dwReYm = qs_sub(w00s.re * invScale0, w0m1s.re * invScale0);
      vec4 dwImYm = qs_sub(w00s.im * invScale0, w0m1s.im * invScale0);

      float dWx = max(
        length(vec2(dwReXp.x + dwReXp.y, dwImXp.x + dwImXp.y)),
        length(vec2(dwReXm.x + dwReXm.y, dwImXm.x + dwImXm.y))
      );
      float dWy = max(
        length(vec2(dwReYp.x + dwReYp.y, dwImYp.x + dwImYp.y)),
        length(vec2(dwReYm.x + dwReYm.y, dwImYm.x + dwImYm.y))
      );
      u0 = (w00s.re.x + w00s.re.y) * invScale0;
      v0 = (w00s.im.x + w00s.im.y) * invScale0;
      float norm0 = max(1e-30, u0 * u0 + v0 * v0);
      invNorm0 = 1.0 / norm0;
      float wMag = sqrt(norm0);
      dLnW = max(1e-30, 0.70710678 * length(vec2(dWx, dWy)) / wMag);

      float ssaaScale = max(1.0, max(ratio.x, ratio.y));
      fwMod = clamp(dLnW * 1.4426950408889634 * ssaaScale, 1e-30, 1.0);
      fwPhase = clamp(dLnW * (12.0 / TAU) * ssaaScale, 1e-30, 1.0);
      canEarlySkip = (!inv10 && !inv01 && !invM10 && !inv0M1 && dLnW < 0.004);
    }

    float normPhase0 = 0.0, fracMag0 = 0.0, log2Mag0 = -126.0, magApprox0 = 0.0, distToRing0 = 0.5, distToRay0 = 0.5;
    vec3 c00 = vec3(0.95, 0.94, 0.91);
    if (!inv00) {
      domain_metrics(w00, normPhase0, fracMag0, log2Mag0, magApprox0, distToRing0, distToRay0);
      c00 = shade_from_metrics(normPhase0, fracMag0, log2Mag0, magApprox0, distToRing0, distToRay0, fwMod, fwPhase);
    }

    if (u_ssaa <= 1.05 || (pMin.x == pMax.x && pMin.y == pMax.y)) {
      return c00;
    }
    if (canEarlySkip && distToRing0 > 2.5 * fwMod && (u_showPhase == 0 || distToRay0 > 2.5 * fwPhase)) {
      return c00;
    }

    bool useCrTap = (u_recurrenceMode == 0 && !inv00 && dLnW < 0.08 && m0 > 0.0 && log2Mag0 > -120.0);
    vec3 accSq = vec3(0.0);
    float totalW = 0.0;
    for (int iy = pMin.y; iy <= pMax.y; iy++) {
      float wy = clamp(min(float(iy + 1), fboMax.y) - max(float(iy), fboMin.y), 0.0, 1.0);
      if (wy <= 1e-5) continue;
      for (int ix = pMin.x; ix <= pMax.x; ix++) {
        float wx = clamp(min(float(ix + 1), fboMax.x) - max(float(ix), fboMin.x), 0.0, 1.0);
        float w = wx * wy;
        if (w <= 1e-5) continue;
        vec3 cTap;
        if (ix == pCenter.x && iy == pCenter.y) {
          cTap = c00;
        } else {
          cqs wTap = fetch_state_clamped(ivec2(ix, iy));
          cTap = shade_domain_tap_cr(wTap, useCrTap, w00s, invScale0, u0, v0, invNorm0, normPhase0, fracMag0, log2Mag0, fwMod, fwPhase);
        }
        accSq += (cTap * cTap) * w;
        totalW += w;
      }
    }
    return sqrt(max(vec3(0.0), accSq / max(totalW, 1e-5)));
  }

  vec3 apply_bcs(vec3 col) {
    col += u_bcs.x;
    col = (col - 0.5) * u_bcs.y + 0.5;
    float luma = dot(col, vec3(0.2126, 0.7152, 0.0722));
    col = mix(vec3(luma), col, u_bcs.z);
    return clamp(col, 0.0, 1.0);
  }

  void main() {
    vec3 col = shade_domain_ssaa(gl_FragCoord.xy);
    fragColor = vec4(apply_bcs(col), 1.0);
  }
`;
// ============================================================================
// 3. STRICT AST & CORE STATE TO 96-BIT QUAD-SINGLE (cqs) GLSL COMPILER
// ============================================================================
const FN_MAP = Object.freeze({
    sin: 'cds_sin',
    cos: 'cds_cos',
    tan: 'cds_tan',
    sec: 'cds_sec',
    sinh: 'cds_sinh',
    cosh: 'cds_cosh',
    tanh: 'cds_tanh',
    exp: 'cds_exp',
    ln: 'cds_ln',
    log: 'cds_ln',
    asin: 'cds_asin',
    atan: 'cds_atan',
    gamma: 'cds_gamma',
    loggamma: 'cds_loggamma',
    zeta: 'cds_zeta',
    zeta_ac: 'cds_zeta_ac',
    sqrt: 'cds_sqrt',
    conj: 'cds_conj'
});

// Law 1 & Law 3: Tier-scaled formally verified batch cap from Bend 2 proof engine
export function computeCertifiedBatchSize(opCostClass, avgStepWeight, precisionTier = 2) {
    const cap = Number(bendEngine.live_ui_certified_batch_cap(1, opCostClass, precisionTier));
    return opCostClass
        ? Math.max(1, Math.min(cap, Math.floor(cap / Math.max(1, avgStepWeight * 0.25))))
        : Math.max(1, Math.min(cap, Math.round(cap / Math.max(1, avgStepWeight))));
}

// Law 1 & Law 3: Bend-certified adaptive arithmetic width selector (0=FP32 24b, 1=DF48 48b, 2=QS96 96b)
// Derived continuously from viewport bit dynamic range + mode/function error guards (zero magic zoom thresholds).
export function computeCertifiedPrecisionTier(planeParams, compiled, runtimeState, fboDim = 1200) {
    ensureBigIntCamera(planeParams);
    const scaleMant = Number.isFinite(planeParams?.scaleMant) && planeParams.scaleMant > 0
        ? planeParams.scaleMant
        : 2.4;
    const scaleExp10 = Number.isFinite(planeParams?.scaleExp10) ? planeParams.scaleExp10 : 0;
    const log2HalfSpan = Math.log2(scaleMant) + scaleExp10 * Math.LOG2E * Math.LN10;

    const cRe = typeof planeParams?.centerBigX === 'bigint' ? Math.abs(bigFixedToNumber(planeParams.centerBigX)) : 0;
    const cIm = typeof planeParams?.centerBigY === 'bigint' ? Math.abs(bigFixedToNumber(planeParams.centerBigY)) : 0;
    const centerMag = Math.max(cRe, cIm);
    const log2Center = centerMag > 0 && Number.isFinite(centerMag) ? Math.log2(centerMag) : -126;

    const resolvedFboDim = Math.max(256, Number(fboDim) || 1200);
    const pixelBits = Math.log2(resolvedFboDim);
    const panelFloor = resolvedFboDim > 256 ? 25 : 1;
    const coordBits = Math.max(0, Math.max(0, log2Center) - log2HalfSpan) + pixelBits + 4;
    const derivGuard = compiled?.isDerivative ? 18 : 0;
    const specialGuard = compiled?.isHeavy ? 12 : 0;
    const totalSteps = Math.max(1, getEffectiveChainCount(runtimeState) * Math.max(1, compiled?.outerChainCount ?? 1));
    const iterGuard = totalSteps > 1 ? Math.min(8, Math.ceil(Math.log2(Math.min(totalSteps, 4096)) * 0.75)) : 0;

    const reqBits = Math.max(panelFloor, Math.min(96, Math.ceil(coordBits + derivGuard + specialGuard + iterGuard)));
    return Number(bendEngine.certified_precision_tier(reqBits));
}

// Law 2 & Law 4: Single-source-of-truth panel FBO resolution & per-draw-call batch planner.
// Cold-start (adaptiveBatchScale <= 1.0) strictly respects Bend's certified safe launch budget;
// live GPU fence feedback (adaptiveBatchScale > 1.0) scales batchCap smoothly up to hardware throughput.
// Three pairs of RGBA32F textures cost 96 bytes per sample. Keep the
// working set below 576 MiB, regardless of CSS size, DPR and zoom. The
// resolve buffer retains the full canvas while the work textures rotate.
export const DOMAIN_TEXTURE_LIMIT = Number(bendEngine.ssaa_effective_tex_cap());
const MAX_FBO_TEXELS = (576 * 1024 * 1024) / (3 * 2 * 4 * 4);
function computeWorkstationCanvasSizing(cssW, cssH, dprIn = 1, resScaleIn = 1.5, maxTex = DOMAIN_TEXTURE_LIMIT) {
    const safeCssW = Math.max(1, Math.floor(Number(cssW) || 1));
    const safeCssH = Math.max(1, Math.floor(Number(cssH) || 1));
    const dpr = Number.isFinite(dprIn) ? Math.max(1, Math.min(dprIn, 2)) : 1;
    const dispScale = Math.min(dpr, maxTex / Math.max(1, safeCssW, safeCssH));
    const dispW = Math.max(1, Math.round(safeCssW * dispScale));
    const dispH = Math.max(1, Math.round(safeCssH * dispScale));
    const resScale = Number.isFinite(Number(resScaleIn)) && Number(resScaleIn) > 0 ? Number(resScaleIn) : 1.5;
    const sampleW = Math.max(1, Math.round(dispW * resScale));
    const sampleH = Math.max(1, Math.round(dispH * resScale));

    // The texture budget limits a single draw, never the sample lattice.
    // Split on output pixel edges. Include the one-texel derivative stencil
    // whenever it extends beyond the area filter's footprint.
    let cols = Math.min(dispW, Math.ceil(sampleW / maxTex));
    let rows = Math.min(dispH, Math.max(Math.ceil(sampleH / maxTex), Math.ceil(sampleW * sampleH / (cols * MAX_FBO_TEXELS))));
    for (;;) {
        const xs = sampleSpans(dispW, sampleW, cols);
        const ys = sampleSpans(dispH, sampleH, rows);
        const fboW = Math.max(...xs.map(x => x.size));
        const fboH = Math.max(...ys.map(y => y.size));
        const fboTexels = fboW * fboH;
        if (fboW <= maxTex && fboH <= maxTex && fboTexels <= MAX_FBO_TEXELS) {
            return { cssW, cssH, dpr, dispW, dispH, resScale, fboScaleCap: resScale, sampleW, sampleH,
                fboW, fboH, fboTexels, xs, ys, tileCount: cols * rows };
        }
        if (cols === dispW && rows === dispH) throw new RangeError('SSAA footprint exceeds texture budget');
        if ((fboW > maxTex && cols < dispW) || rows === dispH) cols++;
        else rows++;
    }
}

function sampleSpans(pixels, samples, count) {
    if (count === 1) return [{ start: 0, length: pixels, origin: 0, size: samples }];
    const ratio = f32(samples / pixels);
    return Array.from({ length: count }, (_, i) => {
        const start = Math.floor(i * pixels / count);
        const end = Math.floor((i + 1) * pixels / count);
        const origin = Math.max(0, Math.min(Math.floor(f32(start * ratio)), Math.floor(f32((start + 0.5) * ratio)) - 1));
        const limit = Math.min(samples, Math.max(Math.ceil(f32(end * ratio)), Math.floor(f32((end - 0.5) * ratio)) + 2));
        return { start, length: end - start, origin, size: limit - origin };
    });
}

function computeBatchCapFromSizing(sizing, opCostClass = 0, astWeight = 1, precisionTier = 1, adaptiveBatchScale = 1.0) {
    const baseBatch = computeCertifiedBatchSize(opCostClass, astWeight, precisionTier);
    const areaScale = Math.min(1.0, 1000000 / sizing.fboTexels);
    const scaled = Math.floor(baseBatch * areaScale * adaptiveBatchScale);
    // Bound each batch in words, including when fence feedback grows it.
    const wordCost = Number(bendEngine.tier_word_cost(precisionTier));
    const workCap = Math.max(1, Math.floor(300000000 / (sizing.fboTexels * wordCost)));
    const feedbackCap = adaptiveBatchScale > 1 ? Math.max(baseBatch, opCostClass ? 32 : 128) : baseBatch;
    const batchCap = Math.max(1, Math.min(feedbackCap, workCap, Math.max(scaled, Math.ceil(baseBatch / 8))));
    return { baseBatch, areaScale, batchCap };
}

export function computeWorkstationDispatchPlan(
    cssW,
    cssH,
    dprIn = 1,
    resScaleIn = 1.5,
    maxTex = DOMAIN_TEXTURE_LIMIT,
    opCostClass = 0,
    astWeight = 1,
    precisionTier = 1,
    adaptiveBatchScale = 1.0
) {
    const sizing = computeWorkstationCanvasSizing(cssW, cssH, dprIn, resScaleIn, maxTex);
    const batch = computeBatchCapFromSizing(sizing, opCostClass, astWeight, precisionTier, adaptiveBatchScale);
    return { ...sizing, ...batch };
}

// Law 51, Law 56 & Law 63: Multi-Stage Peel Decomposition for 0ms Uniform Re-Use Across Arbitrary Nesting
function peelUnaryAndPowerStages(node) {
    const stages = [];
    let cur = unwrapGroup(node);

    while (stages.length < 8) {
        cur = unwrapGroup(cur);
        let powExp = 1;

        if (cur.type === 'binary' && cur.op === '^') {
            const lhs = unwrapGroup(cur.left);
            const rhs = unwrapGroup(cur.right);
            const isBaseE = lhs.type === 'variable' && lhs.name === 'e';
            const nVal = extractRealLiteral(rhs);
            if (!isBaseE && nVal !== null && Number.isInteger(nVal) && nVal !== 0 && nVal >= -64 && nVal <= 64) {
                powExp = nVal;
                cur = lhs;
            }
        }

        const topFnName = getCallName(cur);
        if (topFnName && FN_MAP[topFnName] && cur.args?.length === 1) {
            const fn = FN_MAP[topFnName];
            let count = 1;
            let innerNode = cur.args[0];
            while (innerNode) {
                innerNode = unwrapGroup(innerNode);
                const innerName = getCallName(innerNode);
                if (innerName && FN_MAP[innerName] === fn && innerNode.args?.length === 1) {
                    count++;
                    innerNode = innerNode.args[0];
                } else {
                    break;
                }
            }
            stages.push({ fn, count, powExp });
            cur = innerNode;
            continue;
        }

        if (powExp !== 1) {
            stages.push({ fn: null, count: 1, powExp });
            continue;
        }

        break;
    }

    return { stages, coreNode: cur };
}

function isPureStageTape(vmOuterOp, numInnerStages, innerStageOps, isCoreZ, outerPowExp = 1) {
    if (!isCoreZ) return false;
    if (vmOuterOp <= 0 && numInnerStages <= 0 && outerPowExp === 1) return false;
    if (vmOuterOp < 0 || vmOuterOp > 17) return false;
    for (let i = 0; i < numInnerStages; i++) {
        const op = innerStageOps[i] ?? 0;
        if (op < 0 || op > 17) return false;
    }
    return true;
}

function isHeavyStageOp(op) {
    return op >= 14 && op <= 17;
}

// A complete unary chain has one z leaf and one closing parenthesis per
// call. Collect its runs directly, without reconstructing the same calls
// as a second expression. General expressions retain normal parser limits.
function parseStageExpression(source) {
    const stages = [];
    const call = /([a-z_]+)\s*\(\s*/y;
    let start = 0, depth = 0;
    while (call.lastIndex < source.length) {
        const match = call.exec(source);
        if (!match || !Object.hasOwn(FN_MAP, match[1])) break;
        const fn = FN_MAP[match[1]];
        const last = stages[stages.length - 1];
        if (last?.fn === fn) last.count++;
        else stages.push({ fn, count: 1, powExp: 1 });
        start = call.lastIndex;
        depth++;
    }
    if (depth && depth <= DOMAIN_DYNAMICS_MAX_CHAIN_LENGTH && stages.length <= 8 &&
        source[start] === 'z' && source.slice(start + 1).replace(/\s/g, '') === ')'.repeat(depth)) {
        return { stages, coreNode: { type: 'variable', name: 'z' } };
    }
    const root = unwrapGroup(parseExpression(source));
    const parsed = peelUnaryAndPowerStages(root);
    parsed.root = root;
    return parsed;
}

export function compileMathExpression(rawExpr, stateConfig = null) {
    const { root, stages, coreNode } = parseStageExpression(preprocessCustomExpression(rawExpr));
    const outerStage = stages.length > 0 ? stages[0] : { fn: null, count: 1, powExp: 1 };
    const outerChainFn = outerStage.fn;
    const outerChainCount = outerStage.count;
    const outerPowExp = outerStage.powExp;

    // Inner stages [1..k] execute bottom-up (from stages[stages.length - 1] up to stages[1])
    const numInnerStages = Math.max(0, stages.length - 1);
    let innerWeight = 0;
    const innerStageOps = [];
    const innerStageCounts = [];
    const innerStagePows = [];

    const isCoreZ = Boolean(coreNode && coreNode.type === 'variable' && coreNode.name === 'z');
    for (let s = 0; s < numInnerStages; s++) {
        const st = stages[numInnerStages - s];
        innerWeight += st.count;
        innerStageOps[s] = st.fn ? (STAGE_OP_IDS[st.fn] || 0) : 0;
        innerStageCounts[s] = st.count;
        innerStagePows[s] = st.powExp;
    }

    const vmOuterOp = outerChainFn ? (STAGE_OP_IDS[outerChainFn] || 0) : 0;
    const useTape = isPureStageTape(vmOuterOp, numInnerStages, innerStageOps, isCoreZ, outerPowExp);
    const bytecode = useTape ? null : compileAstToBytecode(root, stateConfig, { useConfiguredExpLog: false, lowerConfiguredOps: true });
    const evalMode = useTape ? 0 : 1;
    const vmProgramKey = 'VM_UNIVERSAL';
    const isHeavy = isHeavyStageOp(vmOuterOp)
        || innerStageOps.some(isHeavyStageOp)
        || Boolean(bytecode?.isHeavy);
    const baseWeight = isHeavy ? 4 : 1;
    const totalPrimWeight = 1 + innerWeight / outerChainCount;
    const astWeight = baseWeight * Math.max(1, Math.min(totalPrimWeight || 1, 32));
    return {
        label: String(rawExpr ?? '').trim() || 'z',
        isCoreZ,
        outerChainFn,
        outerChainCount,
        outerPowExp,
        numInnerStages,
        innerStageOps,
        innerStageCounts,
        innerStagePows,
        vmOuterOp,
        vmProgramKey,
        evalMode,
        bytecode,
        isDerivative: false,
        isHeavy,
        astWeight
    };
}

function isStandardChainablePrim(fnKey, runtimeState) {
    if (!fnKey || !FN_MAP[fnKey]) return false;
    if (fnKey === 'exp') return isComplexBaseE(runtimeState?.expBase);
    if (fnKey === 'ln' || fnKey === 'log') {
        return !hasCustomBranchCut(runtimeState) && isComplexBaseE(runtimeState?.logBase);
    }
    return true;
}

function resolveChainableOp(fnKey, runtimeState) {
    if (fnKey === 'zeta' && runtimeState?.zetaContinuationEnabled) return 'cds_zeta_ac';
    return FN_MAP[fnKey] || null;
}

// Only an unscaled unary composition is a run of stage instructions.
// Stop at the first sum or product instead of allocating a filtered copy
// or trying to decompose a multi-factor expression.
function unaryFactor(terms) {
    let factor = null;
    for (const term of terms) {
        const re = Number(term?.coeff?.re ?? 1);
        const im = Number(term?.coeff?.im ?? 0);
        if (re === 0 && im === 0) continue;
        if (factor || re !== 1 || im !== 0 || term?.factors?.length !== 1) return null;
        factor = term.factors[0];
    }
    return factor;
}

function decomposeAlgebraicTape(runtimeState, f) {
    const funcKey = f?.func || 'identity';
    const pow = Number(f?.power ?? 1);
    const isIntPow = Number.isInteger(pow) && pow !== 0 && pow >= -64 && pow <= 64;
    const zExprRaw = String(runtimeState?.algebraicChainingZExpr ?? 'z').trim() || 'z';
    const useCustomZ = zExprRaw !== 'z';

    if (
        funcKey === 'identity' &&
        pow === 1 &&
        !f.reciprocal &&
        !f.log &&
        !f.exp &&
        (!f.chainedFunc || f.chainedFunc === 'none') &&
        useCustomZ
    ) {
        try {
            const compiledZ = compileMathExpression(zExprRaw, runtimeState);
            if (compiledZ.evalMode === 0 && runtimeState?.mapPresentation !== 'derivative') return compiledZ;
        } catch (_err) {
            return null;
        }
        return null;
    }

    if (f.log || f.exp || !isIntPow || !isStandardChainablePrim(funcKey, runtimeState)) {
        return null;
    }

    const outerChainFn = resolveChainableOp(funcKey, runtimeState);
    const allowMultiStep =
        getBendRecurrenceMode(runtimeState) === 0 && runtimeState?.mapPresentation !== 'derivative';
    const sameNested = allowMultiStep && f.chainedFunc === funcKey;
    const outerChainCount = sameNested ? 2 : 1;
    const outerPowExp = f.reciprocal ? -pow : pow;

    const zStages = [];
    if (useCustomZ) {
        let compiledZ;
        try {
            compiledZ = compileMathExpression(zExprRaw, runtimeState);
        } catch (_err) {
            return null;
        }
        if (!compiledZ.isCoreZ) return null;
        for (let s = 0; s < compiledZ.numInnerStages; s++) {
            zStages.push({
                op: compiledZ.innerStageOps[s],
                count: compiledZ.innerStageCounts[s],
                pow: compiledZ.innerStagePows[s]
            });
        }
        if (compiledZ.outerChainFn || compiledZ.outerPowExp !== 1) {
            zStages.push({
                op: compiledZ.outerChainFn ? (STAGE_OP_IDS[compiledZ.outerChainFn] || 0) : 0,
                count: compiledZ.outerChainCount,
                pow: compiledZ.outerPowExp
            });
        }
    }

    if (!sameNested && f.chainedFunc && f.chainedFunc !== 'none') {
        if (!isStandardChainablePrim(f.chainedFunc, runtimeState)) return null;
        const chOp = resolveChainableOp(f.chainedFunc, runtimeState);
        if (!chOp || !STAGE_OP_IDS[chOp]) return null;
        zStages.push({ op: STAGE_OP_IDS[chOp], count: 1, pow: 1 });
    }

    if (zStages.length > 8) return null;

    const innerStageOps = [];
    const innerStageCounts = [];
    const innerStagePows = [];
    for (let s = 0; s < zStages.length; s++) {
        innerStageOps[s] = zStages[s].op;
        innerStageCounts[s] = zStages[s].count;
        innerStagePows[s] = zStages[s].pow;
    }

    return {
        label: outerChainCount === 1 ? `${funcKey}(z)` : `${funcKey}^${outerChainCount}(z)`,
        outerChainFn,
        outerChainCount,
        outerPowExp,
        numInnerStages: zStages.length,
        innerStageOps,
        innerStageCounts,
        innerStagePows
    };
}

export function compileStateToUnifiedExpression(runtimeState = state) {
    const fnKey = runtimeState?.currentFunction || 'cos';
    const isDerivative = runtimeState?.mapPresentation === 'derivative';
    let label = `${fnKey}(z)`;
    let outerChainFn = null;
    let outerChainCount = 1;
    let outerPowExp = 1;
    let numInnerStages = 0;
    let innerStageOps = [];
    let innerStageCounts = [];
    let innerStagePows = [];
    let taylorCoeffs = null;

    if (runtimeState?.taylorSeriesEnabled) {
        const order = Math.max(0, Math.min(BC_LIMITS.MAX_TAYLOR_ORDER, Math.floor(Number(runtimeState?.taylorSeriesOrder ?? 3))));
        const center = runtimeState?.taylorSeriesCenter ?? { re: 0, im: 0 };
        try {
            taylorCoeffs = computeTaylorSeriesCoefficients(fnKey, center, order);
        } catch (_err) {
            taylorCoeffs = null;
        }
        label = `taylor(${fnKey}, ${order})`;
    } else if (fnKey === 'algebraic_chaining') {
        const terms = runtimeState.algebraicChainingTerms;
        const factor = Array.isArray(terms) && unaryFactor(terms);
        const tape = factor && decomposeAlgebraicTape(runtimeState, factor);
        if (tape) {
            label = tape.label;
            outerChainFn = tape.outerChainFn;
            outerChainCount = tape.outerChainCount;
            outerPowExp = tape.outerPowExp;
            numInnerStages = tape.numInnerStages;
            innerStageOps = tape.innerStageOps;
            innerStageCounts = tape.innerStageCounts;
            innerStagePows = tape.innerStagePows;
        } else {
            label = 'algebraic_chaining';
        }
    } else if (isStandardChainablePrim(fnKey, runtimeState)) {
        outerChainFn = resolveChainableOp(fnKey, runtimeState);
    }

    const vmOuterOp = outerChainFn ? (STAGE_OP_IDS[outerChainFn] || 0) : 0;
    const useTape = isPureStageTape(vmOuterOp, numInnerStages, innerStageOps, true, outerPowExp);
    const taylorActive = Boolean(runtimeState?.taylorSeriesEnabled && Array.isArray(taylorCoeffs) && taylorCoeffs.length > 0);
    const bytecode = useTape
        ? null
        : compileStateToBytecode(runtimeState, { taylorActive, lowerConfiguredOps: true });
    const evalMode = useTape ? 0 : 1;
    // Universal single-shader closure: ALL functions, parameters, Taylor, AC, OC, and AC+OC share 1 shader (0 recompiles)
    const vmProgramKey = 'VM_UNIVERSAL';

    const isHeavy = isHeavyStageOp(vmOuterOp)
        || innerStageOps.some(isHeavyStageOp)
        || Boolean(bytecode?.isHeavy);
    const baseWeight = isHeavy ? 4 : 1;
    const innerWeight = innerStageCounts.reduce((a, b) => a + b, 0);
    const astWeight = baseWeight * Math.max(1, Math.min(1 + innerWeight / outerChainCount, 32));

    return {
        label,
        outerChainFn,
        outerChainCount,
        outerPowExp,
        numInnerStages,
        innerStageOps,
        innerStageCounts,
        innerStagePows,
        vmOuterOp,
        vmProgramKey,
        evalMode,
        bytecode,
        taylorCoeffs,
        taylorActive,
        isDerivative,
        isHeavy,
        astWeight
    };
}

// ============================================================================
// 4. WEBGL2 3-FBO + 120 FPS ADAPTIVE BEND 2 LIVE UI WORKSTATION CONTROLLER
// ============================================================================
function inspectProgramMetadata(gl, program) {
    const blockIdx = gl.getUniformBlockIndex(program, 'BytecodeBlock');
    if (blockIdx !== gl.INVALID_INDEX) {
        gl.uniformBlockBinding(program, blockIdx, 0);
    }
    const uniformLocations = new Map();
    const numUniforms = gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < numUniforms; i++) {
        const info = gl.getActiveUniform(program, i);
        if (!info) continue;
        const name = info.name.replace(/\[0\]$/, '');
        uniformLocations.set(name, {
            loc: gl.getUniformLocation(program, info.name),
            type: info.type
        });
    }
    return { program, uniformLocations };
}

function setProgramUniforms(gl, progInfo, uniforms) {
    let texUnit = 0;
    for (const [name, val] of Object.entries(uniforms)) {
        const entry = progInfo.uniformLocations.get(name);
        if (!entry || entry.loc === null || val === undefined) continue;
        const { loc, type } = entry;
        if (type === gl.SAMPLER_2D) {
            gl.activeTexture(gl.TEXTURE0 + texUnit);
            gl.bindTexture(gl.TEXTURE_2D, val);
            gl.uniform1i(loc, texUnit);
            texUnit++;
        } else if (type === gl.FLOAT) {
            gl.uniform1f(loc, Number(val));
        } else if ((type === gl.INT || type === gl.BOOL) && Array.isArray(val)) {
            gl.uniform1iv(loc, val);
        } else if (type === gl.INT || type === gl.BOOL) {
            gl.uniform1i(loc, Number(val));
        } else if (type === gl.UNSIGNED_INT && typeof gl.uniform1ui === 'function') {
            gl.uniform1ui(loc, Number(val) >>> 0);
        } else if (type === gl.FLOAT_VEC2) {
            gl.uniform2fv(loc, val);
        } else if (type === gl.FLOAT_VEC3) {
            gl.uniform3fv(loc, val);
        } else if (type === gl.FLOAT_VEC4) {
            gl.uniform4fv(loc, val);
        }
    }
}

function createFBO2Attachments(gl, w, h) {
    const framebuffer = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    const attachments = [];
    for (let i = 0; i < 2; i++) {
        const tex = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, w, h, 0, gl.RGBA, gl.FLOAT, null);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + i, gl.TEXTURE_2D, tex, 0);
        attachments.push(tex);
    }
    gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return { framebuffer, attachments, width: w, height: h };
}

function resizeFBO2Attachments(gl, fbo, w, h) {
    for (let i = 0; i < 2; i++) {
        gl.bindTexture(gl.TEXTURE_2D, fbo.attachments[i]);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, w, h, 0, gl.RGBA, gl.FLOAT, null);
    }
    fbo.width = w;
    fbo.height = h;
}

function catmullRomSpline(p0, p1, p2, p3, t) {
    const t2 = t * t;
    const t3 = t2 * t;
    return (
        0.5 *
        (2.0 * p1 +
            (-p0 + p2) * t +
            (2.0 * p0 - 5.0 * p1 + 4.0 * p2 - p3) * t2 +
            (-p0 + 3.0 * p1 - 3.0 * p2 + p3) * t3)
    );
}

function getClosedPaletteStops(paletteId) {
    const stops = getDomainPaletteStops(paletteId);
    const last = stops[stops.length - 1];
    return stops.length > 1 && stops[0][0] === last[0] && stops[0][1] === last[1] && stops[0][2] === last[2]
        ? stops.slice(0, -1)
        : stops;
}

function sampleCatmullRomStops(rgbs, normPhase) {
    const N = rgbs.length;
    const u = (((normPhase % 1.0) + 1.0) % 1.0) * N;
    const i = Math.floor(u) % N;
    const t = u - Math.floor(u);
    const p0 = rgbs[(i - 1 + N) % N];
    const p1 = rgbs[i];
    const p2 = rgbs[(i + 1) % N];
    const p3 = rgbs[(i + 2) % N];
    return [
        Math.max(0.0, Math.min(1.0, catmullRomSpline(p0[0], p1[0], p2[0], p3[0], t))),
        Math.max(0.0, Math.min(1.0, catmullRomSpline(p0[1], p1[1], p2[1], p3[1], t))),
        Math.max(0.0, Math.min(1.0, catmullRomSpline(p0[2], p1[2], p2[2], p3[2], t)))
    ];
}

function buildPaletteLUTTexture(gl) {
    const W = 1024;
    const H = domainPalettes.length;
    const data = new Float32Array(W * H * 4);

    domainPalettes.forEach((p, row) => {
        const rgbs = getClosedPaletteStops(p.id);
        for (let x = 0; x < W; x++) {
            const [r, g, b] = sampleCatmullRomStops(rgbs, x / W);
            const idx = (row * W + x) * 4;
            data[idx] = r;
            data[idx + 1] = g;
            data[idx + 2] = b;
            data[idx + 3] = 1.0;
        }
    });

    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    const hasLinearFloat = !!gl.getExtension('OES_texture_float_linear');
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, hasLinearFloat ? gl.LINEAR : gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, hasLinearFloat ? gl.LINEAR : gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, W, H, 0, gl.RGBA, gl.FLOAT, data);
    return tex;
}

function getPaletteRowIndex(paletteId) {
    const idx = domainPalettes.findIndex(p => p.id === paletteId);
    return idx >= 0 ? idx : 0;
}

function getBendRecurrenceMode(runtimeState) {
    if (!runtimeState?.chainingEnabled) return 0;
    const mode = runtimeState.orbitColoringMode;
    if (mode === 'escape') return 1;
    if (mode === 'attractor') return 2;
    return 0;
}

// Single unified 110-digit BigInt camera across all zoom scales (zero float64-vs-BigInt threshold switches)
export function ensureBigIntCamera(planeParams, forceFromFloat = false) {
    if (!planeParams) return false;
    const w = Math.max(1, planeParams.width || 800);
    const h = Math.max(1, planeParams.height || 600);
    const minDim = Math.min(w, h);
    const scalePx = Number(planeParams.scale?.x) || 100;
    const rawScale = (0.5 * minDim) / scalePx;
    const originX = Number(planeParams.origin?.x) || 0;
    const originY = Number(planeParams.origin?.y) || 0;

    const floatGeometryUnchanged =
        planeParams._lastSyncedOriginX === originX &&
        planeParams._lastSyncedOriginY === originY &&
        planeParams._lastSyncedScaleX === scalePx &&
        planeParams._lastSyncedWidth === w &&
        planeParams._lastSyncedHeight === h;

    const hasBigCamera =
        typeof planeParams.centerBigX === 'bigint' &&
        typeof planeParams.centerBigY === 'bigint' &&
        Number.isFinite(planeParams.scaleMant) &&
        Number.isFinite(planeParams.scaleExp10);

    if (!forceFromFloat && hasBigCamera && floatGeometryUnchanged) {
        return true;
    }

    const centerRe = (0.5 * w - originX) / scalePx;
    const centerIm = (originY - 0.5 * h) / scalePx;
    const exp10 = rawScale > 0 && Number.isFinite(rawScale) ? Math.floor(Math.log10(rawScale)) : 0;
    const scaleMant = rawScale > 0 && Number.isFinite(rawScale) ? rawScale / Math.pow(10, exp10) : 2.4;

    planeParams.centerBigX = numberToBigFixed(centerRe);
    planeParams.centerBigY = numberToBigFixed(centerIm);
    planeParams.scaleMant = scaleMant;
    planeParams.scaleExp10 = exp10;
    planeParams._lastSyncedOriginX = originX;
    planeParams._lastSyncedOriginY = originY;
    planeParams._lastSyncedScaleX = scalePx;
    planeParams._lastSyncedWidth = w;
    planeParams._lastSyncedHeight = h;
    return true;
}

export function syncBigIntCameraFromPlaneParams(planeParams, forceFromFloat = false) {
    if (!planeParams) return { centerReQS: splitDoubleToQS(0), centerImQS: splitDoubleToQS(0), scaleQS: splitDoubleToQS(2.4) };
    ensureBigIntCamera(planeParams, forceFromFloat);
    const scaleBig = numberToBigFixed(planeParams.scaleMant, planeParams.scaleExp10);
    return {
        centerReQS: bigFixedToQS(planeParams.centerBigX),
        centerImQS: bigFixedToQS(planeParams.centerBigY),
        scaleQS: bigFixedToQS(scaleBig)
    };
}

// Workstation state driving the unified compute/display pipeline
const workstationState = {
    mode: 0,
    palette: 0,
    chainEnabled: false,
    chainCount: 1,
    showModulus: true,
    showPhase: false,
    resScale: 1.5,
    brightness: 0.0,
    contrast: 1.0,
    saturation: 1.0
};

let ws = null;
let expressionDirty = true;
let domainPresentedListener = null;

function snapshotPlaneParamsForOverlay(pP) {
    if (!pP) return null;
    return {
        width: pP.width,
        height: pP.height,
        origin: { x: pP.origin?.x ?? 0, y: pP.origin?.y ?? 0 },
        scale: { x: pP.scale?.x ?? 1, y: pP.scale?.y ?? 1 },
        currentVisXRange: [pP.currentVisXRange?.[0] ?? -2, pP.currentVisXRange?.[1] ?? 2],
        currentVisYRange: [pP.currentVisYRange?.[0] ?? -2, pP.currentVisYRange?.[1] ?? 2],
        preciseViewport: pP.preciseViewport || null,
        centerBigX: pP.centerBigX,
        centerBigY: pP.centerBigY,
        scaleMant: pP.scaleMant,
        scaleExp10: pP.scaleExp10
    };
}

export function setDomainPresentedListener(listener) {
    domainPresentedListener = typeof listener === 'function' ? listener : null;
}

export function getPresentedDomainPlaneParams(fallbackParams = zPlaneParams) {
    if (
        state.domainColoringEnabled &&
        ws?.presentedPlaneParams &&
        fallbackParams &&
        ws.presentedPlaneParams.width === fallbackParams.width &&
        ws.presentedPlaneParams.height === fallbackParams.height
    ) {
        return ws.presentedPlaneParams;
    }
    return fallbackParams;
}



function syncFromBendUI(w, nextUI) {
    w.liveUI = nextUI;
    w.fbos.readIdx = Number(nextUI.read_idx);
    w.fbos.hasDisplay = Boolean(nextUI.has_display);
    w.needSeedPass = Boolean(nextUI.need_seed_pass);
    w.remainingSteps = Number(nextUI.remaining_steps);
    w.completedSteps = Number(nextUI.completed_steps);
    w.activeTotalSteps = Number(nextUI.active_total_steps);
    w.dirtyDisplay = Boolean(nextUI.dirty_display);
}

function syncWorkstationStateFromCore(w, runtimeState = state) {
    workstationState.palette = getPaletteRowIndex(runtimeState.domainPalette);
    workstationState.brightness = (Number(runtimeState.domainBrightness) || 1.0) - 1.0;
    workstationState.contrast = Number(runtimeState.domainContrast) || 1.0;
    workstationState.saturation = Number.isFinite(Number(runtimeState.domainSaturation))
        ? Number(runtimeState.domainSaturation)
        : 1.0;
    workstationState.resScale =
        Number.isFinite(Number(runtimeState.domainResScale)) && Number(runtimeState.domainResScale) > 0
            ? Number(runtimeState.domainResScale)
            : 1.5;
    workstationState.showModulus =
        runtimeState.domainShowModulus !== undefined
            ? Boolean(runtimeState.domainShowModulus)
            : (Number(runtimeState.domainLightnessCycles) || 0) > 0.0001;
    workstationState.showPhase = Boolean(runtimeState.domainShowPhase);
    workstationState.mode = getBendRecurrenceMode(runtimeState);
    workstationState.chainEnabled = Boolean(runtimeState.chainingEnabled);
    workstationState.chainCount = getEffectiveChainCount(runtimeState);
}

function deleteFBO2Attachments(gl, fbo) {
    if (!gl || !fbo) return;
    if (Array.isArray(fbo.attachments)) {
        for (const tex of fbo.attachments) {
            if (tex) gl.deleteTexture(tex);
        }
    }
    if (fbo.framebuffer) {
        gl.deleteFramebuffer(fbo.framebuffer);
    }
}

function disposeWorkstationResources(w) {
    if (!w) return;
    cancelWorkstationFrame(w);
    w.pollChannel.port1.close();
    w.pollChannel.port2.close();
    if (w.pipeline) {
        w.pipeline.dispose();
        w.pipeline = null;
    }
    const gl = w.gl;
    if (gl && typeof gl.isContextLost === 'function' && !gl.isContextLost()) {
        if (w.fbos) {
            deleteFBO2Attachments(gl, w.fbos.stateA);
            deleteFBO2Attachments(gl, w.fbos.stateB);
            deleteFBO2Attachments(gl, w.fbos.display);
            if (w.resolveFbo) gl.deleteFramebuffer(w.resolveFbo);
            if (w.resolveColor) gl.deleteRenderbuffer(w.resolveColor);
            if (w.fbos.stencilFbo) gl.deleteFramebuffer(w.fbos.stencilFbo);
            if (w.fbos.stencilRb) gl.deleteRenderbuffer(w.fbos.stencilRb);
        }
        if (w.integerLogs) gl.deleteTexture(w.integerLogs);
        if (w.paletteTex) {
            gl.deleteTexture(w.paletteTex);
        }
        if (w.bcUbo) {
            gl.deleteBuffer(w.bcUbo);
        }
        if (w.vbo) {
            gl.deleteBuffer(w.vbo);
        }
        if (w.vao) {
            gl.deleteVertexArray(w.vao);
        }
        if (w.coverageQuery) gl.deleteQuery(w.coverageQuery);
        if (w.gpuFence && typeof gl.deleteSync === 'function') {
            gl.deleteSync(w.gpuFence);
        }
    }
    w.gpuFence = null;
    w.computeProg = null;
    domainGpu.value = '';
    w.displayProg = null;
    w.stencilMarkProg = null;
    w.lastUboSignature = '';
    w.paletteTex = null;
    w.bcUbo = null;
    w.vbo = null;
    w.vao = null;
    if (w.fbos) {
        w.fbos.stateA = null;
        w.fbos.stateB = null;
        w.fbos.display = null;
        w.fbos.stencilFbo = null;
        w.fbos.stencilRb = null;
        w.fbos.stencilReady = false;
        w.fbos.hasDisplay = false;
        w.fbos.w = 0;
        w.fbos.h = 0;
    }
    w.presentedPlaneParams = null;
    w.presentedCamSig = '';
    w.activeComputePlaneParams = null;
    w.lastSubmitFrameTs = -1;
    w.lastPolledFrameTs = -1;
}

// The OS selects the browser's GPU. Request high performance on the first
// context creation, then display only what this canvas actually reports.
export const domainGpu = signal('');
export const domainStatus = signal('');
export function getDomainWebGLContext(targetCanvas) {
    try {
        return targetCanvas.getContext('webgl2', {
            alpha: false,
            antialias: false,
            depth: false,
            preserveDrawingBuffer: true,
            powerPreference: 'high-performance'
        });
    } catch (_err) {
        return null;
    }
}

function ensureWorkstation(targetCanvas) {
    if (ws && ws.canvas === targetCanvas) {
        return ws.gl.isContextLost() ? null : ws;
    }
    if (ws && ws.canvas !== targetCanvas) {
        disposeWorkstationResources(ws);
        ws = null;
    }
    if (!targetCanvas || typeof targetCanvas.getContext !== 'function') {
        return null;
    }
    const gl = getDomainWebGLContext(targetCanvas);
    if (!gl || gl.isContextLost()) return null;

    const floatExt = gl.getExtension('EXT_color_buffer_float');
    if (!floatExt) return null;
    gl.getExtension('OES_texture_float_linear');

    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    const vbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);

    const bcUbo = gl.createBuffer();
    const bcUboBuf = new ArrayBuffer(BC_UBO_BYTES);
    const bcUboI32 = new Int32Array(bcUboBuf);
    const bcUboF32 = new Float32Array(bcUboBuf);
    gl.bindBufferBase(gl.UNIFORM_BUFFER, 0, bcUbo);
    gl.bufferData(gl.UNIFORM_BUFFER, bcUboBuf, gl.DYNAMIC_DRAW);

    const maxTex = Math.min(gl.getParameter(gl.MAX_TEXTURE_SIZE), DOMAIN_TEXTURE_LIMIT);
    const info = gl.getExtension('WEBGL_debug_renderer_info');
    domainGpu.value = info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : '';
    const paletteTex = buildPaletteLUTTexture(gl);
    const pipeline = new WebGLProgramPipeline(gl);

    const liveUI = bendEngine.live_ui_start();
    ws = {
        canvas: targetCanvas,
        gl,
        maxTex,
        vao,
        vbo,
        bcUbo,
        bcUboBuf,
        bcUboI32,
        bcUboF32,
        paletteTex,
        displayProg: null,
        stencilMarkProg: null,
        pipeline,
        computeProg: null,
        compiled: null,
        fbos: {
            stateA: null,
            stateB: null,
            display: null,
            stencilRb: null,
            stencilFbo: null,
            stencilFormat: 0,
            stencilAttachment: 0,
            stencilReady: false,
            hasDisplay: false,
            w: 0,
            h: 0,
            readIdx: 0
        },
        rafId: null,
        pollId: null,
        pollChannel: new MessageChannel(),
        gpuFence: null,
        coverageQuery: gl.createQuery(),
        coveragePending: false,
        lastPreviewAt: -Infinity,
        lastSubmitFrameTs: -1,
        lastPolledFrameTs: -1,
        adaptiveBatchScale: 0.0625,
        lastChunkSteps: 0,
        lastPlannedBatchCap: 0,
        lastGpuSubmitAt: 0.0,
        wasContinuationFrame: false,
        liveUI,
        remainingSteps: Number(liveUI.remaining_steps),
        completedSteps: Number(liveUI.completed_steps),
        activeTotalSteps: Number(liveUI.active_total_steps),
        needSeedPass: Boolean(liveUI.need_seed_pass),
        dirtyDisplay: Boolean(liveUI.dirty_display),
        continueFromDisplay: false,
        stencilValid: false,
        stepsSinceStencilMark: 0,
        activePrecisionTier: 2,
        displayPrecisionTier: 2,
        lastCompletedChainCount: 0,
        lastBaseComputeSignature: '',
        activeComputeCam: null,
        activeComputePlaneParams: null,
        presentedPlaneParams: null,
        presentedCamSig: '',
        lastComputeSignature: '',
        lastCamSignature: '',
        requestedCamSignature: '',
        lastStyleSignature: '',
        lastUboSignature: ''
    };
    domainStatus.value = 'Preparing GPU shaders…';
    // Queue all links before querying any program. The pipeline owns both
    // pending and ready programs, including across context loss.
    pipeline.startCompile('VM_UNIVERSAL', VS_QUAD, buildUniversalComputeShader(), inspectProgramMetadata);
    pipeline.startCompile('DISPLAY', VS_QUAD, FS_DISPLAY, inspectProgramMetadata);
    pipeline.startCompile('STENCIL_MARK', VS_QUAD, FS_STENCIL_MARK, inspectProgramMetadata);
    // Let the GPU process consume the link requests before querying status.
    submitWorkstationFence(ws);
    expressionDirty = true;

    if (!targetCanvas.__domainContextListenersAttached) {
        targetCanvas.__domainContextListenersAttached = true;
        targetCanvas.addEventListener?.(
            'webglcontextlost',
            e => {
                e.preventDefault();
                if (ws?.canvas !== targetCanvas) return;
                disposeWorkstationResources(ws);
                ws = null;
                domainStatus.value = 'Waiting for the GPU connection to recover…';
            },
            false
        );
        targetCanvas.addEventListener?.(
            'webglcontextrestored',
            () => {
                if (context.zDomainColorCanvas !== targetCanvas) return;
                expressionDirty = true;
                requestDomainRedraw(true);
            },
            false
        );
    }

    return ws;
}

function attachSharedStencilToFBOs(gl, fbos, fboW, fboH) {
    if (!fbos.stencilRb) {
        fbos.stencilRb = gl.createRenderbuffer();
    }
    if (!fbos.stencilFbo) {
        fbos.stencilFbo = gl.createFramebuffer();
    }

    const candidates = fbos.stencilFormat
        ? [[fbos.stencilFormat, fbos.stencilAttachment]]
        : [
            [gl.STENCIL_INDEX8, gl.STENCIL_ATTACHMENT],
            [gl.DEPTH24_STENCIL8, gl.DEPTH_STENCIL_ATTACHMENT]
        ];

    fbos.stencilReady = false;
    for (const [fmt, attachPoint] of candidates) {
        gl.bindRenderbuffer(gl.RENDERBUFFER, fbos.stencilRb);
        gl.renderbufferStorage(gl.RENDERBUFFER, fmt, fboW, fboH);

        for (const fbo of [fbos.stateA, fbos.stateB, fbos.display]) {
            gl.bindFramebuffer(gl.FRAMEBUFFER, fbo.framebuffer);
            gl.framebufferRenderbuffer(gl.FRAMEBUFFER, attachPoint, gl.RENDERBUFFER, fbos.stencilRb);
        }

        gl.bindFramebuffer(gl.FRAMEBUFFER, fbos.stencilFbo);
        gl.framebufferRenderbuffer(gl.FRAMEBUFFER, attachPoint, gl.RENDERBUFFER, fbos.stencilRb);
        gl.drawBuffers([gl.NONE]);

        const stencilOk = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
        gl.bindFramebuffer(gl.FRAMEBUFFER, fbos.stateA.framebuffer);
        const stateOk = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
        if (stencilOk && stateOk) {
            fbos.stencilFormat = fmt;
            fbos.stencilAttachment = attachPoint;
            fbos.stencilReady = true;
            break;
        }
        // Detach failed candidate cleanly
        for (const fbo of [fbos.stateA, fbos.stateB, fbos.display]) {
            gl.bindFramebuffer(gl.FRAMEBUFFER, fbo.framebuffer);
            gl.framebufferRenderbuffer(gl.FRAMEBUFFER, attachPoint, gl.RENDERBUFFER, null);
        }
        gl.bindFramebuffer(gl.FRAMEBUFFER, fbos.stencilFbo);
        gl.framebufferRenderbuffer(gl.FRAMEBUFFER, attachPoint, gl.RENDERBUFFER, null);
    }
    gl.bindRenderbuffer(gl.RENDERBUFFER, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
}

// Assemble complete tiles for the final atomic blit. The canvas can
// show live updates without ever reading an unfinished part of this buffer.
function resizeResolveBuffer(w, sizing) {
    const { gl } = w;
    if (w.resolveFbo) {
        gl.deleteFramebuffer(w.resolveFbo);
        gl.deleteRenderbuffer(w.resolveColor);
        w.resolveFbo = w.resolveColor = null;
    }
    if (sizing.tileCount === 1) return;
    w.resolveFbo = gl.createFramebuffer();
    w.resolveColor = gl.createRenderbuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, w.resolveFbo);
    gl.bindRenderbuffer(gl.RENDERBUFFER, w.resolveColor);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.RGBA8, sizing.dispW, sizing.dispH);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, w.resolveColor);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
        throw new Error('Incomplete domain resolve framebuffer');
    }
    gl.bindRenderbuffer(gl.RENDERBUFFER, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
}

function ensureWorkstationFBOs(w, fboW, fboH) {
    const { gl, fbos } = w;
    if (fbos.w === fboW && fbos.h === fboH && fbos.stateA && fbos.stateB && fbos.display) return;
    if (fbos.stateA && fbos.stateB && fbos.display) {
        resizeFBO2Attachments(gl, fbos.stateA, fboW, fboH);
        resizeFBO2Attachments(gl, fbos.stateB, fboW, fboH);
        resizeFBO2Attachments(gl, fbos.display, fboW, fboH);
    } else {
        fbos.stateA = createFBO2Attachments(gl, fboW, fboH);
        fbos.stateB = createFBO2Attachments(gl, fboW, fboH);
        fbos.display = createFBO2Attachments(gl, fboW, fboH);
    }
    attachSharedStencilToFBOs(gl, fbos, fboW, fboH);
    w.stencilValid = false;
    w.stepsSinceStencilMark = 0;
    fbos.hasDisplay = false;
    fbos.readIdx = 0;
    w.liveUI.has_display = false;
    w.liveUI.read_idx = 0;
    fbos.w = fboW;
    fbos.h = fboH;
    w.adaptiveBatchScale = 1.0;
    w.lastChunkSteps = 0;
    w.lastPlannedBatchCap = 0;
    w.wasContinuationFrame = false;
    w.presentedPlaneParams = null;
    w.presentedCamSig = '';
}

function beginWorkstationTile(w) {
    const { xs, ys } = w.sizing;
    w.tileX = xs[w.tileIndex % xs.length];
    w.tileY = ys[Math.floor(w.tileIndex / xs.length)];
    w.liveUI.mode = workstationState.mode;
    w.liveUI.chain_enabled = workstationState.chainEnabled;
    w.liveUI.chain_count = workstationState.chainCount;
    w.liveUI.read_idx = w.fbos.readIdx;
    w.liveUI.has_display = Boolean(w.liveUI.has_display || w.fbos.hasDisplay);
    const nextUI = bendEngine.live_ui_preempt(w.liveUI);
    const outerMul = Math.max(1, w.compiled?.outerChainCount ?? 1);
    if (outerMul > 1) {
        nextUI.remaining_steps = Number(nextUI.remaining_steps) * outerMul;
        nextUI.active_total_steps = Number(nextUI.active_total_steps) * outerMul;
    }
    syncFromBendUI(w, nextUI);
    w.continueFromDisplay = false;
    w.stencilValid = false;
    w.stepsSinceStencilMark = 0;
    w.lastCompletedChainCount = 0;
}

// One camera snapshot and precision decision for the entire sample grid.
function invalidateWorkstationCompute(w, runtimeState, planeParams) {
    syncWorkstationStateFromCore(w, runtimeState);
    w.tileIndex = 0;
    w.lastPreviewAt = -Infinity;
    beginWorkstationTile(w);
    w.activeComputeCam = syncBigIntCameraFromPlaneParams(planeParams);
    w.activeComputePlaneParams = snapshotPlaneParamsForOverlay(planeParams);
    const prevTier = w.activePrecisionTier;
    w.activePrecisionTier = computeCertifiedPrecisionTier(planeParams, w.compiled, runtimeState, Math.max(w.sizing.sampleW, w.sizing.sampleH));
    if (prevTier !== w.activePrecisionTier && w.activePrecisionTier > prevTier) {
        w.adaptiveBatchScale = Math.max(1.0, w.adaptiveBatchScale * 0.5);
    }
}

function tryExtendWorkstationComputeJob(w, runtimeState, planeParams, nextCount) {
    // Only a retained full state can seed more steps. A derivative is not its primal.
    if (w.sizing.tileCount > 1 || w.compiled.isDerivative) return false;
    const prevCount = w.lastCompletedChainCount || 0;
    if (!runtimeState?.chainingEnabled || !w.fbos?.hasDisplay || !w.fbos.display || w.needSeedPass || w.remainingSteps > 0 || prevCount < 1 || nextCount <= prevCount) return false;
    const nextTier = computeCertifiedPrecisionTier(planeParams, w.compiled, runtimeState, Math.max(w.sizing.sampleW, w.sizing.sampleH));
    if (nextTier !== w.displayPrecisionTier) return false;
    const mul = Math.max(1, w.compiled?.outerChainCount ?? 1);
    workstationState.chainEnabled = true;
    workstationState.chainCount = nextCount;
    syncFromBendUI(w, {
        ...w.liveUI, mode: workstationState.mode, chain_enabled: true, chain_count: nextCount,
        read_idx: w.fbos.readIdx, has_display: true, need_seed_pass: false,
        completed_steps: prevCount * mul, remaining_steps: (nextCount - prevCount) * mul,
        active_total_steps: nextCount * mul, dirty_display: false
    });
    w.fbos.hasDisplay = true;
    w.continueFromDisplay = true;
    w.stencilValid = false;
    w.stepsSinceStencilMark = 0;
    w.activePrecisionTier = nextTier;
    w.activeComputeCam = syncBigIntCameraFromPlaneParams(planeParams);
    w.activeComputePlaneParams = snapshotPlaneParamsForOverlay(planeParams);
    return true;
}

function computeParameterUniforms(runtimeState) {
    const branchAngle = Number.isFinite(Number(runtimeState?.branchCutAngle))
        ? Number(runtimeState.branchCutAngle)
        : Math.PI;
    return {
        u_branchCutAngle: branchAngle
    };
}

function writeQsIntoF32(target, offset, val) {
    const qs = splitDoubleToQS(val);
    target[offset] = qs[0];
    target[offset + 1] = qs[1];
    target[offset + 2] = qs[2];
    target[offset + 3] = qs[3];
}

function uploadBytecodeUBO(w, runtimeState, uboSig) {
    const { gl, bcUbo, bcUboI32, bcUboF32, compiled } = w;
    if (!bcUbo || !compiled) return;
    if (uboSig && w.lastUboSignature === uboSig) return;

    const bc = compiled.bytecode;
    bcUboI32[BC_UBO_OFF.META + 1] = bc ? 0 : compiled.numInnerStages;
    bcUboI32[BC_UBO_OFF.META + 2] = Number(compiled.isDerivative);
    bcUboI32[BC_UBO_OFF.META + 3] = Number(Boolean(bc?.usesC));

    // Unary runs use the same instruction stream as stack expressions.
    // In the absence of a load, the spare slot carries the stage's power.
    if (!bc) {
        const n = compiled.numInnerStages;
        if (n >= BC_LIMITS.MAX_OPS) throw new RangeError('Too many VM stages');
        bcUboI32[BC_UBO_OFF.META] = n + 1;
        for (let i = 0; i < n; i++) {
            bcUboI32.set([compiled.innerStageOps[i], compiled.innerStageCounts[i], 0,
                compiled.innerStagePows[i]], BC_UBO_OFF.INSTR + i * 4);
        }
        bcUboI32.set([compiled.vmOuterOp, 1, 0, compiled.outerPowExp], BC_UBO_OFF.INSTR + n * 4);
        gl.bindBufferBase(gl.UNIFORM_BUFFER, 0, bcUbo);
        gl.bufferSubData(gl.UNIFORM_BUFFER, 0, bcUboI32, 0, BC_UBO_OFF.INSTR + (n + 1) * 4);
        w.lastUboSignature = uboSig;
        return;
    }

    // Unified Horner table (Taylor series or Polynomial — mutually exclusive)
    if (compiled.taylorActive && Array.isArray(compiled.taylorCoeffs)) {
        const tCoeffs = compiled.taylorCoeffs;
        const tOrder = Math.max(0, Math.min(BC_LIMITS.MAX_TAYLOR_ORDER, tCoeffs.length - 1));
        const tCenter = runtimeState?.taylorSeriesCenter ?? { re: 0, im: 0 };
        const tRadius = Number(runtimeState?.taylorSeriesConvergenceRadius);
        const hasRadius = Number.isFinite(tRadius) && tRadius > 0 ? 1.0 : 0.0;
        const cRe = Number(tCenter.re) || 0;
        const cIm = Number(tCenter.im) || 0;
        bcUboF32[BC_UBO_OFF.HORNER_META] = hasRadius > 0.5 ? tRadius * tRadius : 0.0;
        bcUboF32[BC_UBO_OFF.HORNER_META + 1] = hasRadius;
        bcUboF32[BC_UBO_OFF.HORNER_META + 2] = tOrder;
        bcUboF32[BC_UBO_OFF.HORNER_META + 3] = cRe !== 0 || cIm !== 0 ? 1.0 : 0.0;
        writeQsIntoF32(bcUboF32, BC_UBO_OFF.HORNER_CENTER_RE, cRe);
        writeQsIntoF32(bcUboF32, BC_UBO_OFF.HORNER_CENTER_IM, cIm);
        for (let k = 0; k <= tOrder; k++) {
            const c = tCoeffs[k] || { re: 0, im: 0 };
            writeQsIntoF32(bcUboF32, BC_UBO_OFF.HORNER_RE + k * 4, Number(c.re) || 0);
            writeQsIntoF32(bcUboF32, BC_UBO_OFF.HORNER_IM + k * 4, Number(c.im) || 0);
        }
    } else {
        const polyDeg = Math.max(0, Math.min(BC_LIMITS.MAX_POLY_DEGREE, Math.floor(Number(runtimeState?.polynomialN ?? 0))));
        const polyCoeffs = runtimeState?.polynomialCoeffs || [];
        bcUboF32[BC_UBO_OFF.HORNER_META] = 0.0;
        bcUboF32[BC_UBO_OFF.HORNER_META + 1] = 0.0;
        bcUboF32[BC_UBO_OFF.HORNER_META + 2] = polyDeg;
        bcUboF32[BC_UBO_OFF.HORNER_META + 3] = 0.0;
        for (let k = 0; k <= polyDeg; k++) {
            const c = polyCoeffs[k] || { re: 0, im: 0 };
            writeQsIntoF32(bcUboF32, BC_UBO_OFF.HORNER_RE + k * 4, Number(c.re) || 0);
            writeQsIntoF32(bcUboF32, BC_UBO_OFF.HORNER_IM + k * 4, Number(c.im) || 0);
        }
    }

    // Pack a load and its consumer together without changing the shared
    // compiler or its stack checks. Consecutive loads retain their own slots.
    // Stack depth is a property of the verified instruction sequence.
    // Carry it above the load opcode so every sample addresses the same
    // slot directly, including a load fused into its consumer.
    let pc = 0, depth = 0;
    for (let i = 0; i < bc.opCount; i++) {
        const base = BC_UBO_OFF.INSTR + pc++ * 4;
        const load = bc.ops[i] >= BC_OP.PUSH_Z && bc.ops[i] <= BC_OP.DUP;
        bcUboI32[base + 2] = (depth << 8) | (load ? bc.ops[i] : 0);
        bcUboI32[base + 3] = load ? bc.args[i] : 0;
        const next = bc.ops[i + 1];
        const fuse = load && i + 1 < bc.opCount && (next < BC_OP.PUSH_Z || next > BC_OP.DUP);
        if (fuse) i++;
        const op = load && !fuse ? BC_OP.NOP : bc.ops[i];
        bcUboI32[base] = op;
        bcUboI32[base + 1] = bc.args[i];
        if (load) depth++;
        if (op === BC_OP.STORE_Z_REG || (op >= BC_OP.ADD && op <= BC_OP.BESSEL_SERIES)) depth--;
    }
    bcUboI32[BC_UBO_OFF.META] = pc;
    for (let i = 0; i < bc.constCount; i++) {
        writeQsIntoF32(bcUboF32, BC_UBO_OFF.CONST_RE + i * 4, bc.constRe[i]);
        writeQsIntoF32(bcUboF32, BC_UBO_OFF.CONST_IM + i * 4, bc.constIm[i]);
    }

    gl.bindBufferBase(gl.UNIFORM_BUFFER, 0, bcUbo);
    gl.bufferSubData(gl.UNIFORM_BUFFER, 0, w.bcUboBuf);
    w.lastUboSignature = uboSig || '';
}

function markSettledStencilPass(w, writeFbo) {
    const { gl, fbos, stencilMarkProg, vao } = w;
    if (!fbos.stencilReady || !fbos.stencilFbo || !stencilMarkProg) return;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbos.stencilFbo);
    gl.viewport(0, 0, w.tileX.size, w.tileY.size);
    gl.colorMask(false, false, false, false);
    gl.enable(gl.STENCIL_TEST);
    gl.stencilMask(0xff);
    gl.stencilFunc(gl.ALWAYS, 1, 0xff);
    gl.stencilOp(gl.KEEP, gl.KEEP, gl.REPLACE);
    gl.useProgram(stencilMarkProg.program);
    gl.bindVertexArray(vao);
    setProgramUniforms(gl, stencilMarkProg, {
        u_stateReTex: writeFbo.attachments[0]
    });
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindVertexArray(null);
    gl.disable(gl.STENCIL_TEST);
    gl.colorMask(true, true, true, true);
    w.stencilValid = true;
}

// The integer bases in the Dirichlet sum are invariant across all pixels,
// expressions and frames. Evaluate ln(1..64) once with the same VM and the
// same certified arithmetic as the consuming stage. Keep all limbs on GPU.
function buildIntegerLogs(w) {
    const { gl, computeProg, vao, paletteTex } = w;
    const logs = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, logs);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, 64, 3);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, logs, 0);
    gl.useProgram(computeProg.program);
    gl.bindVertexArray(vao);
    // A single LN instruction on pixel centres 1 through 64.
    w.bcUboI32[BC_UBO_OFF.META] = 1;
    w.bcUboI32[BC_UBO_OFF.INSTR] = BC_OP.LN;
    gl.bindBufferBase(gl.UNIFORM_BUFFER, 0, w.bcUbo);
    gl.bufferSubData(gl.UNIFORM_BUFFER, 0, w.bcUboI32, 0, BC_UBO_OFF.INSTR + 4);
    setProgramUniforms(gl, computeProg, {
        u_prevRe: paletteTex, u_prevIm: paletteTex, u_integerLogs: paletteTex,
        u_resolution: [64, 1], u_centerReQS: [32.5, 0, 0, 0], u_scaleQS: [0.5, 0, 0, 0],
        u_outerPowExp: 1, u_outerChainCount: 1,
        u_batchSteps: 1, u_totalSteps: 1
    });
    for (let tier = 0; tier < 3; tier++) {
        gl.viewport(0, tier, 64, 1);
        setProgramUniforms(gl, computeProg, { u_precisionTier: tier, u_sampleOrigin: [0, -tier] });
        gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
    gl.bindVertexArray(null);
    gl.deleteFramebuffer(fbo);
    return logs;
}

function runWorkstationComputePass(w, passIndex, batchSteps, doneBeforePass, totalStepsForJob, camUniforms, runtimeState, uboSig, hasMorePassesAfter) {
    const { gl, fbos, computeProg, vao } = w;
    const isExtSeed = Boolean(w.continueFromDisplay && fbos.display);
    const readFbo = isExtSeed
        ? fbos.display
        : (fbos.readIdx === 0 ? fbos.stateA : fbos.stateB);
    const writeFbo = fbos.readIdx === 0 ? fbos.stateB : fbos.stateA;
    const canMirrorTag = passIndex > 0 && !isExtSeed ? 1 : 0;

    gl.bindFramebuffer(gl.FRAMEBUFFER, writeFbo.framebuffer);
    gl.viewport(0, 0, w.tileX.size, w.tileY.size);
    gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);

    // Hardware Early-Stencil culling: clear stencil on pass 0 / extension start; cull mirrored settled pixels (stencil==1) on later passes
    if (fbos.stencilReady) {
        if (passIndex === 0 || isExtSeed) {
            gl.disable(gl.STENCIL_TEST);
            gl.stencilMask(0xff);
            gl.clearStencil(0);
            gl.clear(gl.STENCIL_BUFFER_BIT);
            w.stencilValid = false;
            w.stepsSinceStencilMark = 0;
        } else if (w.stencilValid) {
            gl.enable(gl.STENCIL_TEST);
            gl.stencilMask(0x00);
            gl.stencilFunc(gl.EQUAL, 0, 0xff);
            gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);
        } else {
            gl.disable(gl.STENCIL_TEST);
        }
    }

    gl.useProgram(computeProg.program);
    gl.bindVertexArray(vao);
    // Uniforms persist on the compute program across stencil and display
    // draws. Rebind textures and counters per batch, and job data once.
    if (passIndex === 0 || isExtSeed) {
        const useChainSeed = runtimeState.chainingEnabled && runtimeState.chainingMode === 'zero_seed' ? 1 : 0;
        const seedRe = Number(runtimeState.chainSeed?.re) || 0;
        const seedIm = Number(runtimeState.chainSeed?.im) || 0;
        const paramUniforms = computeParameterUniforms(runtimeState);
        uploadBytecodeUBO(w, runtimeState, uboSig);
        setProgramUniforms(gl, computeProg, {
            u_resolution: [w.sizing.sampleW, w.sizing.sampleH],
            u_sampleOrigin: [w.tileX.origin, w.tileY.origin],
            u_centerReQS: camUniforms.centerReQS,
            u_centerImQS: camUniforms.centerImQS,
            u_scaleQS: camUniforms.scaleQS,
            u_zero: 0.0,
            u_zeroBits: 0,
            u_precisionTier: w.activePrecisionTier ?? 2,
            u_totalSteps: totalStepsForJob,
            u_recurrenceMode: Number(bendEngine.live_ui_is_recurrence(workstationState.mode, workstationState.chainEnabled)),
            u_outerChainCount: w.compiled?.outerChainCount ?? 1,
            u_outerPowExp: w.compiled?.outerPowExp ?? 1,
            u_useChainSeed: useChainSeed,
            u_chainSeedReQS: splitDoubleToQS(seedRe),
            u_chainSeedImQS: splitDoubleToQS(seedIm),
            ...paramUniforms
        });
    }
    setProgramUniforms(gl, computeProg, {
        u_integerLogs: w.integerLogs,
        u_prevRe: readFbo.attachments[0],
        u_prevIm: readFbo.attachments[1],
        u_canMirrorTag: canMirrorTag,
        u_passIndex: passIndex,
        u_batchSteps: batchSteps,
        u_completedSteps: doneBeforePass
    });
    // Query the first pass after a stencil update. An empty result proves
    // both ping-pong buffers hold identical terminal states for every texel.
    w.coveragePending = w.stencilValid && w.stepsSinceStencilMark === 0 && hasMorePassesAfter;
    if (w.coveragePending) gl.beginQuery(gl.ANY_SAMPLES_PASSED, w.coverageQuery);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    if (w.coveragePending) gl.endQuery(gl.ANY_SAMPLES_PASSED);
    gl.bindVertexArray(null);

    if (fbos.stencilReady) {
        gl.disable(gl.STENCIL_TEST);
        gl.stencilMask(0xff);
        if (canMirrorTag === 1 && hasMorePassesAfter) {
            w.stepsSinceStencilMark = (w.stepsSinceStencilMark || 0) + batchSteps;
            if (!w.stencilValid || w.stepsSinceStencilMark >= 8) {
                markSettledStencilPass(w, writeFbo);
                w.stepsSinceStencilMark = 0;
            }
        }
    }
}

function buildUboSignature(compiled, runtimeState) {
    const isDeriv = compiled.isDerivative ? 1 : 0;
    if (!compiled.bytecode) {
        const { vmOuterOp, outerPowExp, innerStageOps, innerStageCounts, innerStagePows, numInnerStages } = compiled;
        return `d:${isDeriv}|op:${vmOuterOp}^${outerPowExp}|${numInnerStages}:${innerStageOps}:${innerStageCounts}:${innerStagePows}`;
    }
    const bcSig = bytecodeSignature(compiled.bytecode);
    if (compiled.taylorActive) {
        const tSig = `${runtimeState.taylorSeriesOrder}:${runtimeState.taylorSeriesCenter?.re},${runtimeState.taylorSeriesCenter?.im}:${runtimeState.taylorSeriesConvergenceRadius}:${(compiled.taylorCoeffs || []).map(c => `${c?.re ?? 0},${c?.im ?? 0}`).join(';')}`;
        return `d:${isDeriv}|bc:${bcSig}|ty:${tSig}`;
    }
    const polyDeg = Math.max(0, Math.min(BC_LIMITS.MAX_POLY_DEGREE, Math.floor(Number(runtimeState.polynomialN ?? 0))));
    const polySig = (runtimeState.polynomialCoeffs || []).slice(0, polyDeg + 1).map(c => `${c?.re ?? 0},${c?.im ?? 0}`).join(';');
    return `d:${isDeriv}|bc:${bcSig}|pl:${polyDeg}:${polySig}`;
}

function buildBaseComputeStateSignature(compiled, runtimeState, uboSig) {
    const mode = getBendRecurrenceMode(runtimeState);
    const chainEnabled = Boolean(runtimeState.chainingEnabled);
    const seedMode = chainEnabled ? runtimeState.chainingMode : 'recursion';
    const seedRe = seedMode === 'zero_seed' ? Number(runtimeState.chainSeed?.re) || 0 : 0;
    const seedIm = seedMode === 'zero_seed' ? Number(runtimeState.chainSeed?.im) || 0 : 0;
    const besRe = Number(runtimeState.besselOrder?.re) || 0;
    const besIm = Number(runtimeState.besselOrder?.im) || 0;
    const branch = Number(runtimeState.branchCutAngle ?? Math.PI);
    return `${compiled.vmProgramKey}|${uboSig}|oc:${compiled.outerChainCount}|m:${mode}|ce:${chainEnabled ? 1 : 0}|sm:${seedMode}|sr:${seedRe}|si:${seedIm}|bo:${besRe},${besIm}|br:${branch}`;
}

function buildCameraSignature(planeParams) {
    const { centerBigX, centerBigY, scaleMant, scaleExp10, width, height } = planeParams;
    return `${centerBigX}:${centerBigY}:${scaleMant}:${scaleExp10}|${width}x${height}`;
}

function buildStyleSignature(runtimeState) {
    return `${runtimeState.domainPalette}|${runtimeState.domainBrightness}|${runtimeState.domainContrast}|${runtimeState.domainSaturation}|${runtimeState.domainLightnessCycles}|${runtimeState.domainResScale}|${runtimeState.domainShowModulus}|${runtimeState.domainShowPhase}`;
}

export function synchronizePlanarDomainVisibility() {
    const canvas = context.zDomainColorCanvas || context.controls?.zPlaneDomainCanvas;
    if (!canvas) return false;
    const visible = Boolean(
        state.domainColoringEnabled &&
        !state.laplaceModeEnabled &&
        !state.realPlotsEnabled &&
        !state.manifoldTransformationEnabled
    );
    if (canvas.hidden === visible) {
        canvas.hidden = !visible;
    }
    if (!visible) {
        cancelPlanarDomainColoring();
    }
    return visible;
}

export function isPlanarDomainComputing() {
    return Boolean(
        state.domainColoringEnabled &&
        !state.laplaceModeEnabled &&
        !state.realPlotsEnabled &&
        !state.manifoldTransformationEnabled &&
        ws &&
        (!ws.computeProg || ws.needSeedPass || ws.remainingSteps > 0 || ws.gpuFence !== null)
    );
}

function cancelPlanarDomainColoring() {
    domainStatus.value = '';
    if (ws) {
        cancelWorkstationFrame(ws);
        ws.presentedPlaneParams = null;
        ws.presentedCamSig = '';
    }
}

subscribeState(() => {
    expressionDirty = true;
    context.domainColoringDirty = true;
    requestDomainRedraw(true);
}, [
    'currentFunction',
    'mapPresentation',
    'expBase',
    'logBase',
    'besselOrder',
    'mobiusA',
    'mobiusB',
    'mobiusC',
    'mobiusD',
    'algebraicChainingEnabled',
    'algebraicChainingZExpr',
    'algebraicChainingTerms',
    'polynomialN',
    'polynomialCoeffs',
    'fractionalPowerN',
    'branchCutAngle',
    'zetaContinuationEnabled',
    'taylorSeriesEnabled',
    'taylorSeriesOrder',
    'taylorSeriesCenter',
    'taylorSeriesConvergenceRadius'
]);

subscribeState(() => {
    context.domainColoringDirty = true;
    requestDomainRedraw(true);
}, [
    'chainingEnabled',
    'chainingMode',
    'chainSeed',
    'chainCount',
    'progressiveIterationEnabled',
    'progressiveIterationStep',
    'orbitColoringMode',
    'dynamicPlotting',
    'domainBrightness',
    'domainContrast',
    'domainSaturation',
    'domainLightnessCycles',
    'domainResScale',
    'domainShowModulus',
    'domainShowPhase',
    'domainPalette'
]);

subscribeState(() => {
    context.domainColoringDirty = true;
    synchronizePlanarDomainVisibility();
    requestDomainRedraw(true);
}, 'domainColoringEnabled');

subscribeState(() => {
    synchronizePlanarDomainVisibility();
    requestDomainRedraw(true);
}, ['laplaceModeEnabled', 'realPlotsEnabled', 'manifoldTransformationEnabled']);

function cancelWorkstationFrame(w) {
    if (w.rafId !== null) cancelAnimationFrame(w.rafId);
    if (w.pollId !== null) clearTimeout(w.pollId);
    w.rafId = w.pollId = null;
    w.pollChannel.port1.onmessage = null;
}

function submitWorkstationFence(w) {
    const { gl } = w;
    w.gpuFence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    if (!w.gpuFence && !gl.isContextLost()) throw new Error('Unable to fence domain rendering');
    gl.flush();
}

function scheduleWorkstationFrame(w, pP) {
    if (!w || w.rafId !== null || w.pollId !== null || typeof window === 'undefined') return;
    const resume = ts => {
        w.rafId = w.pollId = null;
        if (ws === w && state.domainColoringEnabled && !w.canvas.hidden) {
            stepWorkstationFrame(w, pP || zPlaneParams, ts, true);
        }
    };
    // A nested timer acquires a 4 ms floor, half of a 120 Hz frame. A
    // channel task yields to WebGL and input without chaining timer tasks.
    if (w.gpuFence && w.sizing && !document.hidden) {
        const { port1, port2 } = w.pollChannel;
        const id = setTimeout(() => port2.postMessage(id), 1);
        w.pollId = id;
        port1.onmessage = event => {
            if (event.data === w.pollId) resume();
        };
    } else {
        w.rafId = requestAnimationFrame(resume);
    }
}

function stepWorkstationFrame(w, pP = zPlaneParams, frameTs = null, fromScheduler = false) {
    const { gl, fbos } = w;
    if (!gl || gl.isContextLost()) return false;
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const hasFrameTs = typeof frameTs === 'number' && Number.isFinite(frameTs);

    // Prevent double-rAF same-frame collision between redraw-scheduler and workstation continuation loop:
    // never re-poll a fence submitted earlier in the exact same animation frame or falsely throttle batch scale.
    if (hasFrameTs && (w.lastSubmitFrameTs === frameTs || w.lastPolledFrameTs === frameTs)) {
        const stillNeedsFollowup = w.needSeedPass || w.remainingSteps > 0 || w.dirtyDisplay || w.gpuFence !== null;
        if (stillNeedsFollowup) {
            scheduleWorkstationFrame(w, pP);
        }
        return true;
    }

    cancelWorkstationFrame(w);

    // Non-blocking WebGL2 GPU fence pacing: cap in-flight compute frames at <= 1 so continuous
    // pan/zoom never floods the GPU command queue or stalls browser input/compositing.
    if (w.gpuFence && typeof gl.getSyncParameter === 'function') {
        const syncStatus = gl.getSyncParameter(w.gpuFence, gl.SYNC_STATUS);
        if (syncStatus === gl.UNSIGNALED && !gl.isContextLost()) {
            if (hasFrameTs) w.lastPolledFrameTs = frameTs;
            scheduleWorkstationFrame(w, pP);
            return true;
        }
        gl.deleteSync(w.gpuFence);
        w.gpuFence = null;
    }

    // Measure elapsed time to a signalled fence, not the number of early
    // polls. Keep the Bend work budget and permit growth only on full batches.
    if (w.wasContinuationFrame) {
        const elapsed = Math.max(0.1, now - w.lastGpuSubmitAt);
        const budget = (Number(bendEngine.max_frame_wait_us()) - Number(bendEngine.fps_120_dispatched_cost_us(0))) / 1000;
        if (elapsed > budget || w.lastChunkSteps === w.lastPlannedBatchCap) {
            const factor = Math.min(2, Math.max(0.5, budget / elapsed));
            w.adaptiveBatchScale = Math.min(256, Math.max(0.03125, w.adaptiveBatchScale * factor));
        }
        w.wasContinuationFrame = false;
    }

    const cssW = Math.max(1, Math.floor(pP?.width || w.canvas.clientWidth || 0));
    const cssH = Math.max(1, Math.floor(pP?.height || w.canvas.clientHeight || 0));
    if (cssW === 0 || cssH === 0) return false;

    const dpr = typeof window !== 'undefined' && Number.isFinite(window.devicePixelRatio)
        ? Math.max(1, Math.min(window.devicePixelRatio, 2))
        : 1;
    const resScale = Number.isFinite(Number(state.domainResScale)) && Number(state.domainResScale) > 0
        ? Number(state.domainResScale)
        : 1.5;
    const sizing = w.sizing?.cssW === cssW && w.sizing.cssH === cssH && w.sizing.dpr === dpr && w.sizing.resScale === resScale
        ? w.sizing
        : computeWorkstationCanvasSizing(cssW, cssH, dpr, resScale, w.maxTex);
    const { dispW, dispH, fboW, fboH } = sizing;

    if (!w.computeProg) {
        w.pipeline.pollAll();
        if (!w.pipeline.has('VM_UNIVERSAL') || !w.pipeline.has('DISPLAY') || !w.pipeline.has('STENCIL_MARK')) {
            scheduleWorkstationFrame(w, pP);
            return true;
        }
        w.computeProg = w.pipeline.get('VM_UNIVERSAL');
        w.displayProg = w.pipeline.get('DISPLAY');
        w.stencilMarkProg = w.pipeline.get('STENCIL_MARK');
        // The driver can defer compilation to the first draw. Keep that draw
        // off the visible surface and yield before resizing or validating FBOs.
        domainStatus.value = 'Initializing GPU calculations…';
        w.integerLogs = buildIntegerLogs(w);
        submitWorkstationFence(w);
        scheduleWorkstationFrame(w, pP);
        return true;
    }

    if (!w.sizing) domainStatus.value = 'Rendering the first tile…';
    if (!w.compiled || expressionDirty) {
        w.compiled = compileStateToUnifiedExpression(state);
        w.uboSignature = buildUboSignature(w.compiled, state);
        expressionDirty = false;
    }

    if (w.canvas.width !== dispW || w.canvas.height !== dispH) {
        w.canvas.width = dispW;
        w.canvas.height = dispH;
        w.lastComputeSignature = '';
    }

    if (!w.sizing || sizing.dispW !== w.sizing.dispW || sizing.dispH !== w.sizing.dispH ||
        sizing.sampleW !== w.sizing.sampleW || sizing.sampleH !== w.sizing.sampleH) {
        resizeResolveBuffer(w, sizing);
        w.lastComputeSignature = w.lastBaseComputeSignature = '';
        w.tileIndex = 0;
    }
    w.sizing = sizing;
    workstationState.resScale = resScale;
    if (fbos.w !== fboW || fbos.h !== fboH || !fbos.stateA) {
        ensureWorkstationFBOs(w, fboW, fboH);
        w.lastComputeSignature = '';
    }

    const uboSig = w.uboSignature;
    const baseComputeSig = buildBaseComputeStateSignature(w.compiled, state, uboSig);
    const effectiveCount = getEffectiveChainCount(state);
    const computeSig = `${baseComputeSig}|cc:${effectiveCount}`;
    ensureBigIntCamera(pP);
    const camSig = buildCameraSignature(pP);
    const styleSig = buildStyleSignature(state);

    const styleChanged = styleSig !== w.lastStyleSignature;
    // Continuous camera events must not restart the first tile forever.
    // Once a single-batch tile has finished, finish that camera snapshot.
    // Once the camera stops moving, service its final position immediately. Long
    // chains remain preemptible between batches, as do edits and resizes.
    const finishingGrid = w.tileIndex > 0 && w.needSeedPass &&
        w.lastChunkSteps === w.activeTotalSteps && camSig !== w.requestedCamSignature;
    w.requestedCamSignature = camSig;
    if (computeSig !== w.lastComputeSignature) {
        const baseChanged = baseComputeSig !== w.lastBaseComputeSignature;
        const sameBaseAndCam = !baseChanged && camSig === w.lastCamSignature;
        if (baseChanged) {
            w.adaptiveBatchScale = Math.min(w.adaptiveBatchScale, 0.0625);
        }
        w.lastComputeSignature = computeSig;
        w.lastBaseComputeSignature = baseComputeSig;
        w.lastCamSignature = camSig;
        if (!sameBaseAndCam || !tryExtendWorkstationComputeJob(w, state, pP, effectiveCount)) {
            invalidateWorkstationCompute(w, state, pP);
        }
    } else if ((!finishingGrid && camSig !== w.lastCamSignature) || (styleChanged && sizing.tileCount > 1)) {
        w.lastBaseComputeSignature = baseComputeSig;
        w.lastCamSignature = camSig;
        invalidateWorkstationCompute(w, state, pP);
    }

    if (styleChanged) {
        w.lastStyleSignature = styleSig;
        syncWorkstationStateFromCore(w, state);
        w.dirtyDisplay = true;
        w.liveUI.dirty_display = true;
    }

    const isBusyCompute = w.needSeedPass || w.remainingSteps > 0;
    let didGlWork = false;

    if (isBusyCompute && w.computeProg && w.compiled) {
        // Law 1, Law 2, Law 3 & Law 4: pixel-area-budgeted certified batch size + Hardware Early-Stencil culling
        const activeTier = w.activePrecisionTier ?? 2;
        const dispatchBatch = computeBatchCapFromSizing(
            sizing,
            w.compiled.isHeavy ? 1 : 0,
            w.compiled.astWeight || 1,
            activeTier,
            w.adaptiveBatchScale
        );
        const singlePassDeriv = Boolean(w.compiled.isDerivative && workstationState.mode === 0);
        // Never wait for a query. A new job always clears stencilValid.
        // With zero surviving samples, the same masked draw can finish
        // the remaining steps without executing a fragment.
        const allMasked = w.coveragePending && w.stencilValid &&
            gl.getQueryParameter(w.coverageQuery, gl.QUERY_RESULT_AVAILABLE) &&
            gl.getQueryParameter(w.coverageQuery, gl.QUERY_RESULT) === false;
        const batchCap = singlePassDeriv || allMasked ? w.remainingSteps : dispatchBatch.batchCap;
        const passIdx = w.needSeedPass ? 0 : 1;
        const chunk = Math.min(w.remainingSteps, batchCap);
        const hasMorePassesAfter = (w.remainingSteps - chunk) > 0;
        runWorkstationComputePass(
            w,
            passIdx,
            chunk,
            w.completedSteps,
            w.activeTotalSteps,
            w.activeComputeCam || syncBigIntCameraFromPlaneParams(pP),
            state,
            uboSig,
            hasMorePassesAfter
        );
        w.continueFromDisplay = false;
        w.lastChunkSteps = chunk;
        w.lastPlannedBatchCap = batchCap;
        const liveUI = w.liveUI;
        syncFromBendUI(w, bendEngine.live_ui_step_batch(liveUI, batchCap));
        didGlWork = true;
        w.lastGpuSubmitAt = now;
        w.wasContinuationFrame = hasMorePassesAfter;

        if (w.remainingSteps === 0) {
            // Law 2. Only a completed chain can become the display state.
            if (fbos.readIdx === 1) {
                const tmp = fbos.display;
                fbos.display = fbos.stateB;
                fbos.stateB = tmp;
            } else {
                const tmp = fbos.display;
                fbos.display = fbos.stateA;
                fbos.stateA = tmp;
            }
            fbos.hasDisplay = true;
            w.displayPrecisionTier = activeTier;
            w.lastCompletedChainCount = workstationState.chainCount;
            w.liveUI.has_display = true;
            w.dirtyDisplay = true;
            w.liveUI.dirty_display = true;

        }
    }

    // A preview reads the latest batch directly. Only a finished chain
    // can replace fbos.display or seed an extension. Keep the same palette,
    // sample footprint and precision for progress and final presentation.
    const liveUI = w.liveUI;
    const mustPresent = bendEngine.live_ui_must_present(didGlWork, liveUI);
    let presentedCameraChanged = false;
    const completed = mustPresent && fbos.hasDisplay && w.remainingSteps === 0 && w.dirtyDisplay;
    // A camera change starts a fresh grid. Stream its first tile immediately
    // and pace subsequent previews independently of the number of tiles.
    const preview = didGlWork && w.remainingSteps > 0 &&
        now - w.lastPreviewAt >= Number(bendEngine.max_frame_wait_us()) / 1000;
    if (preview || completed) {
        const lastTile = w.tileIndex + 1 === sizing.tileCount;
        domainStatus.value = [
            sizing.tileCount > 1 && `Tile ${w.tileIndex + 1} of ${sizing.tileCount}`,
            w.activeTotalSteps > 1 && `Step ${w.completedSteps} of ${w.activeTotalSteps}`
        ].filter(Boolean).join(' · ') || 'Rendering…';
        w.lastPreviewAt = now;
        w.dirtyDisplay = false;
        liveUI.dirty_display = false;
        const stateFbo = completed ? fbos.display : (fbos.readIdx === 1 ? fbos.stateB : fbos.stateA);
        const displayTier = completed ? w.displayPrecisionTier : w.activePrecisionTier;
        const style = workstationState;
        const activeSsaa = style.resScale;

        gl.bindFramebuffer(gl.FRAMEBUFFER, w.resolveFbo ?? null);
        gl.viewport(w.tileX.start, w.tileY.start, w.tileX.length, w.tileY.length);
        gl.useProgram(w.displayProg.program);
        gl.bindVertexArray(w.vao);

        setProgramUniforms(gl, w.displayProg, {
            u_stateReTex: stateFbo.attachments[0],
            u_stateImTex: stateFbo.attachments[1],
            u_paletteLUT: w.paletteTex,
            u_resolution: [dispW, dispH],
            u_fboResolution: [sizing.sampleW, sizing.sampleH],
            u_sampleOrigin: [w.tileX.origin, w.tileY.origin],
            u_zero: 0.0,
            u_zeroBits: 0,
            u_precisionTier: displayTier,
            u_recurrenceMode: Number(bendEngine.live_ui_is_recurrence(style.mode, style.chainEnabled)),
            u_palette: style.palette,
            u_paletteCount: domainPalettes.length,
            u_showModulus: style.showModulus ? 1 : 0,
            u_showPhase: style.showPhase ? 1 : 0,
            u_ssaa: activeSsaa,
            u_bcs: [style.brightness, style.contrast, style.saturation]
        });
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.bindVertexArray(null);
        if (w.resolveFbo) {
            // Reveal only pixels actually drawn for this request. Once all
            // tiles finish, publish the whole coherent image in one blit.
            const commit = completed && lastTile;
            const x = commit ? 0 : w.tileX.start;
            const y = commit ? 0 : w.tileY.start;
            const x1 = commit ? dispW : x + w.tileX.length;
            const y1 = commit ? dispH : y + w.tileY.length;
            gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
            gl.blitFramebuffer(x, y, x1, y1, x, y, x1, y1, gl.COLOR_BUFFER_BIT, gl.NEAREST);
            gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
        }
        // Align the axes with the first visible update. A preview never
        // changes the completed state used to extend a chain.
        presentedCameraChanged = w.lastCamSignature !== w.presentedCamSig;
        w.presentedPlaneParams = w.activeComputePlaneParams;
        w.presentedCamSig = w.lastCamSignature;
        if (completed && !lastTile) {
            w.tileIndex++;
            beginWorkstationTile(w);
        }
        didGlWork = true;
    }

    if (didGlWork) {
        if (hasFrameTs) w.lastSubmitFrameTs = frameTs;
        submitWorkstationFence(w);
    }

    // When a deferred continuation frame presents a new camera, commit the 2D axes overlay
    // synchronously in this exact animation frame so both canvases swap in the same compositor VSync.
    if (fromScheduler && presentedCameraChanged && domainPresentedListener) {
        domainPresentedListener(hasFrameTs ? frameTs : now);
    }

    const stillRunning = w.needSeedPass || w.remainingSteps > 0 || w.dirtyDisplay || w.gpuFence !== null;
    if (stillRunning) {
        scheduleWorkstationFrame(w, pP);
    } else {
        // Keep the indicator active until the final GPU fence signals.
        domainStatus.value = '';
    }

    return true;
}

export function renderPlanarDomainColoring(tCtxOrCanvas, pP = zPlaneParams, frameTs = null) {
    synchronizePlanarDomainVisibility();
    const targetCanvas =
        tCtxOrCanvas && typeof tCtxOrCanvas.getContext === 'function'
            ? tCtxOrCanvas
            : tCtxOrCanvas?.canvas || context.zDomainColorCanvas;

    const w = ensureWorkstation(targetCanvas);
    if (!w) return false;
    return stepWorkstationFrame(w, pP, frameTs, false);
}

// ============================================================================
// 5. UNIFIED CATMULL-ROM + FS_DISPLAY COLOR EVALUATOR (FOR PALETTE GUIDE & WHEEL)
// ============================================================================
function glslSmoothstep(edge0, edge1, x) {
    const t = Math.max(0.0, Math.min(1.0, (x - edge0) / (edge1 - edge0)));
    return t * t * (3.0 - 2.0 * t);
}

function evaluateCatmullRomPalette(paletteId, normPhase) {
    return sampleCatmullRomStops(getClosedPaletteStops(paletteId), normPhase);
}

export function domainColorForValue(re, im, runtimeState) {
    requireFiniteNumber(re, 'Domain-color real value');
    requireFiniteNumber(im, 'Domain-color imaginary value');
    if (!runtimeState || typeof runtimeState !== 'object') {
        throw new Error('Domain coloring requires explicit style state.');
    }
    const cycles = requireFiniteNumber(runtimeState.domainLightnessCycles, 'Domain lightness detail');
    const contrast = requireFiniteNumber(runtimeState.domainContrast, 'Domain contrast');
    const brightness = requireFiniteNumber(runtimeState.domainBrightness, 'Domain brightness');
    const saturation = requireFiniteNumber(runtimeState.domainSaturation, 'Domain saturation');
    if (typeof runtimeState.domainPalette !== 'string' || !runtimeState.domainPalette) {
        throw new Error('Domain coloring requires an explicit palette.');
    }

    const magApprox = Math.hypot(re, im);
    const log2Mag = magApprox === 0 ? -126.0 : Math.log2(magApprox);
    let col;

    if (log2Mag <= -125.0) {
        col = [0.03, 0.03, 0.04];
    } else {
        const phase = Math.atan2(im, re);
        const normPhase = (((phase + Math.PI) / (2.0 * Math.PI)) % 1.0 + 1.0) % 1.0;
        const fracMag = log2Mag - Math.floor(log2Mag);
        col = evaluateCatmullRomPalette(runtimeState.domainPalette, normPhase);

        if (cycles > 0.0001) {
            const fwMod = 0.02;
            const nyquistFade = 1.0 - glslSmoothstep(0.16, 0.45, fwMod);
            const distToRing = Math.min(fracMag, 1.0 - fracMag);
            const ringLine = 1.0 - (1.0 - glslSmoothstep(0.0, 1.35, distToRing / Math.max(fwMod, 1e-4))) * nyquistFade;
            const octaveSaw = fracMag - 0.5;
            const harmonicWave = Math.sin(2.0 * Math.PI * fracMag);
            const bandShade = 1.0 + 0.16 * octaveSaw * (0.42 + 0.58 * nyquistFade) - 0.09 * harmonicWave * (0.35 + 0.65 * nyquistFade);
            const modGain = (1.0 * ringLine + 0.66 * (1.0 - ringLine)) * bandShade;
            col = [col[0] * modGain, col[1] * modGain, col[2] * modGain];
        }

        const zeroDark = 1.0 - 0.86 * Math.exp(-magApprox * 1.85);
        const poleGlow = glslSmoothstep(4.0, 10.5, log2Mag);
        const poleColor = [0.97, 0.96, 0.93];
        const poleMix = poleGlow * 0.34;
        col = [
            col[0] * zeroDark * (1.0 - poleMix) + poleColor[0] * poleMix,
            col[1] * zeroDark * (1.0 - poleMix) + poleColor[1] * poleMix,
            col[2] * zeroDark * (1.0 - poleMix) + poleColor[2] * poleMix
        ];
    }

    const bOffset = brightness - 1.0;
    const c0 = [
        (col[0] + bOffset - 0.5) * contrast + 0.5,
        (col[1] + bOffset - 0.5) * contrast + 0.5,
        (col[2] + bOffset - 0.5) * contrast + 0.5
    ];
    const luma = 0.2126 * c0[0] + 0.7152 * c0[1] + 0.0722 * c0[2];
    return [
        Math.min(255, Math.max(0, Math.round((luma * (1.0 - saturation) + c0[0] * saturation) * 255))),
        Math.min(255, Math.max(0, Math.round((luma * (1.0 - saturation) + c0[1] * saturation) * 255))),
        Math.min(255, Math.max(0, Math.round((luma * (1.0 - saturation) + c0[2] * saturation) * 255)))
    ];
}
