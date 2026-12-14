import { state as appState } from '../store/state.js';
import {
    STREAMLINE_COLOR_MIN_MAG,
    STREAMLINE_COLOR_MAX_MAG,
    STREAMLINE_COLOR_LOW_MAG,
    STREAMLINE_COLOR_HIGH_MAG
} from '../constants/colors.js';
import { PARTICLE_RADIUS } from '../constants/rendering.js';
import { requireVisibleViewport, requireFiniteNumber, isFiniteNumber } from '../utils/numeric-contracts.js';
import {
    VS_QUAD,
    GpuPointFlowEvaluator,
    compileStateToUnifiedExpression,
    compileWebGL2ProgramSync,
    createFBO2Attachments,
    resizeFBO2Attachments,
    deleteFBO2Attachments,
    createQuadVAO,
    setProgramUniforms
} from './gpu-math-core.js';

const PARTICLE_REF_FPS = 60;
const MAX_STREAMLINE_HALF_STEPS = 256;

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const nowMs = () => (typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now());

const COPY_ROW_FS = `#version 300 es
precision highp float;
uniform sampler2D u_src;
out vec4 outColor;
void main() {
    outColor = texelFetch(u_src, ivec2(int(gl_FragCoord.x), 0), 0);
}
`;

// 9-vertex instanced arrow: 2 triangles for shaft + 1 triangle for arrowhead
const ARROW_VS = `#version 300 es
precision highp float;

uniform sampler2D u_vfVecTex;
uniform sampler2D u_vfPosTex;
uniform ivec2 u_gridSize;
uniform vec2 u_canvasSize;
uniform vec2 u_originPx;
uniform vec2 u_scalePx;
uniform float u_arrowLen;
uniform float u_thickness;
uniform float u_headSize;
uniform float u_brightness;

out vec3 v_color;
out float v_valid;

vec3 hsl2rgb(float h, float s, float l) {
    float c = (1.0 - abs(2.0 * l - 1.0)) * s;
    float hp = fract(h) * 6.0;
    float x = c * (1.0 - abs(mod(hp, 2.0) - 1.0));
    vec3 rgb;
    if (hp < 1.0) rgb = vec3(c, x, 0.0);
    else if (hp < 2.0) rgb = vec3(x, c, 0.0);
    else if (hp < 3.0) rgb = vec3(0.0, c, x);
    else if (hp < 4.0) rgb = vec3(0.0, x, c);
    else if (hp < 5.0) rgb = vec3(x, 0.0, c);
    else rgb = vec3(c, 0.0, x);
    return rgb + vec3(l - 0.5 * c);
}

void main() {
    int idx = gl_InstanceID;
    int ix = idx % u_gridSize.x;
    int iy = idx / u_gridSize.x;
    ivec2 ij = ivec2(ix, iy);

    vec4 vecVal = texelFetch(u_vfVecTex, ij, 0);
    vec4 posVal = texelFetch(u_vfPosTex, ij, 0);
    float mag = vecVal.z;
    if (vecVal.w < 0.5 || !(mag > 1e-12) || isnan(mag) || isinf(mag)) {
        v_valid = 0.0;
        v_color = vec3(0.0);
        gl_Position = vec4(2.0, 2.0, 0.0, 1.0);
        return;
    }

    vec2 dir = vec2(vecVal.x / mag, -vecVal.y / mag); // canvas y-down
    vec2 perp = vec2(-dir.y, dir.x);

    vec2 oPx = vec2(
        u_originPx.x + posVal.x * u_scalePx.x,
        u_originPx.y - posVal.y * u_scalePx.y
    );

    float halfW = max(0.55, u_thickness * 0.55);
    float headLen = u_headSize * 2.5;
    float shaftEnd = max(0.0, u_arrowLen - headLen * 0.65);
    float headBase = max(0.0, u_arrowLen - headLen);

    vec2 ptPx;
    int vid = gl_VertexID;
    if (vid == 0) ptPx = oPx - perp * halfW;
    else if (vid == 1) ptPx = oPx + perp * halfW;
    else if (vid == 2) ptPx = oPx + dir * shaftEnd + perp * halfW;
    else if (vid == 3) ptPx = oPx - perp * halfW;
    else if (vid == 4) ptPx = oPx + dir * shaftEnd + perp * halfW;
    else if (vid == 5) ptPx = oPx + dir * shaftEnd - perp * halfW;
    else if (vid == 6) ptPx = oPx + dir * u_arrowLen;
    else if (vid == 7) ptPx = oPx + dir * headBase + perp * u_headSize;
    else ptPx = oPx + dir * headBase - perp * u_headSize;

    float hue = fract(atan(vecVal.y, vecVal.x) / 6.283185307179586);
    float lum = clamp(0.35 + log(1.0 + mag) * 0.08 * u_brightness, 0.2, 0.85);
    v_color = hsl2rgb(hue, 0.85, lum);
    v_valid = 1.0;

    vec2 ndc = vec2(
        (ptPx.x / u_canvasSize.x) * 2.0 - 1.0,
        1.0 - (ptPx.y / u_canvasSize.y) * 2.0
    );
    gl_Position = vec4(ndc, 0.0, 1.0);
}
`;

