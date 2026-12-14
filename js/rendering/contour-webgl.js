import { state } from '../store/state.js';
import { createWebGLProgramShared } from './webgl-shared.js';
import { createDomainPaletteGlslSource, getDomainPaletteShaderId } from '../constants/domain-palettes.js';
import { paletteLutFor } from '../constants/surface-palettes.js';
import {
    GpuFieldEvaluator,
    compileStateToUnifiedExpression,
    evaluateRealPullbackField,
    setProgramUniforms,
    inspectProgramMetadata
} from './gpu-math-core.js';

const FULLSCREEN_VS = `#version 300 es
precision highp float;
const vec2 POS[3] = vec2[3](vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
void main() {
    gl_Position = vec4(POS[gl_VertexID], 0.0, 1.0);
}
`;

const CONTOUR_INK_GLSL = `
vec3 applyContourInk(vec3 rgb, float val, float grad, float interval, float thickness, float lumCut, vec3 lightInk, vec3 darkInk) {
    if (grad <= 1e-12) return rgb;
    float scaled = val / interval;
    float distPx = (abs(scaled - floor(scaled + 0.5)) * interval) / grad;
    float lineHalf = 0.5 * thickness;
    float aa = max(0.75, 0.55 * thickness);
    if (distPx >= lineHalf + aa) return rgb;
    float t = clamp((distPx - lineHalf) / aa, 0.0, 1.0);
    float alpha = (1.0 - t * t * (3.0 - 2.0 * t)) * 0.92;
    float lum = dot(rgb, vec3(0.2126, 0.7152, 0.0722));
    return mix(rgb, lum < lumCut ? lightInk : darkInk, alpha);
}
`;

const SCALAR_GRID_FS = `#version 300 es
precision highp float;

uniform sampler2D u_gridTex;
uniform vec2 u_resolution;
uniform vec2 u_srcSize;
uniform int u_contoursEnabled;
uniform float u_interval;
uniform float u_thickness;

out vec4 outColor;

${CONTOUR_INK_GLSL}

vec4 sampleGrid(vec2 px) {
    vec2 uv = clamp(px / u_resolution, vec2(0.0), vec2(1.0));
    float sx = uv.x * (u_srcSize.x - 1.0);
    float sy = uv.y * (u_srcSize.y - 1.0);
    int x0 = clamp(int(floor(sx)), 0, int(u_srcSize.x) - 1);
    int y0 = clamp(int(floor(sy)), 0, int(u_srcSize.y) - 1);
    int x1 = min(x0 + 1, int(u_srcSize.x) - 1);
    int y1 = min(y0 + 1, int(u_srcSize.y) - 1);
    float tx = sx - float(x0);
    float ty = sy - float(y0);
    vec4 top = mix(texelFetch(u_gridTex, ivec2(x0, y0), 0), texelFetch(u_gridTex, ivec2(x1, y0), 0), tx);
    vec4 bot = mix(texelFetch(u_gridTex, ivec2(x0, y1), 0), texelFetch(u_gridTex, ivec2(x1, y1), 0), tx);
    return mix(top, bot, ty);
}

void main() {
    vec2 px = gl_FragCoord.xy;
    vec4 c = sampleGrid(px);
    if (isnan(c.w) || isinf(c.w)) { outColor = vec4(0.0); return; }
    vec3 rgb = clamp(c.rgb, 0.0, 1.0);
    if (u_contoursEnabled != 0 && u_interval > 1e-9 && u_thickness > 0.0) {
        vec4 sL = sampleGrid(px - vec2(1.0, 0.0)), sR = sampleGrid(px + vec2(1.0, 0.0));
        vec4 sD = sampleGrid(px - vec2(0.0, 1.0)), sU = sampleGrid(px + vec2(0.0, 1.0));
        float dx = (!isnan(sL.w) && !isnan(sR.w)) ? 0.5 * (sR.w - sL.w)
                 : (!isnan(sR.w) ? (sR.w - c.w) : (!isnan(sL.w) ? (c.w - sL.w) : 0.0));
        float dy = (!isnan(sD.w) && !isnan(sU.w)) ? 0.5 * (sU.w - sD.w)
                 : (!isnan(sU.w) ? (sU.w - c.w) : (!isnan(sD.w) ? (c.w - sD.w) : 0.0));
        rgb = applyContourInk(rgb, c.w, length(vec2(dx, dy)), u_interval, u_thickness, 0.46,
            vec3(246.0 / 255.0, 249.0 / 255.0, 1.0), vec3(8.0 / 255.0, 10.0 / 255.0, 18.0 / 255.0));
    }
    outColor = vec4(rgb, 1.0);
}
`;

