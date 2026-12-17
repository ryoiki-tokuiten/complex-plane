import { state, zPlaneParams, getEffectiveChainCount } from '../store/state.js';
import { getCanvasBackgroundColor } from '../frontend/theme.js';
import { createWebGLProgramShared } from './webgl-shared.js';
import {
  GpuFieldEvaluator,
  compileStateToUnifiedExpression,
  buildUboSignature,
  createFBO2Attachments,
  resizeFBO2Attachments,
  deleteFBO2Attachments
} from './gpu-math-core.js';
import { buildCameraSignature, ensureBigIntCamera, bigFixedToNumber } from '../math/unified-camera.js';
import {
  getBranchWindowLabel,
  getSurfaceComponentLabel,
  getVisibleBranchIndices,
  baseExpressionHasBranches
} from '../analysis/riemann-surface.js';
import { orbitColoringModeId } from '../constants/rendering.js';
import { domainPalettes } from '../constants/domain-palettes.js';
import { buildPaletteLUTTexture, getPaletteRowIndex } from './domain-palette-lut.js';
import {
  RIEMANN_SURFACE_LIMITS,
  computeRiemannSurfaceGridPlan,
  scaleRiemannHeight
} from './riemann-surface-math.js';
import {
  DOMAIN_DYNAMICS_MAX_CHAIN_LENGTH,
  normalizeDomainDynamicsChainCount
} from '../constants/domain-dynamics.js';
import {
  requireVisibleViewport,
  requireFiniteNumber,
  requireInteger
} from '../utils/numeric-contracts.js';
import { publishRiemannSurfaceHud } from '../frontend/ui-state.js';

const DEFAULT_CAMERA = Object.freeze({ rotX: 0.68, rotY: -0.58, distance: 4.35 });
const LIMITS = Object.freeze({
  minStage: 1,
  maxStage: DOMAIN_DYNAMICS_MAX_CHAIN_LENGTH,
  minDistance: 0.001,
  maxDistance: 100,
  maxPixelRatio: 2,
  branchCutPixels: 0.85,
  minHeightClip: RIEMANN_SURFACE_LIMITS.minHeightClip
});
const SURFACE_COMPONENT_IDS = Object.freeze({ real: 1, imaginary: 2, magnitude: 3, phase: 4 });

const GRID_DATA_CACHE = new Map();
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

const SHARED_HEIGHT_GLSL = `
const float PI = 3.1415926535897932384626433832795;
const float TWO_PI = 6.283185307179586476925286766559;

float surfaceHeight(vec2 value, int comp) {
  if (comp == 1) return value.x;
  if (comp == 3) return length(value);
  if (comp == 4) return atan(value.y, value.x);
  return value.y;
}

float safeTanh(float x) {
  float c = clamp(x, -12.0, 12.0);
  float e = exp(-2.0 * abs(c));
  return sign(c) * (1.0 - e) / (1.0 + e);
}

float scaledHeight(vec2 value, int comp, float hClip, float hScale) {
  float t = surfaceHeight(value, comp) / max(hClip, 1.0e-6);
  float at = abs(t);
  if (at <= 0.85) return t * hScale;
  float compressed = 0.85 + 0.15 * safeTanh((at - 0.85) / 0.15);
  return sign(t) * compressed * hScale;
}

float scaledAutoPotential(float nu, bool settled, float minLog, float maxLog, float hClip, float hScale) {
  float lo = max(0.0, minLog);
  float hi = max(lo + 1.2, maxLog);
  float logVal = settled ? log2(1.0 + max(0.0, nu)) : hi;
  float norm = clamp((logVal - lo) / max(1.0e-6, hi - lo), 0.0, 1.0);
  float shaped = pow(norm, 0.88);
  float clipGain = clamp(8.0 / max(1.0e-7, hClip), 0.25, 2.5);
  float raw = (shaped * 0.96 - 0.36) * clipGain;
  return safeTanh(raw * 0.88) * hScale * 0.88;
}

bool touchesBranchCut(vec2 uv, vec2 planeHalf, vec4 cutParams, float branchAngle) {
  if (cutParams.w < 0.5 || cutParams.z <= 0.0) return false;
  vec2 rel = (uv - cutParams.xy) * planeHalf;
  vec2 ray = vec2(cos(branchAngle), sin(branchAngle));
  vec2 rot = vec2(dot(rel, ray), -rel.x * ray.y + rel.y * ray.x);
  return rot.x > -0.25 * cutParams.z && abs(rot.y) < cutParams.z;
}
`;

// Fullscreen triangle vertex shader shared by the 1x1 auto-range pass and the packing pass.
const FULLSCREEN_VS = `#version 300 es
precision highp float;
void main() {
  vec2 pos = vec2((gl_VertexID == 1) ? 3.0 : -1.0, (gl_VertexID == 2) ? 3.0 : -1.0);
  gl_Position = vec4(pos, 0.0, 1.0);
}
`;

// 1x1-pixel GPU auto-range shader (runs once on fractal field updates, zero CPU readbacks):
// Samples a 24x24 stratified grid to measure the visible [minLogNu, maxLogNu] dynamic range
// so deep fractal zooms retain full multi-tiered 3D relief with zero flat tabletop clamping.
const RANGE_FS = `#version 300 es
precision highp float;
precision highp int;

uniform highp sampler2D u_fieldReTex;
uniform highp sampler2D u_fieldImTex;
uniform ivec2 u_gridSize;
uniform float u_maxSteps;

out vec4 outRange;

void main() {
  float minLog = 1.0e9;
  float maxLog = 0.0;
  float maxCap = log2(1.0 + max(2.0, u_maxSteps));
  int settledCount = 0;
  int unsettledCount = 0;

  for (int sy = 0; sy < 24; sy++) {
    int py = clamp((sy * (u_gridSize.y - 1)) / 23, 0, u_gridSize.y - 1);
    for (int sx = 0; sx < 24; sx++) {
      int px = clamp((sx * (u_gridSize.x - 1)) / 23, 0, u_gridSize.x - 1);
      vec4 r = texelFetch(u_fieldReTex, ivec2(px, py), 0);
      if (r.w >= 1.0e29) {
        vec4 im = texelFetch(u_fieldImTex, ivec2(px, py), 0);
        float lg = log2(1.0 + max(0.0, im.w));
        minLog = min(minLog, lg);
        maxLog = max(maxLog, lg);
        settledCount++;
      } else {
        unsettledCount++;
      }
    }
  }

  if (settledCount == 0) {
    outRange = vec4(0.0, maxCap, 0.0, 1.0);
    return;
  }

  // If unsettled interior exists alongside settled filaments, extend ceiling smoothly slightly above
  // the highest observed settled filament so deep fractal spirals get rich elevation before the plateau.
  float hi = (unsettledCount > 0)
    ? min(maxCap, maxLog + max(0.65, (maxLog - minLog) * 0.22))
    : maxLog;
  hi = max(hi, minLog + 1.25);
  outRange = vec4(minLog, hi, float(settledCount), float(unsettledCount));
}
`;

