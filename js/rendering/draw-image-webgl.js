import { state } from '../store/state.js';
import { queryComputeChannel } from '../native/compute-scheduler.js';
import { nativeOptionsForActiveMap } from '../native/map-runtime.js';
import { requireVisibleViewport } from '../utils/numeric-contracts.js';
import { syncBigIntCameraFromPlaneParams } from '../math/unified-camera.js';
import {
    GpuFieldEvaluator,
    compileStateToUnifiedExpression,
    compileWebGL2ProgramSync,
    createFBO2Attachments,
    deleteFBO2Attachments,
    setProgramUniforms
} from './gpu-math-core.js';

const DEFAULT_ALPHA_CUTOFF = 0.05;
const WARP_GRID_RES = 128;
const WARP_GRID_STRIDE = WARP_GRID_RES + 1;
const FOLD_MESH_LIMITS = Object.freeze({
    baseResolution: 16, maxDepth: 5, maxCells: 8192, maxVertices: 32768, maxSamples: 65536
});

const WARP_VS = `#version 300 es
precision highp float;

layout(location = 0) in vec2 a_gridIJ;
layout(location = 1) in vec2 a_texCoord;

uniform sampler2D u_fieldReTex;
uniform sampler2D u_fieldImTex;
uniform ivec2 u_gridSize;
uniform int u_useDirectBounds;
uniform vec4 u_directBounds;
uniform vec4 u_centerReQS;
uniform vec4 u_centerImQS;
uniform vec4 u_scaleQS;
uniform vec2 u_bigAspect;
uniform float u_maxNdcJump;

out vec2 v_uv;
out float v_valid;

// Exact 4-limb QS subtraction to float32 for deep BigInt camera projection
float qsSubToFloat(vec4 a, vec4 b) {
    float aw = abs(a.w) >= 1e29 ? 0.0 : a.w;
    float s0 = a.x - b.x;
    float s1 = a.y - b.y;
    float s2 = a.z - b.z;
    float s3 = aw - b.w;
    return ((s0 + s1) + s2) + s3;
}

bool isFiniteQS(vec4 r, vec4 i) {
    return !isnan(r.x) && !isnan(i.x) && !isinf(r.x) && !isinf(i.x);
}

vec2 projectToNdc(vec4 wRe, vec4 wIm) {
    float invScale = 1.0 / max(1e-35, u_scaleQS.x + u_scaleQS.y);
    float dx = qsSubToFloat(wRe, u_centerReQS) * invScale / max(1e-6, u_bigAspect.x);
    float dy = qsSubToFloat(wIm, u_centerImQS) * invScale / max(1e-6, u_bigAspect.y);
    return vec2(dx, dy);
}

void main() {
    ivec2 ij = ivec2(a_gridIJ + 0.5);
    ivec2 maxIJ = max(ivec2(1), u_gridSize - ivec2(1));
    vec4 wRe;
    vec4 wIm;
    bool ok = true;

    if (u_useDirectBounds == 1) {
        vec2 t = a_gridIJ / vec2(maxIJ);
        wRe = vec4(mix(u_directBounds.x, u_directBounds.z, t.x), 0.0, 0.0, 0.0);
        wIm = vec4(mix(u_directBounds.y, u_directBounds.w, t.y), 0.0, 0.0, 0.0);
    } else {
        wRe = texelFetch(u_fieldReTex, ij, 0);
        wIm = texelFetch(u_fieldImTex, ij, 0);
        ok = isFiniteQS(wRe, wIm);
    }

    vec2 ndc = ok ? projectToNdc(wRe, wIm) : vec2(2.0, 2.0);

    // Discard triangles spanning poles / branch-cut discontinuities on mapped W-plane
    if (ok && u_useDirectBounds == 0 && u_maxNdcJump > 0.0) {
        ivec2 ijR = ivec2(min(ij.x + 1, maxIJ.x), ij.y);
        ivec2 ijL = ivec2(max(ij.x - 1, 0), ij.y);
        ivec2 ijU = ivec2(ij.x, min(ij.y + 1, maxIJ.y));
        ivec2 ijD = ivec2(ij.x, max(ij.y - 1, 0));

        vec4 rR = texelFetch(u_fieldReTex, ijR, 0), iR = texelFetch(u_fieldImTex, ijR, 0);
        vec4 rL = texelFetch(u_fieldReTex, ijL, 0), iL = texelFetch(u_fieldImTex, ijL, 0);
        vec4 rU = texelFetch(u_fieldReTex, ijU, 0), iU = texelFetch(u_fieldImTex, ijU, 0);
        vec4 rD = texelFetch(u_fieldReTex, ijD, 0), iD = texelFetch(u_fieldImTex, ijD, 0);

        float jump = 0.0;
        if (isFiniteQS(rR, iR)) jump = max(jump, length(projectToNdc(rR, iR) - ndc));
        else ok = false;
        if (isFiniteQS(rL, iL)) jump = max(jump, length(projectToNdc(rL, iL) - ndc));
        else ok = false;
        if (isFiniteQS(rU, iU)) jump = max(jump, length(projectToNdc(rU, iU) - ndc));
        else ok = false;
        if (isFiniteQS(rD, iD)) jump = max(jump, length(projectToNdc(rD, iD) - ndc));
        else ok = false;
        if (jump > u_maxNdcJump) ok = false;
    }

    v_uv = a_texCoord;
    v_valid = ok ? 1.0 : 0.0;
    gl_Position = vec4(ok ? ndc : vec2(2.0, 2.0), 0.0, 1.0);
}
`;