// Unified 2nd-pass isoline shader: reads the 1-pass GpuFieldEvaluator RGBA32F output
// via 5 texelFetch calls (center + 4 cardinal neighbors) instead of re-evaluating f(z) 5x.
const FIELD_CONTOUR_FS = `#version 300 es
precision highp float;
precision highp int;

const float PI = 3.1415926535897932384626433832795;
const float TWO_PI = 6.283185307179586476925286766559;

${createDomainPaletteGlslSource('contourPaletteColor')}
${CONTOUR_INK_GLSL}

uniform highp sampler2D u_fieldReTex;
uniform highp sampler2D u_fieldImTex;
uniform highp sampler2D u_paletteLutTex;
uniform ivec2 u_fieldSize;
uniform int u_colorMode; // 0 = complex domain coloring, 1 = real surface palette (height), 2 = real surface palette (phase)
uniform int u_component; // 0 = real, 1 = imaginary, 2 = magnitude, 3 = phase
uniform int u_paletteId;
uniform float u_brightness;
uniform float u_contrast;
uniform float u_saturation;
uniform float u_lightnessCycles;
uniform float u_heightScale;
uniform int u_contoursEnabled;
uniform float u_interval;
uniform float u_thickness;

out vec4 outColor;

bool fetchField(ivec2 px, out vec2 w) {
    ivec2 clamped = clamp(px, ivec2(0), u_fieldSize - ivec2(1));
    vec4 r = texelFetch(u_fieldReTex, clamped, 0);
    vec4 im = texelFetch(u_fieldImTex, clamped, 0);
    w = vec2(r.x + r.y, im.x + im.y);
    if (isnan(w.x) || isnan(w.y) || isinf(w.x) || isinf(w.y) || abs(w.x) > 1.0e28 || abs(w.y) > 1.0e28) {
        return false;
    }
    return true;
}

float extractComponent(vec2 w) {
    if (u_component == 0) return w.x;
    if (u_component == 1) return w.y;
    if (u_component == 2) return length(w);
    return atan(w.y, w.x);
}

vec3 domainColor(vec2 w) {
    float r = length(w);
    vec3 base = contourPaletteColor(u_paletteId, fract(atan(w.y, w.x) / TWO_PI));
    vec3 col = mix(vec3(dot(base, vec3(0.299, 0.587, 0.114))), base, clamp(u_saturation, 0.0, 1.0));
    float lightness;
    if (u_lightnessCycles <= 0.0001) {
        lightness = clamp(0.5 * u_brightness, 0.05, 0.95);
    } else {
        float norm = clamp(((r > 0.0 ? log(r) : -8.0) + 8.0) / 16.0, 0.0, 1.0);
        float tone = clamp(0.5 + (norm - 0.5) * max(0.05, u_lightnessCycles), 0.0, 1.0);
        lightness = clamp((0.5 + (0.34 + 0.38 * tone - 0.5) * u_contrast) * u_brightness, 0.05, 0.95);
    }
    float bias = lightness < 0.5 ? 0.0 : (lightness - 0.5) * 2.0;
    float scale = lightness < 0.5 ? lightness * 2.0 : 1.0 - bias;
    return clamp(scale * col + bias, 0.0, 1.0);
}

vec3 realSurfaceColor(vec2 w, float val) {
    float t;
    if (u_colorMode == 2) {
        t = fract((atan(w.y, w.x) + PI) / TWO_PI);
    } else {
        float scaled = clamp(val * max(0.05, u_heightScale) * 0.25, -1.0, 1.0);
        t = 0.5 + 0.5 * scaled;
    }
    int idx = clamp(int(floor(t * 255.0 + 0.5)), 0, 255);
    return texelFetch(u_paletteLutTex, ivec2(idx, 0), 0).rgb;
}

float wrapDelta(float d) {
    return u_component == 3 ? d - floor((d + PI) / TWO_PI) * TWO_PI : d;
}

void main() {
    ivec2 px = ivec2(gl_FragCoord.xy);
    vec2 w;
    if (!fetchField(px, w)) {
        outColor = vec4(6.0 / 255.0, 8.0 / 255.0, 15.0 / 255.0, 1.0);
        return;
    }
    float centerVal = extractComponent(w);
    vec3 rgb = (u_colorMode == 0) ? domainColor(w) : realSurfaceColor(w, centerVal);

    if (u_contoursEnabled != 0 && u_interval > 1e-9 && u_thickness > 0.0) {
        vec2 wL, wR, wD, wU;
        bool okL = fetchField(px - ivec2(1, 0), wL);
        bool okR = fetchField(px + ivec2(1, 0), wR);
        bool okD = fetchField(px - ivec2(0, 1), wD);
        bool okU = fetchField(px + ivec2(0, 1), wU);
        float dx = (okL && okR) ? 0.5 * wrapDelta(extractComponent(wR) - extractComponent(wL))
                 : (okR ? wrapDelta(extractComponent(wR) - centerVal)
                 : (okL ? wrapDelta(centerVal - extractComponent(wL)) : 0.0));
        float dy = (okD && okU) ? 0.5 * wrapDelta(extractComponent(wU) - extractComponent(wD))
                 : (okU ? wrapDelta(extractComponent(wU) - centerVal)
                 : (okD ? wrapDelta(centerVal - extractComponent(wD)) : 0.0));
        rgb = applyContourInk(rgb, centerVal, length(vec2(dx, dy)), u_interval, u_thickness, 0.45,
            vec3(247.0 / 255.0), vec3(9.0 / 255.0));
    }
    outColor = vec4(rgb, 1.0);
}
`;