// Static zero-recompile packing pass (runs once on math/height changes, never during 3D orbiting):
// - outPacked   (RGBA32F, NEAREST):             (w.re, w.im, scaledH, validFlag)
// - outNormalAo (RGBA16F, LINEAR_MIPMAP_LINEAR + 16x Aniso): (nx, ny, nz, cavityAO)
// - outAlbedo   (RGBA16F, LINEAR_MIPMAP_LINEAR + 16x Aniso): linear RGB fractal albedo for true
//   linear-light mipmapping & 16x anisotropic grazing crispness with zero dark-fringe muddying.
const PACK_FS = `#version 300 es
precision highp float;
precision highp int;

uniform highp sampler2D u_fieldReTex;
uniform highp sampler2D u_fieldImTex;
uniform highp sampler2D u_rangeTex;
uniform sampler2D u_paletteLUT;
uniform ivec2 u_gridSize;
uniform vec2 u_planeHalf;
uniform vec4 u_renderParams;   // x=surfaceComponent, y=heightScale, z=heightClip, w=branchCutAngle
uniform vec4 u_orbitParams;    // x=orbitMode (0=value, 1=escape, 2=attractor), y=totalSteps, z=hasBranches, w=0
uniform vec4 u_domainBcs;      // x=brightnessOffset, y=contrast, z=saturation, w=sheetTint
uniform vec4 u_domainFlags;    // x=paletteRow, y=paletteCount, z=showModulus, w=showPhase

layout(location = 0) out vec4 outPacked;
layout(location = 1) out vec4 outNormalAo;
layout(location = 2) out vec4 outAlbedo;

${SHARED_HEIGHT_GLSL}

vec3 sampleLut(float t) {
  float v = (u_domainFlags.x + 0.5) / max(1.0, u_domainFlags.y);
  return texture(u_paletteLUT, vec2(fract(t), v)).rgb;
}

vec3 applyBcs(vec3 col) {
  col += u_domainBcs.x;
  col = (col - 0.5) * u_domainBcs.y + 0.5;
  float luma = dot(col, vec3(0.2126, 0.7152, 0.0722));
  col = mix(vec3(luma), col, u_domainBcs.z);
  return clamp(col, 0.0, 1.0);
}

void decodeAnalytic(ivec2 ij, int comp, float hClip, float hScale,
                    out vec2 wOut, out float hOut, out float flagOut) {
  ivec2 c = clamp(ij, ivec2(0), u_gridSize - ivec2(1));
  vec4 r = texelFetch(u_fieldReTex, c, 0);
  vec4 im = texelFetch(u_fieldImTex, c, 0);
  wOut = vec2(r.x + r.y, im.x + im.y);
  if (r.w >= 1.0e29 || isnan(wOut.x) || isnan(wOut.y) || isinf(wOut.x) || isinf(wOut.y) ||
      abs(wOut.x) > 1.0e28 || abs(wOut.y) > 1.0e28) {
    wOut = vec2(0.0);
    hOut = 0.0;
    flagOut = 0.0;
    return;
  }
  hOut = scaledHeight(wOut, comp, hClip, hScale);
  if (isnan(hOut) || isinf(hOut)) {
    wOut = vec2(0.0);
    hOut = 0.0;
    flagOut = 0.0;
    return;
  }
  flagOut = 1.0;
}

float decodeOrbitHeight(ivec2 ij, vec2 logRange, float hClip, float hScale, out vec2 wOut, out bool settledOut) {
  ivec2 c = clamp(ij, ivec2(0), u_gridSize - ivec2(1));
  vec4 r = texelFetch(u_fieldReTex, c, 0);
  vec4 im = texelFetch(u_fieldImTex, c, 0);
  settledOut = (r.w >= 1.0e29);
  wOut = settledOut ? vec2(r.x, im.x) : vec2(r.x + r.y, im.x + im.y);
  if (isnan(wOut.x) || isnan(wOut.y) || isinf(wOut.x) || isinf(wOut.y)) {
    wOut = vec2(0.0);
  }
  return scaledAutoPotential(im.w, settledOut, logRange.x, logRange.y, hClip, hScale);
}

bool isSmoothNeighbor(vec2 wc, float hc, float fc, vec2 wn, float hn, float fn,
                      int comp, bool hasBranches, float hScale) {
  if (fc < 0.5 || fn < 0.5) return false;
  float dh = abs(hn - hc);
  if (dh > 0.75 * hScale) return false;
  if (hasBranches && dh > 0.42 * hScale) return false;
  if (comp == 4 && abs(surfaceHeight(wn, 4) - surfaceHeight(wc, 4)) > 2.2) return false;
  return true;
}

void main() {
  ivec2 ij = ivec2(gl_FragCoord.xy);
  int comp = int(u_renderParams.x + 0.5);
  float hScale = u_renderParams.y;
  float hClip = u_renderParams.z;
  int orbitMode = int(u_orbitParams.x + 0.5);
  bool hasBranches = u_orbitParams.z > 0.5;

  vec2 gridSpan = vec2(max(ivec2(1), u_gridSize - ivec2(1)));
  float dx = (2.0 * u_planeHalf.x) / gridSpan.x;
  float dz = (2.0 * u_planeHalf.y) / gridSpan.y;

  if (orbitMode > 0) {
    vec2 logRange = texelFetch(u_rangeTex, ivec2(0, 0), 0).xy;
    vec2 wDummy, wc;
    bool sDummy, sc;
    // 3x3 neighborhood: gently bevels height & computes isotropic Sobel normals so steep
    // fractal filaments form sculpted beveled ridges while color remains 100% razor-sharp!
    float h00 = decodeOrbitHeight(ij + ivec2(-1, -1), logRange, hClip, hScale, wDummy, sDummy);
    float h10 = decodeOrbitHeight(ij + ivec2( 0, -1), logRange, hClip, hScale, wDummy, sDummy);
    float h20 = decodeOrbitHeight(ij + ivec2( 1, -1), logRange, hClip, hScale, wDummy, sDummy);
    float h01 = decodeOrbitHeight(ij + ivec2(-1,  0), logRange, hClip, hScale, wDummy, sDummy);
    float h11 = decodeOrbitHeight(ij,                 logRange, hClip, hScale, wc,     sc);
    float h21 = decodeOrbitHeight(ij + ivec2( 1,  0), logRange, hClip, hScale, wDummy, sDummy);
    float h02 = decodeOrbitHeight(ij + ivec2(-1,  1), logRange, hClip, hScale, wDummy, sDummy);
    float h12 = decodeOrbitHeight(ij + ivec2( 0,  1), logRange, hClip, hScale, wDummy, sDummy);
    float h22 = decodeOrbitHeight(ij + ivec2( 1,  1), logRange, hClip, hScale, wDummy, sDummy);

    float hBevel = (4.0 * h11 + 2.0 * (h01 + h21 + h10 + h12) + (h00 + h20 + h02 + h22)) * 0.0625;
    outPacked = vec4(wc, hBevel, sc ? 2.0 : 1.0);

    float dhdx = ((h20 + 2.0 * h21 + h22) - (h00 + 2.0 * h01 + h02)) / (8.0 * dx);
    float dhdv = ((h02 + 2.0 * h12 + h22) - (h00 + 2.0 * h10 + h20)) / (8.0 * dz);
    vec2 grad = vec2(-dhdx, dhdv);
    float gLen = length(grad);
    if (gLen > 7.5) grad *= (7.5 / gLen);
    vec3 normal = normalize(vec3(grad.x, 1.0, grad.y));

    float lap = (2.0 * (h01 + h21 + h10 + h12) + (h00 + h20 + h02 + h22) - 12.0 * h11) * 0.25;
    float invStep = 1.0 / max(1.0e-5, 0.5 * (dx + dz) * max(0.25, hScale));
    float curv = safeTanh(lap * invStep * 0.42);
    float ao = clamp(1.0 - curv * 0.26, 0.72, 1.08);
    outNormalAo = vec4(normal, ao);

    // Exact unblurred Domain Coloring color at center texel, stored in LINEAR RGB for true
    // linear-light hardware mipmapping & 16x anisotropic filtering!
    vec3 srgbCol;
    if (!sc) {
      srgbCol = vec3(0.025, 0.026, 0.032);
    } else {
      float normPhase = fract((atan(wc.y, wc.x) + PI) / TWO_PI + u_domainBcs.w);
      srgbCol = sampleLut(normPhase);
      if (u_domainFlags.w > 0.5) {
        float np12 = normPhase * 12.0;
        float distToRay = min(0.5, abs(np12 - round(np12)));
        srgbCol *= mix(0.72, 1.0, smoothstep(0.0, 0.08, distToRay));
      }
    }
    srgbCol = applyBcs(srgbCol);
    outAlbedo = vec4(pow(max(srgbCol, vec3(0.0)), vec3(2.2)), 1.0);
    return;
  }

  vec2 wc;
  float hc, fc;
  decodeAnalytic(ij, comp, hClip, hScale, wc, hc, fc);
  outPacked = vec4(wc, hc, fc);
  outAlbedo = vec4(0.0, 0.0, 0.0, 1.0);

  if (fc < 0.5) {
    outNormalAo = vec4(0.0, 1.0, 0.0, 1.0);
    return;
  }

  vec2 wL, wR, wD, wU;
  float hL, hR, hD, hU;
  float fL, fR, fD, fU;
  decodeAnalytic(ij + ivec2(-1, 0), comp, hClip, hScale, wL, hL, fL);
  decodeAnalytic(ij + ivec2( 1, 0), comp, hClip, hScale, wR, hR, fR);
  decodeAnalytic(ij + ivec2( 0,-1), comp, hClip, hScale, wD, hD, fD);
  decodeAnalytic(ij + ivec2( 0, 1), comp, hClip, hScale, wU, hU, fU);

  bool okL = ij.x > 0 && isSmoothNeighbor(wc, hc, fc, wL, hL, fL, comp, hasBranches, hScale);
  bool okR = ij.x < (u_gridSize.x - 1) && isSmoothNeighbor(wc, hc, fc, wR, hR, fR, comp, hasBranches, hScale);
  bool okD = ij.y > 0 && isSmoothNeighbor(wc, hc, fc, wD, hD, fD, comp, hasBranches, hScale);
  bool okU = ij.y < (u_gridSize.y - 1) && isSmoothNeighbor(wc, hc, fc, wU, hU, fU, comp, hasBranches, hScale);

  float dhdx = 0.0;
  if (okL && okR) dhdx = (hR - hL) / (2.0 * dx);
  else if (okR) dhdx = (hR - hc) / dx;
  else if (okL) dhdx = (hc - hL) / dx;

  float dhdv = 0.0;
  if (okD && okU) dhdv = (hU - hD) / (2.0 * dz);
  else if (okU) dhdv = (hU - hc) / dz;
  else if (okD) dhdv = (hc - hD) / dz;

  // Since z = mix(halfZ, -halfZ, v), -dh/dz = +dh/dv / (2 * halfZ) = +dhdv
  vec3 normal = normalize(vec3(-dhdx, 1.0, dhdv));

  float ao = 1.0;
  if (okL && okR && okD && okU) {
    float lap = (hL + hR + hD + hU - 4.0 * hc);
    float invStep = 1.0 / max(1.0e-5, 0.5 * (dx + dz) * max(0.25, hScale));
    float curv = safeTanh(lap * invStep * 0.50);
    ao = clamp(1.0 - curv * 0.24, 0.74, 1.08);
  }
  outNormalAo = vec4(normal, ao);
}
`;

