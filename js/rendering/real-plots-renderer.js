import * as THREE from 'three';
import { state, context, zPlaneParams } from '../store/state.js';
import { resolveActiveMap } from '../math/active-map.js';
import { validateExpression } from '../math/expression/parser.js';
import { compileRealPullbackToBytecode } from '../math/expression/gpu-bytecode.js';
import { GpuFieldEvaluator, evaluateRealPullbackField } from './gpu-math-core.js';
import { MAX_STATE_ZOOM_LEVEL, MIN_STATE_ZOOM_LEVEL, ZOOM_IN_FACTOR, ZOOM_OUT_FACTOR, LIMITS } from '../constants/numerical.js';
import { REAL_SURFACE_FRAME } from '../constants/surface-rendering.js';
import { paletteLutFor } from '../constants/surface-palettes.js';
import { setupVisualParameters } from '../utils/dom-utils.js';
import { requestUiRedraw } from './redraw-scheduler.js';
import { clearThreeGroup, createCanvasTextSprite, createThreeSceneHost } from './three-utils.js';
import { requireVisibleViewport, requireFiniteNumber } from '../utils/numeric-contracts.js';

const DEFAULT_CAMERA = Object.freeze({ x: 6.0, y: 5.0, z: 8.0 });
const DEFAULT_FRAME = Object.freeze({ width: 6, depth: 6, yMin: -1.75, yMax: 1.75, floorY: -1.75 });
const SURF = LIMITS.surface;
const GPU_REAL_SEGMENTS = 192;
const GPU_REAL_STRIDE = GPU_REAL_SEGMENTS + 1;
const rendererByContainer = new WeakMap();

const GPU_SURFACE_VS = `
in vec2 a_gridIJ;

uniform sampler2D u_fieldReTex;
uniform sampler2D u_fieldImTex;
uniform ivec2 u_gridSize;
uniform int u_component;
uniform float u_heightMul;
uniform float u_gridStep;
uniform float u_halfSize;
uniform float u_wireOffset;

out vec2 v_complexVal;
out float v_scalarVal;
out float v_heightY;
out float v_valid;
out vec3 v_viewNormal;
out vec3 v_worldPos;

float extractScalar(vec2 w, int comp) {
    if (comp == 0) return w.x;
    if (comp == 1) return w.y;
    return length(w);
}

bool isFiniteVec2(vec2 w) {
    return !isnan(w.x) && !isnan(w.y) && !isinf(w.x) && !isinf(w.y);
}

void main() {
    ivec2 ij = ivec2(a_gridIJ + 0.5);
    vec2 w = vec2(
        texelFetch(u_fieldReTex, ij, 0).x,
        texelFetch(u_fieldImTex, ij, 0).x
    );
    bool ok = isFiniteVec2(w);
    float val = ok ? extractScalar(w, u_component) : 0.0;
    ok = ok && !isnan(val) && !isinf(val);

    float y = ok ? clamp(val * u_heightMul, -18.0, 18.0) : 0.0;
    float x = a_gridIJ.x * u_gridStep - u_halfSize;
    float z = a_gridIJ.y * u_gridStep - u_halfSize;

    // Central-difference smooth normal directly on GPU
    ivec2 maxIJ = u_gridSize - ivec2(1);
    ivec2 ijL = ivec2(max(ij.x - 1, 0), ij.y);
    ivec2 ijR = ivec2(min(ij.x + 1, maxIJ.x), ij.y);
    ivec2 ijD = ivec2(ij.x, max(ij.y - 1, 0));
    ivec2 ijU = ivec2(ij.x, min(ij.y + 1, maxIJ.y));

    vec2 wL = vec2(texelFetch(u_fieldReTex, ijL, 0).x, texelFetch(u_fieldImTex, ijL, 0).x);
    vec2 wR = vec2(texelFetch(u_fieldReTex, ijR, 0).x, texelFetch(u_fieldImTex, ijR, 0).x);
    vec2 wD = vec2(texelFetch(u_fieldReTex, ijD, 0).x, texelFetch(u_fieldImTex, ijD, 0).x);
    vec2 wU = vec2(texelFetch(u_fieldReTex, ijU, 0).x, texelFetch(u_fieldImTex, ijU, 0).x);

    bool okL = isFiniteVec2(wL), okR = isFiniteVec2(wR), okD = isFiniteVec2(wD), okU = isFiniteVec2(wU);
    float yL = okL ? clamp(extractScalar(wL, u_component) * u_heightMul, -18.0, 18.0) : y;
    float yR = okR ? clamp(extractScalar(wR, u_component) * u_heightMul, -18.0, 18.0) : y;
    float yD = okD ? clamp(extractScalar(wD, u_component) * u_heightMul, -18.0, 18.0) : y;
    float yU = okU ? clamp(extractScalar(wU, u_component) * u_heightMul, -18.0, 18.0) : y;

    float dxSpan = float((okR ? ijR.x : ij.x) - (okL ? ijL.x : ij.x)) * u_gridStep;
    float dzSpan = float((okU ? ijU.y : ij.y) - (okD ? ijD.y : ij.y)) * u_gridStep;
    float nx = dxSpan > 1e-6 ? -(yR - yL) / dxSpan : 0.0;
    float nz = dzSpan > 1e-6 ? -(yU - yD) / dzSpan : 0.0;
    vec3 objNormal = normalize(vec3(nx, 1.0, nz));

    // Cut extreme vertical spikes/poles cleanly
    float maxJump = max(max(abs(yR - y), abs(yL - y)), max(abs(yU - y), abs(yD - y)));
    v_valid = (ok && maxJump < 12.0) ? 1.0 : 0.0;
    v_complexVal = w;
    v_scalarVal = val;
    v_heightY = y;
    v_viewNormal = normalize(normalMatrix * objNormal);

    vec3 displaced = vec3(x, y + u_wireOffset, z);
    vec4 worldPos = modelMatrix * vec4(displaced, 1.0);
    v_worldPos = worldPos.xyz;
    gl_Position = projectionMatrix * viewMatrix * worldPos;
}
`;

