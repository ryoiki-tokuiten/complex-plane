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
import { createDomainPaletteGlslSource, getDomainPaletteShaderId } from '../constants/domain-palettes.js';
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
  branchCutPixels: 0.85,
  minHeightClip: 1e-7
});
const SURFACE_COMPONENT_IDS = Object.freeze({ real: 1, imaginary: 2, magnitude: 3, phase: 4 });
const SURFACE_PALETTE_GLSL = createDomainPaletteGlslSource('surfacePaletteColor');

const GRID_DATA_CACHE = new Map();
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// Static zero-recompile vertex shader: reads precomputed high-precision RGBA32F field
// from GpuFieldEvaluator via texelFetch and derives central-difference smooth normals.
const SURFACE_VS = `#version 300 es
precision highp float;
precision highp int;

in vec2 a_grid;

uniform highp sampler2D u_fieldReTex;
uniform highp sampler2D u_fieldImTex;
uniform ivec2 u_gridSize;
uniform mat4 u_modelView;
uniform mat4 u_projection;
uniform vec4 u_renderParams;   // x=surfaceComponent, y=heightScale, z=heightClip, w=branchCutAngle
uniform vec4 u_domainParams;   // x=brightness, y=contrast, z=saturation, w=lightnessCycles
uniform vec4 u_domainIntParams;// x=paletteId, y=sheetTint, z=hasOrbitTex, w=orbitMode
uniform vec4 u_cutParams;      // x=originGridX, y=originGridY, z=cutWidthGrid, w=hasBranches

out vec3 v_color;
out vec3 v_normal;
out vec3 v_viewPosition;
out float v_valid;
out vec2 v_uv;
out float v_heightVal;

const float PI = 3.1415926535897932384626433832795;
const float TWO_PI = 6.283185307179586476925286766559;
${SURFACE_PALETTE_GLSL}

float surfaceLogMagnitude(vec2 value) {
  float s = max(abs(value.x), abs(value.y));
  if (s <= 0.0) return 0.0;
  return log(1.0 + s * length(value / s));
}

bool fetchVal(ivec2 ij, out vec2 w) {
  ivec2 c = clamp(ij, ivec2(0), u_gridSize - ivec2(1));
  vec4 r = texelFetch(u_fieldReTex, c, 0);
  vec4 im = texelFetch(u_fieldImTex, c, 0);
  w = vec2(r.x + r.y, im.x + im.y);
  if (isnan(w.x) || isnan(w.y) || isinf(w.x) || isinf(w.y) || abs(w.x) > 1.0e28 || abs(w.y) > 1.0e28) {
    return false;
  }
  return true;
}

float surfaceHeight(vec2 value) {
  int comp = int(u_renderParams.x + 0.5);
  if (comp == 1) return value.x;
  if (comp == 3) return length(value);
  if (comp == 4) return atan(value.y, value.x);
  return value.y;
}

float scaledHeight(vec2 value) {
  return clamp(surfaceHeight(value) / max(u_renderParams.z, 1.0e-4), -1.0, 1.0) * u_renderParams.y;
}

bool touchesBranchCut(vec2 uv) {
  if (u_cutParams.w < 0.5 || u_cutParams.z <= 0.0) return false;
  vec2 rel = uv - u_cutParams.xy;
  vec2 ray = vec2(cos(u_renderParams.w), sin(u_renderParams.w));
  vec2 rot = vec2(dot(rel, ray), -rel.x * ray.y + rel.y * ray.x);
  return rot.x > 0.0 && abs(rot.y) < u_cutParams.z;
}

vec3 surfaceColor(vec2 value) {
  float hue = fract(atan(value.y, value.x) / TWO_PI + u_domainIntParams.y);
  float cycles = u_domainParams.w;
  float tone = atan(surfaceLogMagnitude(value) * (0.72 + max(0.05, cycles) * 0.28)) / 1.5707963267948966;
  float magL = cycles <= 0.0001 ? 0.5 : mix(0.34, 0.72, clamp(tone, 0.0, 1.0));
  float l = clamp((0.5 + (magL - 0.5) * u_domainParams.y) * u_domainParams.x, 0.08, 0.92);
  vec3 c = surfacePaletteColor(int(u_domainIntParams.x + 0.5), hue);
  c = l < 0.5 ? c * (l / 0.5) : mix(c, vec3(1.0), (l - 0.5) / 0.5);
  return mix(vec3(dot(c, vec3(0.299, 0.587, 0.114))), c, clamp(u_domainParams.z, 0.0, 1.0));
}

void main() {
  ivec2 ij = ivec2(floor(a_grid * vec2(u_gridSize - ivec2(1)) + 0.5));
  vec2 w;
  bool ok = !touchesBranchCut(a_grid) && fetchVal(ij, w);
  float h = ok ? scaledHeight(w) : 0.0;
  float rawH = ok ? surfaceHeight(w) : 0.0;
  ok = ok && !isnan(h) && !isinf(h);

  // Smooth central-difference world normal from neighbor texels
  float dx = 2.36 / float(max(1, u_gridSize.x - 1));
  float dz = 2.00 / float(max(1, u_gridSize.y - 1));
  vec2 wL, wR, wD, wU;
  bool okL = fetchVal(ij - ivec2(1, 0), wL);
  bool okR = fetchVal(ij + ivec2(1, 0), wR);
  bool okD = fetchVal(ij - ivec2(0, 1), wD);
  bool okU = fetchVal(ij + ivec2(0, 1), wU);
  float dhdx = (okL && okR) ? (scaledHeight(wR) - scaledHeight(wL)) / (2.0 * dx)
             : (okR ? (scaledHeight(wR) - h) / dx : (okL ? (h - scaledHeight(wL)) / dx : 0.0));
  float dhdz = (okD && okU) ? (scaledHeight(wU) - scaledHeight(wD)) / (2.0 * dz)
             : (okU ? (scaledHeight(wU) - h) / dz : (okD ? (h - scaledHeight(wD)) / dz : 0.0));
  vec3 objN = normalize(vec3(-dhdx, 1.0, -dhdz));

  vec4 vp = u_modelView * vec4(mix(-1.18, 1.18, a_grid.x), h, mix(-1.0, 1.0, a_grid.y), 1.0);
  v_viewPosition = vp.xyz;
  v_normal = normalize(mat3(u_modelView) * objN);
  v_color = ok ? surfaceColor(w) : vec3(0.0);
  v_valid = ok ? 1.0 : 0.0;
  v_uv = a_grid;
  v_heightVal = rawH;
  gl_Position = u_projection * vp;
}
`;