// Static zero-recompile vertex shader: reads pre-packed height directly from the single
// RGBA32F packed texture with zero trig/tanh work per vertex.
const SURFACE_VS = `#version 300 es
precision highp float;
precision highp int;

in vec2 a_grid;

uniform highp sampler2D u_packedTex;
uniform ivec2 u_gridSize;
uniform vec2 u_planeHalf;
uniform mat4 u_modelView;
uniform mat4 u_projection;
uniform vec4 u_renderParams;   // x=surfaceComponent, y=heightScale, z=heightClip, w=branchCutAngle
uniform vec4 u_cutParams;      // x=originGridX, y=originGridY, z=cutWidthWorld, w=hasBranches
uniform vec4 u_orbitParams;    // x=orbitMode, y=totalSteps, z=hasBranches, w=0

out vec3 v_viewPosition;
out float v_valid;
out vec2 v_uv;
out float v_meshHeight;

${SHARED_HEIGHT_GLSL}

vec4 fetchPacked(ivec2 ij) {
  return texelFetch(u_packedTex, clamp(ij, ivec2(0), u_gridSize - ivec2(1)), 0);
}

bool sampleVertexHeight(vec2 uv, int comp, int orbitMode, float hScale, out float hOut) {
  vec2 f = uv * vec2(u_gridSize - ivec2(1));
  ivec2 i0 = ivec2(floor(f));
  vec2 fr = f - vec2(i0);
  vec4 p00 = fetchPacked(i0);
  vec4 p10 = fetchPacked(i0 + ivec2(1, 0));
  vec4 p01 = fetchPacked(i0 + ivec2(0, 1));
  vec4 p11 = fetchPacked(i0 + ivec2(1, 1));
  if (p00.w > 0.5 && p10.w > 0.5 && p01.w > 0.5 && p11.w > 0.5) {
    if (orbitMode > 0) {
      hOut = mix(mix(p00.z, p10.z, fr.x), mix(p01.z, p11.z, fr.x), fr.y);
      return true;
    }
    float hMin = min(min(p00.z, p10.z), min(p01.z, p11.z));
    float hMax = max(max(p00.z, p10.z), max(p01.z, p11.z));
    bool phaseJump = (comp == 4) && (
      abs(surfaceHeight(p10.xy, 4) - surfaceHeight(p00.xy, 4)) > 2.4 ||
      abs(surfaceHeight(p01.xy, 4) - surfaceHeight(p00.xy, 4)) > 2.4 ||
      abs(surfaceHeight(p11.xy, 4) - surfaceHeight(p00.xy, 4)) > 2.4
    );
    if (!phaseJump && (hMax - hMin) < 0.4 * hScale) {
      hOut = mix(mix(p00.z, p10.z, fr.x), mix(p01.z, p11.z, fr.x), fr.y);
      return true;
    }
  }
  vec4 pn = fetchPacked(ivec2(floor(f + 0.5)));
  if (pn.w < 0.5) {
    hOut = 0.0;
    return false;
  }
  hOut = pn.z;
  return true;
}

void main() {
  int comp = int(u_renderParams.x + 0.5);
  int orbitMode = int(u_orbitParams.x + 0.5);
  float hScale = u_renderParams.y;
  float h = 0.0;
  bool cut = (orbitMode == 0) && touchesBranchCut(a_grid, u_planeHalf, u_cutParams, u_renderParams.w);
  bool ok = !cut && sampleVertexHeight(a_grid, comp, orbitMode, hScale, h);

  vec3 objPos = vec3(
    mix(-u_planeHalf.x, u_planeHalf.x, a_grid.x),
    ok ? h : 0.0,
    mix(u_planeHalf.y, -u_planeHalf.y, a_grid.y)
  );
  vec4 vp = u_modelView * vec4(objPos, 1.0);
  v_viewPosition = vp.xyz;
  v_valid = ok ? 1.0 : 0.0;
  v_uv = a_grid;
  v_meshHeight = ok ? h : 0.0;
  gl_Position = u_projection * vp;
}
`;