const GPU_SURFACE_FS = `
uniform sampler2D u_paletteLutTex;
uniform int u_phaseColor;
uniform int u_component;
uniform float u_contoursEnabled;
uniform float u_contourInterval;
uniform float u_contourThickness;
uniform int u_isWireframe;

in vec2 v_complexVal;
in float v_scalarVal;
in float v_heightY;
in float v_valid;
in vec3 v_viewNormal;
in vec3 v_worldPos;

out vec4 fragColor;

void main() {
    if (v_valid < 0.5) discard;
    if (u_isWireframe == 1) {
        fragColor = vec4(0.957, 0.973, 1.0, 0.05);
        return;
    }

    float ratio;
    if (u_phaseColor == 1) {
        ratio = fract((atan(v_complexVal.y, v_complexVal.x) + 3.141592653589793) / 6.283185307179586);
    } else if (u_component == 2) {
        ratio = clamp(v_heightY / (1.75 + abs(v_heightY) * 0.35), 0.0, 1.0);
    } else {
        ratio = clamp(0.5 + 0.5 * (v_heightY / (1.75 + abs(v_heightY) * 0.35)), 0.0, 1.0);
    }
    vec3 baseCol = texture(u_paletteLutTex, vec2(ratio, 0.5)).rgb;

    vec3 N = normalize(v_viewNormal);
    if (!gl_FrontFacing) N = -N;
    vec3 V = vec3(0.0, 0.0, 1.0);

    vec3 Lkey = normalize(vec3(0.42, 0.80, 0.44));
    vec3 Lfill = normalize(vec3(-0.62, 0.55, 0.55));
    vec3 Lrim = normalize(vec3(-0.60, 0.40, -0.68));

    float diffKey = max(dot(N, Lkey), 0.0);
    float diffFill = max(dot(N, Lfill), 0.0);
    float diffRim = max(dot(N, Lrim), 0.0);
    float hemi = 0.5 + 0.5 * N.y;

    vec3 Hkey = normalize(Lkey + V);
    float specBase = pow(max(dot(N, Hkey), 0.0), 42.0);
    float specClearcoat = pow(max(dot(N, Hkey), 0.0), 128.0);
    float fresnel = pow(1.0 - clamp(abs(N.z), 0.0, 1.0), 2.6);

    vec3 lit = baseCol * (0.28 + 0.34 * hemi + 0.72 * diffKey + 0.22 * diffFill)
        + vec3(0.95, 0.97, 1.0) * (0.24 * specBase + 0.32 * specClearcoat)
        + vec3(0.38, 0.65, 0.98) * (0.18 * diffRim)
        + vec3(0.08, 0.13, 0.20) * fresnel;

    if (u_contoursEnabled > 0.5) {
        float valDeriv = length(vec2(dFdx(v_scalarVal), dFdy(v_scalarVal)));
        if (valDeriv > 1.0e-6) {
            float safeInterval = max(u_contourInterval, 1.0e-6);
            float spacingFade = 1.0 - smoothstep(0.22, 0.45, valDeriv / safeInterval);
            float contourCoord = v_scalarVal / safeInterval;
            float distToContour = abs(contourCoord - floor(contourCoord + 0.5)) * safeInterval;
            float pixelDist = distToContour / valDeriv;
            float halfW = 0.5 * u_contourThickness;
            float lineIntensity = (1.0 - smoothstep(max(0.0, halfW - 0.5), halfW + 0.5, pixelDist)) * spacingFade;
            float contourLum = dot(lit, vec3(0.2126, 0.7152, 0.0722));
            vec3 contourInk = contourLum < 0.45 ? vec3(0.965, 0.976, 1.0) : vec3(0.025, 0.030, 0.055);
            lit = mix(lit, contourInk, lineIntensity * 0.88);
        }
    }

    fragColor = vec4(lit, 0.975);
}
`;