const WARP_FS = `#version 300 es
precision highp float;

in vec2 v_uv;
in float v_valid;

uniform sampler2D u_texture;
uniform float u_opacity;
uniform float u_alphaCutoff;

out vec4 fragColor;

void main() {
    if (v_valid < 0.5) discard;
    vec4 color = texture(u_texture, v_uv);
    if (color.a < u_alphaCutoff) discard;
    fragColor = vec4(color.rgb * color.a, color.a) * u_opacity;
}
`;

function viewBounds(planeParams) {
    requireVisibleViewport(planeParams, 'Native raster viewport');
    const [x0, x1] = planeParams.currentVisXRange;
    const [y0, y1] = planeParams.currentVisYRange;
    return { x0, x1, y0, y1, xSpan: x1 - x0, ySpan: y1 - y0 };
}

export function getImageRenderStage(map) {
    if (!Number.isInteger(map?.stage) || map.stage < 0) {
        throw new Error('Native raster rendering requires a resolved non-negative map stage.');
    }
    return map.stage;
}

function createWarpGridVao(gl, res) {
    const stride = res + 1;
    const vCount = stride * stride;
    const gridIJ = new Float32Array(vCount * 2);
    const uvs = new Float32Array(vCount * 2);
    for (let j = 0; j <= res; j++) {
        const v = j / res;
        for (let i = 0; i <= res; i++) {
            const u = i / res;
            const idx = j * stride + i;
            gridIJ[idx * 2] = i;
            gridIJ[idx * 2 + 1] = j;
            // Flip V for HTML image/video top-left origin vs math y-up bottom-to-top grid
            uvs[idx * 2] = u;
            uvs[idx * 2 + 1] = 1.0 - v;
        }
    }
    const indices = new Uint32Array(res * res * 6);
    let ptr = 0;
    for (let j = 0; j < res; j++) {
        for (let i = 0; i < res; i++) {
            const a = j * stride + i, b = a + 1, c = a + stride, d = c + 1;
            indices[ptr++] = a; indices[ptr++] = b; indices[ptr++] = d;
            indices[ptr++] = a; indices[ptr++] = d; indices[ptr++] = c;
        }
    }

    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);

    const ijBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, ijBuf);
    gl.bufferData(gl.ARRAY_BUFFER, gridIJ, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    const uvBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, uvBuf);
    gl.bufferData(gl.ARRAY_BUFFER, uvs, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 0, 0);

    const indexBuf = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBuf);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);

    gl.bindVertexArray(null);
    return { vao, ijBuf, uvBuf, indexBuf, indexCount: indices.length };
}

