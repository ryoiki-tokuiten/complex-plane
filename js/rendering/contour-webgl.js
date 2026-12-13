import { MAX_POLY_DEGREE, PI } from '../constants/numerical.js';
import { COMPLEX_MATH_LIBRARY_GLSL, createWebGLProgramShared } from './webgl-shared.js';
import { createDomainPaletteGlslSource, getDomainPaletteShaderId } from '../constants/domain-palettes.js';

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

const MAP_CONTOUR_FS = `#version 300 es
precision highp float;

${COMPLEX_MATH_LIBRARY_GLSL}
${createDomainPaletteGlslSource('contourPaletteColor')}
${CONTOUR_INK_GLSL}

uniform vec2 u_resolution;
uniform vec2 u_xRange;
uniform vec2 u_yRange;
uniform float u_funcId;
uniform int u_chainCount;
uniform vec2 u_mA, u_mB, u_mC, u_mD;
uniform int u_polyDeg;
uniform vec2 u_polyCoeffs[11];
uniform float u_zetaCont, u_zetaRefl, u_fracPower;
uniform int u_component, u_paletteId;
uniform float u_brightness, u_contrast, u_saturation, u_lightnessCycles;
uniform int u_contoursEnabled;
uniform float u_interval, u_thickness;

out vec4 outColor;

bool evalChained(vec2 z, out vec2 w) {
    vec2 cur = z;
    for (int i = 0; i < 16; i++) {
        if (i >= u_chainCount) break;
        vec2 nextVal;
        if (!evaluateBasicFuncShared(
            u_funcId, cur, u_mA, u_mB, u_mC, u_mD,
            u_polyDeg, u_polyCoeffs, u_zetaCont, u_zetaRefl, u_fracPower, nextVal
        )) return false;
        cur = nextVal;
    }
    w = cur;
    return isFiniteVec2Compat(w);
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

float wrapDelta(float d) {
    return u_component == 3 ? d - floor((d + PI) / TWO_PI) * TWO_PI : d;
}

void main() {
    vec2 uv = gl_FragCoord.xy / u_resolution;
    vec2 z = vec2(mix(u_xRange.x, u_xRange.y, uv.x), mix(u_yRange.x, u_yRange.y, uv.y));
    vec2 w;
    if (!evalChained(z, w)) { outColor = vec4(6.0 / 255.0, 8.0 / 255.0, 15.0 / 255.0, 1.0); return; }
    vec3 rgb = domainColor(w);
    if (u_contoursEnabled != 0 && u_interval > 1e-9 && u_thickness > 0.0) {
        float centerVal = extractComponent(w);
        vec2 stepZ = vec2((u_xRange.y - u_xRange.x) / u_resolution.x, (u_yRange.y - u_yRange.x) / u_resolution.y);
        vec2 wL, wR, wD, wU;
        bool okL = evalChained(z - vec2(stepZ.x, 0.0), wL);
        bool okR = evalChained(z + vec2(stepZ.x, 0.0), wR);
        bool okD = evalChained(z - vec2(0.0, stepZ.y), wD);
        bool okU = evalChained(z + vec2(0.0, stepZ.y), wU);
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

const SUPPORTED_MAP_FUNC_IDS = Object.freeze({
    cos: 1, sin: 2, tan: 3, sec: 4, exp: 5, ln: 6, mobius: 8, polynomial: 9,
    zeta: 11, sinh: 12, tanh: 14, power: 15, asin: 18, atan: 19,
    gamma: 20, loggamma: 21, bessel: 22
});
const COMPONENT_IDS = Object.freeze({ real: 0, imaginary: 1, magnitude: 2, phase: 3 });
const _polyBuf = new Float32Array((MAX_POLY_DEGREE + 1) * 2);

let _gpu = null;
let _gpuUnavailable = false;

function getContourGPU() {
    if (_gpuUnavailable) return null;
    if (_gpu?.gl && !_gpu.gl.isContextLost()) return _gpu;
    if (typeof document === 'undefined') { _gpuUnavailable = true; return null; }
    try {
        const canvas = document.createElement('canvas');
        const gl = canvas.getContext('webgl2', {
            alpha: true, antialias: false, depth: false, stencil: false,
            premultipliedAlpha: false, preserveDrawingBuffer: true
        });
        if (!gl) { _gpuUnavailable = true; return null; }
        const vao = gl.createVertexArray();
        const scalarProgram = createWebGLProgramShared(gl, FULLSCREEN_VS, SCALAR_GRID_FS);
        const mapProgram = createWebGLProgramShared(gl, FULLSCREEN_VS, MAP_CONTOUR_FS);
        const gridTex = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, gridTex);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

        const getLocs = (prog, names) => Object.fromEntries(names.map(n => [n, gl.getUniformLocation(prog, n)]));
        _gpu = {
            canvas, gl, vao, gridTex, packBuf: null,
            scalarProgram,
            scalarLocs: getLocs(scalarProgram, [
                'u_gridTex', 'u_resolution', 'u_srcSize', 'u_contoursEnabled', 'u_interval', 'u_thickness'
            ]),
            mapProgram,
            mapLocs: getLocs(mapProgram, [
                'u_resolution', 'u_xRange', 'u_yRange', 'u_funcId', 'u_chainCount',
                'u_expBase', 'u_logBase', 'u_besselOrder', 'u_branchCutAngle',
                'u_mA', 'u_mB', 'u_mC', 'u_mD', 'u_polyDeg', 'u_polyCoeffs',
                'u_zetaCont', 'u_zetaRefl', 'u_fracPower',
                'u_component', 'u_paletteId', 'u_brightness', 'u_contrast', 'u_saturation', 'u_lightnessCycles',
                'u_contoursEnabled', 'u_interval', 'u_thickness'
            ])
        };
        return _gpu;
    } catch {
        _gpuUnavailable = true;
        return null;
    }
}

function drawAndBlit(gpu, ctx, width, height) {
    const { gl } = gpu;
    gl.bindVertexArray(gpu.vao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindVertexArray(null);
    ctx.clearRect(0, 0, width, height);
    ctx.drawImage(gpu.canvas, 0, 0, width, height);
}

function resizeGPUCanvas(gpu, width, height) {
    if (gpu.canvas.width !== width || gpu.canvas.height !== height) {
        gpu.canvas.width = width;
        gpu.canvas.height = height;
    }
    gpu.gl.viewport(0, 0, width, height);
}

export function renderScalarGridContourWebGL(ctx, width, height, scalarGrid, contourOpts) {
    const gpu = getContourGPU();
    if (!gpu || !scalarGrid) return false;
    const { values, colors, sourceWidth, sourceHeight } = scalarGrid;
    const count = sourceWidth * sourceHeight;
    if (!values || !colors || count < 1 || values.length < count || colors.length < count * 3) return false;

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

export function renderMapContourWebGL(ctx, width, height, opts) {
    const gpu = getContourGPU();
    if (!gpu || !opts?.mapOptions) return false;

    const mo = opts.mapOptions;
    if (mo.derivativeOrder > 0 || mo.dynamicAggregate || (mo.chainingEnabled && mo.chainMode === 'zero_seed')) return false;
    const chainCount = mo.chainingEnabled ? mo.chainCount : 1;
    if (chainCount < 1 || chainCount > 16) return false;

    const funcId = SUPPORTED_MAP_FUNC_IDS[mo.functionKey];
    const compId = COMPONENT_IDS[opts.component];
    if (funcId === undefined || compId === undefined) return false;

    let paletteId;
    try { paletteId = getDomainPaletteShaderId(opts.paletteId); } catch { return false; }

    const { gl } = gpu;
    resizeGPUCanvas(gpu, width, height);
    gl.useProgram(gpu.mapProgram);
    const L = gpu.mapLocs;

    gl.uniform2f(L.u_resolution, width, height);
    gl.uniform2f(L.u_xRange, opts.xRange[0], opts.xRange[1]);
    gl.uniform2f(L.u_yRange, opts.yRange[0], opts.yRange[1]);
    gl.uniform1f(L.u_funcId, funcId);
    gl.uniform1i(L.u_chainCount, chainCount);
    gl.uniform2f(L.u_expBase, mo.expBase?.re ?? Math.E, mo.expBase?.im ?? 0);
    gl.uniform2f(L.u_logBase, mo.logBase?.re ?? Math.E, mo.logBase?.im ?? 0);
    gl.uniform2f(L.u_besselOrder, mo.besselOrder?.re ?? 0, mo.besselOrder?.im ?? 0);
    gl.uniform1f(L.u_branchCutAngle, mo.branchCutAngle ?? PI);

    gl.uniform2f(L.u_mA, mo.mobiusA?.re ?? 1, mo.mobiusA?.im ?? 0);
    gl.uniform2f(L.u_mB, mo.mobiusB?.re ?? 0, mo.mobiusB?.im ?? 0);
    gl.uniform2f(L.u_mC, mo.mobiusC?.re ?? 0, mo.mobiusC?.im ?? 0);
    gl.uniform2f(L.u_mD, mo.mobiusD?.re ?? 1, mo.mobiusD?.im ?? 0);

    const polyDeg = Math.max(0, Math.min(MAX_POLY_DEGREE, mo.polynomialN ?? 0));
    gl.uniform1i(L.u_polyDeg, polyDeg);
    _polyBuf.fill(0);
    const coeffs = mo.polynomialCoeffs ?? [];
    for (let i = 0; i <= polyDeg && i < coeffs.length; i++) {
        _polyBuf[i * 2] = coeffs[i]?.re ?? 0;
        _polyBuf[i * 2 + 1] = coeffs[i]?.im ?? 0;
    }
    gl.uniform2fv(L.u_polyCoeffs, _polyBuf);

    gl.uniform1f(L.u_zetaCont, mo.zetaContinuationEnabled ? 1.0 : 0.0);
    gl.uniform1f(L.u_zetaRefl, mo.zetaReflectionBoundary ?? 1.0);
    gl.uniform1f(L.u_fracPower, mo.fractionalPowerN ?? 2.0);

    gl.uniform1i(L.u_component, compId);
    gl.uniform1i(L.u_paletteId, paletteId);
    gl.uniform1f(L.u_brightness, opts.style?.brightness ?? 1);
    gl.uniform1f(L.u_contrast, opts.style?.contrast ?? 1);
    gl.uniform1f(L.u_saturation, opts.style?.saturation ?? 1);
    gl.uniform1f(L.u_lightnessCycles, opts.style?.lightnessCycles ?? 1);

    gl.uniform1i(L.u_contoursEnabled, opts.contoursEnabled ? 1 : 0);
    gl.uniform1f(L.u_interval, opts.contourInterval);
    gl.uniform1f(L.u_thickness, opts.contourThickness);

    drawAndBlit(gpu, ctx, width, height);
    return true;
}