const ARROW_FS = `#version 300 es
precision highp float;
in vec3 v_color;
in float v_valid;
out vec4 fragColor;
void main() {
    if (v_valid < 0.5) discard;
    fragColor = vec4(v_color, 1.0);
}
`;

// Instanced anti-aliased particle dots + velocity streak
const PARTICLE_VS = `#version 300 es
precision highp float;

uniform sampler2D u_particleTex;
uniform ivec2 u_texSize;
uniform int u_particleCount;
uniform vec2 u_canvasSize;
uniform vec2 u_originPx;
uniform vec2 u_scalePx;
uniform float u_radiusPx;

out vec2 v_local;
out float v_valid;

const vec2 QUAD[6] = vec2[6](
    vec2(-1.0, -1.0), vec2(1.0, -1.0), vec2(1.0, 1.0),
    vec2(-1.0, -1.0), vec2(1.0, 1.0), vec2(-1.0, 1.0)
);

void main() {
    int idx = gl_InstanceID;
    if (idx >= u_particleCount) {
        v_valid = 0.0;
        v_local = vec2(0.0);
        gl_Position = vec4(2.0, 2.0, 0.0, 1.0);
        return;
    }
    ivec2 ij = ivec2(idx % u_texSize.x, idx / u_texSize.x);
    vec4 pt = texelFetch(u_particleTex, ij, 0);
    if (isnan(pt.x) || isnan(pt.y) || isinf(pt.x) || isinf(pt.y)) {
        v_valid = 0.0;
        v_local = vec2(0.0);
        gl_Position = vec4(2.0, 2.0, 0.0, 1.0);
        return;
    }

    vec2 cPx = vec2(
        u_originPx.x + pt.x * u_scalePx.x,
        u_originPx.y - pt.y * u_scalePx.y
    );
    float pad = u_radiusPx + 1.25;
    vec2 q = QUAD[gl_VertexID];
    vec2 ptPx = cPx + q * pad;
    v_local = q * pad;
    v_valid = 1.0;

    vec2 ndc = vec2(
        (ptPx.x / u_canvasSize.x) * 2.0 - 1.0,
        1.0 - (ptPx.y / u_canvasSize.y) * 2.0
    );
    gl_Position = vec4(ndc, 0.0, 1.0);
}
`;

const PARTICLE_FS = `#version 300 es
precision highp float;
uniform float u_radiusPx;
in vec2 v_local;
in float v_valid;
out vec4 fragColor;
void main() {
    if (v_valid < 0.5) discard;
    float d = length(v_local);
    float a = 1.0 - smoothstep(u_radiusPx - 0.6, u_radiusPx + 0.6, d);
    if (a < 0.01) discard;
    float alpha = a * 0.9;
    fragColor = vec4(vec3(1.0, 1.0, 0.0) * alpha, alpha);
}
`;