export function applySurfaceCoordinateZoom(event, currentZoom, updateZoom) {
    event.preventDefault();
    const deltaY = Number(event.deltaY);
    if (!Number.isFinite(deltaY) || deltaY === 0) return;
    const oldZoom = requireFiniteNumber(currentZoom, 'Surface coordinate zoom');
    if (oldZoom <= 0) throw new Error('Surface coordinate zoom must be positive.');
    const nextZoom = Math.max(MIN_STATE_ZOOM_LEVEL, Math.min(MAX_STATE_ZOOM_LEVEL, oldZoom * (deltaY < 0 ? ZOOM_IN_FACTOR : ZOOM_OUT_FACTOR)));
    if (nextZoom !== oldZoom) updateZoom(nextZoom, oldZoom);
}

const makeAxisLabel = (text, color) => createCanvasTextSprite(THREE, text, {
    color, scale: [1.35, 0.5, 1], fontSize: 58, shadowColor: 'rgba(0, 0, 0, 0.55)', shadowBlur: 14
});

function formatCoord(value) {
    if (Math.abs(value) < 1e-10) return '0';
    if (Math.abs(value) >= 1000 || Math.abs(value) < 0.01) return value.toExponential(2);
    const text = value.toFixed(2);
    return text.endsWith('.00') ? text.slice(0, -3) : text;
}

function assertTyped(value, Type, label) {
    if (!(value instanceof Type)) throw new Error(`${label} must be a ${Type.name}.`);
    return value;
}

function createStaticGridGeometry(segments) {
    const stride = segments + 1;
    const vCount = stride * stride;
    const positions = new Float32Array(vCount * 3);
    const gridIJ = new Float32Array(vCount * 2);
    const step = SURF.size / segments;
    for (let row = 0; row < stride; row++) {
        for (let col = 0; col < stride; col++) {
            const idx = row * stride + col;
            positions[idx * 3] = col * step - SURF.half;
            positions[idx * 3 + 1] = 0;
            positions[idx * 3 + 2] = row * step - SURF.half;
            gridIJ[idx * 2] = col;
            gridIJ[idx * 2 + 1] = row;
        }
    }
    const indices = new Uint32Array(segments * segments * 6);
    let ptr = 0;
    for (let row = 0; row < segments; row++) {
        for (let col = 0; col < segments; col++) {
            const a = row * stride + col;
            const b = a + 1;
            const c = a + stride;
            const d = c + 1;
            indices[ptr++] = a; indices[ptr++] = c; indices[ptr++] = b;
            indices[ptr++] = b; indices[ptr++] = c; indices[ptr++] = d;
        }
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('a_gridIJ', new THREE.BufferAttribute(gridIJ, 2));
    geometry.setIndex(new THREE.BufferAttribute(indices, 1));
    geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 0, 0), 24);
    return geometry;
}

class SurfaceMeshStore {
    constructor() {
        this.contourUniforms = {
            uContoursEnabled: { value: 0.0 },
            uContourInterval: { value: 2.0 },
            uContourThickness: { value: 0.5 }
        };
        this.material = this.#createSurfaceMaterial();
        this.wireMaterial = new THREE.MeshBasicMaterial({ color: 0xf4f8ff, transparent: true, opacity: 0.04, depthWrite: false, wireframe: true });
        this.geometry = new THREE.BufferGeometry();
        this.mesh = new THREE.Mesh(this.geometry, this.material);
        this.wireframe = new THREE.Mesh(this.geometry, this.wireMaterial);
        this.mesh.castShadow = true;
        this.mesh.receiveShadow = true;
        this.wireframe.renderOrder = 2;

        // GPU-field surface path (for Real Plots 3D via GpuFieldEvaluator)
        this.reExtTex = new THREE.ExternalTexture(null);
        this.reExtTex.minFilter = THREE.NearestFilter;
        this.reExtTex.magFilter = THREE.NearestFilter;
        this.reExtTex.generateMipmaps = false;
        this.imExtTex = new THREE.ExternalTexture(null);
        this.imExtTex.minFilter = THREE.NearestFilter;
        this.imExtTex.magFilter = THREE.NearestFilter;
        this.imExtTex.generateMipmaps = false;

        this.paletteData = new Uint8Array(256 * 4);
        this.paletteTex = new THREE.DataTexture(this.paletteData, 256, 1, THREE.RGBAFormat);
        this.paletteTex.minFilter = THREE.LinearFilter;
        this.paletteTex.magFilter = THREE.LinearFilter;
        this.paletteTex.wrapS = THREE.ClampToEdgeWrapping;
        this.paletteTex.wrapT = THREE.ClampToEdgeWrapping;
        this.paletteTex.colorSpace = THREE.NoColorSpace;
        this.lastPaletteKey = '';

        this.gpuUniforms = {
            u_fieldReTex: { value: this.reExtTex },
            u_fieldImTex: { value: this.imExtTex },
            u_paletteLutTex: { value: this.paletteTex },
            u_gridSize: { value: new THREE.Vector2(GPU_REAL_STRIDE, GPU_REAL_STRIDE) },
            u_component: { value: 0 },
            u_heightMul: { value: SURF.heightHalf / SURF.clamp },
            u_gridStep: { value: SURF.size / GPU_REAL_SEGMENTS },
            u_halfSize: { value: SURF.half },
            u_wireOffset: { value: 0.0 },
            u_phaseColor: { value: 0 },
            u_contoursEnabled: { value: 0.0 },
            u_contourInterval: { value: 2.0 },
            u_contourThickness: { value: 0.5 },
            u_isWireframe: { value: 0 }
        };
        this.gpuGeometry = createStaticGridGeometry(GPU_REAL_SEGMENTS);
        this.gpuMaterial = new THREE.ShaderMaterial({
            glslVersion: THREE.GLSL3,
            vertexShader: GPU_SURFACE_VS,
            fragmentShader: GPU_SURFACE_FS,
            uniforms: this.gpuUniforms,
            side: THREE.DoubleSide,
            transparent: true,
            depthWrite: true
        });
        this.gpuWireUniforms = {
            ...this.gpuUniforms,
            u_wireOffset: { value: 0.002 },
            u_isWireframe: { value: 1 }
        };
        this.gpuWireMaterial = new THREE.ShaderMaterial({
            glslVersion: THREE.GLSL3,
            vertexShader: GPU_SURFACE_VS,
            fragmentShader: GPU_SURFACE_FS,
            uniforms: this.gpuWireUniforms,
            side: THREE.DoubleSide,
            transparent: true,
            depthWrite: false,
            wireframe: true
        });
        this.gpuMesh = new THREE.Mesh(this.gpuGeometry, this.gpuMaterial);
        this.gpuMesh.frustumCulled = false;
        this.gpuMesh.visible = false;
        this.gpuWireframe = new THREE.Mesh(this.gpuGeometry, this.gpuWireMaterial);
        this.gpuWireframe.frustumCulled = false;
        this.gpuWireframe.renderOrder = 2;
        this.gpuWireframe.visible = false;
    }