class WebGLRasterCompositor {
    constructor() {
        this.canvas = document.createElement('canvas');
        const gl = this.canvas.getContext('webgl2', {
            antialias: true, alpha: true, premultipliedAlpha: true,
            preserveDrawingBuffer: false, powerPreference: 'high-performance'
        });
        if (!gl) throw new Error('GPU raster warping requires WebGL2.');
        const anisoExt = gl.getExtension('EXT_texture_filter_anisotropic');
        const maxAniso = anisoExt ? gl.getParameter(anisoExt.MAX_TEXTURE_MAX_ANISOTROPY_EXT) : 0;

        this.gl = gl;
        this.fieldEvaluator = null;
        this.program = compileWebGL2ProgramSync(gl, WARP_VS, WARP_FS);
        this.grid = createWarpGridVao(gl, WARP_GRID_RES);

        this.texture = gl.createTexture();
        if (!this.texture) throw new Error('Unable to allocate the raster media texture.');
        gl.bindTexture(gl.TEXTURE_2D, this.texture);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]));
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        if (anisoExt && Number.isFinite(maxAniso) && maxAniso >= 1) {
            gl.texParameterf(gl.TEXTURE_2D, anisoExt.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(8, maxAniso));
        }

        this.wSlot = { fbo: createFBO2Attachments(gl, WARP_GRID_STRIDE, WARP_GRID_STRIDE), fieldKey: '' };
        this.uploadedSource = null;
        this.uploadedToken = -1;
        this.contextLost = false;
        this.canvas.addEventListener('webglcontextlost', e => { e.preventDefault(); this.contextLost = true; });
    }

    ensureUsable() {
        if (this.contextLost || this.gl.isContextLost()) {
            throw new Error('The raster WebGL2 context is unavailable.');
        }
    }

    #getFieldEvaluator() {
        if (!this.fieldEvaluator) {
            this.fieldEvaluator = new GpuFieldEvaluator(this.gl);
        }
        return this.fieldEvaluator;
    }

    uploadTexture(raster) {
        if (this.uploadedSource === raster.source && this.uploadedToken === raster.token) return;
        const { gl } = this;
        gl.bindTexture(gl.TEXTURE_2D, this.texture);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, raster.source);
        this.uploadedSource = raster.source;
        this.uploadedToken = raster.token;
    }

    ensureWarpedField(map, bounds) {
        const stage = getImageRenderStage(map);
        const fieldKey = `${map.signature}|${stage}|${bounds[0]}|${bounds[1]}|${bounds[2]}|${bounds[3]}`;
        if (this.wSlot.fieldKey === fieldKey) return;

        const compiled = compileStateToUnifiedExpression(state, { allowDynamic: true });
        this.#getFieldEvaluator().evaluate({
            width: WARP_GRID_STRIDE,
            height: WARP_GRID_STRIDE,
            compiled,
            runtimeState: state,
            bounds,
            gridMode: 1,
            chainCount: stage + 1,
            recurrenceMode: 0,
            allowFastTier0: true,
            targetFbo: this.wSlot.fbo
        });
        this.wSlot.fieldKey = fieldKey;
    }

    render(targetCtx, planeParams, isWPlane, map, raster) {
        const { width, height } = targetCtx.canvas;
        if (!(width > 0) || !(height > 0)) throw new Error('Raster rendering requires a positive target size.');
        requireVisibleViewport(planeParams, 'Raster viewport');
        if (this.canvas.width !== width) this.canvas.width = width;
        if (this.canvas.height !== height) this.canvas.height = height;

        const cx = Number(raster.center?.re) || 0;
        const cy = Number(raster.center?.im) || 0;
        const sw = Math.max(1e-9, Number(raster.size?.width) || 1);
        const sh = Math.max(1e-9, Number(raster.size?.height) || 1);
        const bounds = [cx - sw * 0.5, cy - sh * 0.5, cx + sw * 0.5, cy + sh * 0.5];

        this.uploadTexture(raster);
        const mappedW = Boolean(isWPlane);
        if (mappedW) this.ensureWarpedField(map, bounds);

        const cam = syncBigIntCameraFromPlaneParams(planeParams);
        const pw = Math.max(1, Number(planeParams.width) || width);
        const ph = Math.max(1, Number(planeParams.height) || height);
        const pMin = Math.min(pw, ph);
        const scaleX = Number(planeParams.scale?.x) || 100;
        const scaleY = Number(planeParams.scale?.y) || scaleX;

        const { gl } = this;
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.viewport(0, 0, width, height);
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.disable(gl.DEPTH_TEST);
        gl.disable(gl.CULL_FACE);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

        gl.useProgram(this.program.program);
        gl.bindVertexArray(this.grid.vao);
        setProgramUniforms(gl, this.program, {
            u_fieldReTex: this.wSlot.fbo.attachments[0],
            u_fieldImTex: this.wSlot.fbo.attachments[1],
            u_texture: this.texture,
            u_useDirectBounds: mappedW ? 0 : 1,
            u_directBounds: bounds,
            u_centerReQS: cam.centerReQS,
            u_centerImQS: cam.centerImQS,
            u_scaleQS: cam.scaleQS,
            u_bigAspect: [pw / pMin, (ph / pMin) * (scaleX / scaleY)],
            u_maxNdcJump: mappedW ? 0.65 : 0.0,
            u_opacity: raster.opacity,
            u_alphaCutoff: DEFAULT_ALPHA_CUTOFF
        });
        const gridSizeLoc = this.program.uniformLocations.get('u_gridSize')?.loc;
        if (gridSizeLoc) gl.uniform2i(gridSizeLoc, WARP_GRID_STRIDE, WARP_GRID_STRIDE);

        gl.drawElements(gl.TRIANGLES, this.grid.indexCount, gl.UNSIGNED_INT, 0);
        gl.bindVertexArray(null);

        targetCtx.save();
        targetCtx.setTransform(1, 0, 0, 1, 0, 0);
        targetCtx.drawImage(this.canvas, 0, 0, width, height);
        targetCtx.restore();
        return true;
    }
}

