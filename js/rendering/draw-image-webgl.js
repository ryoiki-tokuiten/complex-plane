import { state } from '../store/state.js';
import { createWebGLProgramShared } from './webgl-shared.js';
import { nativeMapOptions } from '../native/complex-engine.js';
import { queryComputeChannel } from '../native/compute-scheduler.js';
import { nativeOptionsForActiveMap } from '../native/map-runtime.js';
import { requireVisibleViewport } from '../utils/numeric-contracts.js';

const DEFAULT_ALPHA_CUTOFF = 0.05;
const MESH_LIMITS = Object.freeze({
    baseResolution: 16, maxDepth: 5, maxCells: 8192, maxVertices: 32768, maxSamples: 65536
});

const VERTEX_SHADER = [
    'attribute vec2 a_texCoord;',
    'attribute vec2 a_mappedPos;',
    'varying vec2 v_uv;',
    'void main() { v_uv = a_texCoord; gl_Position = vec4(a_mappedPos, 0.0, 1.0); }'
].join('\n');

const FRAGMENT_SHADER = [
    '#ifdef GL_FRAGMENT_PRECISION_HIGH',
    'precision highp float;',
    '#else',
    'precision mediump float;',
    '#endif',
    'varying vec2 v_uv;',
    'uniform sampler2D u_texture;',
    'uniform float u_opacity;',
    'uniform float u_alphaCutoff;',
    'void main() {',
    '  vec4 color = texture2D(u_texture, v_uv);',
    '  if (color.a < u_alphaCutoff) discard;',
    '  gl_FragColor = vec4(color.rgb * color.a, color.a) * u_opacity;',
    '}'
].join('\n');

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

function rasterMapOptions(map, isWPlane) {
    if (!isWPlane) {
        return nativeMapOptions(state, { functionKey: 'identity', chainingEnabled: false, chainCount: 1, derivativeOrder: 0 });
    }
    if (!map) throw new Error('Transformed raster rendering requires an active native map.');
    getImageRenderStage(map);
    return nativeOptionsForActiveMap(map);
}