    #createSurfaceMaterial() {
        const u = this.contourUniforms;
        const material = new THREE.MeshPhysicalMaterial({
            vertexColors: true, side: THREE.DoubleSide, roughness: 0.18, metalness: 0.16,
            clearcoat: 1.0, clearcoatRoughness: 0.055, transmission: 0.08, ior: 1.58,
            thickness: 0.72, specularIntensity: 1.0, transparent: true, opacity: 0.975, envMapIntensity: 1.35
        });
        material.onBeforeCompile = shader => {
            Object.assign(shader.uniforms, u);
            shader.vertexShader = 'attribute float contourValue;\nvarying float v_contourValue;\nvarying vec3 v_worldNormalFast;\n' + shader.vertexShader
                .replace('#include <beginnormal_vertex>', '#include <beginnormal_vertex>\nv_worldNormalFast = normalize(normalMatrix * objectNormal);')
                .replace('#include <begin_vertex>', '#include <begin_vertex>\nv_contourValue = contourValue;');
            shader.fragmentShader = 'varying float v_contourValue;\nvarying vec3 v_worldNormalFast;\nuniform float uContoursEnabled;\nuniform float uContourInterval;\nuniform float uContourThickness;\n' + shader.fragmentShader
                .replace('#include <dithering_fragment>', `#include <dithering_fragment>
                vec3 viewRimNormal = normalize(v_worldNormalFast);
                float fresnelBoost = pow(1.0 - clamp(abs(viewRimNormal.z), 0.0, 1.0), 2.6);
                gl_FragColor.rgb += vec3(0.08, 0.13, 0.20) * fresnelBoost;
                if (uContoursEnabled > 0.5) {
                    float valDeriv = length(vec2(dFdx(v_contourValue), dFdy(v_contourValue)));
                    if (valDeriv > 1.0e-6) {
                        float safeInterval = max(uContourInterval, 1.0e-6);
                        float spacingFade = 1.0 - smoothstep(0.22, 0.45, valDeriv / safeInterval);
                        float contourCoord = v_contourValue / safeInterval;
                        float distToContour = abs(contourCoord - floor(contourCoord + 0.5)) * safeInterval;
                        float pixelDist = distToContour / valDeriv;
                        float halfW = 0.5 * uContourThickness;
                        float lineIntensity = (1.0 - smoothstep(max(0.0, halfW - 0.5), halfW + 0.5, pixelDist)) * spacingFade;
                        float contourLum = dot(gl_FragColor.rgb, vec3(0.2126, 0.7152, 0.0722));
                        vec3 contourInk = contourLum < 0.45 ? vec3(0.965, 0.976, 1.0) : vec3(0.025, 0.030, 0.055);
                        gl_FragColor.rgb = mix(gl_FragColor.rgb, contourInk, lineIntensity * 0.88);
                    }
                }`);
        };
        return material;
    }

    setMode(isGpu) {
        this.mesh.visible = !isGpu;
        this.wireframe.visible = !isGpu;
        this.gpuMesh.visible = isGpu;
        this.gpuWireframe.visible = isGpu;
    }

    setData(data) {
        this.setMode(false);
        const positions = assertTyped(data.positions, Float32Array, 'Surface positions');
        const normals = assertTyped(data.normals, Float32Array, 'Surface normals');
        const colors = assertTyped(data.colors, Float32Array, 'Surface colors');
        const contourValues = assertTyped(data.contourValues, Float32Array, 'Surface contour values');
        const indices = assertTyped(data.indices, Uint32Array, 'Surface indices');
        if (!positions.length || positions.length % 3 || normals.length !== positions.length ||
            colors.length !== positions.length || contourValues.length !== positions.length / 3) {
            throw new Error('Surface geometry attribute lengths are inconsistent.');
        }
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
        geometry.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
        geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
        geometry.setAttribute('contourValue', new THREE.BufferAttribute(contourValues, 1));
        geometry.setIndex(new THREE.BufferAttribute(indices, 1));
        geometry.computeBoundingSphere?.();
        this.geometry?.dispose?.();
        this.geometry = geometry;
        this.mesh.geometry = geometry;
        this.wireframe.geometry = geometry;
    }

    setGpuField({ reTex, imTex, component, heightScale, phaseColor, paletteName, brightness, contrast, saturation }) {
        this.setMode(true);
        this.reExtTex.sourceTexture = reTex;
        this.imExtTex.sourceTexture = imTex;

        const palKey = `${paletteName}|${brightness}|${contrast}|${saturation}`;
        if (this.lastPaletteKey !== palKey) {
            const lut = paletteLutFor(paletteName, { brightness, contrast, saturation });
            for (let i = 0; i < 256; i++) {
                this.paletteData[i * 4] = Math.round(Math.max(0, Math.min(1, lut[i * 3] ?? 0)) * 255);
                this.paletteData[i * 4 + 1] = Math.round(Math.max(0, Math.min(1, lut[i * 3 + 1] ?? 0)) * 255);
                this.paletteData[i * 4 + 2] = Math.round(Math.max(0, Math.min(1, lut[i * 3 + 2] ?? 0)) * 255);
                this.paletteData[i * 4 + 3] = 255;
            }
            this.paletteTex.needsUpdate = true;
            this.lastPaletteKey = palKey;
        }

        const hMul = (SURF.heightHalf * Math.max(0.05, Number(heightScale) || 1)) / SURF.clamp;
        this.gpuUniforms.u_component.value = component;
        this.gpuUniforms.u_heightMul.value = hMul;
        this.gpuUniforms.u_phaseColor.value = phaseColor ? 1 : 0;
    }

    setContours({ enabled, interval, thickness }) {
        const iv = requireFiniteNumber(interval, 'Surface contour interval');
        const th = requireFiniteNumber(thickness, 'Surface contour thickness');
        if (iv <= 0 || th <= 0) throw new Error('Surface contour interval and thickness must be positive.');
        const en = enabled ? 1.0 : 0.0;
        this.contourUniforms.uContoursEnabled.value = en;
        this.contourUniforms.uContourInterval.value = iv;
        this.contourUniforms.uContourThickness.value = th;
        this.gpuUniforms.u_contoursEnabled.value = en;
        this.gpuUniforms.u_contourInterval.value = iv;
        this.gpuUniforms.u_contourThickness.value = th;
    }

    dispose() {
        this.geometry?.dispose?.();
        this.material.dispose?.();
        this.wireMaterial.dispose?.();
        this.gpuGeometry?.dispose?.();
        this.gpuMaterial?.dispose?.();
        this.gpuWireMaterial?.dispose?.();
        this.paletteTex?.dispose?.();
        this.reExtTex?.dispose?.();
        this.imExtTex?.dispose?.();
    }
}