// Instanced anti-aliased streamline segment ribbons reading trajectory RGBA32F texture
const STREAMLINE_VS = `#version 300 es
precision highp float;

uniform sampler2D u_trajTex;
uniform int u_seedCount;
uniform int u_segCount;
uniform vec2 u_canvasSize;
uniform vec2 u_originPx;
uniform vec2 u_scalePx;
uniform float u_halfWidthPx;
uniform float u_minMag;
uniform float u_maxMag;
uniform vec3 u_lowColor;
uniform vec3 u_highColor;
uniform float u_alpha;

out vec2 v_segUv;
out float v_segLen;
out vec3 v_color;
out float v_alpha;
out float v_valid;

const vec2 QUAD[6] = vec2[6](
    vec2(0.0, -1.0), vec2(1.0, -1.0), vec2(1.0, 1.0),
    vec2(0.0, -1.0), vec2(1.0, 1.0), vec2(0.0, 1.0)
);

void main() {
    int id = gl_InstanceID;
    int seedIdx = id / u_segCount;
    int stepIdx = id - seedIdx * u_segCount;

    vec4 a = texelFetch(u_trajTex, ivec2(seedIdx, stepIdx), 0);
    vec4 b = texelFetch(u_trajTex, ivec2(seedIdx, stepIdx + 1), 0);

    if (a.w < 0.5 || b.w < 0.5 ||
        isnan(a.x) || isnan(a.y) || isnan(b.x) || isnan(b.y) ||
        isinf(a.x) || isinf(a.y) || isinf(b.x) || isinf(b.y)) {
        v_valid = 0.0;
        v_segUv = vec2(0.0);
        v_segLen = 0.0;
        v_color = vec3(0.0);
        v_alpha = 0.0;
        gl_Position = vec4(2.0, 2.0, 0.0, 1.0);
        return;
    }

    vec2 pA = vec2(u_originPx.x + a.x * u_scalePx.x, u_originPx.y - a.y * u_scalePx.y);
    vec2 pB = vec2(u_originPx.x + b.x * u_scalePx.x, u_originPx.y - b.y * u_scalePx.y);
    vec2 delta = pB - pA;
    float segLen = length(delta);

    // Reject degenerate or giant jump segments
    if (segLen < 0.05 || segLen > max(u_canvasSize.x, u_canvasSize.y) * 0.35) {
        v_valid = 0.0;
        v_segUv = vec2(0.0);
        v_segLen = 0.0;
        v_color = vec3(0.0);
        v_alpha = 0.0;
        gl_Position = vec4(2.0, 2.0, 0.0, 1.0);
        return;
    }

    vec2 dir = delta / segLen;
    vec2 perp = vec2(-dir.y, dir.x);
    float pad = u_halfWidthPx + 0.9;
    vec2 q = QUAD[gl_VertexID];

    float along = mix(-pad, segLen + pad, q.x);
    float across = q.y * pad;
    vec2 ptPx = pA + dir * along + perp * across;

    float mag = max(a.z, b.z);
    float t = clamp((mag - u_minMag) / max(1e-6, u_maxMag - u_minMag), 0.0, 1.0);
    v_color = mix(u_lowColor, u_highColor, t);
    v_alpha = u_alpha;
    v_segUv = vec2(along, across);
    v_segLen = segLen;
    v_valid = 1.0;

    vec2 ndc = vec2(
        (ptPx.x / u_canvasSize.x) * 2.0 - 1.0,
        1.0 - (ptPx.y / u_canvasSize.y) * 2.0
    );
    gl_Position = vec4(ndc, 0.0, 1.0);
}
`;

const STREAMLINE_FS = `#version 300 es
precision highp float;
uniform float u_halfWidthPx;
in vec2 v_segUv;
in float v_segLen;
in vec3 v_color;
in float v_alpha;
in float v_valid;
out vec4 fragColor;
void main() {
    if (v_valid < 0.5) discard;
    float cx = clamp(v_segUv.x, 0.0, v_segLen);
    float d = length(vec2(v_segUv.x - cx, v_segUv.y));
    float cov = 1.0 - smoothstep(max(0.0, u_halfWidthPx - 0.55), u_halfWidthPx + 0.55, d);
    if (cov < 0.01) discard;
    float a = cov * v_alpha;
    fragColor = vec4(v_color * a, a);
}
`;

function createRgba32fTex(gl, w, h, data = null) {
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, w, h, 0, gl.RGBA, gl.FLOAT, data);
    return tex;
}

