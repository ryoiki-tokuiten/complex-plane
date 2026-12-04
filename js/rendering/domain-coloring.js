import bendEngine from './bend_engine.mjs';
import { state, context, subscribeState, zPlaneParams } from '../store/state.js';
import { domainPalettes, getDomainPaletteStops } from '../constants/domain-palettes.js';
import { parseExpression } from '../math/expression/parser.js';
import {
    BC_OP,
    BC_LIMITS,
    compileAstToBytecode,
    compileStateToBytecode,
    bytecodeSignature
} from '../math/expression/gpu-bytecode.js';
import { computeTaylorSeriesCoefficients } from '../native/map-runtime.js';
import { requireFiniteNumber } from '../utils/numeric-contracts.js';
import { requestDomainRedraw } from './redraw-scheduler.js';
import { WebGLProgramPipeline } from './webgl-shared.js';

// ============================================================================
// 1. 384-BIT / 115-DIGIT DETACHED-EXPONENT BIGINT + 96-BIT QUAD-SINGLE CAMERA
// ============================================================================
const f32 = Math.fround;
export const BIG_DIGITS = 110;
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

export function float32ToBigFixed(val) {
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

export function splitDoubleToQS(val) {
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

const _splitBufF32 = new Float32Array(1);
const _splitBufU32 = new Uint32Array(_splitBufF32.buffer);
function preSplitVec3GLSL(v0, v1, v2) {
    const hs = [];
    const ls = [];
    for (const v of [v0, v1, v2]) {
        _splitBufF32[0] = v;
        const full = _splitBufF32[0];
        _splitBufU32[0] &= 0xfffff000;
        const h = _splitBufF32[0];
        _splitBufF32[0] = full - h;
        const l = _splitBufF32[0];
        hs.push(glslFloat(h));
        ls.push(glslFloat(l));
    }
    return { hi: `vec3(${hs.join(', ')})`, lo: `vec3(${ls.join(', ')})` };
}

const SPLIT_PIO2    = preSplitVec3GLSL(1.5707963705062866, -4.371138828673793e-8, -1.7288452101912154e-15);
const SPLIT_PI      = preSplitVec3GLSL(3.1415927410125732, -8.742277657347586e-8, -3.4576904203824307e-15);
const SPLIT_INV_TAU = preSplitVec3GLSL(0.15915493667125702, 6.420638562210615e-9, -2.454847080402997e-16);
const SPLIT_LN2     = preSplitVec3GLSL(0.6931471824645996, -1.904654323148236e-9, 2.3100868899665896e-17);
const SPLIT_LOG2E   = preSplitVec3GLSL(1.4426950216293335, 1.9259629911266175e-8, -1.0725792993241715e-16);
const SPLIT_LN2PI   = preSplitVec3GLSL(1.8378770351409912, 3.126272486539816e-8, -1.519465726557128e-15);
const SPLIT_LN3     = preSplitVec3GLSL(1.0986123085021973, -2.003646750830562e-8, 3.694922296286588e-17);
const SPLIT_LN5     = preSplitVec3GLSL(1.6094379425048828, -2.803797028436976e-8, -3.575870709480116e-16);
const SPLIT_LN7     = preSplitVec3GLSL(1.945910096168518, 5.288904569407645e-8, -1.2586684776049217e-15);

// ============================================================================
// 2. 96-BIT QUAD-SINGLE (FP96 EMULATED) SIMD COMPLEX & TRANSCENDENTAL ENGINE
// ============================================================================
export const VS_QUAD = `#version 300 es
  layout(location = 0) in vec2 a_pos;
  void main() {
    gl_Position = vec4(a_pos, 0.0, 1.0);
  }
`;

export const GLSL_CDS_CORE = `
  const float PI = 3.14159265358979323846;
  const float TAU = 6.28318530717958647692;
  uniform float u_zero;
  uniform uint u_zeroBits;

  const vec4 QS_ONE       = vec4(1.0, 0.0, 0.0, 0.0);
  const vec4 QS_PIO2      = vec4(1.5707963705062866, -4.371138828673793e-8, -1.7288452101912154e-15, -2.21341947e-23);
  const vec3 QS_PIO2_H    = ${SPLIT_PIO2.hi};
  const vec3 QS_PIO2_L    = ${SPLIT_PIO2.lo};
  const vec4 QS_PI        = vec4(3.1415927410125732, -8.742277657347586e-8, -3.4576904203824307e-15, -4.42683894e-23);
  const vec3 QS_PI_H      = ${SPLIT_PI.hi};
  const vec3 QS_PI_L      = ${SPLIT_PI.lo};
  const vec4 QS_TAU       = vec4(6.2831854820251465, -1.7484555314695172e-7, -6.9153808407648614e-15, -8.85367788e-23);
  const vec4 QS_INV_TAU   = vec4(0.15915493667125702, 6.420638562210615e-9, -2.454847080402997e-16, 7.979728e-24);
  const vec3 QS_INV_TAU_H = ${SPLIT_INV_TAU.hi};
  const vec3 QS_INV_TAU_L = ${SPLIT_INV_TAU.lo};
  const vec4 QS_E         = vec4(2.7182817459106445, 8.254840370311029e-8, -2.639619450691032e-16, -2.1494225e-24);
  const vec4 QS_LN2       = vec4(0.6931471824645996, -1.904654323148236e-9, 2.3100868899665896e-17, -1.36050424e-25);
  const vec3 QS_LN2_H     = ${SPLIT_LN2.hi};
  const vec3 QS_LN2_L     = ${SPLIT_LN2.lo};
  const vec4 QS_LOG2E     = vec4(1.4426950216293335, 1.9259629911266175e-8, -1.0725792993241715e-16, -7.83513946e-25);
  const vec3 QS_LOG2E_H   = ${SPLIT_LOG2E.hi};
  const vec3 QS_LOG2E_L   = ${SPLIT_LOG2E.lo};
  const vec4 QS_LN2PI     = vec4(1.8378770351409912, 3.126272486539816e-8, -1.519465726557128e-15, -1.0872797e-22);
  const vec3 QS_LN2PI_H   = ${SPLIT_LN2PI.hi};
  const vec3 QS_LN2PI_L   = ${SPLIT_LN2PI.lo};

  const vec4 QS_LN3 = vec4(1.0986123085021973, -2.003646750830562e-8, 3.694922296286588e-17, -1.87266564e-24);
  const vec3 QS_LN3_H = ${SPLIT_LN3.hi};
  const vec3 QS_LN3_L = ${SPLIT_LN3.lo};
  const vec4 QS_LN5 = vec4(1.6094379425048828, -2.803797028436976e-8, -3.575870709480116e-16, -1.02821985e-23);
  const vec3 QS_LN5_H = ${SPLIT_LN5.hi};
  const vec3 QS_LN5_L = ${SPLIT_LN5.lo};
  const vec4 QS_LN7 = vec4(1.945910096168518, 5.288904569407645e-8, -1.2586684776049217e-15, 7.6251986e-23);
  const vec3 QS_LN7_H = ${SPLIT_LN7.hi};
  const vec3 QS_LN7_L = ${SPLIT_LN7.lo};

  const float BORWEIN_W[8] = float[8](
    0.99609375, -0.96484375, 0.85546875, -0.63671875,
    0.36328125, -0.14453125, 0.03515625, -0.00390625
  );

  struct cqs {
    vec4 re;
    vec4 im;
  };

  bool cds_invalid(cqs z) {
    return isnan(z.re.x) || isnan(z.im.x) || isinf(z.re.x) || isinf(z.im.x) ||
           isnan(z.re.y) || isnan(z.im.y) || isnan(z.re.z) || isnan(z.im.z) ||
           isnan(z.re.w) || isnan(z.im.w);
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

  // Fast 2-Pass Pre-Ordered Limb Renormalization (10 ops vs 14 ops when |c0| >= |c1| >= |c2| >= |c3|)
  vec4 qs_renorm_fast(float c0, float c1, float c2, float c3) {
    float s2, t3, s1, t2, r0, t1, u1, e2, u2, e3, r1, d2;
    two_sum(c2, c3, s2, t3);
    two_sum(c1, s2, s1, t2);
    two_sum(c0, s1, r0, t1);
    two_sum(t1, t2, u1, e2);
    two_sum(e2, t3, u2, e3);
    two_sum(u1, u2, r1, d2);
    float r2 = fence1(d2 + e3);
    float r3 = e3 - fence1(r2 - d2);
    return vec4(r0, r1, r2, r3);
  }

  vec4 qs_add(vec4 a, vec4 b) {
    float s0, e0, s1, e1, s2, e2;
    two_sum(a.x, b.x, s0, e0);
    two_sum(a.y, b.y, s1, e1);
    two_sum(a.z, b.z, s2, e2);
    float t1, c1, ce1, ce1_err, t2, c2;
    two_sum(s1, e0, t1, c1);
    two_sum(c1, e1, ce1, ce1_err);
    two_sum(s2, ce1, t2, c2);
    float t3 = a.w + b.w + e2 + c2 + ce1_err;
    return qs_renorm_fast(s0, t1, t2, t3);
  }

  vec4 qs_sub(vec4 a, vec4 b) {
    return qs_add(a, -b);
  }

  void qs_add_sub(vec4 a, vec4 b, out vec4 sum_ab, out vec4 diff_ab) {
    sum_ab = qs_add(a, b);
    diff_ab = qs_add(a, -b);
  }

  vec4 qs_add_f(float a, vec4 b) {
    float s0, e0, s1, e1, s2, e2;
    two_sum(a, b.x, s0, e0);
    two_sum(b.y, e0, s1, e1);
    two_sum(b.z, e1, s2, e2);
    float s3 = b.w + e2;
    return qs_renorm_fast(s0, s1, s2, s3);
  }

  // Law 73: Unrenormalized 4-Limb Product & Single-Renorm Fused Sum/Diff of Products
  void qs_mul_raw4(vec4 a, vec3 ah, vec3 al, vec4 b, vec3 bh, vec3 bl, out float p00, out float t1, out float t2, out float t3) {
    float e00, p01, e01, p10, e10;
    tp_fast(a.x, ah.x, al.x, b.x, bh.x, bl.x, p00, e00);
    tp_fast(a.x, ah.x, al.x, b.y, bh.y, bl.y, p01, e01);
    tp_fast(a.y, ah.y, al.y, b.x, bh.x, bl.x, p10, e10);

    float t1a, c1a, c1b;
    two_sum(p01, p10, t1a, c1a);
    two_sum(t1a, e00, t1, c1b);

    float p02, e02, p11, e11, p20, e20;
    tp_fast(a.x, ah.x, al.x, b.z, bh.z, bl.z, p02, e02);
    tp_fast(a.y, ah.y, al.y, b.y, bh.y, bl.y, p11, e11);
    tp_fast(a.z, ah.z, al.z, b.x, bh.x, bl.x, p20, e20);

    float t2a, c2a, t2b, c2b, ec0, err_e1, ec1, err_c1, e1s, c2d, c2c;
    two_sum(p02, p11, t2a, c2a);
    two_sum(t2a, p20, t2b, c2b);
    two_sum(e01, e10, ec0, err_e1);
    two_sum(c1a, c1b, ec1, err_c1);
    two_sum(ec0, ec1, e1s, c2d);
    two_sum(t2b, e1s, t2, c2c);

    t3 = a.x * b.w + a.y * b.z + a.z * b.y + a.w * b.x + e02 + e11 + e20 + c2a + c2b + c2c + c2d + err_e1 + err_c1;
  }

  vec4 qs_combine_raw4(float a0, float a1, float a2, float a3, float b0, float b1, float b2, float b3) {
    float s0, e0, s1, e1, s2, e2;
    two_sum(a0, b0, s0, e0);
    two_sum(a1, b1, s1, e1);
    two_sum(a2, b2, s2, e2);
    float t1, c1, ce1, ce1_err, t2, c2;
    two_sum(s1, e0, t1, c1);
    two_sum(c1, e1, ce1, ce1_err);
    two_sum(s2, ce1, t2, c2);
    float t3 = a3 + b3 + e2 + c2 + ce1_err;
    return qs_renorm_fast(s0, t1, t2, t3);
  }

  vec4 qs_sub_mul_presplit(vec4 a, vec3 ah, vec3 al, vec4 b, vec3 bh, vec3 bl, vec4 c, vec3 ch, vec3 cl, vec4 d, vec3 dh, vec3 dl) {
    float a0, a1, a2, a3, b0, b1, b2, b3;
    qs_mul_raw4(a, ah, al, b, bh, bl, a0, a1, a2, a3);
    qs_mul_raw4(c, ch, cl, d, dh, dl, b0, b1, b2, b3);
    return qs_combine_raw4(a0, a1, a2, a3, -b0, -b1, -b2, -b3);
  }

  vec4 qs_add_mul_pair_presplit(vec4 a, vec3 ah, vec3 al, vec4 b, vec3 bh, vec3 bl, vec4 c, vec3 ch, vec3 cl, vec4 d, vec3 dh, vec3 dl) {
    float a0, a1, a2, a3, b0, b1, b2, b3;
    qs_mul_raw4(a, ah, al, b, bh, bl, a0, a1, a2, a3);
    qs_mul_raw4(c, ch, cl, d, dh, dl, b0, b1, b2, b3);
    return qs_combine_raw4(a0, a1, a2, a3, b0, b1, b2, b3);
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
    float pxh, pxl, p0, e0;
    split1(p.x, pxh, pxl);
    tp_fast(u.x, uxh, uxl, p.x, pxh, pxl, p0, e0);
    float p1 = u.x * p.y + u.y * p.x + e0;
    float s0, ce0, r0, r1;
    two_sum(c.x, p0, s0, ce0);
    float t1 = c.y + p1 + ce0;
    two_sum(s0, t1, r0, r1);
    return vec4(r0, r1, 0.0, 0.0);
  }

  vec4 qs_add_mul_tail3_presplit(vec4 c, vec4 u, float uxh, float uxl, float uyh, float uyl, vec4 p) {
    float pxh, pxl, pyh, pyl;
    split1(p.x, pxh, pxl);
    split1(p.y, pyh, pyl);
    float p00, e00, p01, e01, p10, e10;
    tp_fast(u.x, uxh, uxl, p.x, pxh, pxl, p00, e00);
    tp_fast(u.x, uxh, uxl, p.y, pyh, pyl, p01, e01);
    tp_fast(u.y, uyh, uyl, p.x, pxh, pxl, p10, e10);
    float t1a, c1a, t1, c1b;
    two_sum(p01, p10, t1a, c1a);
    two_sum(t1a, e00, t1, c1b);
    float t2 = u.x * p.z + u.y * p.y + u.z * p.x + e01 + e10 + c1a + c1b;

    float s0, ce0, s1, ce1, m1, mc1, r0, e_0, r1, r2;
    two_sum(c.x, p00, s0, ce0);
    two_sum(c.y, t1, s1, ce1);
    two_sum(s1, ce0, m1, mc1);
    float m2 = c.z + t2 + ce1 + mc1;
    two_sum(s0, m1, r0, e_0);
    two_sum(e_0, m2, r1, r2);
    return vec4(r0, r1, r2, 0.0);
  }

  vec4 qs_add_mul_presplit4(vec4 c, vec4 u, vec3 uh, vec3 ul, vec4 p) {
    vec3 ph, pl;
    split3(p.xyz, ph, pl);

    float p00, t1, t2, t3;
    qs_mul_raw4(u, uh, ul, p, ph, pl, p00, t1, t2, t3);
    return qs_combine_raw4(c.x, c.y, c.z, c.w, p00, t1, t2, t3);
  }

  vec4 qs_sq_presplit(vec4 a, vec3 ah, vec3 al) {
    float p00, e00, p01, e01, p02, e02, p11, e11;
    tp_fast(a.x, ah.x, al.x, a.x, ah.x, al.x, p00, e00);
    tp_fast(a.x, ah.x, al.x, a.y, ah.y, al.y, p01, e01);
    tp_fast(a.x, ah.x, al.x, a.z, ah.z, al.z, p02, e02);
    tp_fast(a.y, ah.y, al.y, a.y, ah.y, al.y, p11, e11);

    float t1, c1, t2a, c2a, e1s, err_e1, t2, c2b;
    two_sum(2.0 * p01, e00, t1, c1);
    two_sum(2.0 * p02, p11, t2a, c2a);
    two_sum(2.0 * e01, c1, e1s, err_e1);
    two_sum(t2a, e1s, t2, c2b);

    float t3 = 2.0 * (a.x * a.w + a.y * a.z + e02) + e11 + c2a + c2b + err_e1;
    return qs_renorm_fast(p00, t1, t2, t3);
  }

  vec4 qs_sq(vec4 a) {
    vec3 ah, al;
    split3(a.xyz, ah, al);
    return qs_sq_presplit(a, ah, al);
  }

  // Law 64: Fused Single-Renorm Sum-of-Squares & Difference-of-Squares (qs_sum_sq_presplit / qs_diff_sq_presplit)
  vec4 qs_sum_sq_presplit(vec4 a, vec3 ah, vec3 al, vec4 b, vec3 bh, vec3 bl) {
    float a00, ae00, a01, ae01, a02, ae02, a11, ae11;
    tp_fast(a.x, ah.x, al.x, a.x, ah.x, al.x, a00, ae00);
    tp_fast(a.x, ah.x, al.x, a.y, ah.y, al.y, a01, ae01);
    tp_fast(a.x, ah.x, al.x, a.z, ah.z, al.z, a02, ae02);
    tp_fast(a.y, ah.y, al.y, a.y, ah.y, al.y, a11, ae11);

    float b00, be00, b01, be01, b02, be02, b11, be11;
    tp_fast(b.x, bh.x, bl.x, b.x, bh.x, bl.x, b00, be00);
    tp_fast(b.x, bh.x, bl.x, b.y, bh.y, bl.y, b01, be01);
    tp_fast(b.x, bh.x, bl.x, b.z, bh.z, bl.z, b02, be02);
    tp_fast(b.y, bh.y, bl.y, b.y, bh.y, bl.y, b11, be11);

    float s0, e0, u1a, c1a, u1b, c1b, u1c, c1c, t1, c1d;
    two_sum(a00, b00, s0, e0);
    two_sum(2.0 * a01, 2.0 * b01, u1a, c1a);
    two_sum(ae00, be00, u1b, c1b);
    two_sum(u1a, u1b, u1c, c1c);
    two_sum(u1c, e0, t1, c1d);

    float u2a, c2a, u2b, c2b, u2c, c2c, c1s1, ec1s1, c1s2, ec1s2, c1all, ec1all, m2a, em2a, m2b, em2b, t2, em2c;
    two_sum(2.0 * a02, 2.0 * b02, u2a, c2a);
    two_sum(a11, b11, u2b, c2b);
    two_sum(2.0 * ae01, 2.0 * be01, u2c, c2c);
    two_sum(c1a, c1b, c1s1, ec1s1);
    two_sum(c1c, c1d, c1s2, ec1s2);
    two_sum(c1s1, c1s2, c1all, ec1all);
    two_sum(u2a, u2b, m2a, em2a);
    two_sum(u2c, c1all, m2b, em2b);
    two_sum(m2a, m2b, t2, em2c);

    float t3 = 2.0 * (a.x * a.w + a.y * a.z + ae02 + b.x * b.w + b.y * b.z + be02) + ae11 + be11 + c2a + c2b + c2c + ec1s1 + ec1s2 + ec1all + em2a + em2b + em2c;
    return qs_renorm_fast(s0, t1, t2, t3);
  }

  vec4 qs_sum_sq(vec4 a, vec4 b) {
    vec3 ah, al, bh, bl;
    split3(a.xyz, ah, al);
    split3(b.xyz, bh, bl);
    return qs_sum_sq_presplit(a, ah, al, b, bh, bl);
  }

  vec4 qs_mul_f_presplit(vec4 a, vec3 ah, vec3 al, float b) {
    float bh, bl;
    split1(b, bh, bl);
    float p0, e0, p1, e1, p2, e2;
    tp_fast(a.x, ah.x, al.x, b, bh, bl, p0, e0);
    tp_fast(a.y, ah.y, al.y, b, bh, bl, p1, e1);
    tp_fast(a.z, ah.z, al.z, b, bh, bl, p2, e2);
    float t1, c1, ec1, err_ec1, t2, c2;
    two_sum(p1, e0, t1, c1);
    two_sum(e1, c1, ec1, err_ec1);
    two_sum(p2, ec1, t2, c2);
    float t3 = a.w * b + e2 + c2 + err_ec1;
    return qs_renorm_fast(p0, t1, t2, t3);
  }

  vec4 qs_mul_f(vec4 a, float b) {
    vec3 ah, al;
    split3(a.xyz, ah, al);
    return qs_mul_f_presplit(a, ah, al, b);
  }

  vec4 qs_rcp(vec4 b) {
    float yn = 1.0 / b.x;
    vec3 bh, bl;
    split3(b.xyz, bh, bl);
    float q0 = yn;
    float q0h, q0l, p0, e0, p1, e1, p2, e2;
    split1(q0, q0h, q0l);
    tp_fast(b.x, bh.x, bl.x, q0, q0h, q0l, p0, e0);
    tp_fast(b.y, bh.y, bl.y, q0, q0h, q0l, p1, e1);
    tp_fast(b.z, bh.z, bl.z, q0, q0h, q0l, p2, e2);
    float t1, c1, ec1, err_ec1, t2, c2;
    two_sum(p1, e0, t1, c1);
    two_sum(e1, c1, ec1, err_ec1);
    two_sum(p2, ec1, t2, c2);
    float t3 = b.w * q0 + e2 + c2 + err_ec1;

    float d0 = fence1(1.0 - p0);
    float r0a, r1a, r1b, r2a, r0, rt1, r1, r2;
    two_sum(d0, -t1, r0a, r1a);
    two_sum(r1a, -t2, r1b, r2a);
    float r2b = r2a - t3;
    two_sum(r0a, r1b, r0, rt1);
    two_sum(rt1, r2b, r1, r2);

    float q1 = r0 * yn;
    float q1h, q1l, g0, ge0, g1, ge1;
    split1(q1, q1h, q1l);
    tp_fast(b.x, bh.x, bl.x, q1, q1h, q1l, g0, ge0);
    tp_fast(b.y, bh.y, bl.y, q1, q1h, q1l, g1, ge1);
    float h0 = fence1(r0 - g0);
    float s1, s1e, u0, u0e, r1_0a, r1_1a, r1_0, r1_1;
    two_sum(r1, -g1, s1, s1e);
    two_sum(h0, s1, u0, u0e);
    two_sum(u0, -ge0, r1_0a, r1_1a);
    float r1_1b = r1_1a + (r2 - b.z * q1 + s1e - ge1 + u0e);
    two_sum(r1_0a, r1_1b, r1_0, r1_1);

    float q2 = r1_0 * yn;
    float q2h, q2l, m0, me0;
    split1(q2, q2h, q2l);
    tp_fast(b.x, bh.x, bl.x, q2, q2h, q2l, m0, me0);
    float k0 = fence1(r1_0 - m0);
    float r2_top = k0 + (r1_1 - b.y * q2 - me0);
    float q3 = r2_top * yn;
    return qs_renorm_fast(q0, q1, q2, q3);
  }

  // Law 46: V2 Sterbenz-Exact Incremental Limb-by-Limb Remainder qs_sqrt (single qs_renorm)
  vec4 qs_sqrt(vec4 a) {
    if (a.x <= 0.0) return vec4(0.0);
    float q0 = sqrt(a.x);
    float inv2q0 = 0.5 / q0;
    float q0h, q0l, p0, e0;
    split1(q0, q0h, q0l);
    tp_fast(q0, q0h, q0l, q0, q0h, q0l, p0, e0);
    float d0 = fence1(a.x - p0);
    float u0, u0e, v0, v0e, r0, r1a, r1, r2a;
    two_sum(d0, a.y, u0, u0e);
    two_sum(u0, -e0, r0, r1a);
    two_sum(u0e, a.z, v0, v0e);
    two_sum(r1a, v0, r1, r2a);
    float r2 = r2a + v0e + a.w;

    float q1 = r0 * inv2q0;
    float b0 = 2.0 * q0, b0h = 2.0 * q0h, b0l = 2.0 * q0l;
    float q1h, q1l, m0, me0, s1, se1;
    split1(q1, q1h, q1l);
    tp_fast(b0, b0h, b0l, q1, q1h, q1l, m0, me0);
    tp_fast(q1, q1h, q1l, q1, q1h, q1l, s1, se1);
    float k0 = fence1(r0 - m0);
    float w0, w0e, n0, n0e, r1_0, r1_1a;
    two_sum(r1, -me0, w0, w0e);
    two_sum(k0, w0, n0, n0e);
    two_sum(n0, -s1, r1_0, r1_1a);
    float r1_1 = r1_1a + (r2 + n0e + w0e - se1);

    float q2 = r1_0 * inv2q0;
    float q2h, q2l, g0, ge0;
    split1(q2, q2h, q2l);
    tp_fast(b0, b0h, b0l, q2, q2h, q2l, g0, ge0);
    float h0 = fence1(r1_0 - g0);
    float r2_top = h0 + (r1_1 - ge0 - 2.0 * q1 * q2);
    float q3 = r2_top * inv2q0;
    return qs_renorm_fast(q0, q1, q2, q3);
  }

  vec4 qs_hypot(vec4 x, vec4 y) {
    float m = max(abs(x.x), abs(y.x));
    if (m == 0.0) return vec4(0.0);
    uint expBits = clamp(floatBitsToUint(m) & 0x7F800000u, 0x00800000u, 0x7E800000u);
    float scale = uintBitsToFloat(expBits);
    float invScale = uintBitsToFloat(0x7F000000u - expBits);
    vec4 xs = x * invScale;
    vec4 ys = y * invScale;
    return qs_sqrt(qs_sum_sq(xs, ys)) * scale;
  }

  cqs cds_neg(cqs z)  { return cqs(-z.re, -z.im); }
  cqs cds_conj(cqs z) { return cqs(z.re, -z.im); }
  cqs cds_scale(cqs z, float s) { return cqs(z.re * s, z.im * s); }

  cqs cds_add(cqs a, cqs b) {
    return cqs(qs_add(a.re, b.re), qs_add(a.im, b.im));
  }

  cqs cds_sub(cqs a, cqs b) {
    return cqs(qs_sub(a.re, b.re), qs_sub(a.im, b.im));
  }

  cqs cds_add_f(cqs z, float a) {
    return cqs(qs_add_f(a, z.re), z.im);
  }

  // Fused Single-Renorm Complex Multiplication (eliminates 4 intermediate qs_renorm_fast passes)
  cqs cds_mul(cqs a, cqs b) {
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

export const GLSL_QS_SINCOS = `
  // Law 71 & Law 74: Graded-Limb Pre-Split 96-Bit qs_sincos (tail2 at S13/S11, tail3 at S9/S7/S5, presplit4 at S3)
  void qs_sincos(vec4 x, out vec4 s, out vec4 c) {
    if (abs(x.x) <= 1.7763568e-15) {
      s = x;
      c = QS_ONE;
      return;
    }
    float k = round(x.x * 0.6366197723675814);
    vec4 r = (k == 0.0) ? x : qs_sub(x, qs_mul_f_presplit(QS_PIO2, QS_PIO2_H, QS_PIO2_L, k));

    const vec4 C_S3  = vec4(-0.1666666716337204, 4.967053731316521e-9, -1.6540909695999414e-16, -5.51363656e-24);
    const vec4 C_S5  = vec4(0.008333333767950535, -4.346172013191982e-10, -7.236773284266308e-18, -2.41225776e-25);
    const vec4 C_S7  = vec4(-1.9841270113829523e-4, 2.7202538808100994e-12, 1.03382475e-19, 1.6626067e-27);
    const vec4 C_S9  = vec4(2.7557318844628753e-6, 3.793571393238459e-14, 2.0273377e-21, -7.4508615e-29);
    const vec4 C_S11 = vec4(-2.505210838544172e-8, -5.527079e-16, 2.8698508e-23, 8.704229e-31);
    const vec4 C_S13 = vec4(1.6059043836821613e-10, 4.3982297e-18, -3.5974616e-26, -1.9467698e-33);
    const vec4 C_S15 = vec4(-7.647163731819816e-13, -2.3587857e-20, 4.0005166e-28, -2.189715e-35);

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

      float s17_tail = 2.81145725e-15 + u2.x * (-8.22063525e-18 + 1.9572941e-20 * u2.x);
      float ds15 = C_S15.y + u2.x * s17_tail;
      float s15_0, s15_1;
      two_sum(C_S15.x, ds15, s15_0, s15_1);
      vec4 ps13 = qs_add_mul_tail2_presplit(C_S13, u2, uxh.x, uxl.x, vec4(s15_0, s15_1, 0.0, 0.0));
      vec4 ps11 = qs_add_mul_tail2_presplit(C_S11, u2, uxh.x, uxl.x, ps13);
      vec4 ps9  = qs_add_mul_tail3_presplit(C_S9,  u2, uxh.x, uxl.x, uxh.y, uxl.y, ps11);
      vec4 ps7  = qs_add_mul_tail3_presplit(C_S7,  u2, uxh.x, uxl.x, uxh.y, uxl.y, ps9);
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

export const GLSL_CDS_TRIG_EXP = `
  // Law 64 & Law 74: Graded-Limb Pre-Split Hyperbolic Core qs_sinh_cosh_unit (tail2 at E9, tail3 at E7/E5, presplit4 at E3)
  void qs_sinh_cosh_unit(vec4 r, out vec4 shr, out vec4 chm1) {
    if (abs(r.x) <= 1.7763568e-15) {
      shr = r;
      chm1 = vec4(0.0);
      return;
    }
    const vec4 C_E3  = vec4(0.1666666716337204, -4.967053731316521e-9, 1.6540909695999414e-16, 5.51363656e-24);
    const vec4 C_E5  = vec4(0.008333333767950535, -4.346172013191982e-10, -7.236773284266308e-18, -2.41225776e-25);
    const vec4 C_E7  = vec4(1.9841270113829523e-4, -2.7202538808100994e-12, -1.03382475e-19, -1.6626067e-27);
    const vec4 C_E9  = vec4(2.7557318844628753e-6, 3.793571393238459e-14, 2.0273377e-21, -7.4508615e-29);
    const vec4 C_E11 = vec4(2.505210838544172e-8, 5.527079e-16, -2.8698508e-23, -8.704229e-31);

    vec4 u = r * 0.5;
    vec3 uh, ul, uxh, uxl;
    split3(u.xyz, uh, ul);
    vec4 u2 = qs_sq_presplit(u, uh, ul);
    split3(u2.xyz, uxh, uxl);

    float e13_tail = 1.60590438e-10 + u2.x * (7.6471637e-13 + 2.81145725e-15 * u2.x);
    float de11 = C_E11.y + u2.x * e13_tail;
    float e11_0, e11_1;
    two_sum(C_E11.x, de11, e11_0, e11_1);
    vec4 ps9 = qs_add_mul_tail2_presplit(C_E9, u2, uxh.x, uxl.x, vec4(e11_0, e11_1, 0.0, 0.0));
    vec4 ps7 = qs_add_mul_tail3_presplit(C_E7, u2, uxh.x, uxl.x, uxh.y, uxl.y, ps9);
    vec4 ps5 = qs_add_mul_presplit4(C_E5, u2, uxh, uxl, ps7);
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

  // V2 Division-Free qs_sinh_cosh_exp (single qs_sinh_cosh_unit shared across exp, sinh, cosh, tanh, sin, cos, tan, sec)
  void qs_sinh_cosh_exp(vec4 x, out vec4 sh, out vec4 ch, out vec4 ex) {
    if (abs(x.x) <= 1.7763568e-15) {
      sh = x;
      ch = QS_ONE;
      ex = qs_add_f(1.0, x);
      return;
    }
    float k = clamp(round(x.x * 1.4426950408889634), -125.0, 125.0);
    vec4 r = (k == 0.0) ? x : qs_sub(x, qs_mul_f_presplit(QS_LN2, QS_LN2_H, QS_LN2_L, k));
    vec4 shr, chm1;
    qs_sinh_cosh_unit(r, shr, chm1);
    vec4 chr = qs_add_f(1.0, chm1);
    if (k == 0.0) {
      sh = shr;
      ch = chr;
      ex = qs_add(chr, shr);
    } else {
      vec4 ep, em;
      qs_add_sub(chr, shr, ep, em);
      ex = ep * exp2(k);
      em *= exp2(-k);
      vec4 s2, d2;
      qs_add_sub(ex, em, s2, d2);
      sh = d2 * 0.5;
      ch = s2 * 0.5;
    }
  }

  // Unified Single-Call-Site Trig/Hyperbolic/Exp/SinPi Micro-Kernel (1 qs_sincos + 1 qs_sinh_cosh_unit + 2 qs_mul)
  cqs cds_trig_hyp_vm(int opId, cqs z) {
    if (opId == 8) {
      if (z.re.x > 88.0) return cqs(vec4(3.402823e38, 0.0, 0.0, 0.0), vec4(0.0));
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
      arg = cqs(
        qs_mul_presplit_lhs(QS_PI, QS_PI_H, QS_PI_L, qs_add_f(-k, z.re)),
        qs_mul_presplit_lhs(QS_PI, QS_PI_H, QS_PI_L, z.im)
      );
    }
    int baseOp = isSinPi ? 1 : ((opId == 5) ? 1 : ((opId == 6) ? 2 : ((opId == 7) ? 3 : opId)));
    if (baseOp == 3 && abs(arg.im.x) > 28.0) {
      cqs wAsym = cqs(vec4(0.0), vec4(sign(arg.im.x), 0.0, 0.0, 0.0));
      if (isHyp) return cqs(wAsym.im, -wAsym.re);
      return wAsym;
    }
    if (baseOp == 4 && abs(arg.im.x) > 85.0) {
      return cqs(vec4(0.0), vec4(0.0));
    }
    vec4 sx, cx, shy, chy, ex;
    qs_sincos(arg.re, sx, cx);
    qs_sinh_cosh_exp(arg.im, shy, chy, ex);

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

export const GLSL_CDS_LN_POW = `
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

    const vec4 C_E3  = vec4(0.1666666716337204, -4.967053731316521e-9, 1.6540909695999414e-16, 5.51363656e-24);
    const vec4 C_E5  = vec4(0.008333333767950535, -4.346172013191982e-10, -7.236773284266308e-18, -2.41225776e-25);
    const vec4 C_E7  = vec4(1.9841270113829523e-4, -2.7202538808100994e-12, -1.03382475e-19, -1.6626067e-27);
    const vec4 C_E9  = vec4(2.7557318844628753e-6, 3.793571393238459e-14, 2.0273377e-21, -7.4508615e-29);
    const vec4 C_E11 = vec4(2.505210838544172e-8, 5.527079e-16, -2.8698508e-23, -8.704229e-31);

    float e13_tail = 1.60590438e-10 + p0 * (7.6471637e-13 + 2.81145725e-15 * p0);
    float de11 = C_E11.y + p0 * e13_tail;
    float e11_0, e11_1;
    two_sum(C_E11.x, de11, e11_0, e11_1);
    vec4 ps9 = qs_add_mul_tail2_presplit(C_E9, u2, uxh.x, uxl.x, vec4(e11_0, e11_1, 0.0, 0.0));
    vec4 ps7 = qs_add_mul_tail3_presplit(C_E7, u2, uxh.x, uxl.x, uxh.y, uxl.y, ps9);
    vec4 ps5 = qs_add_mul_presplit4(C_E5, u2, uxh, uxl, ps7);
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

  // V2 Division-Free Scalar-Seeded 95-Bit qs_ln
  vec4 qs_ln(vec4 x) {
    if (x.x <= 0.0) return vec4(-1.0 / u_zero, 0.0, 0.0, 0.0);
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
    if (y0 == 0.0 && m.y == 0.0 && m.z == 0.0 && m.w == 0.0) {
      return (exp2 == 0) ? vec4(0.0) : qs_mul_f_presplit(QS_LN2, QS_LN2_H, QS_LN2_L, float(exp2));
    }
    vec4 em = qs_exp_scalar(-y0);
    vec4 w = qs_add_f(-1.0, qs_mul(m, em));
    float w0h, w0l, p0, e0;
    split1(w.x, w0h, w0l);
    tp_fast(w.x, w0h, w0l, w.x, w0h, w0l, p0, e0);
    float c3 = w.x * p0 * 0.3333333432674408;
    float t1, t1e, w2_1, w2_2;
    two_sum(-0.5 * e0, -w.x * w.y, t1, t1e);
    two_sum(t1, c3, w2_1, w2_2);
    vec4 corr = qs_add(w, vec4(-0.5 * p0, w2_1, w2_2 + t1e - w.x * w.z - 0.5 * w.y * w.y, 0.0));
    vec4 lnM = qs_add_f(y0, corr);
    return (exp2 == 0) ? lnM : qs_add(lnM, qs_mul_f_presplit(QS_LN2, QS_LN2_H, QS_LN2_L, float(exp2)));
  }

  // Law 73: Fused Single-Renorm 3-Limb Residual qs_atan2 (Knuth two_sum invariant)
  vec4 qs_atan2(vec4 y, vec4 x) {
    if (y.x == 0.0) return (x.x >= 0.0) ? vec4(0.0) : QS_PI;
    if (x.x == 0.0) return (y.x > 0.0) ? QS_PIO2 : -QS_PIO2;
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
    float v0h, v0l, v1h, v1l, q0h, q0l, p0, e0, p1, e1;
    split1(v.x, v0h, v0l);
    split1(v.y, v1h, v1l);
    float q0 = u.x * yn;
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

  // V2 Direct Half-Log Fused Norm-Squared cds_ln (single call site shared by ln, ln_branch, arg, asin, atan, pow, gamma, loggamma, zeta_ac)
  cqs cds_ln(cqs z) {
    float m = max(abs(z.re.x), abs(z.im.x));
    if (m == 0.0) return cqs(vec4(-1.0 / u_zero, 0.0, 0.0, 0.0), vec4(0.0));
    uint expBits = clamp(floatBitsToUint(m) & 0x7F800000u, 0x00800000u, 0x7E800000u);
    int exp2 = int((expBits >> 23u) & 0xFFu) - 127;
    float invScale = uintBitsToFloat(0x7F000000u - expBits);
    vec4 xs = z.re * invScale;
    vec4 ys = z.im * invScale;
    vec4 norm2 = qs_sum_sq(xs, ys);
    vec4 lnNorm = qs_add(qs_ln(norm2) * 0.5, qs_mul_f_presplit(QS_LN2, QS_LN2_H, QS_LN2_L, float(exp2)));
    return cqs(lnNorm, qs_atan2(z.im, z.re));
  }
`;

// Pure-Arithmetic Special-Function Series Helpers (ZERO ln, ZERO exp, ZERO sincos calls -> zero IR explosion)
export const GLSL_CDS_SPECIAL_ARITH = `
  const vec4 QS_HALF_LN2PI_G = vec4(0.9189385175704956, 1.563136243269908e-8, -7.59732863278564e-16, 0.0);
  const vec4 QS_LNPI_G = vec4(1.1447298526763916, 3.3167379188546396e-8, -1.542566595456794e-15, 0.0);
  const float LANCZOS_C[8] = float[8](
    676.5203857421875,
    -1259.13916015625,
    771.3234252929688,
    -176.6150360107422,
    12.507343292236328,
    -0.138571098446846,
    9.984369514859281e-6,
    1.5056327154708997e-7
  );

  // Pure 8-term Lanczos arithmetic sum (zero transcendentals; callers feed result to the single cds_ln site)
  cqs cds_lanczos_sum(cqs z) {
    vec4 im2 = qs_sq(z.im);
    vec4 sumRe = QS_ONE;
    vec4 sumW = vec4(0.0);
    int kLim = 8 + int(u_zero);
    for (int k = 0; k < kLim; k++) {
      vec4 dx = qs_add_f(float(k), z.re);
      vec4 d2 = qs_add(qs_sq(dx), im2);
      vec4 w = qs_mul_f(qs_rcp(d2), LANCZOS_C[k]);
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
    META: 0,                                                       // ivec4: bcLen, evalMode, isDerivative, usesCCoord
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
      cqs acc = z_in;
      cqs zReg = z_in;
      cqs s0 = cqs(vec4(0.0), vec4(0.0));
      cqs s1 = s0; cqs s2 = s0; cqs s3 = s0;
      cqs s4 = s0; cqs s5 = s0; cqs s6 = s0; cqs s7 = s0;
      int sp = 0;
      int hasAcc = 0;
      int isBc = u_bcMeta.y;
      int startStage = (stepInCycle == 0) ? 0 : u_numInnerStages;
      int totalIters = (isBc == 1) ? min(u_bcMeta.x, ${BC_LIMITS.MAX_OPS}) : (u_numInnerStages - startStage + 1);
      int pcLim = totalIters + int(u_zero);

      for (int pc = 0; pc < pcLim; pc++) {
        int callStageOp = 0;
        int callStageCount = 1;
        int callPowInt = 1;
        int postLnMode = 0;
        cqs stageAux = cqs(vec4(0.0), vec4(0.0));
        bool doRcp = false;
        bool doMul = false;
        bool doAdd = false;
        cqs mulLhs = acc;
        cqs addLhs = acc;
        cqs addRhs = acc;

        if (isBc == 0) {
          int s = startStage + pc;
          int idx = clamp(s, 0, 7);
          callStageOp = (s < u_numInnerStages) ? u_innerStageOps[idx] : u_vmOuterOp;
          callStageCount = (s < u_numInnerStages) ? u_innerStageCounts[idx] : 1;
          callPowInt = (s < u_numInnerStages) ? u_innerStagePows[idx] : ((stepInCycle == u_outerChainCount - 1) ? u_outerPowExp : 1);
        } else {
          ivec4 inst = u_bcInstr[pc];
          int op = inst.x;
          int arg = inst.y;

          if (op == ${BC_OP.PUSH_Z} || op == ${BC_OP.PUSH_C} || op == ${BC_OP.PUSH_CONST} || op == ${BC_OP.PUSH_Z_REG} || op == ${BC_OP.DUP}) {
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
            if (op == ${BC_OP.PUSH_Z}) {
              acc = z_in;
            } else if (op == ${BC_OP.PUSH_C}) {
              acc = c_coord;
            } else if (op == ${BC_OP.PUSH_Z_REG}) {
              acc = zReg;
            } else if (op == ${BC_OP.PUSH_CONST}) {
              int ci = clamp(arg, 0, ${BC_LIMITS.MAX_CONSTS - 1});
              acc = cqs(u_bcConstRe[ci], u_bcConstIm[ci]);
            }
            hasAcc = 1;
          } else if (op == ${BC_OP.SWAP}) {
            cqs tmp = acc;
            int topIdx = sp - 1;
            if (topIdx == 0) { acc = s0; s0 = tmp; }
            else if (topIdx == 1) { acc = s1; s1 = tmp; }
            else if (topIdx == 2) { acc = s2; s2 = tmp; }
            else if (topIdx == 3) { acc = s3; s3 = tmp; }
            else if (topIdx == 4) { acc = s4; s4 = tmp; }
            else if (topIdx == 5) { acc = s5; s5 = tmp; }
            else if (topIdx == 6) { acc = s6; s6 = tmp; }
            else { acc = s7; s7 = tmp; }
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
          } else if (op == ${BC_OP.ADD} || op == ${BC_OP.SUB} || op == ${BC_OP.MUL} || op == ${BC_OP.MUL_POW} || op == ${BC_OP.DIV} || op == ${BC_OP.BESSEL_SERIES}) {
            sp--;
            cqs lhs = s0;
            if (sp == 1) lhs = s1;
            else if (sp == 2) lhs = s2;
            else if (sp == 3) lhs = s3;
            else if (sp == 4) lhs = s4;
            else if (sp == 5) lhs = s5;
            else if (sp == 6) lhs = s6;
            else if (sp == 7) lhs = s7;
            if (op == ${BC_OP.ADD}) {
              doAdd = true; addLhs = lhs; addRhs = acc;
            } else if (op == ${BC_OP.SUB}) {
              doAdd = true; addLhs = lhs; addRhs = cds_neg(acc);
            } else if (op == ${BC_OP.MUL} || op == ${BC_OP.MUL_POW}) {
              if (op == ${BC_OP.MUL_POW} && lhs.re.x < -1e30 && lhs.im.x == 0.0) {
                if (acc.re.x > 0.0) acc = cqs(vec4(-100.0, 0.0, 0.0, 0.0), vec4(0.0));
                else if (acc.re.x == 0.0 && acc.im.x == 0.0) acc = cqs(vec4(0.0), vec4(0.0));
                else acc = cqs(vec4(100.0, 0.0, 0.0, 0.0), vec4(0.0));
              } else {
                doMul = true; mulLhs = lhs;
              }
            } else if (op == ${BC_OP.DIV}) {
              doRcp = true; doMul = true; mulLhs = lhs;
            } else {
              stageAux = acc;
              acc = lhs;
              callStageOp = 19;
            }
          } else if (op == ${BC_OP.NEG}) {
            acc = cds_neg(acc);
          } else if (op == ${BC_OP.SQ}) {
            doMul = true; mulLhs = acc;
          } else if (op == ${BC_OP.RCP}) {
            doRcp = true;
          } else if (op == ${BC_OP.POW_INT}) {
            callPowInt = arg;
          } else if (op == ${BC_OP.SIN}) {
            callStageOp = 1;
          } else if (op == ${BC_OP.COS}) {
            callStageOp = 2;
          } else if (op == ${BC_OP.TAN}) {
            callStageOp = 3;
          } else if (op == ${BC_OP.SEC}) {
            callStageOp = 4;
          } else if (op == ${BC_OP.SINH}) {
            callStageOp = 5;
          } else if (op == ${BC_OP.COSH}) {
            callStageOp = 6;
          } else if (op == ${BC_OP.TANH}) {
            callStageOp = 7;
          } else if (op == ${BC_OP.EXP}) {
            callStageOp = 8;
          } else if (op == ${BC_OP.LN}) {
            callStageOp = 9;
          } else if (op == ${BC_OP.LN_BRANCH}) {
            callStageOp = 9;
            postLnMode = 1;
          } else if (op == ${BC_OP.ARG}) {
            callStageOp = 9;
            postLnMode = 2;
          } else if (op == ${BC_OP.ASIN}) {
            callStageOp = 10;
          } else if (op == ${BC_OP.ATAN}) {
            callStageOp = 11;
          } else if (op == ${BC_OP.SQRT}) {
            callStageOp = 12;
          } else if (op == ${BC_OP.CONJ}) {
            callStageOp = 13;
          } else if (op == ${BC_OP.ZETA}) {
            callStageOp = 14;
          } else if (op == ${BC_OP.ZETA_AC}) {
            callStageOp = 15;
          } else if (op == ${BC_OP.GAMMA}) {
            callStageOp = 16;
          } else if (op == ${BC_OP.LOGGAMMA}) {
            callStageOp = 17;
          } else if (op == ${BC_OP.ABS}) {
            acc = cqs(qs_hypot(acc.re, acc.im), vec4(0.0));
          } else if (op == ${BC_OP.RE}) {
            acc = cqs(acc.re, vec4(0.0));
          } else if (op == ${BC_OP.IM}) {
            acc = cqs(acc.im, vec4(0.0));
          } else if (op == ${BC_OP.POLYNOMIAL} || op == ${BC_OP.TAYLOR}) {
            int hOrd = clamp(int(u_hornerMeta.z), 0, ${BC_LIMITS.MAX_TAYLOR_ORDER});
            cqs dz = acc;
            if (u_hornerMeta.w > 0.5) {
              dz = cds_add(acc, cds_neg(cqs(u_hornerCenterRe, u_hornerCenterIm)));
            }
            cqs hAcc = cqs(u_hornerCoeffRe[hOrd], u_hornerCoeffIm[hOrd]);
            int kStart = hOrd - 1 + int(u_zero);
            for (int k = kStart; k >= 0; k--) {
              hAcc = cds_add(cds_mul(hAcc, dz), cqs(u_hornerCoeffRe[k], u_hornerCoeffIm[k]));
            }
            if (u_hornerMeta.y > 0.5) {
              hAcc = cds_mask_radius(hAcc, acc, u_hornerCenterRe.x, u_hornerCenterIm.x, u_hornerMeta.x);
            }
            acc = hAcc;
          }
        }

        if (callStageOp > 0) {
          acc = cds_stage_chain_vm(callStageOp, acc, stageAux, callStageCount);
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
        if (callPowInt != 1) {
          acc = cds_pow_int_pos(acc, abs(callPowInt));
          if (callPowInt < 0) doRcp = true;
        }
        if (doRcp) acc = cds_rcp(acc);
        if (doMul) acc = cds_mul(mulLhs, acc);
        if (doAdd) acc = cds_add(addLhs, addRhs);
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
      if (opId == 19 && z.re.x == 0.0 && z.im.x == 0.0) return cqs(QS_ONE, vec4(0.0));

      const vec4 QS_INV12 = vec4(0.0833333358168602, -2.4835268656582607e-9, 8.270454847999707e-17, 2.75681828e-24);
      const vec4 QS_INV360 = vec4(0.0027777778450399637, -6.726218534625204e-11, -1.07855606e-18, 0.0);
      cqs r0 = cqs(vec4(0.0), vec4(0.0));
      cqs r1 = r0; cqs r2 = r0; cqs r3 = r0; cqs r4 = r0; cqs r5 = r0;
      cqs neg_s = r0;
      bool reflect = false;
      int bK = 1;
      int bSub = 0;
      int spLim = 1 + int(u_zero);

      if (opId == 10 || opId == 11) {
        spLim = 5 + int(u_zero);
      } else if (opId == 14 || opId == 15) {
        reflect = (opId == 15) && (z.re.x < 0.45);
        spLim = (reflect ? 36 : 19) + int(u_zero);
      } else if (opId == 16 || opId == 17) {
        reflect = (z.re.x < 0.5);
        spLim = (reflect ? 12 : 8) + int(u_zero);
      } else if (opId == 19) {
        spLim = 145 + int(u_zero);
      }

      for (int sp = 0; sp < spLim; sp++) {
        int doTrig = 0;
        bool doLn = false;
        bool doSqrt = false;
        bool doRcp = false;
        bool doMul = false;
        bool doAdd = false;
        cqs tArg = z;
        cqs lArg = z;
        cqs sqArg = z;
        cqs rcpArg = z;
        cqs mA = z; cqs mB = z;
        cqs aA = z; cqs aB = z;

        if (opId <= 8) {
          doTrig = opId;
        } else if (opId == 9) {
          doLn = true;
        } else if (opId == 12) {
          doSqrt = true;
        } else if (opId == 10) {
          if (sp == 0) { doMul = true; mA = z; mB = z; }
          else if (sp == 1) { doAdd = true; aA = cqs(QS_ONE, vec4(0.0)); aB = cds_neg(r0); }
          else if (sp == 2) { doSqrt = true; sqArg = r0; }
          else if (sp == 3) { doAdd = true; aA = r0; aB = cqs(-z.im, z.re); }
          else { doLn = true; lArg = r0; }
        } else if (opId == 11) {
          if (sp == 0) { doAdd = true; aA = cqs(QS_ONE, vec4(0.0)); aB = cqs(-z.im, z.re); }
          else if (sp == 1) { doAdd = true; aA = cqs(QS_ONE, vec4(0.0)); aB = cqs(z.im, -z.re); }
          else if (sp == 2) { doRcp = true; rcpArg = r1; }
          else if (sp == 3) { doMul = true; mA = r0; mB = r1; }
          else { doLn = true; lArg = r0; }
        } else if (opId == 14 || opId == 15) {
          if (sp == 0) {
            doAdd = true; aA = cqs(QS_ONE, vec4(0.0)); aB = cds_neg(z);
          } else if (sp == 1) {
            doMul = true; mA = neg_s; mB = cqs(QS_LN2, vec4(0.0));
          } else if (sp == 2) {
            doTrig = 8; tArg = r4;
            doMul = true; mA = neg_s; mB = cqs(QS_LN3, vec4(0.0));
          } else if (sp == 3) {
            doTrig = 8; tArg = r4;
            doMul = true; mA = r0; mB = cqs(vec4((opId == 14) ? 1.0 : BORWEIN_W[1], 0.0, 0.0, 0.0), vec4(0.0));
          } else if (sp == 4) {
            doAdd = true; aA = r3; aB = r4;
            doMul = true; mA = r2; mB = cqs(vec4((opId == 14) ? 1.0 : BORWEIN_W[2], 0.0, 0.0, 0.0), vec4(0.0));
          } else if (sp == 5) {
            doAdd = true; aA = r3; aB = r4;
            doMul = true; mA = r0; mB = r0;
          } else if (sp == 6) {
            doMul = true; mA = r5; mB = cqs(vec4((opId == 14) ? 1.0 : BORWEIN_W[3], 0.0, 0.0, 0.0), vec4(0.0));
          } else if (sp == 7) {
            doAdd = true; aA = r3; aB = r4;
            doMul = true; mA = neg_s; mB = cqs(QS_LN5, vec4(0.0));
          } else if (sp == 8) {
            doTrig = 8; tArg = r4;
            doMul = true; mA = r0; mB = r2;
          } else if (sp == 9) {
            doMul = true; mA = r4; mB = cqs(vec4((opId == 14) ? 1.0 : BORWEIN_W[4], 0.0, 0.0, 0.0), vec4(0.0));
          } else if (sp == 10) {
            doAdd = true; aA = r3; aB = r4;
            doMul = true; mA = r2; mB = cqs(vec4((opId == 14) ? 1.0 : BORWEIN_W[5], 0.0, 0.0, 0.0), vec4(0.0));
          } else if (sp == 11) {
            doAdd = true; aA = r3; aB = r4;
            doMul = true; mA = neg_s; mB = cqs(QS_LN7, vec4(0.0));
          } else if (sp == 12) {
            doTrig = 8; tArg = r4;
            doMul = true; mA = r0; mB = r5;
          } else if (sp == 13) {
            doMul = true; mA = r4; mB = cqs(vec4((opId == 14) ? 1.0 : BORWEIN_W[6], 0.0, 0.0, 0.0), vec4(0.0));
          } else if (sp == 14) {
            doAdd = true; aA = r3; aB = r4;
            if (opId == 14) { doRcp = true; rcpArg = cds_neg(r1); }
          } else if (sp == 15) {
            if (opId == 14) {
              doAdd = true; aA = r3; aB = r5;
              doMul = true; mA = cds_scale(r5, 8.0); mB = r2;
            } else {
              doAdd = true; aA = r3; aB = cds_scale(r5, BORWEIN_W[7]);
            }
          } else if (sp == 16) {
            if (opId == 14) { doAdd = true; aA = r3; aB = r2; }
            else { doAdd = true; aA = cqs(QS_ONE, vec4(0.0)); aB = cds_scale(r0, -2.0); }
          } else if (sp == 17) {
            if (opId == 14) { doAdd = true; aA = r3; aB = cds_scale(r5, -0.5); }
            else { doRcp = true; rcpArg = r4; }
          } else if (sp == 18) {
            doMul = true; mA = r3; mB = r4;
          } else if (sp == 19) {
            doAdd = true; aA = r1; aB = cqs(vec4(4.0, 0.0, 0.0, 0.0), vec4(0.0));
          } else if (sp == 20) {
            doLn = true; lArg = r2;
            doRcp = true; rcpArg = r2;
            doAdd = true; aA = r2; aB = cqs(vec4(-0.5, 0.0, 0.0, 0.0), vec4(0.0));
          } else if (sp == 21) {
            doMul = true; mA = r5; mB = r3;
          } else if (sp == 22) {
            doAdd = true; aA = r3; aB = cds_neg(r2);
            doMul = true; mA = r4; mB = r4;
          } else if (sp == 23) {
            doMul = true; mA = r5; mB = cqs(-QS_INV360, vec4(0.0));
            doAdd = true; aA = r3; aB = cqs(QS_HALF_LN2PI_G, vec4(0.0));
          } else if (sp == 24) {
            doAdd = true; aA = r5; aB = cqs(QS_INV12, vec4(0.0));
          } else if (sp == 25) {
            doMul = true; mA = r4; mB = r5;
          } else if (sp == 26) {
            doAdd = true; aA = r3; aB = r5;
            doMul = true; mA = cds_neg(r1); mB = cqs(QS_LN2PI, vec4(0.0));
          } else if (sp == 27) {
            doAdd = true; aA = r4; aB = cqs(QS_LN2, vec4(0.0));
          } else if (sp == 28) {
            doAdd = true; aA = r3; aB = r4;
            doMul = true; mA = r1; mB = r1;
          } else if (sp == 29) {
            doTrig = 8; tArg = r3;
            doMul = true; mA = r1; mB = cqs(vec4(3.0, 0.0, 0.0, 0.0), vec4(0.0));
            doAdd = true; aA = r4; aB = cqs(QS_ONE, vec4(0.0));
          } else if (sp == 30) {
            doTrig = 18; tArg = cds_scale(z, 0.5);
            doAdd = true; aA = r4; aB = r5;
          } else if (sp == 31) {
            doMul = true; mA = r4; mB = r4;
          } else if (sp == 32) {
            doAdd = true; aA = r4; aB = cqs(vec4(-1.0, 0.0, 0.0, 0.0), vec4(0.0));
            doMul = true; mA = r2; mB = r0;
          } else if (sp == 33) {
            doRcp = true; rcpArg = r4;
          } else if (sp == 34) {
            doMul = true; mA = r3; mB = r4;
          } else {
            doMul = true; mA = r3; mB = r0;
          }
        } else if (opId == 16 || opId == 17) {
          if (sp == 0) {
            if (reflect) { doAdd = true; aA = cqs(QS_ONE, vec4(0.0)); aB = cds_neg(z); }
          } else if (sp == 1) {
            doAdd = true; aA = r0; aB = cqs(vec4(6.5, 0.0, 0.0, 0.0), vec4(0.0));
          } else if (sp == 2) {
            doLn = true; lArg = r4;
            doAdd = true; aA = r0; aB = cqs(vec4(-0.5, 0.0, 0.0, 0.0), vec4(0.0));
          } else if (sp == 3) {
            doMul = true; mA = r2; mB = r1;
            doLn = true; lArg = cds_lanczos_sum(r0);
          } else if (sp == 4) {
            doAdd = true; aA = r1; aB = cqs(QS_HALF_LN2PI_G, vec4(0.0));
          } else if (sp == 5) {
            doAdd = true; aA = r1; aB = cds_neg(r4);
          } else if (sp == 6) {
            doAdd = true; aA = r1; aB = r2;
          } else if (sp == 7) {
            if (opId == 16) { doTrig = 8; tArg = r2; }
            else { doTrig = 18; tArg = z; }
          } else if (sp == 8) {
            if (opId == 16) { doTrig = 18; tArg = z; }
            else { doLn = true; lArg = r3; }
          } else if (sp == 9) {
            if (opId == 16) { doMul = true; mA = r1; mB = r3; }
            else { doAdd = true; aA = r1; aB = r2; }
          } else if (sp == 10) {
            if (opId == 16) { doRcp = true; rcpArg = r1; }
            else { doAdd = true; aA = cqs(QS_LNPI_G, vec4(0.0)); aB = cds_neg(r1); }
          } else {
            doMul = true; mA = cqs(QS_PI, vec4(0.0)); mB = r1;
          }
        } else if (opId == 19) {
          if (sp == 0) {
            doMul = true; mA = z; mB = z;
          } else if (bSub == 0) {
            doMul = true; mA = r0; mB = r1;
            doAdd = true; aA = aux; aB = cqs(vec4(float(bK), 0.0, 0.0, 0.0), vec4(0.0));
          } else if (bSub == 1) {
            doMul = true; mA = r3; mB = cqs(vec4(float(bK), 0.0, 0.0, 0.0), vec4(0.0));
          } else if (bSub == 2) {
            doRcp = true; rcpArg = r3;
          } else if (bSub == 3) {
            doMul = true; mA = r1; mB = r3;
          } else {
            doAdd = true; aA = r2; aB = r1;
          }
        }

        cqs tRes = r0;
        if (doTrig > 0) tRes = cds_trig_hyp_vm(doTrig, tArg);
        cqs lRes = r0;
        if (doLn) lRes = cds_ln(lArg);
        cqs sqRes = r0;
        if (doSqrt) sqRes = cds_sqrt(sqArg);
        cqs rcpRes = r0;
        if (doRcp) rcpRes = cds_rcp(rcpArg);
        cqs mRes = r0;
        if (doMul) mRes = cds_mul(mA, mB);
        cqs aRes = r0;
        if (doAdd) aRes = cds_add(aA, aB);

        if (opId <= 8) return tRes;
        if (opId == 9) return lRes;
        if (opId == 12) return sqRes;
        if (opId == 10) {
          if (sp == 0) r0 = mRes;
          else if (sp == 1) r0 = aRes;
          else if (sp == 2) r0 = sqRes;
          else if (sp == 3) r0 = aRes;
          else return cqs(lRes.im, -lRes.re);
        } else if (opId == 11) {
          if (sp == 0) r0 = aRes;
          else if (sp == 1) r1 = aRes;
          else if (sp == 2) r1 = rcpRes;
          else if (sp == 3) r0 = mRes;
          else return cqs(lRes.im * 0.5, -lRes.re * 0.5);
        } else if (opId == 14 || opId == 15) {
          if (sp == 0) {
            r1 = aRes;
            if (opId == 14) r3 = cqs(QS_ONE, vec4(0.0));
            else r3 = cqs(vec4(BORWEIN_W[0], 0.0, 0.0, 0.0), vec4(0.0));
            if (reflect) neg_s = cds_neg(r1);
            else neg_s = cds_neg(z);
          } else if (sp == 1) { r4 = mRes; }
          else if (sp == 2) { r0 = tRes; r4 = mRes; }
          else if (sp == 3) { r2 = tRes; r4 = mRes; }
          else if (sp == 4) { r3 = aRes; r4 = mRes; }
          else if (sp == 5) { r3 = aRes; r5 = mRes; }
          else if (sp == 6) { r4 = mRes; }
          else if (sp == 7) { r3 = aRes; r4 = mRes; }
          else if (sp == 8) { r4 = tRes; r2 = mRes; }
          else if (sp == 9) { r4 = mRes; }
          else if (sp == 10) { r3 = aRes; r4 = mRes; }
          else if (sp == 11) { r3 = aRes; r4 = mRes; }
          else if (sp == 12) { r4 = tRes; r5 = mRes; }
          else if (sp == 13) { r4 = mRes; }
          else if (sp == 14) { r3 = aRes; if (opId == 14) r2 = rcpRes; }
          else if (sp == 15) { r3 = aRes; if (opId == 14) r2 = mRes; }
          else if (sp == 16) { if (opId == 14) r3 = aRes; else r4 = aRes; }
          else if (sp == 17) { if (opId == 14) return aRes; else r4 = rcpRes; }
          else if (sp == 18) { r0 = mRes; if (!reflect) return r0; }
          else if (sp == 19) { r2 = aRes; }
          else if (sp == 20) { r3 = lRes; r4 = rcpRes; r5 = aRes; }
          else if (sp == 21) { r3 = mRes; }
          else if (sp == 22) { r3 = aRes; r5 = mRes; }
          else if (sp == 23) { r5 = mRes; r3 = aRes; }
          else if (sp == 24) { r5 = aRes; }
          else if (sp == 25) { r5 = mRes; }
          else if (sp == 26) { r3 = aRes; r4 = mRes; }
          else if (sp == 27) { r4 = aRes; }
          else if (sp == 28) { r3 = aRes; r4 = mRes; }
          else if (sp == 29) { r3 = tRes; r5 = mRes; r4 = aRes; }
          else if (sp == 30) { r2 = tRes; r4 = aRes; }
          else if (sp == 31) { r4 = mRes; }
          else if (sp == 32) { r4 = aRes; r0 = mRes; }
          else if (sp == 33) { r4 = rcpRes; }
          else if (sp == 34) { r3 = mRes; }
          else { return mRes; }
        } else if (opId == 16 || opId == 17) {
          if (sp == 0) { if (reflect) r0 = aRes; else r0 = z; }
          else if (sp == 1) { r4 = aRes; }
          else if (sp == 2) { r1 = lRes; r2 = aRes; }
          else if (sp == 3) { r1 = mRes; r2 = lRes; }
          else if (sp == 4) { r1 = aRes; }
          else if (sp == 5) { r1 = aRes; }
          else if (sp == 6) { r2 = aRes; if (opId == 17 && !reflect) return r2; }
          else if (sp == 7) { r3 = tRes; if (opId == 16 && !reflect) return r3; }
          else if (sp == 8) { if (opId == 16) r1 = tRes; else r1 = lRes; }
          else if (sp == 9) { if (opId == 16) r1 = mRes; else r1 = aRes; }
          else if (sp == 10) { if (opId == 16) r1 = rcpRes; else return aRes; }
          else { return mRes; }
        } else if (opId == 19) {
          if (sp == 0) {
            r0 = cds_scale(cds_neg(mRes), 0.25);
            r1 = cqs(QS_ONE, vec4(0.0));
            r2 = r1;
            bK = 1;
            bSub = 0;
          } else if (bSub == 0) {
            r1 = mRes; r3 = aRes; bSub = 1;
          } else if (bSub == 1) {
            r3 = mRes; bSub = 2;
          } else if (bSub == 2) {
            r3 = rcpRes; bSub = 3;
          } else if (bSub == 3) {
            r1 = mRes; bSub = 4;
          } else {
            r2 = aRes;
            float tm = max(abs(r1.re.x), abs(r1.im.x));
            float sm = max(1.0, max(abs(r2.re.x), abs(r2.im.x)));
            if (tm <= 1e-29 * sm || bK >= 28) return r2;
            bK++;
            bSub = 0;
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
        if (i > 0 && cds_invalid(wn)) break;
        if (wn.re == w.re && wn.im == w.im) {
          w = wn;
          break;
        }
        w = wn;
      }
      return w;
    }
    ${buildBytecodeVmGLSL()}`;

    const baseBody = `return eval_bytecode_vm(z, c_coord, stepInCycle);`;

    const evalBody = `const float h = 0.0000152587890625;
      const float inv2h = 32768.0;
      cqs wp = cqs(vec4(0.0), vec4(0.0));
      int dLim = 1 + u_bcMeta.z + int(u_zero);
      for (int d = 0; d < dLim; d++) {
        cqs zArg = z;
        if (u_bcMeta.z == 1) {
          float dh = (d == 0) ? h : -h;
          zArg = cds_add_f(z, dh);
        }
        cqs val = eval_base(zArg, c_coord, stepInCycle);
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

    uniform sampler2D u_prevRe;
    uniform sampler2D u_prevIm;
    uniform vec2 u_resolution;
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
    uniform int u_vmOuterOp;
    uniform int u_numInnerStages;
    uniform int u_innerStageOps[8];
    uniform int u_innerStageCounts[8];
    uniform int u_innerStagePows[8];
    uniform int u_useChainSeed;
    uniform vec4 u_chainSeedReQS;
    uniform vec4 u_chainSeedImQS;
    uniform float u_branchCutAngle;

    ${GLSL_CDS_CORE}
    ${GLSL_QS_SINCOS}
    ${GLSL_CDS_TRIG_EXP}
    ${GLSL_CDS_LN_POW}
    ${GLSL_CDS_SPECIAL_ARITH}
    ${vmDispatcherGLSL}

    cqs eval_base(cqs z, cqs c_coord, int stepInCycle) {
      ${baseBody}
    }

    cqs eval_full(cqs z, cqs c_coord, int stepInCycle) {
      ${evalBody}
    }

    void main() {
      cqs w;
      cqs c_coord = cqs(vec4(0.0), vec4(0.0));
      if (u_passIndex > 0) {
        ivec2 px = ivec2(gl_FragCoord.xy);
        w = cqs(texelFetch(u_prevRe, px, 0), texelFetch(u_prevIm, px, 0));
        // Law 60: Unified Cross-Pass Settled Sentinel (1e30 in limb 3, ignored by FS_DISPLAY's 2-limb domain_metrics).
        // Checked BEFORE any coordinate math so settled pixels exit in 1 texture fetch.
        if (w.re.w == 1e30) {
          outRe = w.re;
          outIm = w.im;
          return;
        }
        if (u_bcMeta.w == 1) {
          vec2 uv = (gl_FragCoord.xy - 0.5 * u_resolution) / min(u_resolution.x, u_resolution.y);
          vec3 scH, scL;
          split3(u_scaleQS.xyz, scH, scL);
          vec4 dx = qs_mul_f_presplit(u_scaleQS, scH, scL, uv.x * 2.0);
          vec4 dy = qs_mul_f_presplit(u_scaleQS, scH, scL, uv.y * 2.0);
          c_coord = cqs(qs_add(u_centerReQS, dx), qs_add(u_centerImQS, dy));
        }
      } else {
        vec2 uv = (gl_FragCoord.xy - 0.5 * u_resolution) / min(u_resolution.x, u_resolution.y);
        vec3 scH, scL;
        split3(u_scaleQS.xyz, scH, scL);
        vec4 dx = qs_mul_f_presplit(u_scaleQS, scH, scL, uv.x * 2.0);
        vec4 dy = qs_mul_f_presplit(u_scaleQS, scH, scL, uv.y * 2.0);
        c_coord = cqs(qs_add(u_centerReQS, dx), qs_add(u_centerImQS, dy));
        if (u_useChainSeed == 1) {
          w = cqs(u_chainSeedReQS, u_chainSeedImQS);
        } else if (u_recurrenceMode == 3) {
          w = cqs(QS_PIO2, vec4(0.0));
        } else {
          w = c_coord;
        }
      }

      float prevDiff2 = 1.0;
      cqs prevW = cqs(vec4(1e38), vec4(1e38));
      for (int i = 0; i < u_batchSteps; i++) {
        if (cds_invalid(w)) break;
        int globalStep = u_completedSteps + i;
        int stepInCycle = (u_outerChainCount > 1) ? (globalStep % u_outerChainCount) : 0;
        float mag2 = w.re.x * w.re.x + w.im.x * w.im.x;
        if (u_recurrenceMode == 0 && stepInCycle == 0 && (u_passIndex > 0 || i > 0) && mag2 > 1e16) {
          w.re.w = 1e30;
          break;
        }
        cqs wNext = eval_full(w, c_coord, stepInCycle);
        if (u_recurrenceMode == 0 && (i > 0 || u_passIndex > 0) && cds_invalid(wNext)) {
          w.re.w = 1e30;
          break;
        }

        if (u_recurrenceMode == 1 || u_recurrenceMode == 3) {
          // Smooth Escape-Time Iteration Potential:
          // Pure iteration-potential coloring (zero final-value escAngle radial slices, zero modulus sawtooth jumps)
          float mag2Next = wNext.re.x * wNext.re.x + wNext.im.x * wNext.im.x;
          if (cds_invalid(wNext) || mag2Next > 65536.0) {
            float stepNum = float(globalStep + 1);
            float safeMag2 = cds_invalid(wNext) ? max(mag2 * mag2, 65536.001) : max(mag2Next, 65536.001);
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
            if (wNext.re.xyz == w.re.xyz && wNext.im.xyz == w.im.xyz && abs(wNext.re.w - w.re.w) <= abs(w.re.w) * 2e-7 && abs(wNext.im.w - w.im.w) <= abs(w.im.w) * 2e-7) {
              w = wNext;
              w.re.w = 1e30;
              break;
            }
            if (wNext.re.xyz == prevW.re.xyz && wNext.im.xyz == prevW.im.xyz && abs(wNext.re.w - prevW.re.w) <= abs(prevW.re.w) * 2e-7 && abs(wNext.im.w - prevW.im.w) <= abs(prevW.im.w) * 2e-7) {
              int remAfter = u_totalSteps - 1 - globalStep;
              if ((remAfter & 1) == 0) w = wNext;
              w.re.w = 1e30;
              break;
            }
            prevW = w;
          } else {
            prevW = cqs(vec4(1e38), vec4(1e38));
          }
          w = wNext;
        }
      }

      // On the final pass of an escape/attractor recurrence, map non-escaped interior orbits to pure zero (dark basin, zero final-value bleed)
      if (u_recurrenceMode > 0 && w.re.w != 1e30 && (u_completedSteps + u_batchSteps >= u_totalSteps)) {
        w = cqs(vec4(0.0, 0.0, 0.0, 1e30), vec4(0.0));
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

// Law 55, Law 56, Law 70 & Law 77: Single Unified Domain Coloring Display Shader with Cauchy-Riemann Differential SSAA
export const FS_DISPLAY = `#version 300 es
  precision highp float;
  precision highp int;
  out vec4 fragColor;

  uniform sampler2D u_stateReTex;
  uniform sampler2D u_stateImTex;
  uniform sampler2D u_paletteLUT;
  uniform vec2 u_resolution;
  uniform vec2 u_fboResolution;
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
    float rw3 = (w.re.w == 1e30) ? 0.0 : w.re.w;
    return cqs(vec4(w.re.xyz, rw3), w.im);
  }

  // Law 54 & Law 55: 96-Bit 4-Limb Exponent-Scaled Display Metrics with Sub-Ring Exact Distance
  void domain_metrics(cqs wRaw, out float normPhase, out float fracMag, out float log2Mag, out float magApprox, out float distToRing, out float distToRay) {
    if (u_recurrenceMode > 0 && wRaw.re.w != 1e30) {
      if (u_recurrenceMode == 2 && (wRaw.re.x != 0.0 || wRaw.im.x != 0.0)) {
        float phase = atan(wRaw.im.x, wRaw.re.x);
        normPhase = fract((phase + PI) / TAU);
        fracMag = 0.5;
        log2Mag = 2.5;
        magApprox = 5.6568542;
        distToRing = 0.5;
        distToRay = 0.5;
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

    if (u_showModulus == 1) {
      float nyquistFade = 1.0 - smoothstep(0.20, 0.48, fwMod);
      float ringLine = 1.0 - (1.0 - smoothstep(0.0, 1.35, distToRing / max(fwMod, 1e-30))) * nyquistFade;

      float octaveSaw = fracMag - 0.5;
      float harmonicWave = sin(TAU * fracMag);
      float bandShade = 1.0 + 0.17 * octaveSaw * (0.45 + 0.55 * nyquistFade) - 0.095 * harmonicWave * (0.38 + 0.62 * nyquistFade);
      col *= mix(1.0, 0.62, 1.0 - ringLine) * bandShade;
    }

    if (u_showPhase == 1) {
      float nyquistFadeP = 1.0 - smoothstep(0.20, 0.48, fwPhase);
      float rayLine = 1.0 - (1.0 - smoothstep(0.0, 1.35, distToRay / max(fwPhase, 1e-30))) * nyquistFadeP;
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

  // Law 77: Cauchy-Riemann Complex Logarithm Differential SSAA Tap Evaluator
  // Evaluates secondary SSAA taps from the 96-bit primary anchor (w00) + complex log differential
  // ln(w_tap) = ln(w00) + ln(1 + dw / w00), eliminating 3 to 4 redundant 96-bit qs_atan2 + qs_ln calls per pixel.
  vec3 shade_domain_tap_cr(
    cqs wTapRaw,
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
    cqs wTap = sanitize_settled(wTapRaw);
    vec4 dReQS = qs_sub(wTap.re * invScale0, w00s.re * invScale0);
    vec4 dImQS = qs_sub(wTap.im * invScale0, w00s.im * invScale0);
    float du = dReQS.x + dReQS.y;
    float dv = dImQS.x + dImQS.y;
    float a = (du * u0 + dv * v0) * invNorm0;
    float b = (dv * u0 - du * v0) * invNorm0;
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
    ivec2 cpx = clamp(px, ivec2(0), ivec2(u_fboResolution) - ivec2(1));
    return cqs(texelFetch(u_stateReTex, cpx, 0), texelFetch(u_stateImTex, cpx, 0));
  }

  // Law 70 & Law 77: Sub-Pixel Jacobian Ring Sharpness & Cauchy-Riemann Differential SSAA
  vec3 shade_domain_ssaa(vec2 fragxy) {
    vec2 ratio = u_fboResolution / u_resolution;
    bool isExtremeSsaa = (u_ssaa > 2.1 && ratio.x > 2.1);
    vec2 fboCoord = isExtremeSsaa ? (fragxy * ratio) : (fragxy * ratio - vec2(0.5));
    ivec2 p00 = ivec2(floor(fboCoord));
    vec2 f = isExtremeSsaa ? vec2(0.5) : fract(fboCoord);

    cqs w00 = fetch_state_clamped(p00);
    cqs w10 = fetch_state_clamped(p00 + ivec2(1, 0));
    cqs w01 = fetch_state_clamped(p00 + ivec2(0, 1));

    bool inv00 = cds_invalid(w00);
    bool inv10 = cds_invalid(w10);
    bool inv01 = cds_invalid(w01);

    cqs w00s = sanitize_settled(w00);
    cqs w10s = w00s;
    if (!inv10) w10s = sanitize_settled(w10);
    cqs w01s = w00s;
    if (!inv01) w01s = sanitize_settled(w01);

    float m0 = max(abs(w00s.re.x), abs(w00s.im.x));
    float invScale0 = (m0 > 0.0)
      ? uintBitsToFloat(0x7F000000u - clamp(floatBitsToUint(m0) & 0x7F800000u, 0x00800000u, 0x7E800000u))
      : 1.0;

    vec4 dwReX = qs_sub(w10s.re * invScale0, w00s.re * invScale0);
    vec4 dwImX = qs_sub(w10s.im * invScale0, w00s.im * invScale0);
    vec4 dwReY = qs_sub(w01s.re * invScale0, w00s.re * invScale0);
    vec4 dwImY = qs_sub(w01s.im * invScale0, w00s.im * invScale0);
    float dWx = length(vec2(dwReX.x + dwReX.y, dwImX.x + dwImX.y));
    float dWy = length(vec2(dwReY.x + dwReY.y, dwImY.x + dwImY.y));
    float u0 = (w00s.re.x + w00s.re.y) * invScale0;
    float v0 = (w00s.im.x + w00s.im.y) * invScale0;
    float norm0 = max(1e-30, u0 * u0 + v0 * v0);
    float wMag = sqrt(norm0);
    float dLnW = max(1e-30, length(vec2(dWx, dWy)) / wMag);

    float ssaaScale = max(1.0, ratio.x * 0.85);
    float fwMod = clamp(dLnW * 1.4426950408889634 * ssaaScale, 1e-30, 1.0);
    float fwPhase = clamp(dLnW * (12.0 / TAU) * ssaaScale, 1e-30, 1.0);

    if (inv00) {
      return vec3(0.95, 0.94, 0.91);
    }

    float normPhase0, fracMag0, log2Mag0, magApprox0, distToRing0, distToRay0;
    domain_metrics(w00, normPhase0, fracMag0, log2Mag0, magApprox0, distToRing0, distToRay0);
    vec3 c00 = shade_from_metrics(normPhase0, fracMag0, log2Mag0, magApprox0, distToRing0, distToRay0, fwMod, fwPhase);

    if (u_ssaa <= 1.05 || ratio.x <= 1.05) {
      return c00;
    }
    if (!inv10 && !inv01 && dLnW < 0.006 && distToRing0 > 2.2 * fwMod && (u_showPhase == 0 || distToRay0 > 2.2 * fwPhase)) {
      return c00;
    }

    bool useCrTap = (u_recurrenceMode == 0 && dLnW < 0.18 && m0 > 0.0 && log2Mag0 > -120.0);
    float invNorm0 = 1.0 / norm0;
    vec3 c10 = useCrTap
      ? shade_domain_tap_cr(w10, w00s, invScale0, u0, v0, invNorm0, normPhase0, fracMag0, log2Mag0, fwMod, fwPhase)
      : shade_domain_point(w10, fwMod, fwPhase);
    vec3 c01 = useCrTap
      ? shade_domain_tap_cr(w01, w00s, invScale0, u0, v0, invNorm0, normPhase0, fracMag0, log2Mag0, fwMod, fwPhase)
      : shade_domain_point(w01, fwMod, fwPhase);

    if (!isExtremeSsaa) {
      cqs w11 = fetch_state_clamped(p00 + ivec2(1, 1));
      vec3 c11 = useCrTap
        ? shade_domain_tap_cr(w11, w00s, invScale0, u0, v0, invNorm0, normPhase0, fracMag0, log2Mag0, fwMod, fwPhase)
        : shade_domain_point(w11, fwMod, fwPhase);
      vec3 b00 = c00 * c00, b10 = c10 * c10, b01 = c01 * c01, b11 = c11 * c11;
      vec3 quadSq = mix(mix(b00, b10, f.x), mix(b01, b11, f.x), f.y);
      return sqrt(max(vec3(0.0), quadSq));
    }

    // 3x Extreme SSAA: Phase-locked symmetric 5-tap cross tent filter centered on p00
    cqs wm10 = fetch_state_clamped(p00 + ivec2(-1, 0));
    cqs w0m1 = fetch_state_clamped(p00 + ivec2(0, -1));
    vec3 cm10 = useCrTap
      ? shade_domain_tap_cr(wm10, w00s, invScale0, u0, v0, invNorm0, normPhase0, fracMag0, log2Mag0, fwMod, fwPhase)
      : shade_domain_point(wm10, fwMod, fwPhase);
    vec3 c0m1 = useCrTap
      ? shade_domain_tap_cr(w0m1, w00s, invScale0, u0, v0, invNorm0, normPhase0, fracMag0, log2Mag0, fwMod, fwPhase)
      : shade_domain_point(w0m1, fwMod, fwPhase);
    vec3 crossSq = (c00 * c00) * 0.40 + (c10 * c10 + cm10 * cm10 + c01 * c01 + c0m1 * c0m1) * 0.15;
    return sqrt(max(vec3(0.0), crossSq));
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
export const FN_MAP = {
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
};

export function preprocessNotation(raw) {
    const s = String(raw ?? '').trim().toLowerCase();
    if (!s) throw new Error('Expression cannot be empty');

    let depth = 0;
    for (const ch of s) {
        if (ch === '(') depth++;
        else if (ch === ')') {
            depth--;
            if (depth < 0) throw new Error("Unmatched closing parenthesis ')'");
        }
    }
    if (depth !== 0) throw new Error(`Missing ${depth} closing parenthesis ')'`);

    let out = s
        .replace(/zeta-ac/g, 'zeta_ac')
        .replace(/\b(sin|cos|tan|sec|sinh|cosh|tanh|ln|log|asin|atan|gamma|loggamma|zeta_ac|zeta)\s*\^\s*([0-9]+)\s*\(/g, '($1#$2)(');

    while (out.includes('#')) {
        const idx = out.indexOf('#');
        const start = out.lastIndexOf('(', idx);
        const closeFn = out.indexOf(')', idx);
        const fn = out.slice(start + 1, idx);
        const pow = out.slice(idx + 1, closeFn);
        let d = 0,
            endArg = closeFn + 1;
        for (; endArg < out.length; endArg++) {
            if (out[endArg] === '(') d++;
            else if (out[endArg] === ')' && --d === 0) break;
        }
        const arg = out.slice(closeFn + 2, endArg);
        out = `${out.slice(0, start)}(${fn}(${arg})^${pow})${out.slice(endArg + 1)}`;
    }
    return out;
}

function unwrapGroupNode(node) {
    let cur = node;
    while (cur && (cur.type === 'ParenthesisNode' || cur.type === 'group')) {
        cur = cur.content || cur.expression;
    }
    return cur;
}

function getCallFnName(node) {
    if (!node) return null;
    if (node.type === 'FunctionNode') return node.fn?.name;
    if (node.type === 'call') return node.name;
    return null;
}

function extractRealConst(node) {
    const n = unwrapGroupNode(node);
    if (!n) return null;
    if (n.type === 'ConstantNode') {
        const v = Number(n.value);
        return Number.isFinite(v) ? v : null;
    }
    if (n.type === 'literal') {
        if (typeof n.value === 'object') {
            const re = Number(n.value.re);
            const im = Number(n.value.im) || 0;
            return im === 0 && Number.isFinite(re) ? re : null;
        }
        const v = Number(n.value);
        return Number.isFinite(v) ? v : null;
    }
    if ((n.type === 'OperatorNode' && n.isUnary() && n.op === '-') || (n.type === 'unary' && n.op === '-')) {
        const inner = extractRealConst(n.type === 'OperatorNode' ? n.args[0] : n.argument);
        return inner !== null ? -inner : null;
    }
    return null;
}



const LANCZOS_CPU = [
    0.99999999999980993, 676.5203681218851, -1259.1392167224028,
    771.32342877765313, -176.61502916214059, 12.507343278686905,
    -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7
];

function cpxMulCPU(a, b) {
    return { re: a.re * b.re - a.im * b.im, im: a.re * b.im + a.im * b.re };
}

function cpxDivCPU(a, b) {
    const d = b.re * b.re + b.im * b.im;
    return d === 0
        ? { re: Infinity, im: Infinity }
        : { re: (a.re * b.re + a.im * b.im) / d, im: (a.im * b.re - a.re * b.im) / d };
}

function cpxExpCPU(a) {
    const ex = Math.exp(a.re);
    return { re: ex * Math.cos(a.im), im: ex * Math.sin(a.im) };
}

function cpxLnCPU(a) {
    return { re: Math.log(Math.hypot(a.re, a.im)), im: Math.atan2(a.im, a.re) };
}

function evalLogGammaRhpCPU(z) {
    const zm = { re: z.re - 1, im: z.im };
    let sr = LANCZOS_CPU[0], si = 0;
    for (let k = 1; k < LANCZOS_CPU.length; k++) {
        const dr = zm.re + k, di = zm.im;
        const dd = dr * dr + di * di;
        sr += (LANCZOS_CPU[k] * dr) / dd;
        si -= (LANCZOS_CPU[k] * di) / dd;
    }
    const t = { re: z.re + 6.5, im: z.im };
    const logT = cpxLnCPU(t);
    const logSum = cpxLnCPU({ re: sr, im: si });
    const prod = cpxMulCPU({ re: z.re - 0.5, im: z.im }, logT);
    const halfLn2Pi = 0.9189385332046727;
    return {
        re: halfLn2Pi + prod.re - t.re + logSum.re,
        im: prod.im - t.im + logSum.im
    };
}

export function evalSinglePrimCPU(fnName, a, stateConfig = null) {
    const x = a.re, y = a.im;
    switch (fnName) {
        case 'sin': return { re: Math.sin(x) * Math.cosh(y), im: Math.cos(x) * Math.sinh(y) };
        case 'cos': return { re: Math.cos(x) * Math.cosh(y), im: -Math.sin(x) * Math.sinh(y) };
        case 'tan': {
            if (Math.abs(y) > 28.0) return { re: 0, im: Math.sign(y) };
            const d = Math.cos(2 * x) + Math.cosh(2 * y);
            return d === 0 ? { re: Infinity, im: Infinity } : { re: Math.sin(2 * x) / d, im: Math.sinh(2 * y) / d };
        }
        case 'sec': {
            if (Math.abs(y) > 85.0) return { re: 0, im: 0 };
            const cx = Math.cos(x), sx = Math.sin(x), chy = Math.cosh(y), shy = Math.sinh(y);
            const d = cx * cx + shy * shy;
            return d === 0 ? { re: Infinity, im: Infinity } : { re: (cx * chy) / d, im: (sx * shy) / d };
        }
        case 'sinh': return { re: Math.sinh(x) * Math.cos(y), im: Math.cosh(x) * Math.sin(y) };
        case 'cosh': return { re: Math.cosh(x) * Math.cos(y), im: Math.sinh(x) * Math.sin(y) };
        case 'tanh': {
            if (Math.abs(x) > 28.0) return { re: Math.sign(x), im: 0 };
            const d = Math.cosh(2 * x) + Math.cos(2 * y);
            return d === 0 ? { re: Infinity, im: Infinity } : { re: Math.sinh(2 * x) / d, im: Math.sin(2 * y) / d };
        }
        case 'exp': {
            const ex = Math.exp(x);
            return { re: ex * Math.cos(y), im: ex * Math.sin(y) };
        }
        case 'ln':
        case 'log':
            return { re: Math.log(Math.hypot(x, y)), im: Math.atan2(y, x) };
        case 'sqrt': {
            const r = Math.hypot(x, y);
            return { re: Math.sqrt(Math.max(0, (r + x) * 0.5)), im: (y < 0 ? -1 : 1) * Math.sqrt(Math.max(0, (r - x) * 0.5)) };
        }
        case 'asin': {
            const sq = { re: 1 - (x * x - y * y), im: -2 * x * y };
            const root = evalSinglePrimCPU('sqrt', sq);
            const lg = cpxLnCPU({ re: -y + root.re, im: x + root.im });
            return { re: lg.im, im: -lg.re };
        }
        case 'atan': {
            const upper = cpxLnCPU({ re: 1 - y, im: x });
            const lower = cpxLnCPU({ re: 1 + y, im: -x });
            return { re: (upper.im - lower.im) * 0.5, im: -(upper.re - lower.re) * 0.5 };
        }
        case 'loggamma': {
            if (x < 0.5) {
                const refl = evalLogGammaRhpCPU({ re: 1 - x, im: -y });
                const sn = evalSinglePrimCPU('sin', { re: Math.PI * x, im: Math.PI * y });
                const snLog = cpxLnCPU(sn);
                return { re: Math.log(Math.PI) - snLog.re - refl.re, im: -snLog.im - refl.im };
            }
            return evalLogGammaRhpCPU(a);
        }
        case 'gamma': {
            if (x < 0.5) {
                const refl = cpxExpCPU(evalLogGammaRhpCPU({ re: 1 - x, im: -y }));
                const sn = evalSinglePrimCPU('sin', { re: Math.PI * x, im: Math.PI * y });
                return cpxDivCPU({ re: Math.PI, im: 0 }, cpxMulCPU(sn, refl));
            }
            return cpxExpCPU(evalLogGammaRhpCPU(a));
        }
        case 'bessel': {
            const order = stateConfig?.besselOrder ?? { re: 0, im: 0 };
            let sign = 1;
            let nu = { re: Number(order.re) || 0, im: Number(order.im) || 0 };
            if (Math.abs(nu.im) < 1e-14 && Math.floor(nu.re) === nu.re && nu.re < 0) {
                if (Math.abs(nu.re) % 2 !== 0) sign = -1;
                nu = { re: -nu.re, im: 0 };
            }
            if (x === 0 && y === 0) {
                if (nu.re === 0 && nu.im === 0) return { re: sign, im: 0 };
                return nu.re > 0 ? { re: 0, im: 0 } : { re: NaN, im: NaN };
            }
            const halfLog = cpxLnCPU({ re: x * 0.5, im: y * 0.5 });
            const lg = evalSinglePrimCPU('loggamma', { re: nu.re + 1, im: nu.im });
            const nuh = cpxMulCPU(nu, halfLog);
            let term = cpxExpCPU({ re: nuh.re - lg.re, im: nuh.im - lg.im });
            let sum = { ...term };
            const step = { re: -(x * x - y * y) * 0.25, im: -x * y * 0.5 };
            for (let k = 0; k < 48; k++) {
                const k1 = k + 1;
                const denom = { re: k1 * (k1 + nu.re), im: k1 * nu.im };
                term = cpxDivCPU(cpxMulCPU(term, step), denom);
                sum = { re: sum.re + term.re, im: sum.im + term.im };
                if (Math.hypot(term.re, term.im) <= 1e-14 * Math.max(1, Math.hypot(sum.re, sum.im))) break;
            }
            return { re: sum.re * sign, im: sum.im * sign };
        }
        case 'conj':
            return { re: x, im: -y };
        case 'abs':
            return { re: Math.hypot(x, y), im: 0 };
        case 're':
            return { re: x, im: 0 };
        case 'im':
            return { re: y, im: 0 };
        case 'arg':
            return { re: Math.atan2(y, x), im: 0 };
        case 'zeta':
        case 'zeta_ac': {
            const W = [0.99609375, -0.96484375, 0.85546875, -0.63671875, 0.36328125, -0.14453125, 0.03515625, -0.00390625];
            let er = 0, ei = 0;
            for (let k = 1; k <= 8; k++) {
                const lk = Math.log(k);
                const m = W[k - 1] * Math.exp(-x * lk);
                er += m * Math.cos(-y * lk);
                ei += m * Math.sin(-y * lk);
            }
            const l2 = Math.LN2;
            const m2 = 2 * Math.exp((1 - x) * l2);
            const dr = 1 - m2 * Math.cos(-y * l2);
            const di = -m2 * Math.sin(-y * l2);
            const dd = dr * dr + di * di;
            return dd === 0 ? { re: Infinity, im: Infinity } : { re: (er * dr + ei * di) / dd, im: (ei * dr - er * di) / dd };
        }
        default:
            return a;
    }
}

export function evalAstCPU(node, z, c = z, stateConfig = null) {
    const n = unwrapGroupNode(node);
    switch (n.type) {
        case 'ConstantNode':
            return { re: Number(n.value), im: 0 };
        case 'literal':
            return typeof n.value === 'object'
                ? { re: Number(n.value.re), im: Number(n.value.im) }
                : { re: Number(n.value), im: 0 };
        case 'SymbolNode':
        case 'variable':
            if (n.name === 'z') return z;
            if (n.name === 'c') return c;
            if (n.name === 'i') return { re: 0, im: 1 };
            if (n.name === 'e') return { re: Math.E, im: 0 };
            if (n.name === 'pi') return { re: Math.PI, im: 0 };
            return { re: 0, im: 0 };
        case 'unary': {
            const a = evalAstCPU(n.argument, z, c, stateConfig);
            return n.op === '-' ? { re: -a.re, im: -a.im } : a;
        }
        case 'OperatorNode':
        case 'binary': {
            if (n.type === 'OperatorNode' && n.isUnary()) {
                const a = evalAstCPU(n.args[0], z, c, stateConfig);
                return n.op === '-' ? { re: -a.re, im: -a.im } : a;
            }
            const L = evalAstCPU(n.type === 'OperatorNode' ? n.args[0] : n.left, z, c, stateConfig);
            const R = evalAstCPU(n.type === 'OperatorNode' ? n.args[1] : n.right, z, c, stateConfig);
            if (n.op === '+') return { re: L.re + R.re, im: L.im + R.im };
            if (n.op === '-') return { re: L.re - R.re, im: L.im - R.im };
            if (n.op === '*') return cpxMulCPU(L, R);
            if (n.op === '/') return cpxDivCPU(L, R);
            if (n.op === '^') {
                const r = Math.hypot(L.re, L.im);
                if (r === 0) return R.re === 0 && R.im === 0 ? { re: 1, im: 0 } : R.re > 0 ? { re: 0, im: 0 } : { re: Infinity, im: Infinity };
                const lnR = Math.log(r);
                const th = Math.atan2(L.im, L.re);
                const u = R.re * lnR - R.im * th;
                const v = R.re * th + R.im * lnR;
                const eu = Math.exp(u);
                return { re: eu * Math.cos(v), im: eu * Math.sin(v) };
            }
            return { re: 0, im: 0 };
        }
        case 'FunctionNode':
        case 'call': {
            const fnName = getCallFnName(n);
            const fn = FN_MAP[fnName];
            const args = n.args || [];
            if (fnName === 'bessel' && args.length === 2) {
                const orderVal = evalAstCPU(args[0], z, c, stateConfig);
                const argVal = evalAstCPU(args[1], z, c, stateConfig);
                return evalSinglePrimCPU('bessel', argVal, { ...(stateConfig || {}), besselOrder: orderVal });
            }
            let count = 1;
            let cur = args[0];
            while (cur && fn) {
                cur = unwrapGroupNode(cur);
                const curName = getCallFnName(cur);
                if (curName && FN_MAP[curName] === fn && cur.args?.length === 1) {
                    count++;
                    cur = cur.args[0];
                } else {
                    break;
                }
            }
            let w = evalAstCPU(cur, z, c, stateConfig);
            for (let i = 0; i < count; i++) {
                if (!Number.isFinite(w.re) || !Number.isFinite(w.im)) break;
                const wn = evalSinglePrimCPU(fnName, w, stateConfig);
                if (wn.re === w.re && wn.im === w.im) {
                    w = wn;
                    break;
                }
                w = wn;
            }
            return w;
        }
        default:
            return z;
    }
}

// Law 61 & Law 62: Formally verified 120 FPS batch cap from Bend 2 proof engine
function compute120FpsBatchSize(opCostClass, avgStepWeight) {
    const cap = Number(bendEngine.live_ui_120fps_batch_cap(1, opCostClass));
    return opCostClass
        ? Math.max(1, Math.min(2, Math.floor(cap / Math.max(1, avgStepWeight * 0.5))))
        : Math.max(1, Math.min(cap, Math.round(cap / Math.max(1, avgStepWeight))));
}

// Law 51, Law 56 & Law 63: Multi-Stage Peel Decomposition for 0ms Uniform Re-Use Across Arbitrary Nesting
function peelUnaryAndPowerStages(node) {
    const stages = [];
    let cur = unwrapGroupNode(node);

    while (stages.length < 8) {
        cur = unwrapGroupNode(cur);
        let powExp = 1;

        const isBinaryPow =
            (cur.type === 'OperatorNode' && !cur.isUnary() && cur.op === '^') ||
            (cur.type === 'binary' && cur.op === '^');
        if (isBinaryPow) {
            const lhs = unwrapGroupNode(cur.type === 'OperatorNode' ? cur.args[0] : cur.left);
            const rhs = unwrapGroupNode(cur.type === 'OperatorNode' ? cur.args[1] : cur.right);
            const isBaseE = (lhs.type === 'SymbolNode' || lhs.type === 'variable') && lhs.name === 'e';
            const nVal = extractRealConst(rhs);
            if (!isBaseE && nVal !== null && Number.isInteger(nVal) && nVal !== 0 && nVal >= -64 && nVal <= 64) {
                powExp = nVal;
                cur = lhs;
            }
        }

        const topFnName = getCallFnName(cur);
        if (topFnName && FN_MAP[topFnName] && cur.args?.length === 1) {
            const fn = FN_MAP[topFnName];
            let count = 1;
            let innerNode = cur.args[0];
            while (innerNode) {
                innerNode = unwrapGroupNode(innerNode);
                const innerName = getCallFnName(innerNode);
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

export function compileMathExpression(rawExpr, stateConfig = null) {
    const normalized = preprocessNotation(rawExpr);
    const root = unwrapGroupNode(
        typeof window !== 'undefined' && window.math?.parse
            ? window.math.parse(normalized)
            : parseExpression(normalized)
    );

    const { stages, coreNode } = peelUnaryAndPowerStages(root);
    const outerStage = stages.length > 0 ? stages[0] : { fn: null, count: 1, powExp: 1 };
    const outerChainFn = outerStage.fn;
    const outerChainCount = outerStage.count;
    const outerPowExp = outerStage.powExp;

    // Inner stages [1..k] execute bottom-up (from stages[stages.length - 1] up to stages[1])
    const innerStages = stages.slice(1).reverse();
    const numInnerStages = innerStages.length;
    const innerStageOps = new Array(8).fill(0);
    const innerStageCounts = new Array(8).fill(1);
    const innerStagePows = new Array(8).fill(1);

    const isCoreZ = Boolean(
        coreNode && (coreNode.type === 'SymbolNode' || coreNode.type === 'variable') && coreNode.name === 'z'
    );
    for (let s = 0; s < innerStages.length; s++) {
        const st = innerStages[s];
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
        || innerStageOps.slice(0, numInnerStages).some(isHeavyStageOp)
        || Boolean(bytecode?.isHeavy);
    const baseWeight = isHeavy ? 4 : 1;
    const totalPrimWeight = stages.reduce((acc, st) => acc + (st.fn ? st.count : 0), 0);
    const astWeight = baseWeight * Math.max(1, Math.min(totalPrimWeight || 1, 32));
    // Formally verified 120 FPS batch cap from Bend 2 proof engine
    const batchSize = compute120FpsBatchSize(isHeavy ? 1 : 0, astWeight);
    const evalCPU = (re, im, steps, mode = 0) => {
        const c0 = { re, im };
        let w = c0;
        let settledIter = steps;
        for (let i = 0; i < steps; i++) {
            const wn = evalAstCPU(root, w, c0, stateConfig);
            if (!Number.isFinite(wn.re) || !Number.isFinite(wn.im)) {
                w = wn;
                settledIter = i + 1;
                break;
            }
            const mag2 = wn.re * wn.re + wn.im * wn.im;
            if (mode === 1 || mode === 3) {
                if (mag2 > 65536.0) {
                    w = wn;
                    settledIter = i + 1;
                    break;
                }
            } else if (mode === 2) {
                const dx = wn.re - w.re;
                const dy = wn.im - w.im;
                if (dx * dx + dy * dy < 1e-6 || mag2 > 32.0) {
                    w = wn;
                    settledIter = i + 1;
                    break;
                }
            } else if ((wn.re === w.re && wn.im === w.im) || mag2 > 1e16) {
                w = wn;
                settledIter = i + 1;
                break;
            }
            w = wn;
        }
        return { re: w.re, im: w.im, iter: settledIter };
    };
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
        batchSize,
        evalCPU
    };
}
function isComplexBaseE(base) {
    if (!base) return true;
    const re = Number(base.re);
    const im = Number(base.im);
    return Math.abs(re - Math.E) < 1e-12 && Math.abs(im) < 1e-14;
}

function hasCustomBranchCut(runtimeState) {
    const branchAngle = Number(runtimeState?.branchCutAngle);
    return Number.isFinite(branchAngle) && Math.abs(branchAngle - Math.PI) > 1e-7;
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

function tryDecomposeAlgebraicTape(runtimeState) {
    const terms = Array.isArray(runtimeState?.algebraicChainingTerms)
        ? runtimeState.algebraicChainingTerms
        : [];
    const nonZeroTerms = terms.filter(t => Number(t?.coeff?.re ?? 1) !== 0 || Number(t?.coeff?.im ?? 0) !== 0);
    if (nonZeroTerms.length !== 1) return null;

    const singleTerm = nonZeroTerms[0];
    const coeffRe = Number(singleTerm?.coeff?.re ?? 1);
    const coeffIm = Number(singleTerm?.coeff?.im ?? 0);
    const factors = Array.isArray(singleTerm?.factors) ? singleTerm.factors : [];
    if (coeffRe !== 1 || coeffIm !== 0 || factors.length !== 1) return null;

    const f = factors[0];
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
            if (compiledZ.evalMode === 0) return compiledZ;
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

    const innerStageOps = new Array(8).fill(0);
    const innerStageCounts = new Array(8).fill(1);
    const innerStagePows = new Array(8).fill(1);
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
    let innerStageOps = new Array(8).fill(0);
    let innerStageCounts = new Array(8).fill(1);
    let innerStagePows = new Array(8).fill(1);
    let taylorCoeffs = null;
    let allowTapeFastPath = false;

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
        const tape = tryDecomposeAlgebraicTape(runtimeState);
        if (tape) {
            label = tape.label;
            outerChainFn = tape.outerChainFn;
            outerChainCount = tape.outerChainCount;
            outerPowExp = tape.outerPowExp;
            numInnerStages = tape.numInnerStages;
            innerStageOps = tape.innerStageOps;
            innerStageCounts = tape.innerStageCounts;
            innerStagePows = tape.innerStagePows;
            allowTapeFastPath = true;
        } else {
            label = 'algebraic_chaining';
        }
    } else if (isStandardChainablePrim(fnKey, runtimeState)) {
        outerChainFn = resolveChainableOp(fnKey, runtimeState);
        allowTapeFastPath = true;
    }

    const vmOuterOp = outerChainFn ? (STAGE_OP_IDS[outerChainFn] || 0) : 0;
    const useTape = allowTapeFastPath
        && isPureStageTape(vmOuterOp, numInnerStages, innerStageOps, true, outerPowExp);
    const taylorActive = Boolean(runtimeState?.taylorSeriesEnabled && Array.isArray(taylorCoeffs) && taylorCoeffs.length > 0);
    const bytecode = useTape
        ? null
        : compileStateToBytecode(runtimeState, { taylorActive, lowerConfiguredOps: true });
    const evalMode = useTape ? 0 : 1;
    // Universal single-shader closure: ALL functions, parameters, Taylor, AC, OC, and AC+OC share 1 shader (0 recompiles)
    const vmProgramKey = 'VM_UNIVERSAL';

    const isHeavy = isHeavyStageOp(vmOuterOp)
        || innerStageOps.slice(0, numInnerStages).some(isHeavyStageOp)
        || Boolean(bytecode?.isHeavy);
    const baseWeight = isHeavy ? 4 : 1;
    const innerWeight = innerStageCounts.slice(0, numInnerStages).reduce((a, b) => a + b, 0);
    const astWeight = baseWeight * Math.max(1, Math.min(outerChainCount + innerWeight, 32));
    // Formally verified 120 FPS batch cap from Bend 2 proof engine
    const batchSize = compute120FpsBatchSize(isHeavy ? 1 : 0, astWeight);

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
        batchSize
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

function createProgramInfo(gl, [vsSrc, fsSrc]) {
    const compile = (type, src) => {
        const sh = gl.createShader(type);
        gl.shaderSource(sh, src);
        gl.compileShader(sh);
        return sh;
    };
    const vs = compile(gl.VERTEX_SHADER, vsSrc);
    const fs = compile(gl.FRAGMENT_SHADER, fsSrc);
    const program = gl.createProgram();
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        const vsOk = gl.getShaderParameter(vs, gl.COMPILE_STATUS);
        const fsOk = gl.getShaderParameter(fs, gl.COMPILE_STATUS);
        const shaderErr = !vsOk ? gl.getShaderInfoLog(vs) : !fsOk ? gl.getShaderInfoLog(fs) : null;
        const linkErr = gl.getProgramInfoLog(program);
        gl.deleteShader(vs);
        gl.deleteShader(fs);
        gl.deleteProgram(program);
        if (shaderErr !== null) {
            throw new Error(`GLSL compile error: ${shaderErr}`);
        }
        throw new Error(`GLSL link error: ${linkErr}`);
    }
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    return inspectProgramMetadata(gl, program);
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

function buildPaletteLUTTexture(gl) {
    const W = 1024;
    const H = domainPalettes.length;
    const data = new Float32Array(W * H * 4);

    domainPalettes.forEach((p, row) => {
        const stops = getDomainPaletteStops(p.id);
        const rgbs = stops.length > 1 &&
            stops[0][0] === stops[stops.length - 1][0] &&
            stops[0][1] === stops[stops.length - 1][1] &&
            stops[0][2] === stops[stops.length - 1][2]
            ? stops.slice(0, -1)
            : stops;
        const N = rgbs.length;
        for (let x = 0; x < W; x++) {
            const u = (x / W) * N;
            const i = Math.floor(u) % N;
            const t = u - Math.floor(u);
            const p0 = rgbs[(i - 1 + N) % N];
            const p1 = rgbs[i];
            const p2 = rgbs[(i + 1) % N];
            const p3 = rgbs[(i + 2) % N];
            const idx = (row * W + x) * 4;
            for (let c = 0; c < 3; c++) {
                data[idx + c] = Math.max(0.0, Math.min(1.0, catmullRomSpline(p0[c], p1[c], p2[c], p3[c], t)));
            }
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
export const workstationState = {
    expr: 'cos(z)',
    mode: 0,
    palette: 0,
    chainEnabled: false,
    chainCount: 1,
    showModulus: true,
    showPhase: false,
    resScale: 1.5,
    brightness: 0.0,
    contrast: 1.0,
    saturation: 1.0,
    centerBigX: 0n,
    centerBigY: 0n,
    scaleMant: 2.4,
    scaleExp10: 0
};

let ws = null;
let expressionDirty = true;



function syncFromBendUI(w, nextUI) {
    w.liveUI = nextUI;
    w.fbos.readIdx = Number(nextUI.read_idx);
    w.fbos.hasDisplay = Number(nextUI.remaining_steps) === 0 && Boolean(nextUI.has_display);
    w.needSeedPass = Boolean(nextUI.need_seed_pass);
    w.remainingSteps = Number(nextUI.remaining_steps);
    w.completedSteps = Number(nextUI.completed_steps);
    w.activeTotalSteps = Number(nextUI.active_total_steps);
    w.dirtyDisplay = Boolean(nextUI.dirty_display);
}

function syncWorkstationStateFromCore(w, runtimeState = state) {
    const nextMode = getBendRecurrenceMode(runtimeState);
    const nextChainEnabled = Boolean(runtimeState.chainingEnabled);
    const nextCount = Math.max(1, Math.floor(Number(runtimeState.chainCount) || 1));
    const nextFnId = STAGE_OP_IDS[runtimeState.currentFunction] || 0;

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

    if (!w) {
        workstationState.mode = nextMode;
        workstationState.chainEnabled = nextChainEnabled;
        workstationState.chainCount = nextCount;
        workstationState.stageFnId = nextFnId;
        return;
    }

    const liveUI = w.liveUI;
    liveUI.read_idx = w.fbos.readIdx;
    liveUI.has_display = Boolean(w.fbos.hasDisplay);

    if (nextMode !== workstationState.mode) {
        workstationState.mode = nextMode;
        workstationState.chainEnabled = nextChainEnabled;
        workstationState.chainCount = nextCount;
        workstationState.stageFnId = nextFnId;
        liveUI.chain_enabled = nextChainEnabled;
        liveUI.chain_count = nextCount;
        syncFromBendUI(w, bendEngine.live_ui_set_mode(liveUI, nextMode));
    } else if (nextChainEnabled !== workstationState.chainEnabled) {
        workstationState.chainEnabled = nextChainEnabled;
        workstationState.chainCount = nextCount;
        workstationState.stageFnId = nextFnId;
        liveUI.chain_count = nextCount;
        syncFromBendUI(w, bendEngine.live_ui_toggle_chain(liveUI));
    } else if (nextCount !== workstationState.chainCount) {
        workstationState.chainCount = nextCount;
        workstationState.stageFnId = nextFnId;
        syncFromBendUI(w, bendEngine.live_ui_set_depth(liveUI, nextCount));
    } else if (nextFnId !== workstationState.stageFnId) {
        workstationState.stageFnId = nextFnId;
        syncFromBendUI(w, bendEngine.live_ui_switch_stage_fn(liveUI, nextFnId));
    }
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
    if (w.rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(w.rafId);
        w.rafId = null;
    }
    if (w.pipeline) {
        w.pipeline.dispose();
        w.pipeline = null;
    }
    const gl = w.gl;
    if (gl && typeof gl.isContextLost === 'function' && !gl.isContextLost()) {
        if (w.displayProg?.program) {
            gl.deleteProgram(w.displayProg.program);
        }
        if (w.fbos) {
            deleteFBO2Attachments(gl, w.fbos.stateA);
            deleteFBO2Attachments(gl, w.fbos.stateB);
            deleteFBO2Attachments(gl, w.fbos.display);
        }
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
        if (w.gpuFence && typeof gl.deleteSync === 'function') {
            gl.deleteSync(w.gpuFence);
        }
    }
    w.gpuFence = null;
    w.gpuFenceAt = 0;
    w.computeProg = null;
    w.displayProg = null;
    w.lastUboSignature = '';
    w.paletteTex = null;
    w.bcUbo = null;
    w.vbo = null;
    w.vao = null;
    if (w.fbos) {
        w.fbos.stateA = null;
        w.fbos.stateB = null;
        w.fbos.display = null;
        w.fbos.hasDisplay = false;
        w.fbos.w = 0;
        w.fbos.h = 0;
    }
}

export function disposePlanarDomainColoring() {
    if (ws) {
        disposeWorkstationResources(ws);
        ws = null;
    }
    expressionDirty = true;
}

function ensureWorkstation(targetCanvas) {
    if (ws && ws.canvas === targetCanvas && ws.gl && !ws.gl.isContextLost()) {
        return ws;
    }
    if (ws && ws.canvas !== targetCanvas) {
        disposeWorkstationResources(ws);
        ws = null;
    }
    if (!targetCanvas || typeof targetCanvas.getContext !== 'function') {
        return null;
    }
    let gl = null;
    try {
        gl = targetCanvas.getContext('webgl2', {
            alpha: false,
            antialias: false,
            depth: false,
            preserveDrawingBuffer: true,
            powerPreference: 'high-performance'
        });
    } catch (_err) {
        gl = null;
    }
    if (!gl) return null;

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

    // Law 70: Cache High-Definition 8192 FBO Texture Cap once (zero per-frame gl.getParameter IPC stalls)
    const maxTex = Math.min(gl.getParameter(gl.MAX_TEXTURE_SIZE) || 8192, 8192);
    const paletteTex = buildPaletteLUTTexture(gl);
    const displayProg = createProgramInfo(gl, [VS_QUAD, FS_DISPLAY]);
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
        displayProg,
        pipeline,
        computeProg: null,
        compiled: null,
        fbos: {
            stateA: null,
            stateB: null,
            display: null,
            hasDisplay: false,
            w: 0,
            h: 0,
            readIdx: 0
        },
        rafId: null,
        gpuFence: null,
        gpuFenceAt: 0,
        adaptiveBatchScale: 1.0,
        lastComputeFrameTime: 0.0,
        didComputePrevFrame: false,
        liveUI,
        remainingSteps: Number(liveUI.remaining_steps),
        completedSteps: Number(liveUI.completed_steps),
        activeTotalSteps: Number(liveUI.active_total_steps),
        needSeedPass: Boolean(liveUI.need_seed_pass),
        pendingCompute: false,
        dirtyDisplay: Boolean(liveUI.dirty_display),
        activeComputeCam: null,
        lastComputeSignature: '',
        lastCamSignature: '',
        lastStyleSignature: '',
        lastUboSignature: ''
    };
    expressionDirty = true;

    if (!targetCanvas.__domainContextListenersAttached) {
        targetCanvas.__domainContextListenersAttached = true;
        targetCanvas.addEventListener?.(
            'webglcontextlost',
            e => {
                e.preventDefault();
                if (ws) {
                    if (ws.rafId !== null && typeof cancelAnimationFrame === 'function') {
                        cancelAnimationFrame(ws.rafId);
                        ws.rafId = null;
                    }
                    ws.pipeline?.dispose();
                    ws.pipeline = null;
                    ws.computeProg = null;
                    ws.displayProg = null;
                    ws.lastUboSignature = '';
                    ws.paletteTex = null;
                    ws.bcUbo = null;
                    ws.vao = null;
                    ws.vbo = null;
                    ws.gpuFence = null;
                    ws.gpuFenceAt = 0;
                    if (ws.fbos) {
                        ws.fbos.stateA = null;
                        ws.fbos.stateB = null;
                        ws.fbos.display = null;
                        ws.fbos.hasDisplay = false;
                        ws.fbos.w = 0;
                        ws.fbos.h = 0;
                    }
                    if (ws.liveUI) {
                        ws.liveUI.has_display = false;
                    }
                }
            },
            false
        );
        targetCanvas.addEventListener?.(
            'webglcontextrestored',
            () => {
                ws = null;
                expressionDirty = true;
                requestDomainRedraw(true);
            },
            false
        );
    }

    return ws;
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
    fbos.hasDisplay = false;
    fbos.readIdx = 0;
    w.liveUI.has_display = false;
    w.liveUI.read_idx = 0;
    fbos.w = fboW;
    fbos.h = fboH;
}

function startWorkstationComputeJob(w, runtimeState, planeParams) {
    syncWorkstationStateFromCore(w, runtimeState);
    w.liveUI.mode = workstationState.mode;
    w.liveUI.chain_enabled = workstationState.chainEnabled;
    w.liveUI.chain_count = workstationState.chainCount;
    w.liveUI.read_idx = w.fbos.readIdx;
    w.liveUI.has_display = true;
    const nextUI = bendEngine.live_ui_preempt(w.liveUI);
    const outerMul = Math.max(1, w.compiled?.outerChainCount ?? 1);
    if (outerMul > 1) {
        nextUI.remaining_steps = Number(nextUI.remaining_steps) * outerMul;
        nextUI.active_total_steps = Number(nextUI.active_total_steps) * outerMul;
    }
    syncFromBendUI(w, nextUI);
    w.fbos.hasDisplay = Number(nextUI.remaining_steps) === 0 && Boolean(nextUI.has_display);
    w.pendingCompute = false;
    w.activeComputeCam = syncBigIntCameraFromPlaneParams(planeParams);
    workstationState.centerBigX = planeParams?.centerBigX ?? 0n;
    workstationState.centerBigY = planeParams?.centerBigY ?? 0n;
    workstationState.scaleMant = planeParams?.scaleMant ?? 2.4;
    workstationState.scaleExp10 = planeParams?.scaleExp10 ?? 0;
}

// Law 53, Law 54 & Law 58: immediate preemption on every camera/parameter update (zero stale work)
function invalidateWorkstationCompute(w, runtimeState, planeParams) {
    syncWorkstationStateFromCore(w, runtimeState);
    startWorkstationComputeJob(w, runtimeState, planeParams);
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
    const evalMode = compiled.evalMode === 1 && bc ? 1 : 0;
    const isDeriv = compiled.isDerivative ? 1 : 0;
    const usesC = evalMode === 1 && bc?.usesC ? 1 : 0;

    bcUboI32[BC_UBO_OFF.META] = evalMode === 1 ? bc.opCount : 0;
    bcUboI32[BC_UBO_OFF.META + 1] = evalMode;
    bcUboI32[BC_UBO_OFF.META + 2] = isDeriv;
    bcUboI32[BC_UBO_OFF.META + 3] = usesC;

    if (evalMode === 0) {
        gl.bindBufferBase(gl.UNIFORM_BUFFER, 0, bcUbo);
        gl.bufferSubData(gl.UNIFORM_BUFFER, 0, bcUboI32, 0, 4);
        w.lastUboSignature = uboSig || '';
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

    // Bytecode instructions & 96-bit QS constant table
    for (let i = 0; i < bc.opCount; i++) {
        const base = BC_UBO_OFF.INSTR + i * 4;
        bcUboI32[base] = bc.ops[i];
        bcUboI32[base + 1] = bc.args[i];
        bcUboI32[base + 2] = 0;
        bcUboI32[base + 3] = 0;
    }
    for (let i = 0; i < bc.constCount; i++) {
        writeQsIntoF32(bcUboF32, BC_UBO_OFF.CONST_RE + i * 4, bc.constRe[i]);
        writeQsIntoF32(bcUboF32, BC_UBO_OFF.CONST_IM + i * 4, bc.constIm[i]);
    }

    gl.bindBufferBase(gl.UNIFORM_BUFFER, 0, bcUbo);
    gl.bufferSubData(gl.UNIFORM_BUFFER, 0, w.bcUboBuf);
    w.lastUboSignature = uboSig || '';
}

function runWorkstationComputePass(w, passIndex, batchSteps, doneBeforePass, totalStepsForJob, camUniforms, runtimeState, uboSig) {
    const { gl, fbos, computeProg, vao } = w;
    const readFbo = fbos.readIdx === 0 ? fbos.stateA : fbos.stateB;
    const writeFbo = fbos.readIdx === 0 ? fbos.stateB : fbos.stateA;
    const useChainSeed = runtimeState.chainingEnabled && runtimeState.chainingMode === 'zero_seed' ? 1 : 0;
    const seedRe = Number(runtimeState.chainSeed?.re) || 0;
    const seedIm = Number(runtimeState.chainSeed?.im) || 0;
    const paramUniforms = computeParameterUniforms(runtimeState);

    uploadBytecodeUBO(w, runtimeState, uboSig);

    gl.bindFramebuffer(gl.FRAMEBUFFER, writeFbo.framebuffer);
    gl.viewport(0, 0, fbos.w, fbos.h);
    gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
    gl.useProgram(computeProg.program);
    gl.bindVertexArray(vao);
    setProgramUniforms(gl, computeProg, {
        u_prevRe: readFbo.attachments[0],
        u_prevIm: readFbo.attachments[1],
        u_resolution: [fbos.w, fbos.h],
        u_centerReQS: camUniforms.centerReQS,
        u_centerImQS: camUniforms.centerImQS,
        u_scaleQS: camUniforms.scaleQS,
        u_zero: 0.0,
        u_zeroBits: 0,
        u_passIndex: passIndex,
        u_batchSteps: batchSteps,
        u_completedSteps: doneBeforePass,
        u_totalSteps: totalStepsForJob,
        u_recurrenceMode: Number(bendEngine.live_ui_is_recurrence(workstationState.mode, workstationState.chainEnabled)),
        u_outerChainCount: w.compiled?.outerChainCount ?? 1,
        u_outerPowExp: w.compiled?.outerPowExp ?? 1,
        u_vmOuterOp: w.compiled?.vmOuterOp ?? 0,
        u_numInnerStages: w.compiled?.numInnerStages ?? 0,
        u_innerStageOps: w.compiled?.innerStageOps ?? [0, 0, 0, 0, 0, 0, 0, 0],
        u_innerStageCounts: w.compiled?.innerStageCounts ?? [1, 1, 1, 1, 1, 1, 1, 1],
        u_innerStagePows: w.compiled?.innerStagePows ?? [1, 1, 1, 1, 1, 1, 1, 1],
        u_useChainSeed: useChainSeed,
        u_chainSeedReQS: splitDoubleToQS(seedRe),
        u_chainSeedImQS: splitDoubleToQS(seedIm),
        ...paramUniforms
    });
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindVertexArray(null);
}

function buildUboSignature(compiled, runtimeState) {
    const evalMode = compiled.evalMode === 1 && compiled.bytecode ? 1 : 0;
    const isDeriv = compiled.isDerivative ? 1 : 0;
    if (evalMode === 0) return `em:0|d:${isDeriv}`;
    const bcSig = bytecodeSignature(compiled.bytecode);
    if (compiled.taylorActive) {
        const tSig = `${runtimeState.taylorSeriesOrder}:${runtimeState.taylorSeriesCenter?.re},${runtimeState.taylorSeriesCenter?.im}:${runtimeState.taylorSeriesConvergenceRadius}:${(compiled.taylorCoeffs || []).map(c => `${c?.re ?? 0},${c?.im ?? 0}`).join(';')}`;
        return `em:1|d:${isDeriv}|bc:${bcSig}|ty:${tSig}`;
    }
    const polyDeg = Math.max(0, Math.min(BC_LIMITS.MAX_POLY_DEGREE, Math.floor(Number(runtimeState.polynomialN ?? 0))));
    const polySig = (runtimeState.polynomialCoeffs || []).slice(0, polyDeg + 1).map(c => `${c?.re ?? 0},${c?.im ?? 0}`).join(';');
    return `em:1|d:${isDeriv}|bc:${bcSig}|pl:${polyDeg}:${polySig}`;
}

function buildComputeStateSignature(compiled, runtimeState, uboSig) {
    const mode = getBendRecurrenceMode(runtimeState);
    const chainEnabled = Boolean(runtimeState.chainingEnabled);
    const chainCount = chainEnabled ? Math.max(1, Math.floor(Number(runtimeState.chainCount) || 1)) : 1;
    const seedMode = chainEnabled ? runtimeState.chainingMode : 'recursion';
    const seedRe = seedMode === 'zero_seed' ? Number(runtimeState.chainSeed?.re) || 0 : 0;
    const seedIm = seedMode === 'zero_seed' ? Number(runtimeState.chainSeed?.im) || 0 : 0;
    const besRe = Number(runtimeState.besselOrder?.re) || 0;
    const besIm = Number(runtimeState.besselOrder?.im) || 0;
    const branch = Number(runtimeState.branchCutAngle ?? Math.PI);
    const nSt = compiled.numInnerStages || 0;
    const stSig = nSt > 0 ? `${(compiled.innerStageOps || []).slice(0, nSt).join(',')}:${(compiled.innerStageCounts || []).slice(0, nSt).join(',')}:${(compiled.innerStagePows || []).slice(0, nSt).join(',')}` : '';
    return `${compiled.vmProgramKey}|${uboSig}|oo:${compiled.vmOuterOp}|oc:${compiled.outerChainCount}|op:${compiled.outerPowExp}|is:${nSt}:${stSig}|m:${mode}|ce:${chainEnabled ? 1 : 0}|cc:${chainCount}|sm:${seedMode}|sr:${seedRe}|si:${seedIm}|bo:${besRe},${besIm}|br:${branch}`;
}

function buildCameraSignature(planeParams) {
    const flt = `flt:${planeParams?.origin?.x}:${planeParams?.origin?.y}:${planeParams?.scale?.x}:${planeParams?.width}x${planeParams?.height}`;
    if (
        typeof planeParams?.centerBigX === 'bigint' &&
        typeof planeParams?.centerBigY === 'bigint' &&
        Number.isFinite(planeParams?.scaleMant) &&
        Number.isFinite(planeParams?.scaleExp10)
    ) {
        return `big:${planeParams.centerBigX}:${planeParams.centerBigY}:${planeParams.scaleMant}:${planeParams.scaleExp10}|${flt}`;
    }
    return flt;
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

export function hasPlanarDomainDisplay() {
    return Boolean(ws && ws.fbos && ws.fbos.hasDisplay);
}

export function cancelPlanarDomainColoring() {
    if (ws) {
        if (ws.rafId !== null && typeof cancelAnimationFrame === 'function') {
            cancelAnimationFrame(ws.rafId);
            ws.rafId = null;
        }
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

subscribeState(({ value }) => {
    context.domainColoringDirty = true;
    synchronizePlanarDomainVisibility();
    requestDomainRedraw(true);
    if (!value) cancelPlanarDomainColoring();
}, 'domainColoringEnabled');

subscribeState(() => {
    synchronizePlanarDomainVisibility();
    requestDomainRedraw(true);
}, ['laplaceModeEnabled', 'realPlotsEnabled', 'manifoldTransformationEnabled']);

function scheduleWorkstationFrame(w, pP) {
    if (!w || w.rafId !== null || typeof window === 'undefined' || typeof requestAnimationFrame !== 'function') return;
    w.rafId = requestAnimationFrame(() => {
        w.rafId = null;
        if (!state.domainColoringEnabled || !w.canvas || w.canvas.hidden) {
            return;
        }
        stepWorkstationFrame(w, pP || zPlaneParams);
    });
}

function stepWorkstationFrame(w, pP = zPlaneParams) {
    const { gl, fbos } = w;
    if (!gl || gl.isContextLost()) return false;
    if (w.rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(w.rafId);
        w.rafId = null;
    }

    // Non-blocking WebGL2 GPU fence pacing: cap in-flight compute frames at <= 1 so continuous
    // pan/zoom never floods the GPU command queue or stalls browser input/compositing.
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (w.gpuFence && typeof gl.getSyncParameter === 'function') {
        const syncStatus = gl.getSyncParameter(w.gpuFence, gl.SYNC_STATUS);
        if (syncStatus === gl.UNSIGNALED && (now - w.gpuFenceAt) < 2000) {
            scheduleWorkstationFrame(w, pP);
            return true;
        }
        gl.deleteSync(w.gpuFence);
        w.gpuFence = null;
    }

    // 120 FPS adaptive batch controller: ignore idle gaps & preserve full throughput on 60Hz+ displays
    if (w.didComputePrevFrame && w.lastComputeFrameTime > 0) {
        const frameDt = now - w.lastComputeFrameTime;
        if (frameDt > 0 && frameDt < 200.0) {
            if (frameDt > 22.0) {
                w.adaptiveBatchScale = Math.max(0.25, w.adaptiveBatchScale * (16.0 / Math.min(frameDt, 80.0)));
            } else if (frameDt < 18.5) {
                w.adaptiveBatchScale = Math.min(1.5, w.adaptiveBatchScale * 1.15);
            }
        }
    }
    w.lastComputeFrameTime = now;
    w.didComputePrevFrame = false;

    const cssW = Math.max(1, Math.floor(pP?.width || w.canvas.clientWidth || 0));
    const cssH = Math.max(1, Math.floor(pP?.height || w.canvas.clientHeight || 0));
    if (cssW === 0 || cssH === 0) return false;

    const dispW = cssW;
    const dispH = cssH;

    // Single universal shader: compile once non-blockingly via KHR_parallel_shader_compile; never recompile on switches/edits
    if (!w.computeProg) {
        if (!w.pipeline.has('VM_UNIVERSAL') && !w.pipeline.isPending('VM_UNIVERSAL')) {
            w.pipeline.startCompile('VM_UNIVERSAL', VS_QUAD, buildUniversalComputeShader(), inspectProgramMetadata);
        }
        const readyProg = w.pipeline.poll('VM_UNIVERSAL');
        if (!readyProg) {
            scheduleWorkstationFrame(w, pP);
            return true;
        }
        w.computeProg = readyProg;
    }

    if (!w.compiled || expressionDirty) {
        w.compiled = compileStateToUnifiedExpression(state);
        workstationState.expr = w.compiled.label;
        expressionDirty = false;
    }

    if (w.canvas.width !== dispW || w.canvas.height !== dispH) {
        w.canvas.width = dispW;
        w.canvas.height = dispH;
        w.lastComputeSignature = '';
    }

    const maxTex = w.maxTex || 8192;
    const fboScaleCap = Math.min(workstationState.resScale, maxTex / Math.max(1, dispW, dispH));
    const fboW = Math.max(1, Math.floor(dispW * fboScaleCap));
    const fboH = Math.max(1, Math.floor(dispH * fboScaleCap));
    if (fbos.w !== fboW || fbos.h !== fboH || !fbos.stateA) {
        ensureWorkstationFBOs(w, fboW, fboH);
        w.lastComputeSignature = '';
    }

    const uboSig = buildUboSignature(w.compiled, state);
    const computeSig = buildComputeStateSignature(w.compiled, state, uboSig);
    const camSig = buildCameraSignature(pP);
    const styleSig = buildStyleSignature(state);

    if (computeSig !== w.lastComputeSignature) {
        w.lastComputeSignature = computeSig;
        w.lastCamSignature = camSig;
        invalidateWorkstationCompute(w, state, pP);
    } else if (camSig !== w.lastCamSignature) {
        w.lastCamSignature = camSig;
        invalidateWorkstationCompute(w, state, pP);
    }

    if (styleSig !== w.lastStyleSignature) {
        w.lastStyleSignature = styleSig;
        syncWorkstationStateFromCore(w, state);
        w.dirtyDisplay = true;
        w.liveUI.dirty_display = true;
    }

    if (!w.needSeedPass && w.remainingSteps <= 0 && w.pendingCompute) {
        startWorkstationComputeJob(w, state, pP);
    }

    const isBusyCompute = w.needSeedPass || w.remainingSteps > 0;
    let didGlWork = false;

    if (isBusyCompute && w.computeProg && w.compiled) {
        // Law 44, Law 54, Law 61 & Law 62: adaptive non-blocking progressive batch (1 full interactive batch per frame, zero partial-depth pumping)
        const baseBatch = w.compiled.batchSize;
        const batchCap = Math.max(1, Math.round(baseBatch * w.adaptiveBatchScale));
        const passIdx = w.needSeedPass ? 0 : 1;
        const chunk = Math.min(w.remainingSteps, batchCap);
        runWorkstationComputePass(
            w,
            passIdx,
            chunk,
            w.completedSteps,
            w.activeTotalSteps,
            w.activeComputeCam || syncBigIntCameraFromPlaneParams(pP),
            state,
            uboSig
        );
        const liveUI = w.liveUI;
        syncFromBendUI(w, bendEngine.live_ui_step_batch(liveUI, batchCap));
        didGlWork = true;
        w.didComputePrevFrame = true;

        if (w.remainingSteps <= 0) {
            // Law 13 & Law 43: atomic swap of the completed f^(N)(z) FBO into fbos.display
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
            w.liveUI.has_display = true;
            w.dirtyDisplay = true;
            w.liveUI.dirty_display = true;

            if (w.pendingCompute) {
                startWorkstationComputeJob(w, state, pP);
            }
        }
    }

    // Law 58: Bend-verified zero-blackout display presentation guard
    const liveUI = w.liveUI;
    const mustPresent = Boolean(bendEngine.live_ui_must_present(didGlWork, liveUI));
    if (mustPresent && (fbos.hasDisplay || w.completedSteps > 0)) {
        w.dirtyDisplay = false;
        liveUI.dirty_display = false;
        const latestComputeFbo = fbos.readIdx === 1 ? fbos.stateB : fbos.stateA;
        const stateFbo = fbos.hasDisplay ? fbos.display : latestComputeFbo;
        const state = workstationState;
        const activeSsaa = state.resScale;

        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.viewport(0, 0, dispW, dispH);
        gl.useProgram(w.displayProg.program);
        gl.bindVertexArray(w.vao);

        setProgramUniforms(gl, w.displayProg, {
            u_stateReTex: stateFbo.attachments[0],
            u_stateImTex: stateFbo.attachments[1],
            u_paletteLUT: w.paletteTex,
            u_resolution: [dispW, dispH],
            u_fboResolution: [fbos.w, fbos.h],
            u_zero: 0.0,
            u_zeroBits: 0,
            u_recurrenceMode: Number(bendEngine.live_ui_is_recurrence(workstationState.mode, workstationState.chainEnabled)),
            u_palette: workstationState.palette,
            u_paletteCount: domainPalettes.length,
            u_showModulus: workstationState.showModulus ? 1 : 0,
            u_showPhase: workstationState.showPhase ? 1 : 0,
            u_ssaa: activeSsaa,
            u_bcs: [workstationState.brightness, workstationState.contrast, workstationState.saturation]
        });
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.bindVertexArray(null);
    }

    if (didGlWork && typeof gl.fenceSync === 'function') {
        w.gpuFence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
        w.gpuFenceAt = now;
        gl.flush();
    }

    const stillRunning = w.needSeedPass || w.remainingSteps > 0 || w.pendingCompute || w.dirtyDisplay;
    if (stillRunning) {
        scheduleWorkstationFrame(w, pP);
    }

    return true;
}

export function renderPlanarDomainColoring(tCtxOrCanvas, pP = zPlaneParams) {
    synchronizePlanarDomainVisibility();
    const targetCanvas =
        tCtxOrCanvas && typeof tCtxOrCanvas.getContext === 'function'
            ? tCtxOrCanvas
            : tCtxOrCanvas?.canvas || context.zDomainColorCanvas;

    const w = ensureWorkstation(targetCanvas);
    if (!w) return false;
    return stepWorkstationFrame(w, pP);
}

// ============================================================================
// 5. UNIFIED CATMULL-ROM + FS_DISPLAY COLOR EVALUATOR (FOR PALETTE GUIDE & WHEEL)
// ============================================================================
function glslSmoothstep(edge0, edge1, x) {
    const t = Math.max(0.0, Math.min(1.0, (x - edge0) / (edge1 - edge0)));
    return t * t * (3.0 - 2.0 * t);
}

function evaluateCatmullRomPalette(paletteId, normPhase) {
    const stops = getDomainPaletteStops(paletteId);
    const rgbs = stops.length > 1 &&
        stops[0][0] === stops[stops.length - 1][0] &&
        stops[0][1] === stops[stops.length - 1][1] &&
        stops[0][2] === stops[stops.length - 1][2]
        ? stops.slice(0, -1)
        : stops;
    const N = rgbs.length;
    const wrapped = ((normPhase % 1.0) + 1.0) % 1.0;
    const u = wrapped * N;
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