const COMPONENT_IDS = Object.freeze({ real: 0, imaginary: 1, imag: 1, magnitude: 2, phase: 3 });

let _gpu = null;

function getContourGPU() {
    if (_gpu?.gl && !_gpu.gl.isContextLost()) return _gpu;
    if (typeof document === 'undefined') {
        throw new Error('2D contour WebGL2 rendering requires a browser DOM.');
    }
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2', {
        alpha: true,
        antialias: false,
        depth: false,
        stencil: false,
        premultipliedAlpha: false,
        preserveDrawingBuffer: true,
        powerPreference: 'high-performance'
    });
    if (!gl) {
        throw new Error('WebGL2 context unavailable for 2D contour rendering.');
    }

    const vao = gl.createVertexArray();
    const scalarProgram = createWebGLProgramShared(gl, FULLSCREEN_VS, SCALAR_GRID_FS);
    const fieldProgram = inspectProgramMetadata(gl, createWebGLProgramShared(gl, FULLSCREEN_VS, FIELD_CONTOUR_FS));
    const fieldEvaluator = new GpuFieldEvaluator(gl);

    const gridTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, gridTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    const paletteLutTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, paletteLutTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, 256, 1, 0, gl.RGBA, gl.FLOAT, new Float32Array(256 * 4));

    const getLocs = (prog, names) => Object.fromEntries(names.map(n => [n, gl.getUniformLocation(prog, n)]));
    _gpu = {
        canvas,
        gl,
        vao,
        gridTex,
        paletteLutTex,
        paletteLutBuf: new Float32Array(256 * 4),
        lastPaletteLutKey: '',
        packBuf: null,
        fieldEvaluator,
        scalarProgram,
        scalarLocs: getLocs(scalarProgram, [
            'u_gridTex', 'u_resolution', 'u_srcSize', 'u_contoursEnabled', 'u_interval', 'u_thickness'
        ]),
        fieldProgram
    };
    return _gpu;
}

function uploadSurfacePaletteLut(gpu, paletteName, brightness, contrast, saturation) {
    const key = `${paletteName}|${brightness}|${contrast}|${saturation}`;
    if (gpu.lastPaletteLutKey === key) return;
    const lut = paletteLutFor(paletteName, { brightness, contrast, saturation });
    const buf = gpu.paletteLutBuf;
    for (let i = 0; i < 256; i++) {
        buf[i * 4] = lut[i * 3] ?? 0;
        buf[i * 4 + 1] = lut[i * 3 + 1] ?? 0;
        buf[i * 4 + 2] = lut[i * 3 + 2] ?? 0;
        buf[i * 4 + 3] = 1.0;
    }
    const { gl } = gpu;
    gl.bindTexture(gl.TEXTURE_2D, gpu.paletteLutTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, 256, 1, 0, gl.RGBA, gl.FLOAT, buf);
    gpu.lastPaletteLutKey = key;
}