class WebGLRasterCompositor {
    constructor() {
        this.canvas = document.createElement('canvas');
        const gl = this.canvas.getContext('webgl', {
            antialias: false, alpha: true, premultipliedAlpha: true,
            preserveDrawingBuffer: false, powerPreference: 'high-performance'
        });
        if (!gl) throw new Error('Native raster rendering requires WebGL.');
        const vaoExt = gl.getExtension('OES_vertex_array_object');
        if (!vaoExt) throw new Error('Native raster rendering requires OES_vertex_array_object.');
        const anisoExt = gl.getExtension('EXT_texture_filter_anisotropic');
        const maxAniso = anisoExt ? gl.getParameter(anisoExt.MAX_TEXTURE_MAX_ANISOTROPY_EXT) : 0;

        this.gl = gl;
        this.vaoExt = vaoExt;
        this.program = createWebGLProgramShared(gl, VERTEX_SHADER, FRAGMENT_SHADER);
        this.loc = {
            texCoord: gl.getAttribLocation(this.program, 'a_texCoord'),
            mappedPos: gl.getAttribLocation(this.program, 'a_mappedPos'),
            texture: gl.getUniformLocation(this.program, 'u_texture'),
            opacity: gl.getUniformLocation(this.program, 'u_opacity'),
            alphaCutoff: gl.getUniformLocation(this.program, 'u_alphaCutoff')
        };

        this.texture = gl.createTexture();
        if (!this.texture) throw new Error('Unable to allocate the native raster texture.');
        gl.bindTexture(gl.TEXTURE_2D, this.texture);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]));
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        if (anisoExt && Number.isFinite(maxAniso) && maxAniso >= 1) {
            gl.texParameterf(gl.TEXTURE_2D, anisoExt.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(8, maxAniso));
        }

        const makeSlot = () => {
            const makeBuf = () => {
                const b = gl.createBuffer();
                if (!b) throw new Error('Unable to allocate native raster geometry buffers.');
                return b;
            };
            return { texCoordBuf: makeBuf(), mappedPosBuf: makeBuf(), indexBuf: makeBuf(), geometryVao: null, meshKey: '', mesh: null, indexCount: 0 };
        };
        this.slots = { z: makeSlot(), w: makeSlot() };
        this.uploadedSource = null;
        this.uploadedToken = -1;
        this.contextLost = false;

        this.canvas.addEventListener('webglcontextlost', e => { e.preventDefault(); this.contextLost = true; });
    }

    ensureUsable() {
        if (this.contextLost || this.gl.isContextLost()) {
            throw new Error('The native raster WebGL context is unavailable.');
        }
    }

    uploadTexture(raster) {
        if (this.uploadedSource === raster.source && this.uploadedToken === raster.token) return;
        const { gl } = this;
        gl.bindTexture(gl.TEXTURE_2D, this.texture);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, raster.source);
        this.uploadedSource = raster.source;
        this.uploadedToken = raster.token;
    }

    ensureMesh(slot, planeParams, map, isWPlane, width, height, raster) {
        const bounds = viewBounds(planeParams);
        const p = planeParams.preciseViewport;
        const key = [
            isWPlane ? map.signature : 'identity', isWPlane ? getImageRenderStage(map) : 0,
            raster.center.re, raster.center.im,
            p?.centerRe ?? bounds.x0, p?.centerIm ?? bounds.x1, p?.zoomPower ?? bounds.y0, p?.precisionBits ?? bounds.y1,
            raster.size.width, raster.size.height, width, height
        ].join('|');
        if (slot.meshKey === key && slot.mesh) return true;

        const res = queryComputeChannel(isWPlane ? 'image-mesh-w' : 'image-mesh-z', key, 'buildNativeImageMesh', [{
            ...MESH_LIMITS,
            mapOptions: rasterMapOptions(map, isWPlane),
            bounds, sourceCenter: raster.center, sourceSize: raster.size,
            pixelWidth: width, pixelHeight: height,
            buildFold: false, foldHeightScale: 1, preciseViewport: p
        }]);
        if (!res.ready || !res.value) return false;
        const mesh = res.value;
        const { gl } = this;
        gl.bindBuffer(gl.ARRAY_BUFFER, slot.texCoordBuf);
        gl.bufferData(gl.ARRAY_BUFFER, mesh.vertices, gl.STATIC_DRAW);
        gl.bindBuffer(gl.ARRAY_BUFFER, slot.mappedPosBuf);
        gl.bufferData(gl.ARRAY_BUFFER, mesh.mappedPositions, gl.STATIC_DRAW);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, slot.indexBuf);
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.indices, gl.STATIC_DRAW);
        slot.mesh = mesh;
        slot.meshKey = key;
        slot.indexCount = mesh.indices.length;
        if (slot.geometryVao) { this.vaoExt.deleteVertexArrayOES(slot.geometryVao); slot.geometryVao = null; }
        return true;
    }

    bindGeometry(slot) {
        if (slot.geometryVao) { this.vaoExt.bindVertexArrayOES(slot.geometryVao); return; }
        slot.geometryVao = this.vaoExt.createVertexArrayOES();
        if (!slot.geometryVao) throw new Error('Unable to allocate the native raster vertex array.');
        this.vaoExt.bindVertexArrayOES(slot.geometryVao);
        const { gl } = this;
        for (const [loc, buf] of [[this.loc.texCoord, slot.texCoordBuf], [this.loc.mappedPos, slot.mappedPosBuf]]) {
            if (loc < 0) throw new Error('Native raster compositor is missing a geometry attribute.');
            gl.bindBuffer(gl.ARRAY_BUFFER, buf);
            gl.enableVertexAttribArray(loc);
            gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
        }
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, slot.indexBuf);
    }

    render(targetCtx, planeParams, isWPlane, map, raster) {
        const { width, height } = targetCtx.canvas;
        if (!(width > 0) || !(height > 0)) throw new Error('Native raster rendering requires a positive target size.');
        if (this.canvas.width !== width) this.canvas.width = width;
        if (this.canvas.height !== height) this.canvas.height = height;

        const slot = isWPlane ? this.slots.w : this.slots.z;
        this.uploadTexture(raster);
        if (!this.ensureMesh(slot, planeParams, map, Boolean(isWPlane), width, height, raster)) return false;

        const { gl } = this;
        gl.viewport(0, 0, width, height);
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this.texture);
        gl.useProgram(this.program);
        this.bindGeometry(slot);
        gl.uniform1i(this.loc.texture, 0);
        gl.uniform1f(this.loc.opacity, raster.opacity);
        gl.uniform1f(this.loc.alphaCutoff, DEFAULT_ALPHA_CUTOFF);
        if (slot.indexCount) gl.drawElements(gl.TRIANGLES, slot.indexCount, gl.UNSIGNED_SHORT, 0);
        this.vaoExt.bindVertexArrayOES(null);
        targetCtx.drawImage(this.canvas, 0, 0, width, height);
        return true;
    }
}

let compositor = null;

export function buildRasterSurfaceMesh(planeParams, map, raster) {
    const sourceSize = raster.size;
    if (!(sourceSize.width > 0) || !(sourceSize.height > 0)) {
        throw new Error('Native raster rendering requires positive media dimensions.');
    }
    const bounds = viewBounds(planeParams);
    const key = `fold|${map.signature}|${raster.token}|${raster.center.re}|${raster.center.im}|${sourceSize.width}|${sourceSize.height}|${state.foldSurfaceHeightScale}|${bounds.x0}|${bounds.x1}|${bounds.y0}|${bounds.y1}`;
    const res = queryComputeChannel('fold-3d', key, 'buildNativeImageMesh', [{
        ...MESH_LIMITS,
        mapOptions: rasterMapOptions(map, true),
        bounds, sourceCenter: raster.center, sourceSize,
        pixelWidth: planeParams.width, pixelHeight: planeParams.height,
        buildFold: true, foldHeightScale: state.foldSurfaceHeightScale,
        preciseViewport: planeParams.preciseViewport
    }]);
    if (!res.ready || !res.value) return null;
    return { ...res.value, bounds, sourceCenter: raster.center, sourceSize };
}

export function drawRasterWithWebGL(targetCtx, planeParams, isWPlane, map, raster) {
    if (!raster) return false;
    if (typeof HTMLVideoElement !== 'undefined' && raster.source instanceof HTMLVideoElement &&
        (raster.source.readyState < 2 || !raster.source.videoWidth || !raster.source.videoHeight)) return false;
    if (!targetCtx?.canvas || typeof targetCtx.drawImage !== 'function') {
        throw new Error('Native raster rendering requires a drawable 2D target context.');
    }
    if (!compositor) compositor = new WebGLRasterCompositor();
    compositor.ensureUsable();
    return compositor.render(targetCtx, planeParams, isWPlane, map, raster);
}
