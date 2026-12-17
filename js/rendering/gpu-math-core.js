import bendEngine from './bend_engine.mjs';
import { state, getEffectiveChainCount } from '../store/state.js';
import { DOMAIN_DYNAMICS_MAX_CHAIN_LENGTH } from '../constants/domain-dynamics.js';
import { parseExpression } from '../math/expression/parser.js';
import {
    BC_OP,
    BC_LIMITS,
    compileAstToBytecode,
    compileStateToBytecode,
    compileRealPullbackToBytecode,
    compileDynamicAggregateToBytecode,
    bytecodeSignature,
    preprocessCustomExpression,
    unwrapGroup,
    getCallName,
    extractRealLiteral,
    isComplexBaseE,
    hasCustomBranchCut
} from '../math/expression/gpu-bytecode.js';
import {
    SPLIT_PIO2,
    SPLIT_PI,
    SPLIT_INV_TAU,
    SPLIT_LN2,
    SPLIT_LOG2E,
    reciprocalFactorial,
    splitDoubleToQS,
    syncBigIntCameraFromPlaneParams,
    computeCertifiedPrecisionTier
} from '../math/unified-camera.js';
import { computeTaylorSeriesCoefficients } from '../native/map-runtime.js';
import { generateDiscreteSource } from '../analysis/discrete-sources.js';
import { generateSequenceBindingSeries, synchronizeSequenceBindings } from '../analysis/sequence-bindings.js';

// ============================================================================
// UNIFIED 24/48/96-BIT QUAD-SINGLE GPU MATH CORE & PER-CONTEXT EVALUATORS
// Single GLSL source of truth backing Domain Coloring (PROFILE_DC),
// Dense Fields / Contours / Riemann / Real Plots / Manifolds / Raster Warp
// (PROFILE_FIELD), and Vector Fields / Particles / Streamlines (PROFILE_POINT_FLOW).
// Zero runtime shader string concatenation for expressions or dynamic aggregates.
// ============================================================================

export const VS_QUAD = `#version 300 es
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

  // Unrenormalized 4-Limb Product & Single-Renorm Fused Sum/Diff of Products
  void qs_mul_raw4(vec4 a, vec3 ah, vec3 al, vec4 b, vec3 bh, vec3 bl, out float p00, out float t1, out float t2, out float t3) {
    float e00;
    tp_fast(a.x, ah.x, al.x, b.x, bh.x, bl.x, p00, e00);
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

export const GLSL_DISPLAY_CORE = `
  ${GLSL_CDS_CORE}
  ${GLSL_QS_SINCOS}
  ${GLSL_CDS_LN_POW}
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