let compositor = null;

export function buildRasterSurfaceMesh(planeParams, map, raster) {
    const sourceSize = raster.size;
    if (!(sourceSize.width > 0) || !(sourceSize.height > 0)) {
        throw new Error('Native raster rendering requires positive media dimensions.');
    }
    if (!map) throw new Error('Transformed raster fold requires an active native map.');
    getImageRenderStage(map);
    const bounds = viewBounds(planeParams);
    const key = `fold|${map.signature}|${raster.token}|${raster.center.re}|${raster.center.im}|${sourceSize.width}|${sourceSize.height}|${state.foldSurfaceHeightScale}|${bounds.x0}|${bounds.x1}|${bounds.y0}|${bounds.y1}`;
    const res = queryComputeChannel('fold-3d', key, 'buildNativeImageMesh', [{
        ...FOLD_MESH_LIMITS,
        mapOptions: nativeOptionsForActiveMap(map),
        bounds, sourceCenter: raster.center, sourceSize,
        pixelWidth: planeParams.width, pixelHeight: planeParams.height,
        buildFold: true, foldHeightScale: state.foldSurfaceHeightScale
    }]);
    if (!res.ready || !res.value) return null;
    return { ...res.value, bounds, sourceCenter: raster.center, sourceSize };
}

export function drawRasterWithWebGL(targetCtx, planeParams, isWPlane, map, raster) {
    if (!raster) return false;
    if (typeof HTMLVideoElement !== 'undefined' && raster.source instanceof HTMLVideoElement &&
        (raster.source.readyState < 2 || !raster.source.videoWidth || !raster.source.videoHeight)) return false;
    if (!targetCtx?.canvas || typeof targetCtx.drawImage !== 'function') {
        throw new Error('Raster rendering requires a drawable 2D target context.');
    }
    if (!compositor) compositor = new WebGLRasterCompositor();
    compositor.ensureUsable();
    return compositor.render(targetCtx, planeParams, isWPlane, map, raster);
}