class GpuFlowRenderer {
    constructor() {
        this.canvas = document.createElement('canvas');
        const gl = this.canvas.getContext('webgl2', {
            antialias: true,
            alpha: true,
            premultipliedAlpha: true,
            preserveDrawingBuffer: false,
            powerPreference: 'high-performance'
        });
        if (!gl) throw new Error('GPU vector field / particle / streamline rendering requires WebGL2.');
        this.gl = gl;
        this.evaluator = new GpuPointFlowEvaluator(gl);
        this.quad = createQuadVAO(gl);
        this.emptyVao = gl.createVertexArray();

        this.copyProg = compileWebGL2ProgramSync(gl, VS_QUAD, COPY_ROW_FS);
        this.arrowProg = compileWebGL2ProgramSync(gl, ARROW_VS, ARROW_FS);
        this.particleProg = compileWebGL2ProgramSync(gl, PARTICLE_VS, PARTICLE_FS);
        this.streamProg = compileWebGL2ProgramSync(gl, STREAMLINE_VS, STREAMLINE_FS);

        // Vector field GPU resources
        this.vfSeedTex = null;
        this.vfOutFbo = null;
        this.vfGridN = 0;
        this.vfKey = '';

        // Ping-pong particle GPU resources
        this.pFboA = null;
        this.pFboB = null;
        this.pTexW = 0;
        this.pTexH = 0;
        this.pCount = 0;
        this.pReadA = true;
        this.pFrame = 0;
        this.pLastTime = null;
        this.pBoundsKey = '';

        // Lockstep streamline GPU resources
        this.slHeadA = null;
        this.slHeadB = null;
        this.slSeedTex = null;
        this.slTrajTex = null;
        this.slTrajFbo = null;
        this.slSeedCount = 0;
        this.slTotalRows = 0;
        this.slKey = '';
    }