// Static zero-recompile fragment shader:
// - Orbit/Fractal modes: 1 single textureGrad() with 16x hardware anisotropic linear-light
//   mipmapping (minification) + pixel-width edge-sharpened IQ texel filtering (magnification)
// - Analytic modes: single packed RGBA32F field + analytic chain-rule Jacobian + adaptive 4-tap
//   rotated-grid subpixel SSAA + 16x anisotropic mipmapped C1 smooth normals & cavity AO
// - Analytic fwidth-filtered subpixel AA surface grid
// - True-black, hue-locked linear PBR studio lighting (GGX specular, physical grazing glass
//   reflection without milky dark-haze, luminance-preserving highlight roll-off, sRGB gamma)
const SURFACE_FS = `#version 300 es
precision highp float;
precision highp int;

uniform highp sampler2D u_packedTex;
uniform sampler2D u_normalTex;
uniform sampler2D u_albedoTex;
uniform sampler2D u_paletteLUT;
uniform ivec2 u_gridSize;
uniform vec2 u_planeHalf;
uniform mat4 u_modelView;
uniform vec4 u_renderParams;   // x=surfaceComponent, y=heightScale, z=heightClip, w=branchCutAngle
uniform vec4 u_cutParams;      // x=originGridX, y=originGridY, z=cutWidthWorld, w=hasBranches
uniform vec4 u_domainBcs;      // x=brightnessOffset, y=contrast, z=saturation, w=sheetTint
uniform vec4 u_domainFlags;    // x=paletteRow, y=paletteCount, z=showModulus, w=showPhase
uniform vec4 u_orbitParams;    // x=orbitMode, y=totalSteps, z=hasBranches, w=0
uniform vec4 u_contourParams;  // x=contoursEnabled, y=interval, z=thickness, w=gridEnabled

in vec3 v_viewPosition;
in float v_valid;
in vec2 v_uv;
in float v_meshHeight;

out vec4 outColor;

${SHARED_HEIGHT_GLSL}

vec4 fetchPacked(ivec2 ij) {
  return texelFetch(u_packedTex, clamp(ij, ivec2(0), u_gridSize - ivec2(1)), 0);
}

vec3 sampleLut(float t) {
  float v = (u_domainFlags.x + 0.5) / max(1.0, u_domainFlags.y);
  return texture(u_paletteLUT, vec2(fract(t), v)).rgb;
}

vec3 applyBcs(vec3 col) {
  col += u_domainBcs.x;
  col = (col - 0.5) * u_domainBcs.y + 0.5;
  float luma = dot(col, vec3(0.2126, 0.7152, 0.0722));
  col = mix(vec3(luma), col, u_domainBcs.z);
  return clamp(col, 0.0, 1.0);
}

vec3 shadeDomainPoint(vec2 w, float fwMod, float fwPhase) {
  float m = max(abs(w.x), abs(w.y));
  if (m <= 0.0) return vec3(0.025, 0.026, 0.032);

  vec2 ws = w / m;
  float norm2 = dot(ws, ws);
  float log2Mag = log2(m) + 0.5 * log2(max(norm2, 1.0e-30));
  if (log2Mag <= -125.0) return vec3(0.025, 0.026, 0.032);

  float magApprox = (log2Mag >= 6.0) ? 64.0 : ((log2Mag <= -20.0) ? 0.0 : exp2(log2Mag));
  float phase = atan(w.y, w.x);
  float normPhase = fract((phase + PI) / TWO_PI + u_domainBcs.w);
  float fracMag = fract(log2Mag);
  float distToRing = min(0.5, abs(log2Mag - round(log2Mag)));
  float np12 = normPhase * 12.0;
  float distToRay = min(0.5, abs(np12 - round(np12)));

  vec3 col = sampleLut(normPhase);

  if (u_domainFlags.z > 0.5) {
    float nyquistFade = 1.0 - smoothstep(0.24, 0.52, fwMod);
    float ringLine = 1.0 - (1.0 - smoothstep(0.0, 1.05, distToRing / max(fwMod, 1.0e-5))) * nyquistFade;
    float octaveSaw = fracMag - 0.5;
    float harmonicWave = sin(TWO_PI * fracMag);
    float bandShade = 1.0 + 0.17 * octaveSaw * (0.45 + 0.55 * nyquistFade)
                          - 0.095 * harmonicWave * (0.38 + 0.62 * nyquistFade);
    col *= mix(1.0, 0.60, 1.0 - ringLine) * bandShade;
  }

  if (u_domainFlags.w > 0.5) {
    float nyquistFadeP = 1.0 - smoothstep(0.24, 0.52, fwPhase);
    float rayLine = 1.0 - (1.0 - smoothstep(0.0, 1.05, distToRay / max(fwPhase, 1.0e-5))) * nyquistFadeP;
    col *= mix(1.0, 0.66, 1.0 - rayLine);
  }

  float zeroDark = 1.0 - 0.86 * exp(-magApprox * 1.85);
  float poleGlow = smoothstep(4.0, 10.5, log2Mag);
  col *= zeroDark;
  return mix(col, vec3(0.97, 0.96, 0.93), poleGlow * 0.34);
}

vec3 shadeDomainAdaptive(vec2 w, vec2 dwx, vec2 dwy) {
  float m = max(abs(w.x), abs(w.y));
  if (m <= 0.0) return applyBcs(vec3(0.025, 0.026, 0.032));
  vec2 ws = w / m;
  float wMag = max(m * sqrt(max(dot(ws, ws), 1.0e-30)), 1.0e-20);
  float dLnW = 0.70710678 * sqrt(dot(dwx, dwx) + dot(dwy, dwy)) / wMag;
  float fwMod = clamp(dLnW * 1.4426950408889634, 1.0e-5, 1.0);
  float fwPhase = clamp(dLnW * (12.0 / TWO_PI), 1.0e-5, 1.0);

  // Fast single-tap on smooth regions; 4-tap rotated-grid subpixel SSAA (0 extra fetches)
  // whenever modulus rings or phase rays approach fine screen frequencies.
  bool needSsaa = (fwMod > 0.035) || (u_domainFlags.w > 0.5 && fwPhase > 0.035);
  if (!needSsaa) {
    return applyBcs(shadeDomainPoint(w, fwMod, fwPhase));
  }

  float subFwMod = fwMod * 0.52;
  float subFwPhase = fwPhase * 0.52;
  vec3 c0 = shadeDomainPoint(w + dwx *  0.375 + dwy *  0.125, subFwMod, subFwPhase);
  vec3 c1 = shadeDomainPoint(w + dwx * -0.125 + dwy *  0.375, subFwMod, subFwPhase);
  vec3 c2 = shadeDomainPoint(w + dwx * -0.375 + dwy * -0.125, subFwMod, subFwPhase);
  vec3 c3 = shadeDomainPoint(w + dwx *  0.125 + dwy * -0.375, subFwMod, subFwPhase);
  vec3 avgLin = 0.25 * (c0 * c0 + c1 * c1 + c2 * c2 + c3 * c3);
  return applyBcs(sqrt(max(vec3(0.0), avgLin)));
}

vec3 applyAnalyticSurfaceGridLin(vec3 baseLin, vec2 uv) {
  vec2 normHalf = u_planeHalf / max(0.5 * (u_planeHalf.x + u_planeHalf.y), 1.0e-4);
  vec2 g = uv * (18.0 * normHalf);
  vec2 fw = max(fwidth(g), vec2(1.0e-4));
  vec2 distPx = abs(fract(g - 0.5) - 0.5) / fw;
  float minDist = min(distPx.x, distPx.y);
  float nyquist = 1.0 - smoothstep(0.26, 0.55, max(fw.x, fw.y));
  float line = (1.0 - smoothstep(0.32, 1.18, minDist)) * nyquist;
  float luma = dot(baseLin, vec3(0.2126, 0.7152, 0.0722));
  vec3 lineLin = luma < 0.18 ? vec3(0.76, 0.84, 0.96) : vec3(0.008, 0.012, 0.020);
  return mix(baseLin, lineLin, line * 0.22);
}

// True-black, hue-locked linear PBR studio lighting:
// - Keeps dark obsidian interiors & deep midnight valleys genuinely rich (zero milky Fresnel haze)
// - Crisp glazed GGX specular (roughness = 0.20) + Laplacian cavity AO
// - Luminance-preserving highlight roll-off (preserves exact ruby reds & electric cyans)
vec3 shadeSurfacePbr(vec3 baseLin, vec3 normal, vec3 vp, float ao) {
  vec3 albedo = max(baseLin, vec3(0.0));
  if (!gl_FrontFacing) {
    albedo *= vec3(0.84, 0.89, 0.96);
  }

  vec3 V = normalize(-vp);
  vec3 Lkey = normalize(vec3(0.40, 0.74, 0.54));
  vec3 Lfill = normalize(vec3(-0.66, 0.34, 0.67));
  vec3 Lrim = normalize(vec3(-0.22, 0.58, -0.78));

  float NdotV = max(dot(normal, V), 0.001);
  float NdotL = max(dot(normal, Lkey), 0.0);
  float NdotFill = max(dot(normal, Lfill), 0.0);
  float NdotRim = max(dot(normal, Lrim), 0.0);

  // GGX Trowbridge-Reitz microfacet specular (crisp studio ceramic sheen)
  vec3 H = normalize(Lkey + V);
  float NdotH = max(dot(normal, H), 0.0);
  float VdotH = max(dot(V, H), 0.0);
  float rough = 0.20;
  float a = rough * rough;
  float a2 = a * a;
  float denom = NdotH * NdotH * (a2 - 1.0) + 1.0;
  float D = a2 / max(PI * denom * denom, 1.0e-5);
  float k = (rough + 1.0) * (rough + 1.0) * 0.125;
  float Gv = NdotV / (NdotV * (1.0 - k) + k);
  float Gl = NdotL / (NdotL * (1.0 - k) + k);
  float G = Gv * Gl;
  float F0 = 0.042;
  float F = F0 + (1.0 - F0) * pow(1.0 - VdotH, 5.0);
  float spec = (D * G * F) / max(4.0 * NdotV * NdotL, 0.04);

  float hemi = 0.5 + 0.5 * normal.y;
  vec3 ambient = mix(vec3(0.055, 0.070, 0.095), vec3(0.175, 0.195, 0.225), hemi) * ao;
  vec3 keyLight = vec3(1.00, 0.99, 0.97) * (0.98 * NdotL);
  vec3 fillLight = vec3(0.72, 0.85, 1.00) * (0.20 * NdotFill);
  vec3 diffuse = albedo * (1.0 - F * 0.45) * (ambient + keyLight + fillLight);

  // Physical obsidian-glass grazing sheen (never washes out dark interiors into milky fog)
  float grazing = pow(1.0 - NdotV, 4.2);
  vec3 specCol = vec3(1.0, 0.99, 0.98) * min(spec * NdotL * 1.08, 0.78);
  vec3 rimCol = (albedo * 0.24 + vec3(0.015, 0.022, 0.032)) * grazing * (0.55 + 0.95 * NdotRim);

  vec3 lin = diffuse + specCol + rimCol;

  // Luminance-preserving soft highlight roll-off (locks exact hue, prevents orange shift on reds)
  float luma = dot(lin, vec3(0.2126, 0.7152, 0.0722));
  float mappedLuma = (luma > 0.84) ? (0.84 + (luma - 0.84) / (1.0 + (luma - 0.84) * 1.15)) : luma;
  vec3 mapped = (luma > 1.0e-5) ? (lin * (mappedLuma / luma)) : lin;
  vec3 excess = max(mapped - vec3(1.0), vec3(0.0));
  mapped = min(mapped, vec3(1.0)) + vec3(dot(excess, vec3(0.2126, 0.7152, 0.0722))) * 0.35;
  return pow(clamp(mapped, 0.0, 1.0), vec3(1.0 / 2.2));
}

void main() {
  if (v_valid < 0.995) discard;
  int orbitMode = int(u_orbitParams.x + 0.5);
  if (orbitMode == 0 && touchesBranchCut(v_uv, u_planeHalf, u_cutParams, u_renderParams.w)) discard;

  int comp = int(u_renderParams.x + 0.5);
  float hScale = u_renderParams.y;
  float hClip = u_renderParams.z;
  vec2 gridSpan = vec2(max(ivec2(1), u_gridSize - ivec2(1)));
  vec2 invGrid = 1.0 / vec2(u_gridSize);
  vec2 uvClamped = clamp(v_uv, vec2(0.0), vec2(1.0));
  vec2 f = uvClamped * gridSpan;
  vec2 baseUv = (f + 0.5) * invGrid;
  vec2 dBaseDx = dFdx(baseUv);
  vec2 dBaseDy = dFdy(baseUv);

  // Hardware 16x anisotropic mipmapped C1 smooth world normal + cavity AO (1 texture fetch!)
  vec4 normAo = textureGrad(u_normalTex, baseUv, dBaseDx, dBaseDy);
  vec3 nWorld = normalize(normAo.xyz + vec3(0.0, 1.0e-5, 0.0));
  vec3 n = normalize(mat3(u_modelView) * nWorld);
  if (!gl_FrontFacing) n = -n;
  float ao = clamp(normAo.w, 0.72, 1.08);

  vec3 baseLin;
  float contourVal = v_meshHeight;

  if (orbitMode > 0) {
    // Crisp-texel anti-aliasing on magnified foreground + 16x hardware anisotropic linear-light
    // mipmapping on minified background/grazing cliffs — all in ONE single textureGrad() call!
    vec2 fw = max(fwidth(f), vec2(1.0e-4));
    vec2 i0 = floor(f);
    vec2 fr = f - i0;
    vec2 frSharp = clamp((fr - 0.5) / max(min(fw, vec2(1.0)), vec2(0.16)) + 0.5, 0.0, 1.0);
    float minBlend = smoothstep(0.60, 1.15, max(fw.x, fw.y));
    vec2 sampleUv = (mix(i0 + frSharp, f, minBlend) + 0.5) * invGrid;
    baseLin = textureGrad(u_albedoTex, sampleUv, dBaseDx, dBaseDy).rgb;
    contourVal = v_meshHeight * max(hClip, 1.0);
  } else {
    ivec2 i0 = ivec2(floor(f));
    vec2 fr = f - vec2(i0);
    vec4 p00 = fetchPacked(i0);
    vec4 p10 = fetchPacked(i0 + ivec2(1, 0));
    vec4 p01 = fetchPacked(i0 + ivec2(0, 1));
    vec4 p11 = fetchPacked(i0 + ivec2(1, 1));
    bool allValid = (p00.w > 0.5 && p10.w > 0.5 && p01.w > 0.5 && p11.w > 0.5);
    vec2 w;
    float trueH;
    vec2 dwdu = vec2(0.0);
    vec2 dwdv = vec2(0.0);
    bool hasCliff = false;

    if (allValid) {
      float hMin = min(min(p00.z, p10.z), min(p01.z, p11.z));
      float hMax = max(max(p00.z, p10.z), max(p01.z, p11.z));
      float hSpan = hMax - hMin;
      bool phaseWrap = (comp == 4) && (
        abs(surfaceHeight(p10.xy, 4) - surfaceHeight(p00.xy, 4)) > 2.4 ||
        abs(surfaceHeight(p01.xy, 4) - surfaceHeight(p00.xy, 4)) > 2.4 ||
        abs(surfaceHeight(p11.xy, 4) - surfaceHeight(p10.xy, 4)) > 2.4 ||
        abs(surfaceHeight(p11.xy, 4) - surfaceHeight(p01.xy, 4)) > 2.4
      );
      bool poleFlip = hSpan > 1.35 * hScale;
      bool branchStep = (u_orbitParams.z > 0.5) && (hSpan > 0.45 * hScale);
      hasCliff = phaseWrap || poleFlip || branchStep;

      if (!hasCliff && hSpan < 0.35 * hScale) {
        w = mix(mix(p00.xy, p10.xy, fr.x), mix(p01.xy, p11.xy, fr.x), fr.y);
        trueH = scaledHeight(w, comp, hClip, hScale);
        dwdu = mix(p10.xy - p00.xy, p11.xy - p01.xy, fr.y);
        dwdv = mix(p01.xy - p00.xy, p11.xy - p10.xy, fr.x);
      } else {
        vec4 pn = fetchPacked(ivec2(floor(f + 0.5)));
        if (pn.w < 0.5) discard;
        w = pn.xy;
        trueH = pn.z;
      }
    } else {
      vec4 pn = fetchPacked(ivec2(floor(f + 0.5)));
      if (pn.w < 0.5) discard;
      w = pn.xy;
      trueH = pn.z;
    }

    float mismatchLim = (comp == 4)
      ? min(0.28 * hScale, max(0.08 * hScale, 0.25 * (PI / max(hClip, 1.0)) * hScale))
      : 0.30 * hScale;
    if (hasCliff || abs(v_meshHeight - trueH) > mismatchLim) discard;

    vec2 duvDx = dFdx(v_uv) * gridSpan;
    vec2 duvDy = dFdy(v_uv) * gridSpan;
    vec2 dwx = dwdu * duvDx.x + dwdv * duvDx.y;
    vec2 dwy = dwdu * duvDy.x + dwdv * duvDy.y;
    if (dot(dwx, dwx) + dot(dwy, dwy) < 1.0e-24) {
      dwx = dFdx(w);
      dwy = dFdy(w);
    }
    vec3 srgbBase = shadeDomainAdaptive(w, dwx, dwy);
    baseLin = pow(max(srgbBase, vec3(0.0)), vec3(2.2));
    contourVal = surfaceHeight(w, comp);
  }

  if (u_contourParams.w > 0.5) {
    baseLin = applyAnalyticSurfaceGridLin(baseLin, v_uv);
  }

  vec3 finalColor = shadeSurfacePbr(baseLin, n, v_viewPosition, ao);

  if (u_contourParams.x > 0.5) {
    float iv = max(u_contourParams.y, 1.0e-6);
    float d = length(vec2(dFdx(contourVal), dFdy(contourVal)));
    if (d > 1.0e-6) {
      float spacingFade = 1.0 - smoothstep(0.22, 0.45, d / iv);
      if (spacingFade > 0.001) {
        float dist = abs(contourVal / iv - floor(contourVal / iv + 0.5)) * iv / d;
        float halfW = 0.5 * u_contourParams.z;
        float line = (1.0 - smoothstep(max(0.0, halfW - 0.5), halfW + 0.5, dist)) * spacingFade;
        vec3 ink = dot(finalColor, vec3(0.2126, 0.7152, 0.0722)) < 0.45 ? vec3(0.96, 0.97, 1.0) : vec3(0.04, 0.05, 0.08);
        finalColor = mix(finalColor, ink, line * 0.85);
      }
    }
  }

  outColor = vec4(finalColor, 1.0);
}
`;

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