class ScalarSurfaceRenderer {
    constructor(container, options = {}) {
        this.container = container;
        Object.assign(this, createThreeSceneHost(container, {
            cameraType: 'perspective',
            cameraArgs: [38, 1, 0.08, 120],
            cameraPosition: [DEFAULT_CAMERA.x, DEFAULT_CAMERA.y, DEFAULT_CAMERA.z],
            cameraTarget: [0, 0, 0],
            fogDensity: 0.028,
            rendererOptions: { powerPreference: 'high-performance', stencil: false, depth: true },
            maxPixelRatio: 2.75,
            toneMapping: THREE.ACESFilmicToneMapping,
            toneMappingExposure: 1.08,
            shadowMap: true,
            controlsOptions: { enableDamping: false, enablePan: true, enableZoom: !options.coordinateWheelZoom, minDistance: 0.1, maxDistance: 200 },
            onControlsChange: () => this.render(),
            onResize: () => this.render()
        }));

        this.coordinateWheelHandler = options.coordinateWheelZoom ? e => options.coordinateWheelZoom(e) : null;
        if (this.coordinateWheelHandler) {
            this.renderer.domElement.addEventListener('wheel', this.coordinateWheelHandler, { passive: false });
        }
        this.renderer.domElement.addEventListener('dblclick', () => this.resetCamera());

        this.surfaceGroup = new THREE.Group();
        this.frameGroup = new THREE.Group();
        this.overlayGroup = new THREE.Group();
        this.scene.add(this.surfaceGroup, this.frameGroup, this.overlayGroup);
        this.surfaceStore = new SurfaceMeshStore();
        this.surfaceGroup.add(
            this.surfaceStore.mesh,
            this.surfaceStore.wireframe,
            this.surfaceStore.gpuMesh,
            this.surfaceStore.gpuWireframe
        );
        this.fieldEvaluator = null;
        this.lastFieldEvalKey = '';
        this.lastFieldResult = null;
        this.frameKey = '';
        this.overlayKey = '';
        this.geometryKey = null;

        this.#addLights();
        this.resize();
        this.render();
    }