function resizeGPUCanvas(gpu, width, height) {
    if (gpu.canvas.width !== width || gpu.canvas.height !== height) {
        gpu.canvas.width = width;
        gpu.canvas.height = height;
    }
}

function drawAndBlit(gpu, ctx, width, height) {
    const { gl } = gpu;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, width, height);
    gl.bindVertexArray(gpu.vao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindVertexArray(null);
    ctx.clearRect(0, 0, width, height);
    ctx.drawImage(gpu.canvas, 0, 0, width, height);
}

export function renderScalarGridContourWebGL(ctx, width, height, scalarGrid, contourOpts) {
    const gpu = getContourGPU();
    if (!scalarGrid) throw new Error('Scalar grid contour rendering requires scalarGrid data.');
    const { values, colors, sourceWidth, sourceHeight } = scalarGrid;
    const count = sourceWidth * sourceHeight;
    if (!values || !colors || count < 1 || values.length < count || colors.length < count * 3) {
        throw new Error('Scalar grid contour data is incomplete.');
    }

    const needFloats = count * 4;
    if (!gpu.packBuf || gpu.packBuf.length < needFloats) gpu.packBuf = new Float32Array(needFloats);
    const packed = gpu.packBuf;
    for (let i = 0; i < count; i++) {
        const i3 = i * 3, i4 = i * 4;
        packed[i4] = colors[i3];
        packed[i4 + 1] = colors[i3 + 1];
        packed[i4 + 2] = colors[i3 + 2];
        packed[i4 + 3] = values[i];
    }

    const { gl } = gpu;
    resizeGPUCanvas(gpu, width, height);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, width, height);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, gpu.gridTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, sourceWidth, sourceHeight, 0, gl.RGBA, gl.FLOAT, packed.subarray(0, needFloats));

    gl.useProgram(gpu.scalarProgram);
    const L = gpu.scalarLocs;
    gl.uniform1i(L.u_gridTex, 0);
    gl.uniform2f(L.u_resolution, width, height);
    gl.uniform2f(L.u_srcSize, sourceWidth, sourceHeight);
    gl.uniform1i(L.u_contoursEnabled, contourOpts.contoursEnabled ? 1 : 0);
    gl.uniform1f(L.u_interval, contourOpts.contourInterval);
    gl.uniform1f(L.u_thickness, contourOpts.contourThickness);

    drawAndBlit(gpu, ctx, width, height);
    return true;
}

/**
 * Unified 2-pass WebGL2 Complex Map 2D Contour renderer:
 *   Pass 1: GpuFieldEvaluator computes f(z) once per pixel (arbitrary OC, AC, Taylor,
 *           derivatives, Dynamic Aggregates, and 96-bit BigInt camera).
 *   Pass 2: FIELD_CONTOUR_FS fetches center + 4 cardinal neighbors via texelFetch.
 * Zero CPU fallbacks.
 */
export function renderMapContourWebGL(ctx, width, height, opts) {
    const gpu = getContourGPU();
    const runtimeState = opts.runtimeState || state;
    const compId = COMPONENT_IDS[opts.component];
    if (compId === undefined) throw new Error(`Unsupported 2D contour component: ${opts.component}`);
    const paletteId = getDomainPaletteShaderId(opts.paletteId);

    const compiled = compileStateToUnifiedExpression(runtimeState, { allowDynamic: true, sheetAware: false });
    const useBigCam = Boolean(opts.planeParams && !opts.forceFloatBounds);
    const bounds = !useBigCam && opts.xRange && opts.yRange
        ? [opts.xRange[0], opts.yRange[0], opts.xRange[1], opts.yRange[1]]
        : null;

    // Pass 1: Evaluate the complex field once into RGBA32F FBO
    const field = gpu.fieldEvaluator.evaluate({
        width,
        height,
        compiled,
        runtimeState,
        planeParams: useBigCam ? opts.planeParams : null,
        bounds,
        gridMode: 0,
        recurrenceMode: 0,
        allowFastTier0: true
    });

    // Pass 2: 5-texelFetch neighbor-gradient isoline + domain coloring pass
    const { gl } = gpu;
    resizeGPUCanvas(gpu, width, height);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, width, height);
    gl.useProgram(gpu.fieldProgram.program);
    setProgramUniforms(gl, gpu.fieldProgram, {
        u_fieldReTex: field.reTex,
        u_fieldImTex: field.imTex,
        u_paletteLutTex: gpu.paletteLutTex,
        u_fieldSize: [width, height],
        u_colorMode: 0,
        u_component: compId,
        u_paletteId: paletteId,
        u_brightness: opts.style?.brightness ?? 1.0,
        u_contrast: opts.style?.contrast ?? 1.0,
        u_saturation: opts.style?.saturation ?? 1.0,
        u_lightnessCycles: opts.style?.lightnessCycles ?? 1.0,
        u_heightScale: 1.0,
        u_contoursEnabled: opts.contoursEnabled ? 1 : 0,
        u_interval: opts.contourInterval,
        u_thickness: opts.contourThickness
    });
    // Explicitly upload ivec2 u_fieldSize (setProgramUniforms handles INT/FLOAT_VEC2)
    const fieldSizeLoc = gpu.fieldProgram.uniformLocations.get('u_fieldSize')?.loc;
    if (fieldSizeLoc) gl.uniform2i(fieldSizeLoc, width, height);

    drawAndBlit(gpu, ctx, width, height);
    return true;
}