function createRangeFbo(gl) {
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, 1, 1, 0, gl.RGBA, gl.FLOAT, new Float32Array([0, 8, 0, 0]));
  const framebuffer = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  return { framebuffer, tex };
}

function configureAnisoMipTex(gl, tex, internalFormat, format, type, width, height, anisoExt, maxAniso) {
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  if (anisoExt && maxAniso > 1) {
    gl.texParameterf(gl.TEXTURE_2D, anisoExt.TEXTURE_MAX_ANISOTROPY_EXT, maxAniso);
  }
  gl.texImage2D(gl.TEXTURE_2D, 0, internalFormat, width, height, 0, format, type, null);
}

function createPackedSheetFbo(gl, width, height, anisoExt, maxAniso) {
  const packedTex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, packedTex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, width, height, 0, gl.RGBA, gl.FLOAT, null);

  const normalTex = gl.createTexture();
  configureAnisoMipTex(gl, normalTex, gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT, width, height, anisoExt, maxAniso);

  const albedoTex = gl.createTexture();
  configureAnisoMipTex(gl, albedoTex, gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT, width, height, anisoExt, maxAniso);

  const framebuffer = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, packedTex, 0);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, normalTex, 0);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT2, gl.TEXTURE_2D, albedoTex, 0);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  return { framebuffer, packedTex, normalTex, albedoTex, width, height };
}