// Static zero-recompile fragment shader: shades surface, blends high-res cqs orbit
// dynamics texture when active, and draws analytic screen-space contour isolines.
const SURFACE_FS = `#version 300 es
precision highp float;
precision highp int;

const float TWO_PI = 6.283185307179586476925286766559;

uniform highp sampler2D u_orbitReTex;
uniform highp sampler2D u_orbitImTex;
uniform ivec2 u_orbitSize;
uniform vec4 u_domainParams;   // x=brightness, y=contrast, z=saturation, w=lightnessCycles
uniform vec4 u_domainIntParams;// x=paletteId, y=sheetTint, z=hasOrbitTex, w=orbitMode
uniform vec4 u_contourParams;  // x=contoursEnabled, y=interval, z=thickness, w=wirePass

in vec3 v_color;
in vec3 v_normal;
in vec3 v_viewPosition;
in float v_valid;
in vec2 v_uv;
in float v_heightVal;

out vec4 outColor;

${SURFACE_PALETTE_GLSL}

vec3 sampleOrbitColor(vec2 uv) {
  ivec2 px = clamp(ivec2(floor(uv * vec2(u_orbitSize))), ivec2(0), u_orbitSize - ivec2(1));
  vec4 r = texelFetch(u_orbitReTex, px, 0);
  vec4 im = texelFetch(u_orbitImTex, px, 0);
  if (r.w < 0.5e30) {
    return vec3(0.02, 0.025, 0.045);
  }
  float hue = fract(atan(im.x, r.x) / TWO_PI);
  vec3 base = surfacePaletteColor(int(u_domainIntParams.x + 0.5), hue);
  float l = clamp((0.5 + (0.56 - 0.5) * u_domainParams.y) * u_domainParams.x, 0.08, 0.92);
  vec3 lit = l < 0.5 ? base * (l / 0.5) : mix(base, vec3(1.0), (l - 0.5) / 0.5);
  return mix(vec3(dot(lit, vec3(0.299, 0.587, 0.114))), lit, clamp(u_domainParams.z, 0.0, 1.0));
}

vec3 shadeSurface(vec3 color, vec3 normal, vec3 vp) {
  vec3 albedo = max(color, vec3(0.0));
  vec3 viewDir = normalize(-vp);
  vec3 keyDir = vec3(0.565685, 0.707107, 0.424264);
  vec3 fillDir = vec3(-0.588348, 0.196116, -0.784465);
  float key = max(dot(normal, keyDir), 0.0);
  float fill = max(dot(normal, fillDir), 0.0);
  float rim = 1.0 - max(dot(normal, viewDir), 0.0);
  rim *= rim;
  float h = max(dot(normal, normalize(keyDir + viewDir)), 0.0);
  h *= h; h *= h; h *= h; h *= h;
  vec3 lit = albedo * (0.16 + key * 1.18 + fill * 0.34)
           + vec3(1.0, 0.92, 0.82) * h * 0.82
           + mix(albedo, vec3(0.42, 0.58, 0.92), 0.55) * rim * 0.28;
  lit *= mix(0.72, 1.0, smoothstep(-0.2, 0.85, normal.y));
  return lit / (lit + vec3(0.72));
}

void main() {
  if (v_valid < 0.995) discard;
  if (u_contourParams.w > 0.5) {
    outColor = vec4(mix(v_color, vec3(0.92, 0.88, 1.0), 0.7), 0.42);
    return;
  }
  vec3 baseColor = (u_domainIntParams.z > 0.5) ? sampleOrbitColor(v_uv) : v_color;
  vec3 n = normalize(v_normal);
  if (!gl_FrontFacing) n = -n;
  vec3 finalColor = shadeSurface(baseColor, n, v_viewPosition);

  if (u_contourParams.x > 0.5) {
    float d = length(vec2(dFdx(v_heightVal), dFdy(v_heightVal)));
    if (d > 1.0e-6) {
      float iv = max(u_contourParams.y, 1.0e-6);
      float dist = abs(v_heightVal / iv - floor(v_heightVal / iv + 0.5)) * iv / d;
      float line = 1.0 - smoothstep(max(0.0, u_contourParams.z - 0.5), u_contourParams.z + 0.5, dist);
      vec3 ink = dot(finalColor, vec3(0.2126, 0.7152, 0.0722)) < 0.45 ? vec3(0.96, 0.97, 1.0) : vec3(0.04, 0.05, 0.08);
      finalColor = mix(finalColor, ink, line * 0.85);
    }
  }
  outColor = vec4(finalColor, 0.90);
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
    this.meshCache = new Map();
    this.sheetFboPool = [];
    this.orbitFboPool = [];
    this.lastFieldSignature = '';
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
    this.orbitFboPool = [];
    this.lastFieldSignature = '';

    // Static per-context unified GPU field evaluator (zero recompiles on any edit)
    this.fieldEvaluator = new GpuFieldEvaluator(gl);
    this.program = createWebGLProgramShared(gl, SURFACE_VS, SURFACE_FS);
    const loc = name => gl.getUniformLocation(this.program, name);
    this.locations = {
      aGrid: gl.getAttribLocation(this.program, 'a_grid'),
      uFieldReTex: loc('u_fieldReTex'),
      uFieldImTex: loc('u_fieldImTex'),
      uOrbitReTex: loc('u_orbitReTex'),
      uOrbitImTex: loc('u_orbitImTex'),
      uGridSize: loc('u_gridSize'),
      uOrbitSize: loc('u_orbitSize'),
      uModelView: loc('u_modelView'),
      uProjection: loc('u_projection'),
      uRenderParams: loc('u_renderParams'),
      uDomainParams: loc('u_domainParams'),
      uDomainIntParams: loc('u_domainIntParams'),
      uCutParams: loc('u_cutParams'),
      uContourParams: loc('u_contourParams')
    };
    this.dummyTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.dummyTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, 1, 1, 0, gl.RGBA, gl.FLOAT, new Float32Array(4));

    this.continuationProgram = null;
    this.continuationLocations = null;
    this.continuationBuffer = null;
    this.mesh = null;
    this.modelViewDirty = true;
    this.projectionDirty = true;
    this.viewportWidth = 0;
    this.viewportHeight = 0;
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
        gl.bindBuffer(target, buf);
        gl.bufferData(target, data, gl.STATIC_DRAW);
        return buf;
      };
      const vao = gl.createVertexArray();
      gl.bindVertexArray(vao);
      const vb = upload(gl.ARRAY_BUFFER, vertices);
      gl.enableVertexAttribArray(this.locations.aGrid);
      gl.vertexAttribPointer(this.locations.aGrid, 2, gl.FLOAT, false, 0, 0);
      gl.bindVertexArray(null);
      const tb = upload(gl.ELEMENT_ARRAY_BUFFER, triangles);
      const lb = upload(gl.ELEMENT_ARRAY_BUFFER, lines);
      mesh = {
        resolution: res,
        side: res + 1,
        vao,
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
    if (!this.#resize() || !this.#ensureMesh()) return false;

    ensureBigIntCamera(zPlaneParams);
    const gl = this.gl;
    const mesh = this.mesh;
    const side = mesh.side;
    const hasBranches = baseExpressionHasBranches(state);
    const branchIndices = getVisibleBranchIndices(
      requireInteger(state.riemannSurfaceSheets, 'Riemann sheet count'),
      requireInteger(state.riemannSurfaceBranchCenter, 'Riemann branch center'),
      hasBranches
    );

    const chaining = Boolean(state.chainingEnabled);
    const chainCount = chaining ? normalizeDomainDynamicsChainCount(getEffectiveChainCount(state)) : 1;
    const stageSteps = chaining ? Math.max(1, options.stage) : 1;
    const orbitMode = chaining && chainCount > 1 ? orbitColoringModeId(state.orbitColoringMode) : 0;
    const needOrbitTex = orbitMode === 1 || orbitMode === 2;
    const orbitDim = needOrbitTex ? Math.min(768, Math.max(384, side)) : 1;

    const evalState = options.derivativeMode > 0.5 && !state.derivativeEnabled
      ? { ...state, derivativeEnabled: true }
      : state;
    const compiled = compileStateToUnifiedExpression(evalState, { sheetAware: true, allowDynamic: true });
    const uboSig = buildUboSignature(compiled, evalState);
    const camSig = buildCameraSignature(zPlaneParams);
    const dynSig = compiled.dynamicAggregate ? `${compiled.dynamicAggregate.seqLen}:${compiled.dynamicAggregate.aggMode}:${compiled.dynamicAggregate.skipInvalid}` : '';
    const fieldSig = [
      uboSig, camSig, dynSig, side, stageSteps, chainCount, orbitMode,
      branchIndices.join(','), evalState.chainingMode, evalState.chainSeed?.re, evalState.chainSeed?.im,
      evalState.branchCutAngle, options.derivativeMode
    ].join('|');

    // Only re-evaluate field FBOs when math/camera/sheet parameters change; 3D camera orbiting is pure rasterization
    if (fieldSig !== this.lastFieldSignature) {
      this.#ensureSheetFbos(this.sheetFboPool, branchIndices.length, side, side);
      if (needOrbitTex) {
        this.#ensureSheetFbos(this.orbitFboPool, branchIndices.length, orbitDim, orbitDim);
      }
      for (let sIdx = 0; sIdx < branchIndices.length; sIdx++) {
        const bIdx = branchIndices[sIdx];
        this.fieldEvaluator.evaluate({
          width: side,
          height: side,
          compiled,
          runtimeState: evalState,
          planeParams: zPlaneParams,
          gridMode: 1,
          sheetIndex: bIdx,
          chainCount: stageSteps,
          recurrenceMode: 0,
          allowFastTier0: true,
          targetFbo: this.sheetFboPool[sIdx]
        });
        if (needOrbitTex) {
          this.fieldEvaluator.evaluate({
            width: orbitDim,
            height: orbitDim,
            compiled,
            runtimeState: evalState,
            planeParams: zPlaneParams,
            gridMode: 1,
            sheetIndex: bIdx,
            chainCount,
            recurrenceMode: orbitMode,
            allowFastTier0: true,
            targetFbo: this.orbitFboPool[sIdx]
          });
        }
      }
      this.lastFieldSignature = fieldSig;
    }

    // 3D Surface Rasterization Pass
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.viewportWidth, this.viewportHeight);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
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

    const surfComp = SURFACE_COMPONENT_IDS[state.riemannSurfaceComponent];
    if (!surfComp) throw new Error(`Unsupported Riemann surface component: ${state.riemannSurfaceComponent}.`);
    const hScale = requireFiniteNumber(state.riemannSurfaceHeightScale, 'Riemann height scale');
    const hClip = Math.max(LIMITS.minHeightClip, requireFiniteNumber(state.riemannSurfaceHeightClip, 'Riemann height clip'));
    const branchAngle = requireFiniteNumber(state.branchCutAngle, 'Riemann branch-cut angle');

    gl.uniform2i(loc.uGridSize, side, side);
    gl.uniform2i(loc.uOrbitSize, orbitDim, orbitDim);
    gl.uniform4f(loc.uRenderParams, surfComp, hScale, hClip, branchAngle);
    gl.uniform4f(
      loc.uDomainParams,
      Number(state.domainBrightness) || 1,
      Number(state.domainContrast) || 1,
      Number(state.domainSaturation) || 1,
      Number(state.domainLightnessCycles) || 1
    );

    // Scale-invariant origin position in normalized [0,1] grid space for branch-cut masking
    const pw = Math.max(1, Number(zPlaneParams.width) || 800);
    const ph = Math.max(1, Number(zPlaneParams.height) || 600);
    const pMin = Math.min(pw, ph);
    const halfSpan = (Number(zPlaneParams.scaleMant) || 2.4) * Math.pow(10, Number(zPlaneParams.scaleExp10) || 0);
    const xHalf = halfSpan * (pw / pMin);
    const yHalf = halfSpan * (ph / pMin);
    const cRe = bigFixedToNumber(zPlaneParams.centerBigX);
    const cIm = bigFixedToNumber(zPlaneParams.centerBigY);
    const originGridX = xHalf > 0 ? 0.5 - cRe / (2 * xHalf) : 0.5;
    const originGridY = yHalf > 0 ? 0.5 - cIm / (2 * yHalf) : 0.5;
    const cutWidthGrid = hasBranches ? LIMITS.branchCutPixels / Math.max(1, side - 1) : 0.0;
    gl.uniform4f(loc.uCutParams, originGridX, originGridY, cutWidthGrid, hasBranches ? 1.0 : 0.0);

    const paletteId = getDomainPaletteShaderId(state.domainPalette);
    const tintStep = branchIndices.length > 1 ? 0.12 / branchIndices.length : 0;
    const wire = Boolean(state.riemannSurfaceWireframe);
    const cEnabled = state.contoursEnabled ? 1.0 : 0.0;
    const cInt = Number(state.contourInterval) || 1.0;
    const cThick = Number(state.contourThickness) || 1.0;

    gl.bindVertexArray(mesh.vao);
    for (let sIdx = 0; sIdx < branchIndices.length; sIdx++) {
      const fbo = this.sheetFboPool[sIdx];
      const orbitFbo = needOrbitTex ? this.orbitFboPool[sIdx] : null;
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, fbo.attachments[0]);
      gl.uniform1i(loc.uFieldReTex, 0);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, fbo.attachments[1]);
      gl.uniform1i(loc.uFieldImTex, 1);
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, orbitFbo ? orbitFbo.attachments[0] : this.dummyTex);
      gl.uniform1i(loc.uOrbitReTex, 2);
      gl.activeTexture(gl.TEXTURE3);
      gl.bindTexture(gl.TEXTURE_2D, orbitFbo ? orbitFbo.attachments[1] : this.dummyTex);
      gl.uniform1i(loc.uOrbitImTex, 3);

      gl.uniform4f(loc.uDomainIntParams, paletteId, sIdx * tintStep, needOrbitTex ? 1.0 : 0.0, orbitMode);
      gl.uniform4f(loc.uContourParams, cEnabled, cInt, cThick, 0.0);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, mesh.triangleBuffer);
      gl.drawElements(gl.TRIANGLES, mesh.triangleCount, mesh.triangleIndexType, 0);

      if (wire) {
        gl.uniform4f(loc.uContourParams, 0.0, cInt, cThick, 1.0);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, mesh.lineBuffer);
        gl.drawElements(gl.LINES, mesh.lineCount, mesh.lineIndexType, 0);
      }
    }
    gl.bindVertexArray(null);
    this.#drawContinuationTrace();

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
    if (gl && !gl.isContextLost()) {
      this.meshCache.forEach(m => {
        gl.deleteVertexArray(m.vao);
        gl.deleteBuffer(m.vertexBuffer);
        gl.deleteBuffer(m.triangleBuffer);
        gl.deleteBuffer(m.lineBuffer);
      });
      this.sheetFboPool.forEach(fbo => deleteFBO2Attachments(gl, fbo));
      this.orbitFboPool.forEach(fbo => deleteFBO2Attachments(gl, fbo));
      this.fieldEvaluator?.dispose();
      if (this.program) gl.deleteProgram(this.program);
      if (this.dummyTex) gl.deleteTexture(this.dummyTex);
      if (this.continuationProgram) gl.deleteProgram(this.continuationProgram);
      if (this.continuationBuffer) gl.deleteBuffer(this.continuationBuffer);
    }
    this.meshCache.clear();
    this.sheetFboPool = [];
    this.orbitFboPool = [];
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