export const BC_UBO_OFF = Object.freeze({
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
export const BC_UBO_BYTES = BC_UBO_SLOT_COUNT * 4;

function buildStageVmDispatcherGLSL() {
    return `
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
        float x = abs(z.re.x);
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
            doMul = true; product = r1; mB = cqs(vec4(float(bK), 0.0, 0.0, 0.0), vec4(0.0));
            doAdd = true; sum = r4;
          } else if (bSub == 4) {
            doMul = true; product = r0; mB = r2;
            doAdd = true; sum = aux; aB = cqs(vec4(float(lift), 0.0, 0.0, 0.0), vec4(0.0));
          } else if (bSub == 5) {
            doRcp = true; unary = r3;
            doMul = true; product = r4;
            doAdd = true; sum = r2;
          } else {
            doMul = true; product = r1; mB = r5;
          }
        }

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
    }`;
}

function buildBytecodeVmGLSL(profile = 'PROFILE_DC') {
    const isExtended = profile !== 'PROFILE_DC';
    const seqArg = isExtended ? ', int seqIdx' : '';
    const extraLoads = isExtended ? `
          else if (load == ${BC_OP.PUSH_X}) acc = cqs(c_coord.re, vec4(0.0));
          else if (load == ${BC_OP.PUSH_Y}) acc = cqs(c_coord.im, vec4(0.0));
          else if (load == ${BC_OP.PUSH_SEQ_SLOT}) {
            vec4 sv = texelFetch(u_seqTex, ivec2(seqIdx, inst.w), 0);
            acc = cqs(vec4(sv.x, 0.0, 0.0, 0.0), vec4(sv.y, 0.0, 0.0, 0.0));
          }` : '';
    const binaryTest = isExtended
        ? `(op >= ${BC_OP.ADD} && op <= ${BC_OP.BESSEL_SERIES}) || op == ${BC_OP.PACK_COMPLEX}`
        : `op >= ${BC_OP.ADD} && op <= ${BC_OP.BESSEL_SERIES}`;
    const packComplexBranch = isExtended ? `
          else if (op == ${BC_OP.PACK_COMPLEX}) {
            acc = cqs(lhs.re, acc.re);
          }` : '';
    const extraCases = isExtended ? `
            case ${BC_OP.BRANCH_LN}: callStageOp = 9; postLnMode = 3; break;
            case ${BC_OP.BRANCH_SQRT}: callStageOp = 12; postLnMode = 4; break;
            case ${BC_OP.BRANCH_ASIN}: callStageOp = 10; postLnMode = 5; break;
            case ${BC_OP.BRANCH_ATAN}: callStageOp = 11; postLnMode = 6; break;
            case ${BC_OP.FACTORIAL_EXACT}: {
              if (abs(acc.im.x) < 1e-6 && acc.re.x >= 0.0 && acc.re.x <= 34.0 && abs(acc.re.x - round(acc.re.x)) < 1e-6) {
                int fn = int(round(acc.re.x));
                float fval = 1.0;
                for (int fk = 2; fk <= 34; fk++) {
                  if (fk > fn) break;
                  fval *= float(fk);
                }
                acc = cqs(vec4(fval, 0.0, 0.0, 0.0), vec4(0.0));
              } else {
                acc = cds_add_f(acc, 1.0);
                callStageOp = 16;
              }
              break;
            }` : '';
    const extraPostLn = isExtended ? `
          else if (postLnMode == 3) {
            float a0 = acc.im.x;
            float sh = 0.0;
            if (a0 > u_branchCutAngle) sh = -ceil((a0 - u_branchCutAngle) / TAU);
            else if (a0 <= u_branchCutAngle - TAU) sh = floor((u_branchCutAngle - a0) / TAU);
            float totalShift = sh + u_sheetIndex;
            if (totalShift != 0.0) acc.im = qs_add(acc.im, qs_mul_f(QS_TAU, totalShift));
          } else if (postLnMode == 4) {
            if (mod(abs(u_sheetIndex), 2.0) > 0.5) acc = cds_neg(acc);
          } else if (postLnMode == 5) {
            if (mod(abs(u_sheetIndex), 2.0) > 0.5) acc = cds_neg(acc);
            if (u_sheetIndex != 0.0) acc.re = qs_add(acc.re, qs_mul_f(QS_PI, u_sheetIndex));
          } else if (postLnMode == 6) {
            if (u_sheetIndex != 0.0) acc.re = qs_add(acc.re, qs_mul_f(QS_PI, u_sheetIndex));
          }` : '';

    return `
    cqs eval_bytecode_vm(cqs z_in, cqs c_coord, int stepInCycle${seqArg}) {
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

        int load = inst.z & 255;
        int depth = inst.z >> 8;
        bool binary = ${binaryTest};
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
          }${extraLoads}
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
          }${packComplexBranch} else {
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
            }${extraCases}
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
          }${extraPostLn}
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

// Single-Call-Site Universal 24/48/96-Bit Compute Shader Builder
// PROFILE_DC         : Strict Domain Coloring shader (<= 21,482 inlined statements, 0 overhead)
// PROFILE_FIELD      : Universal Dense Field evaluator (Contours, Riemann, Real Plots, Manifolds, Raster Warp)
// PROFILE_POINT_FLOW : Universal Point & RK2 Flow evaluator (Vector Fields, Ping-Pong Particles, Lockstep Streamlines)
export function buildUniversalComputeShader(profile = 'PROFILE_DC') {
    const vmDispatcherGLSL = `${buildStageVmDispatcherGLSL()}
    ${buildBytecodeVmGLSL(profile)}`;

    const isField = profile === 'PROFILE_FIELD';
    const isPointFlow = profile === 'PROFILE_POINT_FLOW';

    const baseBody = (isField || isPointFlow)
        ? `int nTerms = (u_aggMode == 0) ? 1 : max(0, u_seqLen);
      cqs agg = cqs(vec4(0.0), vec4(0.0));
      if (u_aggMode == 2) { agg = cqs(QS_ONE, vec4(0.0)); }
      int tLim = nTerms + int(u_zero);
      for (int si = 0; si < tLim; si++) {
        cqs termVal = eval_bytecode_vm(z, c_coord, stepInCycle, si);
        if (u_aggMode == 0) return termVal;
        if (cds_invalid(termVal)) {
          if (u_aggSkipInvalid == 1) continue;
          return cqs(vec4(0.0 / u_zero), vec4(0.0 / u_zero));
        }
        if (u_aggMode == 2) {
          agg = cds_mul(agg, termVal);
        } else {
          agg = cds_add(agg, termVal);
        }
      }
      return agg;`
        : `return eval_bytecode_vm(z, c_coord, stepInCycle);`;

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

    const profileUniforms = isField ? `
    uniform highp sampler2D u_seqTex;
    uniform int u_seqLen;
    uniform int u_aggMode;
    uniform int u_aggSkipInvalid;
    uniform float u_sheetIndex;
    uniform int u_useBigCamera;
    uniform int u_gridMode;
    uniform vec2 u_bigAspect;
    uniform vec4 u_fieldBounds;` : (isPointFlow ? `
    uniform highp sampler2D u_seqTex;
    uniform highp sampler2D u_pointTex;
    uniform int u_seqLen;
    uniform int u_aggMode;
    uniform int u_aggSkipInvalid;
    uniform float u_sheetIndex;
    uniform int u_flowOp;
    uniform int u_vfMode;
    uniform int u_isParticle;
    uniform float u_stepSize;
    uniform float u_flowDir;
    uniform float u_lifeDecay;
    uniform float u_respawnFrame;
    uniform vec4 u_flowBounds;` : '');

    if (isPointFlow) {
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
    uniform int u_totalSteps;
    uniform int u_outerChainCount;
    uniform int u_useChainSeed;
    uniform vec4 u_chainSeedReQS;
    uniform vec4 u_chainSeedImQS;
    uniform float u_branchCutAngle;
    ${profileUniforms}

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

    vec2 hash23(vec3 p3) {
      p3 = fract(p3 * vec3(0.1031, 0.1030, 0.0973));
      p3 += dot(p3, p3.yzx + 33.33);
      return fract((p3.xx + p3.yz) * p3.zy);
    }

    vec3 postprocess_flow_vector(cqs val) {
      if (cds_invalid(val)) return vec3(0.0, 0.0, -1.0);
      vec2 v = vec2(val.re.x, val.im.x);
      if (u_vfMode == 1) {
        v.y = -v.y;
      } else if (u_vfMode == 2) {
        float d = dot(v, v);
        if (d < 1e-24) return vec3(0.0, 0.0, -1.0);
        v = vec2(v.x, -v.y) / d;
      }
      float mag = length(v);
      if (!isinf(mag) && !isnan(mag)) return vec3(v, mag);
      return vec3(0.0, 0.0, -1.0);
    }

    void main() {
      ivec2 px = ivec2(gl_FragCoord.xy);
      vec4 pt = texelFetch(u_pointTex, px, 0);
      float life = pt.z;
      float seed = pt.w;
      vec2 z0 = pt.xy;
      float padX = (u_flowBounds.z - u_flowBounds.x) * 0.15;
      float padY = (u_flowBounds.w - u_flowBounds.y) * 0.15;
      bool outOfBounds = z0.x < u_flowBounds.x - padX || z0.x > u_flowBounds.z + padX ||
                         z0.y < u_flowBounds.y - padY || z0.y > u_flowBounds.w + padY;
      bool validIn = (u_isParticle == 1) || (seed > 0.5);
      if (u_flowOp == 2 && u_isParticle == 0 && !validIn) {
        outRe = vec4(z0, 0.0, 0.0);
        outIm = vec4(z0, 0.0, 0.0);
        return;
      }

      // Single-site eval_full loop: 1 pass for flowOp 0/1, up to 2 passes for RK2 (flowOp == 2)
      int maxRkPasses = (u_flowOp == 2) ? (outOfBounds ? 0 : 2) : 1;
      vec2 evalPt = z0;
      vec2 z1 = z0;
      float speed = 0.0;
      bool ok = !outOfBounds;
      cqs lastVal = cqs(vec4(0.0), vec4(0.0));
      vec3 lastVec = vec3(0.0, 0.0, -1.0);

      int rkLim = maxRkPasses + int(u_zero);
      for (int rk = 0; rk < rkLim; rk++) {
        cqs c_coord = cqs(vec4(evalPt.x, 0.0, 0.0, 0.0), vec4(evalPt.y, 0.0, 0.0, 0.0));
        cqs w0 = c_coord;
        if (u_useChainSeed == 1) { w0 = cqs(u_chainSeedReQS, u_chainSeedImQS); }
        lastVal = eval_full(w0, c_coord, 0, max(1, u_totalSteps));
        if (u_flowOp == 0) break;
        lastVec = postprocess_flow_vector(lastVal);
        if (u_flowOp == 1) break;
        if (rk == 0) {
          if (lastVec.z > 1e-12) {
            speed = lastVec.z;
            vec2 u1 = (lastVec.xy / lastVec.z) * u_flowDir;
            evalPt = z0 + 0.5 * u_stepSize * u1;
          } else {
            ok = false;
            break;
          }
        } else {
          if (lastVec.z > 1e-12) {
            vec2 u2 = (lastVec.xy / lastVec.z) * u_flowDir;
            z1 = z0 + u_stepSize * u2;
            speed = lastVec.z;
          } else {
            ok = false;
          }
        }
      }

      if (u_flowOp == 0) {
        float valid = cds_invalid(lastVal) ? 0.0 : 1.0;
        float mag = valid > 0.5 ? length(vec2(lastVal.re.x, lastVal.im.x)) : 0.0;
        outRe = vec4(lastVal.re.x, lastVal.im.x, valid, mag);
        outIm = vec4(lastVal.re.y, lastVal.im.y, pt.z, pt.w);
        return;
      }
      if (u_flowOp == 1) {
        float valid = (lastVec.z >= 0.0) ? 1.0 : 0.0;
        outRe = vec4(lastVec.x, lastVec.y, max(0.0, lastVec.z), valid);
        outIm = pt;
        return;
      }
      if (u_isParticle == 1) {
        life -= u_lifeDecay;
        bool oobNext = z1.x < u_flowBounds.x - padX || z1.x > u_flowBounds.z + padX ||
                       z1.y < u_flowBounds.y - padY || z1.y > u_flowBounds.w + padY;
        if (!ok || oobNext || life <= 0.0) {
          vec2 rnd = hash23(vec3(gl_FragCoord.xy, seed * 91.7 + u_respawnFrame * 13.37));
          z1 = mix(u_flowBounds.xy, u_flowBounds.zw, rnd);
          life = 0.6 + 0.4 * fract(rnd.x * 17.3 + rnd.y * 7.1);
          speed = 0.0;
        }
        outRe = vec4(z1, life, seed);
        outIm = vec4(z0, speed, ok ? 1.0 : 0.0);
        return;
      }
      bool oobNext = z1.x < u_flowBounds.x - padX || z1.x > u_flowBounds.z + padX ||
                     z1.y < u_flowBounds.y - padY || z1.y > u_flowBounds.w + padY;
      float nextValid = (ok && !oobNext) ? 1.0 : 0.0;
      outRe = vec4(z1, speed, nextValid);
      outIm = vec4(z0, speed, nextValid);
    }
    `;
    }

    const coordComputeGLSL = isField
        ? `if (u_useBigCamera == 1) {
          vec2 uv = (u_gridMode == 1)
            ? ((floor(gl_FragCoord.xy) / max(vec2(1.0), u_resolution - vec2(1.0)) - 0.5) * u_bigAspect)
            : ((gl_FragCoord.xy + u_sampleOrigin - 0.5 * u_resolution) / min(u_resolution.x, u_resolution.y));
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
        } else {
          vec2 t;
          if (u_gridMode == 1) {
            t = floor(gl_FragCoord.xy) / max(vec2(1.0), u_resolution - vec2(1.0));
          } else {
            t = gl_FragCoord.xy / max(vec2(1.0), u_resolution);
          }
          float cx = mix(u_fieldBounds.x, u_fieldBounds.z, t.x);
          float cy = mix(u_fieldBounds.y, u_fieldBounds.w, t.y);
          c_coord = cqs(vec4(cx, 0.0, 0.0, 0.0), vec4(cy, 0.0, 0.0, 0.0));
        }`
        : `vec2 uv = (gl_FragCoord.xy + u_sampleOrigin - 0.5 * u_resolution) / min(u_resolution.x, u_resolution.y);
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
        }`;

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
    ${profileUniforms}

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
        if (w.re.w >= 1e30) {
          float rw = (u_canMirrorTag == 1) ? 2e30 : 1e30;
          ${isField ? 'if (u_recurrenceMode == 0 && (u_completedSteps + u_batchSteps) >= u_totalSteps && !isnan(w.re.x) && !isinf(w.re.x)) rw = 0.0;' : ''}
          outRe = vec4(w.re.xyz, rw);
          outIm = w.im;
          return;
        }
      }
      if (u_passIndex == 0 || u_bcMeta.w == 1) {
        ${coordComputeGLSL}
        if (u_passIndex == 0) {
          if (u_useChainSeed == 1) {
            w = cqs(u_chainSeedReQS, u_chainSeedImQS);
          } else {
            w = c_coord;
          }
        }
      }

      float prevDiff2 = (u_passIndex > 0 && u_recurrenceMode == 2) ? max(1e-20, w.im.w) : 1.0;
      if (u_passIndex > 0 && u_recurrenceMode == 2) w.im.w = 0.0;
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
          if (isnan(w.re.x) || isnan(w.im.x) || isinf(w.re.x) || isinf(w.im.x)) w.re.w = 1e30;
          break;
        }

        if (u_recurrenceMode == 1) {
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
            w = cqs(vec4(R * cos(phi), 0.0, 0.0, 1e30), vec4(R * sin(phi), 0.0, 0.0, ${isField ? 'nu' : '0.0'}));
            break;
          }
          w = wNext;
        } else if (u_recurrenceMode == 2) {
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
            w = cqs(vec4(R * cos(phi), 0.0, 0.0, 1e30), vec4(R * sin(phi), ${isField ? 'wNext.re.x, wNext.im.x, nu' : '0.0, 0.0, 0.0'}));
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

      if (u_recurrenceMode == 2 && w.re.w < 1e30) w.im.w = prevDiff2;
      ${isField ? 'if (u_recurrenceMode == 0 && (u_completedSteps + u_batchSteps) >= u_totalSteps && w.re.w >= 1e29 && !isnan(w.re.x) && !isinf(w.re.x)) w.re.w = 0.0;' : ''}
      outRe = w.re;
      outIm = w.im;
    }
  `;
}

// ============================================================================
// UNIFIED STATE / EXPRESSION / DYNAMIC AGGREGATE COMPILATION
// ============================================================================

export function getBendRecurrenceMode(runtimeState) {
    if (!runtimeState?.chainingEnabled) return 0;
    const mode = runtimeState.orbitColoringMode;
    if (mode === 'escape') return 1;
    if (mode === 'attractor') return 2;
    return 0;
}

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

function isDynamicAggregateState(runtimeState) {
    const d = runtimeState?.dynamicPlotting;
    return Boolean(d?.enabled && d.mode === 'aggregate' && (d.reduction?.kind === 'sum' || d.reduction?.kind === 'product'));
}

function buildDynamicSequenceData(runtimeState) {
    const d = runtimeState?.dynamicPlotting;
    if (!isDynamicAggregateState(runtimeState)) return null;
    const rawSrc = d.source;
    const src = generateDiscreteSource({
        ...rawSrc,
        ...(Array.isArray(rawSrc?.points) ? { points: rawSrc.points.slice() } : {})
    });
    const limit = Math.max(0, Math.min(src.records.length, Math.floor(Number(d.playback?.visibleCount ?? src.records.length))));
    const records = src.records.slice(0, limit);
    const bindings = d.term?.kind === 'expression'
        ? synchronizeSequenceBindings(d.term.expression, d.term.bindings ?? [])
        : [];
    const bindingResult = generateSequenceBindingSeries(bindings, records.length, {
        aggregateParameter: d.aggregateParameter
    });
    const program = compileDynamicAggregateToBytecode({
        pointExpression: d.pointExpression,
        term: d.term,
        bindings,
        reduction: d.reduction,
        selectedFunction: d.selectedFunction || runtimeState.currentFunction
    }, runtimeState, { sheetAware: Boolean(runtimeState._sheetAware) });

    const rows = program.sequenceRows.length;
    const cols = Math.max(1, records.length);
    const texData = new Float32Array(cols * rows * 4);
    for (let i = 0; i < records.length; i++) {
        const dv = records[i].domainValue;
        texData[i * 4] = Number(dv?.re) || 0;
        texData[i * 4 + 1] = Number(dv?.im) || 0;
    }
    for (let r = 1; r < rows; r++) {
        const sym = program.sequenceRows[r];
        const arr = bindingResult.series[sym] || [];
        const base = r * cols * 4;
        for (let i = 0; i < records.length; i++) {
            const v = arr[i];
            texData[base + i * 4] = Number(v?.re) || 0;
            texData[base + i * 4 + 1] = Number(v?.im) || 0;
        }
    }
    return {
        program,
        texData,
        width: cols,
        height: rows,
        seqLen: records.length,
        aggMode: program.reductionKind === 'product' ? 2 : 1,
        skipInvalid: program.skipInvalid ? 1 : 0
    };
}

export function compileStateToUnifiedExpression(runtimeState = state, options = {}) {
    const sheetAware = Boolean(options.sheetAware);
    const allowDynamic = Boolean(options.allowDynamic && isDynamicAggregateState(runtimeState));
    const isDerivative = runtimeState?.mapPresentation === 'derivative';

    if (allowDynamic) {
        const dyn = buildDynamicSequenceData({ ...runtimeState, _sheetAware: sheetAware });
        return {
            label: `dynamic(${dyn.aggMode === 2 ? 'prod' : 'sum'}, ${dyn.seqLen})`,
            outerChainFn: null,
            outerChainCount: 1,
            outerPowExp: 1,
            numInnerStages: 0,
            innerStageOps: [],
            innerStageCounts: [],
            innerStagePows: [],
            vmOuterOp: 0,
            vmProgramKey: 'VM_UNIVERSAL',
            evalMode: 1,
            bytecode: dyn.program,
            taylorCoeffs: null,
            taylorActive: false,
            dynamicAggregate: dyn,
            isDerivative,
            isHeavy: Boolean(dyn.program.isHeavy) || dyn.seqLen > 32,
            astWeight: Math.max(1, Math.min(32, Math.ceil(dyn.seqLen / 8)))
        };
    }

    const fnKey = runtimeState?.currentFunction || 'cos';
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
        taylorCoeffs = computeTaylorSeriesCoefficients(fnKey, center, order);
        if (!Array.isArray(taylorCoeffs) || taylorCoeffs.length === 0) {
            throw new Error(`Taylor series coefficients unavailable for ${fnKey} at order ${order}.`);
        }
        label = `taylor(${fnKey}, ${order})`;
    } else if (!sheetAware && fnKey === 'algebraic_chaining') {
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
    } else if (!sheetAware && isStandardChainablePrim(fnKey, runtimeState)) {
        outerChainFn = resolveChainableOp(fnKey, runtimeState);
    }

    const vmOuterOp = outerChainFn ? (STAGE_OP_IDS[outerChainFn] || 0) : 0;
    const useTape = !sheetAware && isPureStageTape(vmOuterOp, numInnerStages, innerStageOps, true, outerPowExp);
    const taylorActive = Boolean(runtimeState?.taylorSeriesEnabled && Array.isArray(taylorCoeffs) && taylorCoeffs.length > 0);
    const bytecode = useTape
        ? null
        : compileStateToBytecode(runtimeState, { taylorActive, lowerConfiguredOps: true, sheetAware });
    const evalMode = useTape ? 0 : 1;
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
        dynamicAggregate: null,
        isDerivative,
        isHeavy,
        astWeight
    };
}

// ============================================================================
// SHARED WEBGL2 PROGRAM / UBO / INTEGER-LOGS HELPERS
// ============================================================================

export function inspectProgramMetadata(gl, program) {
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

export function setProgramUniforms(gl, progInfo, uniforms) {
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

function writeQsIntoF32(target, offset, val) {
    const qs = splitDoubleToQS(val);
    target[offset] = qs[0];
    target[offset + 1] = qs[1];
    target[offset + 2] = qs[2];
    target[offset + 3] = qs[3];
}

function isLoadOpcode(op) {
    return (op >= BC_OP.PUSH_Z && op <= BC_OP.DUP)
        || op === BC_OP.PUSH_X
        || op === BC_OP.PUSH_Y
        || op === BC_OP.PUSH_SEQ_SLOT
        || op === BC_OP.PUSH_POINT_REG;
}

function isBinaryPopOpcode(op) {
    return (op >= BC_OP.ADD && op <= BC_OP.BESSEL_SERIES) || op === BC_OP.PACK_COMPLEX;
}

export function packBytecodeUboBuffer(bcUboI32, bcUboF32, compiled, runtimeState) {
    const bc = compiled.bytecode;
    bcUboI32[BC_UBO_OFF.META + 1] = bc ? 0 : compiled.numInnerStages;
    bcUboI32[BC_UBO_OFF.META + 2] = Number(Boolean(compiled.isDerivative));
    bcUboI32[BC_UBO_OFF.META + 3] = Number(Boolean(bc?.usesC));

    if (!bc) {
        const n = compiled.numInnerStages;
        if (n >= BC_LIMITS.MAX_OPS) throw new RangeError('Too many VM stages');
        bcUboI32[BC_UBO_OFF.META] = n + 1;
        for (let i = 0; i < n; i++) {
            bcUboI32.set([
                compiled.innerStageOps[i], compiled.innerStageCounts[i], 0, compiled.innerStagePows[i]
            ], BC_UBO_OFF.INSTR + i * 4);
        }
        bcUboI32.set([compiled.vmOuterOp, 1, 0, compiled.outerPowExp], BC_UBO_OFF.INSTR + n * 4);
        return { partialIntCount: BC_UBO_OFF.INSTR + (n + 1) * 4 };
    }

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

    let pc = 0, depth = 0;
    for (let i = 0; i < bc.opCount; i++) {
        const base = BC_UBO_OFF.INSTR + pc++ * 4;
        const load = isLoadOpcode(bc.ops[i]);
        bcUboI32[base + 2] = (depth << 8) | (load ? bc.ops[i] : 0);
        bcUboI32[base + 3] = load ? bc.args[i] : 0;
        const next = bc.ops[i + 1];
        const fuse = load && i + 1 < bc.opCount && !isLoadOpcode(next);
        if (fuse) i++;
        const op = load && !fuse ? BC_OP.NOP : bc.ops[i];
        bcUboI32[base] = op;
        bcUboI32[base + 1] = bc.args[i];
        if (load) depth++;
        if (op === BC_OP.STORE_Z_REG || op === BC_OP.STORE_POINT_REG || isBinaryPopOpcode(op)) depth--;
    }
    bcUboI32[BC_UBO_OFF.META] = pc;
    for (let i = 0; i < bc.constCount; i++) {
        writeQsIntoF32(bcUboF32, BC_UBO_OFF.CONST_RE + i * 4, bc.constRe[i]);
        writeQsIntoF32(bcUboF32, BC_UBO_OFF.CONST_IM + i * 4, bc.constIm[i]);
    }
    return { partialIntCount: 0 };
}

export function buildUboSignature(compiled, runtimeState) {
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
    const polyDeg = Math.max(0, Math.min(BC_LIMITS.MAX_POLY_DEGREE, Math.floor(Number(runtimeState?.polynomialN ?? 0))));
    const polySig = (runtimeState?.polynomialCoeffs || []).slice(0, polyDeg + 1).map(c => `${c?.re ?? 0},${c?.im ?? 0}`).join(';');
    return `d:${isDeriv}|bc:${bcSig}|pl:${polyDeg}:${polySig}`;
}

export function createQuadVAO(gl) {
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    const vbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);
    return { vao, vbo };
}

export function compileWebGL2ProgramSync(gl, vsSrc, fsSrc) {
    const vs = gl.createShader(gl.VERTEX_SHADER);
    gl.shaderSource(vs, vsSrc);
    gl.compileShader(vs);
    if (!gl.getShaderParameter(vs, gl.COMPILE_STATUS)) {
        const log = gl.getShaderInfoLog(vs) || 'Vertex shader compilation failed.';
        gl.deleteShader(vs);
        throw new Error(log);
    }
    const fs = gl.createShader(gl.FRAGMENT_SHADER);
    gl.shaderSource(fs, fsSrc);
    gl.compileShader(fs);
    if (!gl.getShaderParameter(fs, gl.COMPILE_STATUS)) {
        const log = gl.getShaderInfoLog(fs) || 'Fragment shader compilation failed.';
        gl.deleteShader(vs);
        gl.deleteShader(fs);
        throw new Error(log);
    }
    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
        const log = gl.getProgramInfoLog(prog) || 'Program link failed.';
        gl.deleteProgram(prog);
        throw new Error(log);
    }
    return inspectProgramMetadata(gl, prog);
}

export function createFBO2Attachments(gl, w, h) {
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

export function resizeFBO2Attachments(gl, fbo, w, h) {
    for (let i = 0; i < 2; i++) {
        gl.bindTexture(gl.TEXTURE_2D, fbo.attachments[i]);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, w, h, 0, gl.RGBA, gl.FLOAT, null);
    }
    fbo.width = w;
    fbo.height = h;
}

export function deleteFBO2Attachments(gl, fbo) {
    if (!gl || !fbo) return;
    if (Array.isArray(fbo.attachments)) {
        for (const tex of fbo.attachments) if (tex) gl.deleteTexture(tex);
    }
    if (fbo.framebuffer) gl.deleteFramebuffer(fbo.framebuffer);
}

function buildIntegerLogsTexture(gl, dummyTex = null) {
    // Compute exact 96-bit QS limbs for ln(1..64) across all 3 tiers once on CPU
    // (pure deterministic constant table — works in any WebGL2 context without needing a bootstrap shader draw!)
    const data = new Float32Array(64 * 3 * 4);
    for (let k = 1; k <= 64; k++) {
        const val = Math.log(k);
        const qs = splitDoubleToQS(val);
        // Tier 0 (FP32)
        const i0 = (0 * 64 + (k - 1)) * 4;
        data[i0] = qs[0];
        // Tier 1 (DF48)
        const i1 = (1 * 64 + (k - 1)) * 4;
        data[i1] = qs[0];
        data[i1 + 1] = qs[1];
        // Tier 2 (QS96)
        const i2 = (2 * 64 + (k - 1)) * 4;
        data[i2] = qs[0];
        data[i2 + 1] = qs[1];
        data[i2 + 2] = qs[2];
        data[i2 + 3] = qs[3];
    }
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, 64, 3, 0, gl.RGBA, gl.FLOAT, data);
    if (dummyTex) gl.bindTexture(gl.TEXTURE_2D, dummyTex);
    return tex;
}

// ============================================================================
// PER-CONTEXT REUSABLE WEBGL2 EVALUATORS
// ============================================================================

export class GpuFieldEvaluator {
    constructor(gl) {
        if (!gl) throw new Error('GpuFieldEvaluator requires a WebGL2 rendering context.');
        this.gl = gl;
        const floatExt = gl.getExtension('EXT_color_buffer_float');
        if (!floatExt) throw new Error('GpuFieldEvaluator requires EXT_color_buffer_float.');
        gl.getExtension('OES_texture_float_linear');

        const { vao, vbo } = createQuadVAO(gl);
        this.vao = vao;
        this.vbo = vbo;
        this.program = compileWebGL2ProgramSync(gl, VS_QUAD, buildUniversalComputeShader('PROFILE_FIELD'));
        this.integerLogs = buildIntegerLogsTexture(gl);

        this.bcUbo = gl.createBuffer();
        this.bcUboBuf = new ArrayBuffer(BC_UBO_BYTES);
        this.bcUboI32 = new Int32Array(this.bcUboBuf);
        this.bcUboF32 = new Float32Array(this.bcUboBuf);
        gl.bindBufferBase(gl.UNIFORM_BUFFER, 0, this.bcUbo);
        gl.bufferData(gl.UNIFORM_BUFFER, this.bcUboBuf, gl.DYNAMIC_DRAW);

        // 1x1 dummy / sequence texture
        this.seqTex = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, this.seqTex);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, 1, 1, 0, gl.RGBA, gl.FLOAT, new Float32Array(4));

        this.fboA = null;
        this.fboB = null;
        this.width = 0;
        this.height = 0;
        this.lastUboSig = '';
    }

    ensureSize(w, h) {
        const tw = Math.max(1, Math.floor(w));
        const th = Math.max(1, Math.floor(h));
        if (this.width === tw && this.height === th && this.fboA && this.fboB) return;
        const { gl } = this;
        if (this.fboA && this.fboB) {
            resizeFBO2Attachments(gl, this.fboA, tw, th);
            resizeFBO2Attachments(gl, this.fboB, tw, th);
        } else {
            this.fboA = createFBO2Attachments(gl, tw, th);
            this.fboB = createFBO2Attachments(gl, tw, th);
        }
        this.width = tw;
        this.height = th;
    }

    uploadSequence(dyn) {
        if (!dyn) return;
        const { gl } = this;
        gl.bindTexture(gl.TEXTURE_2D, this.seqTex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, dyn.width, dyn.height, 0, gl.RGBA, gl.FLOAT, dyn.texData);
    }

    evaluate({
        width,
        height,
        compiled,
        runtimeState = state,
        planeParams = null,
        bounds = null,
        gridMode = 0,
        sheetIndex = 0,
        chainCount = null,
        recurrenceMode = null,
        precisionTier = null,
        allowFastTier0 = true,
        targetFbo = null,
        initialFbo = null
    }) {
        const { gl } = this;
        this.ensureSize(width, height);

        const dyn = compiled.dynamicAggregate || null;
        if (dyn) this.uploadSequence(dyn);

        const uboSig = buildUboSignature(compiled, runtimeState);
        if (uboSig !== this.lastUboSig) {
            const { partialIntCount } = packBytecodeUboBuffer(this.bcUboI32, this.bcUboF32, compiled, runtimeState);
            gl.bindBufferBase(gl.UNIFORM_BUFFER, 0, this.bcUbo);
            if (partialIntCount > 0) {
                gl.bufferSubData(gl.UNIFORM_BUFFER, 0, this.bcUboI32, 0, partialIntCount);
            } else {
                gl.bufferSubData(gl.UNIFORM_BUFFER, 0, this.bcUboBuf);
            }
            this.lastUboSig = uboSig;
        } else {
            gl.bindBufferBase(gl.UNIFORM_BUFFER, 0, this.bcUbo);
        }

        const outerMul = Math.max(1, compiled.outerChainCount ?? 1);
        const effCount = chainCount !== null
            ? Math.max(1, Math.floor(chainCount))
            : (dyn ? 1 : getEffectiveChainCount(runtimeState));
        const totalSteps = effCount * outerMul;
        const recMode = recurrenceMode !== null ? recurrenceMode : getBendRecurrenceMode(runtimeState);

        const useBigCamera = Boolean(planeParams && !bounds);
        const camUniforms = useBigCamera
            ? syncBigIntCameraFromPlaneParams(planeParams)
            : { centerReQS: [0, 0, 0, 0], centerImQS: [0, 0, 0, 0], scaleQS: [1, 0, 0, 0] };

        const tier = precisionTier !== null
            ? precisionTier
            : (useBigCamera
                ? computeCertifiedPrecisionTier(planeParams, compiled, runtimeState, Math.max(width, height), effCount, allowFastTier0)
                : (compiled.isDerivative ? 1 : 0));

        const useChainSeed = (!dyn && runtimeState?.chainingEnabled && runtimeState?.chainingMode === 'zero_seed') ? 1 : 0;
        const seedRe = Number(runtimeState?.chainSeed?.re) || 0;
        const seedIm = Number(runtimeState?.chainSeed?.im) || 0;
        const branchCutAngle = Number.isFinite(Number(runtimeState?.branchCutAngle)) ? Number(runtimeState.branchCutAngle) : Math.PI;

        const batchCap = Number(bendEngine.live_ui_certified_batch_cap(1, compiled.isHeavy ? 1 : 0, tier));
        const maxStepsPerPass = compiled.isDerivative && recMode === 0 ? totalSteps : Math.max(1, batchCap);

        gl.disable(gl.DEPTH_TEST);
        gl.disable(gl.STENCIL_TEST);
        gl.disable(gl.BLEND);
        gl.disable(gl.CULL_FACE);
        gl.disable(gl.SCISSOR_TEST);
        gl.colorMask(true, true, true, true);
        gl.useProgram(this.program.program);
        gl.bindVertexArray(this.vao);

        const pw = Math.max(1, Number(planeParams?.width) || this.width);
        const ph = Math.max(1, Number(planeParams?.height) || this.height);
        const pMin = Math.min(pw, ph);
        setProgramUniforms(gl, this.program, {
            u_resolution: [this.width, this.height],
            u_sampleOrigin: [0, 0],
            u_centerReQS: camUniforms.centerReQS,
            u_centerImQS: camUniforms.centerImQS,
            u_scaleQS: camUniforms.scaleQS,
            u_useBigCamera: useBigCamera ? 1 : 0,
            u_gridMode: gridMode,
            u_bigAspect: [pw / pMin, ph / pMin],
            u_fieldBounds: bounds || [-2, -2, 2, 2],
            u_sheetIndex: Number(sheetIndex) || 0,
            u_seqTex: this.seqTex,
            u_seqLen: dyn ? dyn.seqLen : 0,
            u_aggMode: dyn ? dyn.aggMode : 0,
            u_aggSkipInvalid: dyn ? dyn.skipInvalid : 0,
            u_zero: 0.0,
            u_zeroBits: 0,
            u_precisionTier: tier,
            u_totalSteps: totalSteps,
            u_recurrenceMode: Number(bendEngine.live_ui_is_recurrence(recMode, effCount > 1)),
            u_outerChainCount: outerMul,
            u_outerPowExp: compiled.outerPowExp ?? 1,
            u_useChainSeed: useChainSeed,
            u_chainSeedReQS: splitDoubleToQS(seedRe),
            u_chainSeedImQS: splitDoubleToQS(seedIm),
            u_branchCutAngle: branchCutAngle,
            u_canMirrorTag: 0,
            u_integerLogs: this.integerLogs
        });

        let readFbo = initialFbo || this.fboA;
        let writeFbo = (initialFbo === this.fboB) ? this.fboA : this.fboB;
        let completed = 0;
        let passIndex = initialFbo ? 1 : 0;
        while (completed < totalSteps) {
            const chunk = Math.min(totalSteps - completed, maxStepsPerPass);
            const isLast = (completed + chunk) >= totalSteps;
            const dst = (isLast && targetFbo) ? targetFbo : writeFbo;
            gl.bindFramebuffer(gl.FRAMEBUFFER, dst.framebuffer);
            gl.viewport(0, 0, this.width, this.height);
            gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
            setProgramUniforms(gl, this.program, {
                u_prevRe: readFbo.attachments[0],
                u_prevIm: readFbo.attachments[1],
                u_passIndex: passIndex,
                u_batchSteps: chunk,
                u_completedSteps: completed
            });
            gl.drawArrays(gl.TRIANGLES, 0, 3);
            completed += chunk;
            passIndex++;
            if (!isLast) {
                const tmp = readFbo;
                readFbo = writeFbo;
                writeFbo = tmp;
            }
        }

        const outFbo = targetFbo || writeFbo;
        gl.bindVertexArray(null);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        return {
            fbo: outFbo,
            reTex: outFbo.attachments[0],
            imTex: outFbo.attachments[1],
            width: this.width,
            height: this.height,
            precisionTier: tier
        };
    }

    dispose() {
        const { gl } = this;
        if (!gl || gl.isContextLost()) return;
        deleteFBO2Attachments(gl, this.fboA);
        deleteFBO2Attachments(gl, this.fboB);
        if (this.program?.program) gl.deleteProgram(this.program.program);
        if (this.integerLogs) gl.deleteTexture(this.integerLogs);
        if (this.seqTex) gl.deleteTexture(this.seqTex);
        if (this.bcUbo) gl.deleteBuffer(this.bcUbo);
        if (this.vbo) gl.deleteBuffer(this.vbo);
        if (this.vao) gl.deleteVertexArray(this.vao);
        this.fboA = this.fboB = null;
    }
}

export function evaluateRealPullbackField(fieldEvaluator, {
    width,
    height,
    uExpr = 'x',
    vExpr = 'y',
    runtimeState = state,
    planeParams = null,
    bounds = null,
    gridMode = 0,
    targetFbo = null,
    allowFastTier0 = true
}) {
    const uTrim = String(uExpr ?? 'x').trim();
    const vTrim = String(vExpr ?? 'y').trim();
    const compiledFn = compileStateToUnifiedExpression(runtimeState, { allowDynamic: true });

    // Default identity pullback z = x + i*y runs directly through PROFILE_FIELD in 1 pass
    if (uTrim === 'x' && vTrim === 'y') {
        return fieldEvaluator.evaluate({
            width,
            height,
            compiled: compiledFn,
            runtimeState,
            planeParams,
            bounds,
            gridMode,
            recurrenceMode: 0,
            allowFastTier0,
            targetFbo
        });
    }

    // Pass A: evaluate pullback z_in = u(x, y) + i*v(x, y) at full camera precision
    const pullbackBc = compileRealPullbackToBytecode(uTrim, vTrim, runtimeState, { includeActiveFunction: false });
    const compiledPullback = {
        label: `pullback(${uTrim},${vTrim})`,
        outerChainFn: null,
        outerChainCount: 1,
        outerPowExp: 1,
        numInnerStages: 0,
        innerStageOps: [],
        innerStageCounts: [],
        innerStagePows: [],
        vmOuterOp: 0,
        vmProgramKey: 'VM_UNIVERSAL',
        evalMode: 1,
        bytecode: pullbackBc,
        taylorCoeffs: null,
        taylorActive: false,
        dynamicAggregate: null,
        isDerivative: false,
        isHeavy: Boolean(pullbackBc.isHeavy),
        astWeight: Math.max(1, Math.ceil(pullbackBc.opCount / 4))
    };

    const isIdentityTarget = !compiledFn.dynamicAggregate && !compiledFn.taylorActive &&
        !compiledFn.isDerivative && runtimeState?.currentFunction === 'identity' &&
        getEffectiveChainCount(runtimeState) === 1;

    const pullbackRes = fieldEvaluator.evaluate({
        width,
        height,
        compiled: compiledPullback,
        runtimeState,
        planeParams,
        bounds,
        gridMode,
        chainCount: 1,
        recurrenceMode: 0,
        allowFastTier0,
        targetFbo: isIdentityTarget ? targetFbo : null
    });

    if (isIdentityTarget) return pullbackRes;

    // Pass B: apply active function f^(N)(z_in) seeded from pullbackRes.fbo
    return fieldEvaluator.evaluate({
        width,
        height,
        compiled: compiledFn,
        runtimeState,
        planeParams,
        bounds,
        gridMode,
        recurrenceMode: 0,
        allowFastTier0,
        initialFbo: pullbackRes.fbo,
        targetFbo
    });
}

export class GpuPointFlowEvaluator {
    constructor(gl) {
        if (!gl) throw new Error('GpuPointFlowEvaluator requires a WebGL2 rendering context.');
        this.gl = gl;
        const floatExt = gl.getExtension('EXT_color_buffer_float');
        if (!floatExt) throw new Error('GpuPointFlowEvaluator requires EXT_color_buffer_float.');
        gl.getExtension('OES_texture_float_linear');

        const { vao, vbo } = createQuadVAO(gl);
        this.vao = vao;
        this.vbo = vbo;
        this.program = compileWebGL2ProgramSync(gl, VS_QUAD, buildUniversalComputeShader('PROFILE_POINT_FLOW'));
        this.integerLogs = buildIntegerLogsTexture(gl);

        this.bcUbo = gl.createBuffer();
        this.bcUboBuf = new ArrayBuffer(BC_UBO_BYTES);
        this.bcUboI32 = new Int32Array(this.bcUboBuf);
        this.bcUboF32 = new Float32Array(this.bcUboBuf);
        gl.bindBufferBase(gl.UNIFORM_BUFFER, 0, this.bcUbo);
        gl.bufferData(gl.UNIFORM_BUFFER, this.bcUboBuf, gl.DYNAMIC_DRAW);

        this.seqTex = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, this.seqTex);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, 1, 1, 0, gl.RGBA, gl.FLOAT, new Float32Array(4));

        this.lastUboSig = '';
    }

    _bindCommon(compiled, runtimeState, precisionTier) {
        const { gl } = this;
        const dyn = compiled.dynamicAggregate || null;
        if (dyn) {
            gl.bindTexture(gl.TEXTURE_2D, this.seqTex);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, dyn.width, dyn.height, 0, gl.RGBA, gl.FLOAT, dyn.texData);
        }
        const uboSig = buildUboSignature(compiled, runtimeState);
        if (uboSig !== this.lastUboSig) {
            const { partialIntCount } = packBytecodeUboBuffer(this.bcUboI32, this.bcUboF32, compiled, runtimeState);
            gl.bindBufferBase(gl.UNIFORM_BUFFER, 0, this.bcUbo);
            if (partialIntCount > 0) gl.bufferSubData(gl.UNIFORM_BUFFER, 0, this.bcUboI32, 0, partialIntCount);
            else gl.bufferSubData(gl.UNIFORM_BUFFER, 0, this.bcUboBuf);
            this.lastUboSig = uboSig;
        } else {
            gl.bindBufferBase(gl.UNIFORM_BUFFER, 0, this.bcUbo);
        }

        const outerMul = Math.max(1, compiled.outerChainCount ?? 1);
        const effCount = dyn ? 1 : getEffectiveChainCount(runtimeState);
        const useChainSeed = (!dyn && runtimeState?.chainingEnabled && runtimeState?.chainingMode === 'zero_seed') ? 1 : 0;
        const seedRe = Number(runtimeState?.chainSeed?.re) || 0;
        const seedIm = Number(runtimeState?.chainSeed?.im) || 0;
        const branchCutAngle = Number.isFinite(Number(runtimeState?.branchCutAngle)) ? Number(runtimeState.branchCutAngle) : Math.PI;

        gl.disable(gl.DEPTH_TEST);
        gl.disable(gl.STENCIL_TEST);
        gl.disable(gl.BLEND);
        gl.useProgram(this.program.program);
        gl.bindVertexArray(this.vao);

        setProgramUniforms(gl, this.program, {
            u_zero: 0.0,
            u_zeroBits: 0,
            u_precisionTier: precisionTier,
            u_totalSteps: effCount * outerMul,
            u_outerChainCount: outerMul,
            u_useChainSeed: useChainSeed,
            u_chainSeedReQS: splitDoubleToQS(seedRe),
            u_chainSeedImQS: splitDoubleToQS(seedIm),
            u_branchCutAngle: branchCutAngle,
            u_sheetIndex: 0.0,
            u_seqTex: this.seqTex,
            u_seqLen: dyn ? dyn.seqLen : 0,
            u_aggMode: dyn ? dyn.aggMode : 0,
            u_aggSkipInvalid: dyn ? dyn.skipInvalid : 0,
            u_integerLogs: this.integerLogs
        });
    }

    runPass({
        pointTex,
        dstFbo,
        width,
        height,
        compiled,
        runtimeState = state,
        flowOp = 1,
        vfMode = 0,
        isParticle = 0,
        stepSize = 0.05,
        flowDir = 1.0,
        lifeDecay = 0.015,
        respawnFrame = 0.0,
        bounds = [-2, -2, 2, 2],
        precisionTier = 0
    }) {
        const { gl } = this;
        this._bindCommon(compiled, runtimeState, precisionTier);
        gl.bindFramebuffer(gl.FRAMEBUFFER, dstFbo.framebuffer);
        gl.viewport(0, 0, width, height);
        gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
        setProgramUniforms(gl, this.program, {
            u_pointTex: pointTex,
            u_flowOp: flowOp,
            u_vfMode: vfMode,
            u_isParticle: isParticle,
            u_stepSize: stepSize,
            u_flowDir: flowDir,
            u_lifeDecay: lifeDecay,
            u_respawnFrame: respawnFrame,
            u_flowBounds: bounds
        });
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.bindVertexArray(null);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }

    dispose() {
        const { gl } = this;
        if (!gl || gl.isContextLost()) return;
        if (this.program?.program) gl.deleteProgram(this.program.program);
        if (this.integerLogs) gl.deleteTexture(this.integerLogs);
        if (this.seqTex) gl.deleteTexture(this.seqTex);
        if (this.bcUbo) gl.deleteBuffer(this.bcUbo);
        if (this.vbo) gl.deleteBuffer(this.vbo);
        if (this.vao) gl.deleteVertexArray(this.vao);
    }
}