    #getFieldEvaluator() {
        if (!this.fieldEvaluator) {
            this.fieldEvaluator = new GpuFieldEvaluator(this.renderer.getContext());
        }
        return this.fieldEvaluator;
    }

    #addLights() {
        this.scene.add(new THREE.AmbientLight(0xffffff, 0.18), new THREE.HemisphereLight(0xb8c7ff, 0x05040a, 1.6));
        const key = new THREE.DirectionalLight(0xfff4ea, 4.1);
        key.position.set(6.5, 12.5, 7.5);
        key.castShadow = true;
        key.shadow.mapSize.set(4096, 4096);
        Object.assign(key.shadow.camera, { near: 0.35, far: 34, left: -7, right: 7, top: 7, bottom: -7 });
        key.shadow.bias = -0.00012;
        const fill = new THREE.DirectionalLight(0x8ec5ff, 1.15);
        fill.position.set(-5, 5, 4);
        const rim = new THREE.DirectionalLight(0x60a5fa, 2.1);
        rim.position.set(-7, 4.5, -7);
        this.scene.add(key, fill, rim);
        if (THREE.RectAreaLight) {
            const area = new THREE.RectAreaLight(0xffffff, 2.2, 7, 4);
            area.position.set(0, 5.5, -5);
            area.lookAt?.(0, 0, 0);
            this.scene.add(area);
        }
    }

    #buildFrame(frame = DEFAULT_FRAME) {
        clearThreeGroup(this.frameGroup);
        const width = requireFiniteNumber(frame.width, 'Surface frame width');
        const depth = requireFiniteNumber(frame.depth, 'Surface frame depth');
        const yMin = requireFiniteNumber(frame.yMin, 'Surface frame minimum height');
        const yMax = requireFiniteNumber(frame.yMax, 'Surface frame maximum height');
        const floorY = requireFiniteNumber(frame.floorY ?? yMin, 'Surface frame floor height');
        if (width <= 0 || depth <= 0 || yMin >= yMax) throw new Error('Surface frame dimensions are invalid.');

        const span = Math.max(width, depth);
        const grid = new THREE.GridHelper(span * 1.5, 32, 0x5b5f92, 0x242846);
        grid.position.y = floorY - 0.01;
        const floor = new THREE.Mesh(new THREE.PlaneGeometry(span * 5.5, span * 5.5), new THREE.ShadowMaterial({ opacity: 0.32 }));
        floor.rotation.x = -Math.PI / 2;
        floor.position.y = floorY - 0.025;
        floor.receiveShadow = true;
        this.frameGroup.add(grid, floor);

        const labels = frame.axisLabels ?? {};
        const axisColor = 'rgba(232, 239, 255, 0.96)';
        const axes = [
            [labels.x ?? 'x', [width * 0.5 + 0.4, floorY, 0]],
            [labels.z ?? 'y', [0, floorY, depth * 0.5 + 0.4]],
            [labels.y ?? 'z', [0, yMax + 0.4, 0]]
        ];
        axes.forEach(([text, pos]) => {
            const s = makeAxisLabel(text, axisColor);
            s.position.set(...pos);
            this.frameGroup.add(s);
        });

        const bounds = frame.coordinateBounds;
        if (bounds?.xRange && bounds?.zRange) {
            const yLvl = floorY - 0.05, off = 0.55;
            const corners = [
                ['bottomLeft', -width * 0.5 - off, -depth * 0.5 - off],
                ['bottomRight', width * 0.5 + off, -depth * 0.5 - off],
                ['topLeft', -width * 0.5 - off, depth * 0.5 + off],
                ['topRight', width * 0.5 + off, depth * 0.5 + off]
            ];
            this.coordinateLabels = {};
            corners.forEach(([name, x, z]) => {
                const lbl = this.#createCoordinateLabel('rgba(232, 239, 255, 0.68)');
                lbl.sprite.position.set(x, yLvl, z);
                this.frameGroup.add(lbl.sprite);
                this.coordinateLabels[name] = lbl;
            });
            this.coordinateBoundsKey = '';
            this.#syncCoordinateLabels(bounds);
        } else {
            this.coordinateLabels = null;
            this.coordinateBoundsKey = '';
        }
    }

    #createCoordinateLabel(color) {
        const canvas = document.createElement('canvas');
        canvas.width = 768;
        canvas.height = 192;
        const ctx = canvas.getContext('2d');
        const texture = new THREE.CanvasTexture(canvas);
        texture.colorSpace = THREE.SRGBColorSpace;
        texture.anisotropy = 4;
        const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: texture, transparent: true, depthWrite: false }));
        sprite.scale.set(2.15, 0.54, 1);
        return {
            sprite, text: '',
            updateText(text) {
                if (text === this.text) return;
                this.text = text;
                ctx.clearRect(0, 0, 768, 192);
                ctx.font = '600 64px "STIX Two Math", "Cambria Math", serif';
                ctx.textAlign = 'center';
                ctx.textBaseline = 'middle';
                ctx.shadowColor = 'rgba(0, 0, 0, 0.65)';
                ctx.shadowBlur = 18;
                ctx.fillStyle = color;
                ctx.fillText(text, 384, 96);
                texture.needsUpdate = true;
            }
        };
    }

    #syncCoordinateLabels({ xRange, zRange }) {
        if (!this.coordinateLabels) return;
        const key = `${xRange[0]}|${xRange[1]}|${zRange[0]}|${zRange[1]}`;
        if (key === this.coordinateBoundsKey) return;
        this.coordinateBoundsKey = key;
        const [x0, x1] = xRange.map(formatCoord), [z0, z1] = zRange.map(formatCoord);
        this.coordinateLabels.bottomLeft.updateText(`(${x0}, ${z0})`);
        this.coordinateLabels.bottomRight.updateText(`(${x1}, ${z0})`);
        this.coordinateLabels.topLeft.updateText(`(${x0}, ${z1})`);
        this.coordinateLabels.topRight.updateText(`(${x1}, ${z1})`);
    }

    #addOverlays(overlays = []) {
        clearThreeGroup(this.overlayGroup);
        overlays.forEach(o => {
            if (o.type === 'line') {
                const geom = new THREE.BufferGeometry().setFromPoints(o.points.map(p => new THREE.Vector3(...p)));
                const Mat = o.dashed ? THREE.LineDashedMaterial : THREE.LineBasicMaterial;
                const line = new THREE.Line(geom, new Mat({
                    color: o.color, ...(o.dashed ? { dashSize: 0.15, gapSize: 0.09 } : {}),
                    transparent: true, opacity: o.opacity ?? 0.8, depthWrite: false
                }));
                if (o.dashed) line.computeLineDistances();
                this.overlayGroup.add(line);
            } else if (o.type === 'plane') {
                const mesh = new THREE.Mesh(
                    new THREE.PlaneGeometry(o.width, o.depth),
                    new THREE.MeshBasicMaterial({ color: o.color, transparent: true, opacity: o.opacity ?? 0.08, side: THREE.DoubleSide, depthWrite: false })
                );
                mesh.rotation.x = o.rotationX ?? -Math.PI / 2;
                mesh.position.set(...o.position);
                this.overlayGroup.add(mesh);
            } else if (o.type === 'marker') {
                const geom = o.shape === 'zero' ? new THREE.TorusGeometry(0.12, 0.032, 8, 20) : new THREE.OctahedronGeometry(0.14, 1);
                const marker = new THREE.Mesh(geom, new THREE.MeshBasicMaterial({ color: o.color }));
                if (o.shape === 'zero') marker.rotation.x = Math.PI * 0.5;
                marker.position.set(...o.position);
                this.overlayGroup.add(marker);
            }
        });
    }

    update(view) {
        if (!view || (!view.gpuField && typeof view.buildGeometry !== 'function')) {
            throw new Error('Scalar surface views require either a GPU field descriptor or a geometry builder.');
        }

        if (view.gpuField) {
            const gf = view.gpuField;
            if (gf.fieldKey !== this.lastFieldEvalKey || !this.lastFieldResult) {
                const evaluator = this.#getFieldEvaluator();
                this.lastFieldResult = evaluateRealPullbackField(evaluator, {
                    width: GPU_REAL_STRIDE,
                    height: GPU_REAL_STRIDE,
                    uExpr: gf.uExpr,
                    vExpr: gf.vExpr,
                    runtimeState: gf.runtimeState,
                    planeParams: gf.planeParams,
                    gridMode: 1,
                    allowFastTier0: true
                });
                this.renderer.resetState();
                this.lastFieldEvalKey = gf.fieldKey;
            }
            this.surfaceStore.setGpuField({
                reTex: this.lastFieldResult.reTex,
                imTex: this.lastFieldResult.imTex,
                component: gf.component,
                heightScale: gf.heightScale,
                phaseColor: gf.phaseColor,
                paletteName: gf.paletteName,
                brightness: gf.brightness,
                contrast: gf.contrast,
                saturation: gf.saturation
            });
            this.geometryKey = view.geometryKey;
        } else if (view.geometryKey !== this.geometryKey) {
            const geom = view.buildGeometry();
            if (geom) {
                this.surfaceStore.setData(geom);
                this.geometryKey = view.geometryKey;
            }
        }

        if (view.frameKey !== this.frameKey) {
            this.#buildFrame(view.frame);
            this.frameKey = view.frameKey;
        } else if (view.frame?.coordinateBounds) {
            this.#syncCoordinateLabels(view.frame.coordinateBounds);
        }
        if (view.overlaysKey !== this.overlayKey) {
            this.#addOverlays(view.overlays);
            this.overlayKey = view.overlaysKey;
        }
        this.surfaceStore.setContours(view.contours ?? { enabled: false, interval: 2.0, thickness: 0.5 });
        this.render();
    }

    resetCamera() {
        this.camera.position.set(DEFAULT_CAMERA.x, DEFAULT_CAMERA.y, DEFAULT_CAMERA.z);
        this.controls.target.set(0, 0, 0);
        this.controls.update();
        this.render();
    }

    render() {
        this.syncBackground();
        this.renderer.render(this.scene, this.camera);
    }

    dispose() {
        if (this.coordinateWheelHandler) this.renderer.domElement.removeEventListener('wheel', this.coordinateWheelHandler);
        this.fieldEvaluator?.dispose?.();
        this.fieldEvaluator = null;
        this.surfaceStore.dispose();
        this.disposeSceneHost();
    }
}