function resizePackedSheetFbo(gl, fbo, width, height) {
  gl.bindTexture(gl.TEXTURE_2D, fbo.packedTex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, width, height, 0, gl.RGBA, gl.FLOAT, null);
  gl.bindTexture(gl.TEXTURE_2D, fbo.normalTex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, width, height, 0, gl.RGBA, gl.HALF_FLOAT, null);
  gl.bindTexture(gl.TEXTURE_2D, fbo.albedoTex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, width, height, 0, gl.RGBA, gl.HALF_FLOAT, null);
  fbo.width = width;
  fbo.height = height;
}

function deletePackedSheetFbo(gl, fbo) {
  if (!fbo) return;
  if (fbo.framebuffer) gl.deleteFramebuffer(fbo.framebuffer);
  if (fbo.packedTex) gl.deleteTexture(fbo.packedTex);
  if (fbo.normalTex) gl.deleteTexture(fbo.normalTex);
  if (fbo.albedoTex) gl.deleteTexture(fbo.albedoTex);
}

function getGridData(resolution = RIEMANN_SURFACE_LIMITS.resolutionBase) {
  const res = clamp(
    requireInteger(resolution, 'Riemann grid resolution'),
    RIEMANN_SURFACE_LIMITS.minResolution,
    RIEMANN_SURFACE_LIMITS.maxMeshResolution
  );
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
      triangles[o] = tl; triangles[o + 1] = tl + 1; triangles[o + 2] = bl;
      triangles[o + 3] = tl + 1; triangles[o + 4] = bl + 1; triangles[o + 5] = bl;
    }
  }
  data = Object.freeze({ vertices, triangles });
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
    this.meshCache = new Map();
    this.sheetFboPool = [];
    this.packedFboPool = [];
    this.lastFieldSignature = '';
    this.lastPackSignature = '';
    this.modelViewMatrix = new Float32Array(16);
    this.projectionMatrix = new Float32Array(16);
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
    this.#initGpuState();
    this.#installEvents();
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
      this.#initGpuState();
      if (state.riemannSurfaceEnabled && this.lastOptions) {
        this.show();
        if (!this.draw()) this.hide();
      }
    });
  }

  #initGpuState() {
    const gl = this.gl;
    this.meshCache.clear();
    this.sheetFboPool = [];
    this.packedFboPool = [];
    this.lastFieldSignature = '';
    this.lastPackSignature = '';

    this.anisoExt = gl.getExtension('EXT_texture_filter_anisotropic')
      || gl.getExtension('WEBKIT_EXT_texture_filter_anisotropic')
      || gl.getExtension('MOZ_EXT_texture_filter_anisotropic');
    this.maxAniso = this.anisoExt
      ? Math.min(16, gl.getParameter(this.anisoExt.MAX_TEXTURE_MAX_ANISOTROPY_EXT) || 1)
      : 1;

    // Static per-context unified GPU field evaluator (zero recompiles on any edit)
    this.fieldEvaluator = new GpuFieldEvaluator(gl);
    this.paletteTex = buildPaletteLUTTexture(gl);
    this.rangeFbo = createRangeFbo(gl);
    this.fullscreenVao = gl.createVertexArray();

    this.rangeProgram = createWebGLProgramShared(gl, FULLSCREEN_VS, RANGE_FS);
    const rLoc = name => gl.getUniformLocation(this.rangeProgram, name);
    this.rangeLocations = {
      uFieldReTex: rLoc('u_fieldReTex'),
      uFieldImTex: rLoc('u_fieldImTex'),
      uGridSize: rLoc('u_gridSize'),
      uMaxSteps: rLoc('u_maxSteps')
    };

    this.packProgram = createWebGLProgramShared(gl, FULLSCREEN_VS, PACK_FS);
    const pLoc = name => gl.getUniformLocation(this.packProgram, name);
    this.packLocations = {
      uFieldReTex: pLoc('u_fieldReTex'),
      uFieldImTex: pLoc('u_fieldImTex'),
      uRangeTex: pLoc('u_rangeTex'),
      uPaletteLUT: pLoc('u_paletteLUT'),
      uGridSize: pLoc('u_gridSize'),
      uPlaneHalf: pLoc('u_planeHalf'),
      uRenderParams: pLoc('u_renderParams'),
      uOrbitParams: pLoc('u_orbitParams'),
      uDomainBcs: pLoc('u_domainBcs'),
      uDomainFlags: pLoc('u_domainFlags')
    };

    this.program = createWebGLProgramShared(gl, SURFACE_VS, SURFACE_FS);
    const loc = name => gl.getUniformLocation(this.program, name);
    this.locations = {
      aGrid: gl.getAttribLocation(this.program, 'a_grid'),
      uPackedTex: loc('u_packedTex'),
      uNormalTex: loc('u_normalTex'),
      uAlbedoTex: loc('u_albedoTex'),
      uPaletteLUT: loc('u_paletteLUT'),
      uGridSize: loc('u_gridSize'),
      uPlaneHalf: loc('u_planeHalf'),
      uModelView: loc('u_modelView'),
      uProjection: loc('u_projection'),
      uRenderParams: loc('u_renderParams'),
      uCutParams: loc('u_cutParams'),
      uDomainBcs: loc('u_domainBcs'),
      uDomainFlags: loc('u_domainFlags'),
      uOrbitParams: loc('u_orbitParams'),
      uContourParams: loc('u_contourParams')
    };

    this.continuationProgram = null;
    this.continuationLocations = null;
    this.continuationBuffer = null;
    this.mesh = null;
    this.modelViewDirty = true;
    this.projectionDirty = true;
    this.viewportWidth = 0;
    this.viewportHeight = 0;
  }

  #ensureMesh(meshRes) {
    if (this.mesh?.resolution === meshRes) return true;
    let mesh = this.meshCache.get(meshRes);
    if (!mesh) {
      const gl = this.gl;
      const { vertices, triangles } = getGridData(meshRes);
      const upload = (target, data) => {
        const buf = gl.createBuffer();
        gl.bindBuffer(target, buf);
        gl.bufferData(target, data, gl.STATIC_DRAW);
        return buf;
      };
      const vao = gl.createVertexArray();
      gl.bindVertexArray(vao);
      const vb = upload(gl.ARRAY_BUFFER, vertices);
      gl.enableVertexAttribArray(this.locations.aGrid);
      gl.vertexAttribPointer(this.locations.aGrid, 2, gl.FLOAT, false, 0, 0);
      const tb = upload(gl.ELEMENT_ARRAY_BUFFER, triangles);
      gl.bindVertexArray(null);
      mesh = {
        resolution: meshRes,
        side: meshRes + 1,
        vao,
        vertexBuffer: vb,
        triangleBuffer: tb,
        triangleCount: triangles.length,
        triangleIndexType: triangles instanceof Uint32Array ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT
      };
      this.meshCache.set(meshRes, mesh);
    }
    this.mesh = mesh;
    return true;
  }

  #ensureSheetFbos(pool, count, w, h) {
    const gl = this.gl;
    while (pool.length < count) {
      pool.push(createFBO2Attachments(gl, w, h));
    }
    for (let i = 0; i < count; i++) {
      if (pool[i].width !== w || pool[i].height !== h) {
        resizeFBO2Attachments(gl, pool[i], w, h);
      }
    }
  }

  #ensurePackedFbos(pool, count, w, h) {
    const gl = this.gl;
    while (pool.length < count) {
      pool.push(createPackedSheetFbo(gl, w, h, this.anisoExt, this.maxAniso));
    }
    for (let i = 0; i < count; i++) {
      if (pool[i].width !== w || pool[i].height !== h) {
        resizePackedSheetFbo(gl, pool[i], w, h);
      }
    }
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
    this.viewportWidth = w;
    this.viewportHeight = h;
    return true;
  }

  #drawContinuationTrace(halfX, halfZ) {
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
      this.continuationData[count * 3] = -halfX + 2 * halfX * (z.re - x0) / (x1 - x0);
      this.continuationData[count * 3 + 1] = scaleRiemannHeight(comp, hClip, hScale) + 0.012;
      this.continuationData[count * 3 + 2] = halfZ - 2 * halfZ * (z.im - y0) / (y1 - y0);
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
    }
    gl.useProgram(this.continuationProgram);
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
  }

  draw(options = this.lastOptions) {
    if (!options || !this.visible) return false;
    if (this.contextLost || this.gl.isContextLost()) { this.contextLost = true; return false; }
    this.lastOptions = options;
    if (!this.#resize()) return false;

    const pw = Math.max(1, Number(zPlaneParams.width) || 800);
    const ph = Math.max(1, Number(zPlaneParams.height) || 600);
    const plan = computeRiemannSurfaceGridPlan(state.riemannSurfaceResolution, pw, ph);
    if (!this.#ensureMesh(plan.meshResolution)) return false;

    ensureBigIntCamera(zPlaneParams);
    const gl = this.gl;
    const mesh = this.mesh;
    const side = plan.fieldSide;
    const chaining = Boolean(state.chainingEnabled);
    const chainCount = chaining ? normalizeDomainDynamicsChainCount(getEffectiveChainCount(state)) : 1;
    const stageSteps = chaining ? Math.max(1, options.stage) : 1;
    const orbitMode = chaining && chainCount > 1 ? orbitColoringModeId(state.orbitColoringMode) : 0;
    const hasBranches = orbitMode === 0 && baseExpressionHasBranches(state);
    const branchIndices = getVisibleBranchIndices(
      requireInteger(state.riemannSurfaceSheets, 'Riemann sheet count'),
      requireInteger(state.riemannSurfaceBranchCenter, 'Riemann branch center'),
      hasBranches
    );

    const evalState = options.derivativeMode > 0.5 && !state.derivativeEnabled
      ? { ...state, derivativeEnabled: true }
      : state;
    const compiled = compileStateToUnifiedExpression(evalState, { sheetAware: true, allowDynamic: true });
    const uboSig = buildUboSignature(compiled, evalState);
    const camSig = buildCameraSignature(zPlaneParams);
    const dynSig = compiled.dynamicAggregate ? `${compiled.dynamicAggregate.seqLen}:${compiled.dynamicAggregate.aggMode}:${compiled.dynamicAggregate.skipInvalid}` : '';
    const fieldSteps = orbitMode > 0 ? Math.max(stageSteps, chainCount) : stageSteps;
    const fieldSig = [
      uboSig, camSig, dynSig, side, fieldSteps, orbitMode,
      branchIndices.join(','), evalState.chainingMode, evalState.chainSeed?.re, evalState.chainSeed?.im,
      evalState.branchCutAngle, options.derivativeMode
    ].join('|');

    const surfComp = SURFACE_COMPONENT_IDS[state.riemannSurfaceComponent];
    if (!surfComp) throw new Error(`Unsupported Riemann surface component: ${state.riemannSurfaceComponent}.`);
    const hScale = requireFiniteNumber(state.riemannSurfaceHeightScale, 'Riemann height scale');
    const hClip = Math.max(LIMITS.minHeightClip, requireFiniteNumber(state.riemannSurfaceHeightClip, 'Riemann height clip'));
    const branchAngle = requireFiniteNumber(state.branchCutAngle, 'Riemann branch-cut angle');

    const paletteRow = getPaletteRowIndex(state.domainPalette);
    const showModulus = state.domainShowModulus !== undefined
      ? Boolean(state.domainShowModulus)
      : (Number(state.domainLightnessCycles) || 0) > 0.0001;
    const showPhase = Boolean(state.domainShowPhase);
    const brightnessOffset = (Number(state.domainBrightness) || 1.0) - 1.0;
    const contrast = Number(state.domainContrast) || 1.0;
    const saturation = Number.isFinite(Number(state.domainSaturation)) ? Number(state.domainSaturation) : 1.0;
    const tintStep = branchIndices.length > 1 ? 0.12 / branchIndices.length : 0;

    // Pass 1: Evaluate raw high-precision field FBOs only when math/camera/sheets change.
    if (fieldSig !== this.lastFieldSignature) {
      this.#ensureSheetFbos(this.sheetFboPool, branchIndices.length, side, side);
      for (let sIdx = 0; sIdx < branchIndices.length; sIdx++) {
        this.fieldEvaluator.evaluate({
          width: side,
          height: side,
          compiled,
          runtimeState: evalState,
          planeParams: zPlaneParams,
          gridMode: 1,
          sheetIndex: branchIndices[sIdx],
          chainCount: fieldSteps,
          recurrenceMode: orbitMode,
          allowFastTier0: true,
          targetFbo: this.sheetFboPool[sIdx]
        });
      }

      // Pass 1.5 (1x1 pixel, <0.01ms GPU): Auto-measure visible [minLogNu, maxLogNu] for fractals
      if (orbitMode > 0 && this.sheetFboPool.length > 0) {
        gl.disable(gl.DEPTH_TEST);
        gl.disable(gl.BLEND);
        gl.disable(gl.CULL_FACE);
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.rangeFbo.framebuffer);
        gl.viewport(0, 0, 1, 1);
        gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
        gl.useProgram(this.rangeProgram);
        gl.bindVertexArray(this.fullscreenVao);
        const src = this.sheetFboPool[0];
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, src.attachments[0]);
        gl.uniform1i(this.rangeLocations.uFieldReTex, 0);
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, src.attachments[1]);
        gl.uniform1i(this.rangeLocations.uFieldImTex, 1);
        gl.uniform2i(this.rangeLocations.uGridSize, side, side);
        gl.uniform1f(this.rangeLocations.uMaxSteps, fieldSteps);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.bindVertexArray(null);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      }

      this.lastFieldSignature = fieldSig;
      this.lastPackSignature = '';
    }

    // Pass 2: Pack (w, scaledH, valid) + smooth C1/Sobel normals + cavity AO + linear fractal albedo,
    // then build hardware mipmaps (16x anisotropic) so grazing cliffs & far spirals stay razor-crisp.
    const orbitColorSig = orbitMode > 0 ? `|${paletteRow}|${showPhase}|${brightnessOffset}|${contrast}|${saturation}` : '';
    const packSig = `${fieldSig}|${surfComp}|${hScale}|${hClip}|${plan.halfX.toFixed(5)}|${plan.halfZ.toFixed(5)}${orbitColorSig}`;
    if (packSig !== this.lastPackSignature) {
      this.#ensurePackedFbos(this.packedFboPool, branchIndices.length, side, side);
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.BLEND);
      gl.disable(gl.CULL_FACE);
      gl.useProgram(this.packProgram);
      gl.bindVertexArray(this.fullscreenVao);
      const pLoc = this.packLocations;
      gl.uniform2i(pLoc.uGridSize, side, side);
      gl.uniform2f(pLoc.uPlaneHalf, plan.halfX, plan.halfZ);
      gl.uniform4f(pLoc.uRenderParams, surfComp, hScale, hClip, branchAngle);
      gl.uniform4f(pLoc.uOrbitParams, orbitMode, fieldSteps, hasBranches ? 1.0 : 0.0, 0.0);
      gl.uniform4f(pLoc.uDomainFlags, paletteRow, domainPalettes.length, showModulus ? 1.0 : 0.0, showPhase ? 1.0 : 0.0);
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, this.rangeFbo.tex);
      gl.uniform1i(pLoc.uRangeTex, 2);
      gl.activeTexture(gl.TEXTURE3);
      gl.bindTexture(gl.TEXTURE_2D, this.paletteTex);
      gl.uniform1i(pLoc.uPaletteLUT, 3);

      for (let sIdx = 0; sIdx < branchIndices.length; sIdx++) {
        const src = this.sheetFboPool[sIdx];
        const dst = this.packedFboPool[sIdx];
        gl.bindFramebuffer(gl.FRAMEBUFFER, dst.framebuffer);
        gl.viewport(0, 0, side, side);
        gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1, gl.COLOR_ATTACHMENT2]);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, src.attachments[0]);
        gl.uniform1i(pLoc.uFieldReTex, 0);
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, src.attachments[1]);
        gl.uniform1i(pLoc.uFieldImTex, 1);
        gl.uniform4f(pLoc.uDomainBcs, brightnessOffset, contrast, saturation, sIdx * tintStep);
        gl.drawArrays(gl.TRIANGLES, 0, 3);

        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.bindTexture(gl.TEXTURE_2D, dst.normalTex);
        gl.generateMipmap(gl.TEXTURE_2D);
        if (orbitMode > 0) {
          gl.bindTexture(gl.TEXTURE_2D, dst.albedoTex);
          gl.generateMipmap(gl.TEXTURE_2D);
        }
      }
      gl.bindVertexArray(null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      this.lastPackSignature = packSig;
    }

    // Pass 3: Single-pass 3D opaque PBR rasterization with 16x anisotropic filtering & analytic AA grid
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.viewportWidth, this.viewportHeight);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.depthMask(true);
    gl.disable(gl.BLEND);
    gl.disable(gl.CULL_FACE);

    const hex = getCanvasBackgroundColor();
    gl.clearColor(parseInt(hex.slice(1, 3), 16) / 255, parseInt(hex.slice(3, 5), 16) / 255, parseInt(hex.slice(5, 7), 16) / 255, 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    gl.useProgram(this.program);
    const loc = this.locations;
    writeModelViewMatrix(this.modelViewMatrix, this.camera);
    writeProjectionMatrix(this.projectionMatrix, this.canvas);
    this.modelViewDirty = false;
    this.projectionDirty = false;
    gl.uniformMatrix4fv(loc.uModelView, false, this.modelViewMatrix);
    gl.uniformMatrix4fv(loc.uProjection, false, this.projectionMatrix);

    gl.uniform2i(loc.uGridSize, side, side);
    gl.uniform2f(loc.uPlaneHalf, plan.halfX, plan.halfZ);
    gl.uniform4f(loc.uRenderParams, surfComp, hScale, hClip, branchAngle);

    // Scale-invariant origin position in normalized [0,1] grid space for branch-cut masking
    const pMin = Math.min(pw, ph);
    const halfSpan = (Number(zPlaneParams.scaleMant) || 2.4) * Math.pow(10, Number(zPlaneParams.scaleExp10) || 0);
    const xHalf = halfSpan * (pw / pMin);
    const yHalf = halfSpan * (ph / pMin);
    const cRe = bigFixedToNumber(zPlaneParams.centerBigX);
    const cIm = bigFixedToNumber(zPlaneParams.centerBigY);
    const originGridX = xHalf > 0 ? 0.5 - cRe / (2 * xHalf) : 0.5;
    const originGridY = yHalf > 0 ? 0.5 - cIm / (2 * yHalf) : 0.5;
    const cutWidthWorld = hasBranches
      ? Math.max(LIMITS.branchCutPixels / Math.max(1, side - 1), 0.78 / Math.max(1, mesh.resolution)) * Math.max(plan.halfX, plan.halfZ)
      : 0.0;
    gl.uniform4f(loc.uCutParams, originGridX, originGridY, cutWidthWorld, hasBranches ? 1.0 : 0.0);

    const wire = Boolean(state.riemannSurfaceWireframe);
    const cEnabled = state.contoursEnabled ? 1.0 : 0.0;
    const cInt = Number(state.contourInterval) || 1.0;
    const cThick = Number(state.contourThickness) || 1.0;

    gl.uniform4f(loc.uDomainFlags, paletteRow, domainPalettes.length, showModulus ? 1.0 : 0.0, showPhase ? 1.0 : 0.0);
    gl.uniform4f(loc.uOrbitParams, orbitMode, fieldSteps, hasBranches ? 1.0 : 0.0, 0.0);
    gl.uniform4f(loc.uContourParams, cEnabled, cInt, cThick, wire ? 1.0 : 0.0);

    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, this.paletteTex);
    gl.uniform1i(loc.uPaletteLUT, 3);

    gl.bindVertexArray(mesh.vao);
    for (let sIdx = 0; sIdx < branchIndices.length; sIdx++) {
      const packed = this.packedFboPool[sIdx];
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, packed.packedTex);
      gl.uniform1i(loc.uPackedTex, 0);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, packed.normalTex);
      gl.uniform1i(loc.uNormalTex, 1);
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, packed.albedoTex);
      gl.uniform1i(loc.uAlbedoTex, 2);
      gl.uniform4f(loc.uDomainBcs, brightnessOffset, contrast, saturation, sIdx * tintStep);
      gl.drawElements(gl.TRIANGLES, mesh.triangleCount, mesh.triangleIndexType, 0);
    }
    gl.bindVertexArray(null);

    if (orbitMode === 0) {
      this.#drawContinuationTrace(plan.halfX, plan.halfZ);
    }

    const hudText = orbitMode === 1
      ? `escape potential | ${fieldSteps} steps | 3D dynamics`
      : orbitMode === 2
        ? `convergence landscape | ${fieldSteps} steps | 3D dynamics`
        : (() => {
            const stageLabel = state.chainingEnabled
              ? (state.progressiveIterationEnabled && state.chainCount > 1 ? `iteration ${options.stage}/${state.chainCount}` : `iteration ${options.stage}`)
              : 'output';
            const branchLabel = hasBranches ? getBranchWindowLabel(branchIndices) : 'single-valued sheet';
            return `${stageLabel} | ${getSurfaceComponentLabel(state.riemannSurfaceComponent)} | ${branchLabel}`;
          })();
    publishRiemannSurfaceHud({ text: hudText });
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
    if (gl && !gl.isContextLost()) {
      this.meshCache.forEach(m => {
        gl.deleteVertexArray(m.vao);
        gl.deleteBuffer(m.vertexBuffer);
        gl.deleteBuffer(m.triangleBuffer);
      });
      this.sheetFboPool.forEach(fbo => deleteFBO2Attachments(gl, fbo));
      this.packedFboPool.forEach(fbo => deletePackedSheetFbo(gl, fbo));
      this.fieldEvaluator?.dispose();
      if (this.rangeFbo?.framebuffer) gl.deleteFramebuffer(this.rangeFbo.framebuffer);
      if (this.rangeFbo?.tex) gl.deleteTexture(this.rangeFbo.tex);
      if (this.fullscreenVao) gl.deleteVertexArray(this.fullscreenVao);
      if (this.rangeProgram) gl.deleteProgram(this.rangeProgram);
      if (this.packProgram) gl.deleteProgram(this.packProgram);
      if (this.paletteTex) gl.deleteTexture(this.paletteTex);
      if (this.program) gl.deleteProgram(this.program);
      if (this.continuationProgram) gl.deleteProgram(this.continuationProgram);
      if (this.continuationBuffer) gl.deleteBuffer(this.continuationBuffer);
    }
    this.meshCache.clear();
    this.sheetFboPool = [];
    this.packedFboPool = [];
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
  const rendered = renderer.draw(renderer.frameOptions);
  if (!rendered) renderer.hide();
  return rendered;
}

export function hideRiemannSurface(baseCanvas) {
  baseCanvas && rendererByBase.get(baseCanvas)?.hide();
}

export function resetRiemannSurfaceViews() {
  activeRenderers.forEach(r => r.resetCamera());
}