/**
 * Unified 2-pass WebGL2 Real Plot 2D Contour renderer:
 *   Pass 1: Compiles real pullback u(x,y) + i*v(x,y) -> f(u + i*v) to canonical bytecode
 *           and evaluates once per pixel on GPU via GpuFieldEvaluator.
 *   Pass 2: 5-texelFetch neighbor-gradient isoline + surface palette LUT.
 * Zero CPU fallbacks.
 */
export function renderRealFieldContourWebGL(ctx, width, height, opts) {
    const gpu = getContourGPU();
    const runtimeState = opts.runtimeState || state;
    const compId = COMPONENT_IDS[opts.component ?? runtimeState.realPlotsOutputComponent];
    if (compId === undefined) throw new Error(`Unsupported real contour component: ${opts.component}`);

    const useBigCam = Boolean(opts.planeParams && !opts.forceFloatBounds);
    const bounds = !useBigCam && opts.xRange && opts.yRange
        ? [opts.xRange[0], opts.yRange[0], opts.xRange[1], opts.yRange[1]]
        : null;

    const field = evaluateRealPullbackField(gpu.fieldEvaluator, {
        width,
        height,
        uExpr: opts.uExpr ?? runtimeState.realPlotsInputExpr ?? 'x',
        vExpr: opts.vExpr ?? runtimeState.realPlotsImagExpr ?? 'y',
        runtimeState,
        planeParams: useBigCam ? opts.planeParams : null,
        bounds,
        gridMode: 0,
        allowFastTier0: true
    });

    uploadSurfacePaletteLut(
        gpu,
        opts.palette ?? runtimeState.surfacePalette,
        opts.brightness ?? runtimeState.realPlotsBrightness ?? 0.5,
        opts.contrast ?? runtimeState.realPlotsContrast ?? 1.0,
        opts.saturation ?? runtimeState.realPlotsSaturation ?? 1.0
    );

    const { gl } = gpu;
    resizeGPUCanvas(gpu, width, height);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, width, height);
    gl.useProgram(gpu.fieldProgram.program);
    const colorMode = (opts.colorMode ?? runtimeState.realPlotsColorMode) === 'phase' ? 2 : 1;
    setProgramUniforms(gl, gpu.fieldProgram, {
        u_fieldReTex: field.reTex,
        u_fieldImTex: field.imTex,
        u_paletteLutTex: gpu.paletteLutTex,
        u_colorMode: colorMode,
        u_component: compId,
        u_paletteId: 0,
        u_brightness: 1.0,
        u_contrast: 1.0,
        u_saturation: 1.0,
        u_lightnessCycles: 1.0,
        u_heightScale: Number(opts.heightScale ?? runtimeState.realPlotsHeightScale ?? 1.0),
        u_contoursEnabled: opts.contoursEnabled ? 1 : 0,
        u_interval: opts.contourInterval,
        u_thickness: opts.contourThickness
    });
    const fieldSizeLoc = gpu.fieldProgram.uniformLocations.get('u_fieldSize')?.loc;
    if (fieldSizeLoc) gl.uniform2i(fieldSizeLoc, width, height);

    drawAndBlit(gpu, ctx, width, height);
    return true;
}