export function drawScalarSurface(container, view, rendererOptions = {}) {
    if (!container) throw new Error('A scalar surface container is required.');
    let renderer = rendererByContainer.get(container);
    if (!renderer) {
        renderer = new ScalarSurfaceRenderer(container, rendererOptions);
        rendererByContainer.set(container, renderer);
    }
    renderer.update(view);
}

export function resizeScalarSurface(container) {
    if (container) rendererByContainer.get(container)?.resize();
}

export function disposeScalarSurface(container) {
    const renderer = container && rendererByContainer.get(container);
    if (!renderer) return;
    renderer.dispose();
    rendererByContainer.delete(container);
}

const COMPONENTS = { real: { mode: 0, label: 'z = Re(f)' }, imag: { mode: 1, label: 'z = Im(f)' }, magnitude: { mode: 2, label: 'z = |f|' } };
const DISALLOWED_REAL_FUNCS = new Set(['f', 'selected', 'selectedFunction', 'mobius', 'polynomial', 'power', 'complex']);
const componentMeta = c => {
    const meta = COMPONENTS[c];
    if (!meta) throw new Error(`Unsupported real-plot component: ${c}.`);
    return meta;
};

export function validateRealPlotExpression(expression) {
    const source = String(expression ?? '').trim();
    if (!source) return 'Expression cannot be empty';
    try {
        const { ast, dependencies } = validateExpression(source, { allowedVariables: ['x', 'y'] });
        if (dependencies.variables.has('i')) return 'Imaginary unit "i" is not allowed';
        for (const fn of dependencies.functions) {
            if (DISALLOWED_REAL_FUNCS.has(fn)) return `Function "${fn}" is not allowed`;
        }
        compileRealPullbackToBytecode(ast, null, null, { includeActiveFunction: false });
        return null;
    } catch (error) {
        return error instanceof Error ? error.message : 'Invalid expression';
    }
}