    #resizeCanvas(w, h) {
        const tw = Math.max(1, Math.floor(w));
        const th = Math.max(1, Math.floor(h));
        if (this.canvas.width !== tw || this.canvas.height !== th) {
            this.canvas.width = tw;
            this.canvas.height = th;
        }
    }

    #compileFlow(runtimeState) {
        return compileStateToUnifiedExpression(runtimeState, { allowDynamic: true });
    }

    #vfMode(runtimeState) {
        return runtimeState.vectorFieldFunction === '1/f(z)' ? 2 : 0;
    }

    renderVectorField(ctx, planeParams, runtimeState, map) {
        const vp = requireVisibleViewport(planeParams);
        const [xMin, xMax] = vp.currentVisXRange;
        const [yMin, yMax] = vp.currentVisYRange;
        const width = Math.max(1, Math.floor(planeParams.width));
        const height = Math.max(1, Math.floor(planeParams.height));
        const density = clamp(Math.floor(requireFiniteNumber(runtimeState.gridDensity, 'Vector-field density') * 0.75), 5, 25);
        const gridN = density + 1;
        const arrowScale = requireFiniteNumber(runtimeState.vectorFieldScale, 'Vector-field arrow scale');
        const thickness = requireFiniteNumber(runtimeState.vectorArrowThickness, 'Vector-field arrow thickness');
        const headSize = requireFiniteNumber(runtimeState.vectorArrowHeadSize, 'Vector-field arrow-head size');
        const brightness = requireFiniteNumber(runtimeState.domainBrightness, 'Vector-field brightness');
        const vfMode = this.#vfMode(runtimeState);

        const key = `vf|${map.signature}|${vfMode}|${gridN}|${xMin}|${xMax}|${yMin}|${yMax}`;
        const { gl } = this;
        if (this.vfKey !== key || this.vfGridN !== gridN) {
            const seeds = new Float32Array(gridN * gridN * 4);
            const dx = (xMax - xMin) / density;
            const dy = (yMax - yMin) / density;
            for (let r = 0; r < gridN; r++) {
                const y = yMin + r * dy;
                for (let c = 0; c < gridN; c++) {
                    const off = (r * gridN + c) * 4;
                    seeds[off] = xMin + c * dx;
                    seeds[off + 1] = y;
                }
            }
            if (!this.vfSeedTex) {
                this.vfSeedTex = createRgba32fTex(gl, gridN, gridN, seeds);
            } else {
                gl.bindTexture(gl.TEXTURE_2D, this.vfSeedTex);
                gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, gridN, gridN, 0, gl.RGBA, gl.FLOAT, seeds);
            }
            if (!this.vfOutFbo) {
                this.vfOutFbo = createFBO2Attachments(gl, gridN, gridN);
            } else if (this.vfGridN !== gridN) {
                resizeFBO2Attachments(gl, this.vfOutFbo, gridN, gridN);
            }
            this.vfGridN = gridN;

            const compiled = this.#compileFlow(runtimeState);
            this.evaluator.runPass({
                pointTex: this.vfSeedTex,
                dstFbo: this.vfOutFbo,
                width: gridN,
                height: gridN,
                compiled,
                runtimeState,
                flowOp: 1,
                vfMode,
                bounds: [xMin, yMin, xMax, yMax],
                precisionTier: compiled.isDerivative ? 1 : 0
            });
            this.vfKey = key;
        }

        const cell = Math.min(width / density, height / density);
        const arrowLen = cell * 0.38 * arrowScale;
        const headPx = cell * headSize * 0.04;

        this.#resizeCanvas(width, height);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.viewport(0, 0, width, height);
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.disable(gl.DEPTH_TEST);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

        gl.useProgram(this.arrowProg.program);
        gl.bindVertexArray(this.emptyVao);
        setProgramUniforms(gl, this.arrowProg, {
            u_vfVecTex: this.vfOutFbo.attachments[0],
            u_vfPosTex: this.vfOutFbo.attachments[1],
            u_canvasSize: [width, height],
            u_originPx: [planeParams.origin.x, planeParams.origin.y],
            u_scalePx: [planeParams.scale.x, planeParams.scale.y],
            u_arrowLen: arrowLen,
            u_thickness: thickness,
            u_headSize: headPx,
            u_brightness: brightness
        });
        const gridLoc = this.arrowProg.uniformLocations.get('u_gridSize')?.loc;
        if (gridLoc) gl.uniform2i(gridLoc, gridN, gridN);

        gl.drawArraysInstanced(gl.TRIANGLES, 0, 9, gridN * gridN);
        gl.bindVertexArray(null);
        ctx.drawImage(this.canvas, 0, 0, width, height);
        return true;
    }

    resetParticles() {
        this.pLastTime = null;
        this.pCount = 0;
        this.pBoundsKey = '';
    }

    renderParticles(ctx, planeParams, runtimeState, map, timestamp = null) {
        if (!runtimeState.particleAnimationEnabled) {
            this.resetParticles();
            return;
        }
        const vp = requireVisibleViewport(planeParams);
        const [minX, maxX] = vp.currentVisXRange;
        const [minY, maxY] = vp.currentVisYRange;
        const spanX = maxX - minX, spanY = maxY - minY;
        const width = Math.max(1, Math.floor(planeParams.width));
        const height = Math.max(1, Math.floor(planeParams.height));
        const target = Math.max(0, Math.floor(requireFiniteNumber(runtimeState.particleDensity, 'Particle density')));
        if (target === 0) return;

        const texW = Math.min(256, target);
        const texH = Math.max(1, Math.ceil(target / texW));
        const boundsSig = `${Math.round(minX * 2)}|${Math.round(maxX * 2)}|${Math.round(minY * 2)}|${Math.round(maxY * 2)}`;
        const { gl } = this;

        if (!this.pFboA || this.pTexW !== texW || this.pTexH !== texH || this.pCount !== target || this.pBoundsKey !== boundsSig) {
            if (!this.pFboA) {
                this.pFboA = createFBO2Attachments(gl, texW, texH);
                this.pFboB = createFBO2Attachments(gl, texW, texH);
            } else if (this.pTexW !== texW || this.pTexH !== texH) {
                resizeFBO2Attachments(gl, this.pFboA, texW, texH);
                resizeFBO2Attachments(gl, this.pFboB, texW, texH);
            }
            const init = new Float32Array(texW * texH * 4);
            for (let i = 0; i < texW * texH; i++) {
                init[i * 4] = minX + Math.random() * spanX;
                init[i * 4 + 1] = minY + Math.random() * spanY;
                init[i * 4 + 2] = Math.random(); // normalized remaining life [0..1]
                init[i * 4 + 3] = (i + 1) / (texW * texH + 1);
            }
            gl.bindTexture(gl.TEXTURE_2D, this.pFboA.attachments[0]);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, texW, texH, 0, gl.RGBA, gl.FLOAT, init);
            this.pTexW = texW;
            this.pTexH = texH;
            this.pCount = target;
            this.pReadA = true;
            this.pBoundsKey = boundsSig;
        }

        const now = isFiniteNumber(timestamp) ? timestamp : nowMs();
        const prev = this.pLastTime;
        this.pLastTime = now;
        const dt = isFiniteNumber(prev) && now >= prev ? clamp((now - prev) / 1000, 0, 0.05) : 0;
        const viewSpan = Math.max(spanX, spanY);
        const stepDist = requireFiniteNumber(runtimeState.particleSpeed, 'Particle speed') * viewSpan * 0.1 * PARTICLE_REF_FPS * dt;
        const maxLifeSec = Math.max(0.05, requireFiniteNumber(runtimeState.particleMaxLifetime, 'Particle maximum lifetime') / PARTICLE_REF_FPS);
        const lifeDecay = dt / maxLifeSec;

        if (stepDist > 0) {
            const readFbo = this.pReadA ? this.pFboA : this.pFboB;
            const writeFbo = this.pReadA ? this.pFboB : this.pFboA;
            const compiled = this.#compileFlow(runtimeState);
            this.pFrame++;
            this.evaluator.runPass({
                pointTex: readFbo.attachments[0],
                dstFbo: writeFbo,
                width: texW,
                height: texH,
                compiled,
                runtimeState,
                flowOp: 2,
                vfMode: this.#vfMode(runtimeState),
                isParticle: 1,
                stepSize: stepDist,
                flowDir: 1.0,
                lifeDecay,
                respawnFrame: this.pFrame,
                bounds: [minX, minY, maxX, maxY],
                precisionTier: compiled.isDerivative ? 1 : 0
            });
            this.pReadA = !this.pReadA;
        }

        const activeFbo = this.pReadA ? this.pFboA : this.pFboB;
        this.#resizeCanvas(width, height);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.viewport(0, 0, width, height);
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.disable(gl.DEPTH_TEST);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

        gl.useProgram(this.particleProg.program);
        gl.bindVertexArray(this.emptyVao);
        setProgramUniforms(gl, this.particleProg, {
            u_particleTex: activeFbo.attachments[0],
            u_particleCount: target,
            u_canvasSize: [width, height],
            u_originPx: [planeParams.origin.x, planeParams.origin.y],
            u_scalePx: [planeParams.scale.x, planeParams.scale.y],
            u_radiusPx: PARTICLE_RADIUS
        });
        const texLoc = this.particleProg.uniformLocations.get('u_texSize')?.loc;
        if (texLoc) gl.uniform2i(texLoc, texW, texH);

        gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, target);
        gl.bindVertexArray(null);
        ctx.drawImage(this.canvas, 0, 0, width, height);
    }

    #copyHeadRowToTraj(srcTex, rowY, seedCount) {
        const { gl } = this;
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.slTrajFbo);
        gl.viewport(0, rowY, seedCount, 1);
        gl.disable(gl.BLEND);
        gl.disable(gl.DEPTH_TEST);
        gl.useProgram(this.copyProg.program);
        gl.bindVertexArray(this.quad.vao);
        setProgramUniforms(gl, this.copyProg, { u_src: srcTex });
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.bindVertexArray(null);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }

    renderStreamlines(ctx, planeParams, runtimeState, map) {
        const vp = requireVisibleViewport(planeParams);
        const [xMin, xMax] = vp.currentVisXRange;
        const [yMin, yMax] = vp.currentVisYRange;
        const width = Math.max(1, Math.floor(planeParams.width));
        const height = Math.max(1, Math.floor(planeParams.height));
        const rows = Math.max(2, Math.floor(Math.min(40, requireFiniteNumber(runtimeState.gridDensity * runtimeState.streamlineSeedDensityFactor, 'Streamline seed density'))));
        const seedCount = (rows + 1) * (rows + 1);
        const maxLen = Math.max(4, Math.floor(requireFiniteNumber(runtimeState.streamlineMaxLength, 'Streamline maximum length')));
        const halfSteps = clamp(Math.floor(maxLen / 2), 2, MAX_STREAMLINE_HALF_STEPS);
        const totalRows = halfSteps * 2 + 1;
        const viewSpan = Math.max(xMax - xMin, yMax - yMin);
        const stepSize = requireFiniteNumber(runtimeState.streamlineStepSize, 'Streamline step size') * viewSpan * 0.1;
        const vfMode = this.#vfMode(runtimeState);

        const key = `sl|${map.signature}|${vfMode}|${rows}|${halfSteps}|${stepSize}|${xMin}|${xMax}|${yMin}|${yMax}`;
        const { gl } = this;
        if (this.slKey !== key || this.slSeedCount !== seedCount || this.slTotalRows !== totalRows) {
            if (!this.slHeadA) {
                this.slHeadA = createFBO2Attachments(gl, seedCount, 1);
                this.slHeadB = createFBO2Attachments(gl, seedCount, 1);
                this.slTrajFbo = gl.createFramebuffer();
                this.slTrajTex = createRgba32fTex(gl, seedCount, totalRows, null);
                gl.bindFramebuffer(gl.FRAMEBUFFER, this.slTrajFbo);
                gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.slTrajTex, 0);
                gl.bindFramebuffer(gl.FRAMEBUFFER, null);
            } else {
                if (this.slSeedCount !== seedCount) {
                    resizeFBO2Attachments(gl, this.slHeadA, seedCount, 1);
                    resizeFBO2Attachments(gl, this.slHeadB, seedCount, 1);
                }
                if (this.slSeedCount !== seedCount || this.slTotalRows !== totalRows) {
                    gl.bindTexture(gl.TEXTURE_2D, this.slTrajTex);
                    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, seedCount, totalRows, 0, gl.RGBA, gl.FLOAT, null);
                }
            }
            this.slSeedCount = seedCount;
            this.slTotalRows = totalRows;

            const seeds = new Float32Array(seedCount * 4);
            let idx = 0;
            for (let r = 0; r <= rows; r++) {
                const y = yMin + (r / rows) * (yMax - yMin);
                for (let c = 0; c <= rows; c++) {
                    seeds[idx * 4] = xMin + (c / rows) * (xMax - xMin);
                    seeds[idx * 4 + 1] = y;
                    seeds[idx * 4 + 2] = 0.0;
                    seeds[idx * 4 + 3] = 1.0; // valid seed
                    idx++;
                }
            }
            if (!this.slSeedTex) {
                this.slSeedTex = createRgba32fTex(gl, seedCount, 1, seeds);
            } else {
                gl.bindTexture(gl.TEXTURE_2D, this.slSeedTex);
                gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, seedCount, 1, 0, gl.RGBA, gl.FLOAT, seeds);
            }

            const compiled = this.#compileFlow(runtimeState);
            const bounds = [xMin, yMin, xMax, yMax];
            const tier = compiled.isDerivative ? 1 : 0;

            // Write center seed row at row = halfSteps
            this.#copyHeadRowToTraj(this.slSeedTex, halfSteps, seedCount);

            // Lockstep forward integration (rows halfSteps+1 .. 2*halfSteps)
            let readTex = this.slSeedTex;
            let writeFbo = this.slHeadA;
            let altFbo = this.slHeadB;
            for (let s = 1; s <= halfSteps; s++) {
                this.evaluator.runPass({
                    pointTex: readTex,
                    dstFbo: writeFbo,
                    width: seedCount,
                    height: 1,
                    compiled,
                    runtimeState,
                    flowOp: 2,
                    vfMode,
                    isParticle: 0,
                    stepSize,
                    flowDir: 1.0,
                    bounds,
                    precisionTier: tier
                });
                this.#copyHeadRowToTraj(writeFbo.attachments[0], halfSteps + s, seedCount);
                readTex = writeFbo.attachments[0];
                const tmp = writeFbo; writeFbo = altFbo; altFbo = tmp;
            }

            // Lockstep backward integration (rows halfSteps-1 .. 0)
            readTex = this.slSeedTex;
            writeFbo = this.slHeadA;
            altFbo = this.slHeadB;
            for (let s = 1; s <= halfSteps; s++) {
                this.evaluator.runPass({
                    pointTex: readTex,
                    dstFbo: writeFbo,
                    width: seedCount,
                    height: 1,
                    compiled,
                    runtimeState,
                    flowOp: 2,
                    vfMode,
                    isParticle: 0,
                    stepSize,
                    flowDir: -1.0,
                    bounds,
                    precisionTier: tier
                });
                this.#copyHeadRowToTraj(writeFbo.attachments[0], halfSteps - s, seedCount);
                readTex = writeFbo.attachments[0];
                const tmp = writeFbo; writeFbo = altFbo; altFbo = tmp;
            }

            this.slKey = key;
        }

        const segCount = totalRows - 1;
        this.#resizeCanvas(width, height);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.viewport(0, 0, width, height);
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.disable(gl.DEPTH_TEST);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

        gl.useProgram(this.streamProg.program);
        gl.bindVertexArray(this.emptyVao);
        setProgramUniforms(gl, this.streamProg, {
            u_trajTex: this.slTrajTex,
            u_seedCount: seedCount,
            u_segCount: segCount,
            u_canvasSize: [width, height],
            u_originPx: [planeParams.origin.x, planeParams.origin.y],
            u_scalePx: [planeParams.scale.x, planeParams.scale.y],
            u_halfWidthPx: Math.max(0.5, Number(runtimeState.streamlineThickness || 1.5) * 0.5),
            u_minMag: STREAMLINE_COLOR_MIN_MAG,
            u_maxMag: STREAMLINE_COLOR_MAX_MAG,
            u_lowColor: [STREAMLINE_COLOR_LOW_MAG.r / 255, STREAMLINE_COLOR_LOW_MAG.g / 255, STREAMLINE_COLOR_LOW_MAG.b / 255],
            u_highColor: [STREAMLINE_COLOR_HIGH_MAG.r / 255, STREAMLINE_COLOR_HIGH_MAG.g / 255, STREAMLINE_COLOR_HIGH_MAG.b / 255],
            u_alpha: 0.78
        });

        gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, seedCount * segCount);
        gl.bindVertexArray(null);
        ctx.drawImage(this.canvas, 0, 0, width, height);
        return true;
    }

    dispose() {
        const { gl } = this;
        if (!gl || gl.isContextLost()) return;
        this.evaluator?.dispose?.();
        deleteFBO2Attachments(gl, this.vfOutFbo);
        deleteFBO2Attachments(gl, this.pFboA);
        deleteFBO2Attachments(gl, this.pFboB);
        deleteFBO2Attachments(gl, this.slHeadA);
        deleteFBO2Attachments(gl, this.slHeadB);
        if (this.vfSeedTex) gl.deleteTexture(this.vfSeedTex);
        if (this.slSeedTex) gl.deleteTexture(this.slSeedTex);
        if (this.slTrajTex) gl.deleteTexture(this.slTrajTex);
        if (this.slTrajFbo) gl.deleteFramebuffer(this.slTrajFbo);
        if (this.copyProg?.program) gl.deleteProgram(this.copyProg.program);
        if (this.arrowProg?.program) gl.deleteProgram(this.arrowProg.program);
        if (this.particleProg?.program) gl.deleteProgram(this.particleProg.program);
        if (this.streamProg?.program) gl.deleteProgram(this.streamProg.program);
        if (this.quad?.vao) gl.deleteVertexArray(this.quad.vao);
        if (this.quad?.vbo) gl.deleteBuffer(this.quad.vbo);
        if (this.emptyVao) gl.deleteVertexArray(this.emptyVao);
    }
}

let sharedFlowRenderer = null;

function getFlowRenderer() {
    if (!sharedFlowRenderer) sharedFlowRenderer = new GpuFlowRenderer();
    return sharedFlowRenderer;
}

export function drawVectorFieldGPU(ctx, planeParams, map, runtimeState = appState) {
    return getFlowRenderer().renderVectorField(ctx, planeParams, runtimeState, map);
}

export function updateAndDrawParticlesGPU(ctx, planeParams, runtimeState, map, timestamp = null) {
    if (!runtimeState.particleAnimationEnabled) {
        sharedFlowRenderer?.resetParticles();
        return;
    }
    return getFlowRenderer().renderParticles(ctx, planeParams, runtimeState, map, timestamp);
}

export function drawStreamlinesGPU(ctx, planeParams, runtimeState, map) {
    return getFlowRenderer().renderStreamlines(ctx, planeParams, runtimeState, map);
}
