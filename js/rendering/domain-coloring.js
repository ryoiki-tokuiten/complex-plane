import { signal } from '@preact/signals';
import bendEngine from './bend_engine.mjs';
import { state, context, subscribeState, zPlaneParams, getEffectiveChainCount } from '../store/state.js';
import { DOMAIN_DYNAMICS_MAX_CHAIN_LENGTH } from '../constants/domain-dynamics.js';
import { domainPalettes, getDomainPaletteStops } from '../constants/domain-palettes.js';
import { BC_OP } from '../math/expression/gpu-bytecode.js';
import { requireFiniteNumber } from '../utils/numeric-contracts.js';
import { requestDomainRedraw } from './redraw-scheduler.js';
import { WebGLProgramPipeline } from './webgl-shared.js';
import {
    splitDoubleToQS,
    ensureBigIntCamera,
    syncBigIntCameraFromPlaneParams,
    buildCameraSignature,
    computeCertifiedPrecisionTier as computeUnifiedPrecisionTier
} from '../math/unified-camera.js';
import {
    VS_QUAD,
    GLSL_DISPLAY_CORE,
    BC_UBO_OFF,
    BC_UBO_BYTES,
    buildUniversalComputeShader as buildCoreComputeShader,
    getBendRecurrenceMode,
    compileStateToUnifiedExpression,
    inspectProgramMetadata,
    setProgramUniforms,
    packBytecodeUboBuffer,
    buildUboSignature,
    createFBO2Attachments,
    resizeFBO2Attachments,
    deleteFBO2Attachments
} from './gpu-math-core.js';

const f32 = Math.fround;

export function buildUniversalComputeShader() {
    return buildCoreComputeShader('PROFILE_DC');
}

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
// Law 1 & Law 3: Tier-scaled formally verified batch cap from Bend 2 proof engine
function computeCertifiedBatchSize(opCostClass, avgStepWeight, precisionTier = 2) {
    const cap = Number(bendEngine.live_ui_certified_batch_cap(1, opCostClass, precisionTier));
    return opCostClass
        ? Math.max(1, Math.min(cap, Math.floor(cap / Math.max(1, avgStepWeight * 0.25))))
        : Math.max(1, Math.min(cap, Math.round(cap / Math.max(1, avgStepWeight))));
}

// Law 1 & Law 3: Bend-certified adaptive arithmetic width selector (0=FP32 24b, 1=DF48 48b, 2=QS96 96b)
export function computeCertifiedPrecisionTier(planeParams, compiled, runtimeState, fboDim = 1200) {
    return computeUnifiedPrecisionTier(
        planeParams,
        compiled,
        runtimeState,
        fboDim,
        getEffectiveChainCount(runtimeState),
        false
    );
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


// ============================================================================
// 4. WEBGL2 3-FBO + 120 FPS ADAPTIVE BEND 2 LIVE UI WORKSTATION CONTROLLER
// ============================================================================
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

// Camera and recurrence helpers are imported from ../math/unified-camera.js and ./gpu-math-core.js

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

function uploadBytecodeUBO(w, runtimeState, uboSig) {
    const { gl, bcUbo, bcUboI32, bcUboF32, compiled } = w;
    if (!bcUbo || !compiled) return;
    if (uboSig && w.lastUboSignature === uboSig) return;

    const { partialIntCount } = packBytecodeUboBuffer(bcUboI32, bcUboF32, compiled, runtimeState);
    gl.bindBufferBase(gl.UNIFORM_BUFFER, 0, bcUbo);
    if (partialIntCount > 0) {
        gl.bufferSubData(gl.UNIFORM_BUFFER, 0, bcUboI32, 0, partialIntCount);
    } else {
        gl.bufferSubData(gl.UNIFORM_BUFFER, 0, w.bcUboBuf);
    }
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
        const budget = Number(bendEngine.max_frame_wait_us()) / 1000;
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