function realPlotFieldKey() {
    requireVisibleViewport(zPlaneParams, 'Real-plot viewport');
    const p = zPlaneParams.preciseViewport;
    return [
        resolveActiveMap().signature,
        state.realPlotsInputExpr,
        state.realPlotsImagExpr,
        p?.centerRe ?? zPlaneParams.currentVisXRange[0],
        p?.centerIm ?? zPlaneParams.currentVisYRange[0],
        p?.zoomPower ?? zPlaneParams.currentVisXRange[1],
        p?.precisionBits ?? zPlaneParams.currentVisYRange[1],
        zPlaneParams.width,
        zPlaneParams.height
    ].join('|');
}

function realPlotSurfaceKey(fieldKey) {
    return [
        fieldKey,
        state.realPlotsOutputComponent,
        state.surfacePalette,
        state.realPlotsBrightness ?? 0.5,
        state.realPlotsContrast ?? 1.0,
        state.realPlotsSaturation ?? 1.0,
        state.realPlotsColorMode,
        state.realPlotsHeightScale
    ].join('|');
}

export function drawRealPlot() {
    const container = context.controls.realPlots3DContainer;
    if (!container) return;
    const xRange = [...zPlaneParams.currentVisXRange], yRange = [...zPlaneParams.currentVisYRange];
    const meta = componentMeta(state.realPlotsOutputComponent);
    const fieldKey = realPlotFieldKey();
    const geomKey = realPlotSurfaceKey(fieldKey);

    drawScalarSurface(container, {
        geometryKey: geomKey,
        gpuField: {
            fieldKey,
            uExpr: state.realPlotsInputExpr ?? 'x',
            vExpr: state.realPlotsImagExpr ?? 'y',
            runtimeState: state,
            planeParams: zPlaneParams,
            component: meta.mode,
            heightScale: state.realPlotsHeightScale,
            phaseColor: state.realPlotsColorMode === 'phase',
            paletteName: state.surfacePalette,
            brightness: state.realPlotsBrightness ?? 0.5,
            contrast: state.realPlotsContrast ?? 1.0,
            saturation: state.realPlotsSaturation ?? 1.0
        },
        frameKey: [meta.label, ...xRange, ...yRange].join('|'),
        frame: { ...REAL_SURFACE_FRAME, axisLabels: { x: 'x', z: 'y', y: meta.label }, coordinateBounds: { xRange, zRange: yRange } },
        overlaysKey: '', overlays: [],
        contours: { enabled: state.contoursEnabled, interval: state.contourInterval, thickness: state.contourThickness }
    }, {
        coordinateWheelZoom: event => applySurfaceCoordinateZoom(event, state.zPlaneZoom, nextZoom => {
            state.zPlaneZoom = nextZoom;
            setupVisualParameters(true, false);
            requestUiRedraw();
        })
    });
}

export function disposeRealPlotsRenderer() {
    disposeScalarSurface(context.controls.realPlots3DContainer);
}
