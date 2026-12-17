import * as THREE from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { state, subscribeState } from '../store/state.js';
import { requestUiRedraw } from './redraw-scheduler.js';
import { clearThreeGroup, createMediaTexture, createThreeSceneHost } from './three-utils.js';
import { requireFiniteNumber, isFiniteComplex } from '../utils/numeric-contracts.js';
import { getManifold, DEFAULT_MANIFOLD_ID, MANIFOLD_IDS, MANIFOLD_MORPH_GLSL } from './manifold-registry.js';
import { nativeMapOptions } from '../native/complex-engine.js';
import { queryComputeChannel } from '../native/compute-scheduler.js';
import { nativeOptionsForActiveMap } from '../native/map-runtime.js';
import { baseExpressionHasBranches } from '../analysis/riemann-surface.js';
import { getMediaDisplayDimensions } from '../utils/raster-media.js';
import { GpuFieldEvaluator, compileStateToUnifiedExpression } from './gpu-math-core.js';

const CANONICAL_SURFACE_RES = 68;
const CANONICAL_GRID_SAMPLES = 96;
const RASTER_GPU_RES = 128;
const RASTER_GPU_STRIDE = RASTER_GPU_RES + 1;

const IS_SOFTWARE_GL = (() => {
    if (typeof document === 'undefined') return false;
    try {
        const gl = document.createElement('canvas').getContext('webgl2');
        if (!gl) return true;
        const ext = gl.getExtension('WEBGL_debug_renderer_info');
        const param = ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER;
        const gpu = String(gl.getParameter(param) || '');
        gl.getExtension('WEBGL_lose_context')?.loseContext();
        return /SwiftShader|llvmpipe|softpipe|Software|Basic Render/i.test(gpu);
    } catch {
        return false;
    }
})();

export const isManifoldSoftwareGl = () => IS_SOFTWARE_GL;

const RASTER_MANIFOLD_VS = `
in vec2 a_gridIJ;

uniform sampler2D u_fieldReTex;
uniform sampler2D u_fieldImTex;
uniform ivec2 u_gridSize;
uniform int u_manifoldId;
uniform float u_progress;
uniform float u_maxComplexJump;

out vec2 v_uv;
out vec3 v_viewNormal;
out float v_valid;

bool isFiniteVec2(vec2 w) {
    return !isnan(w.x) && !isnan(w.y) && !isinf(w.x) && !isinf(w.y) && abs(w.x) < 1e6 && abs(w.y) < 1e6;
}

vec2 fetchW(ivec2 ij) {
    return vec2(texelFetch(u_fieldReTex, ij, 0).x, texelFetch(u_fieldImTex, ij, 0).x);
}

${MANIFOLD_MORPH_GLSL}

void main() {
    ivec2 ij = ivec2(a_gridIJ + 0.5);
    ivec2 maxIJ = u_gridSize - ivec2(1);
    vec2 w = fetchW(ij);
    bool ok = isFiniteVec2(w);

    ivec2 ijL = ivec2(max(ij.x - 1, 0), ij.y);
    ivec2 ijR = ivec2(min(ij.x + 1, maxIJ.x), ij.y);
    ivec2 ijD = ivec2(ij.x, max(ij.y - 1, 0));
    ivec2 ijU = ivec2(ij.x, min(ij.y + 1, maxIJ.y));

    vec2 wL = fetchW(ijL);
    vec2 wR = fetchW(ijR);
    vec2 wD = fetchW(ijD);
    vec2 wU = fetchW(ijU);

    if (ok && u_maxComplexJump > 0.0) {
        float dMax = max(
            max(isFiniteVec2(wL) ? length(w - wL) : 1e9, isFiniteVec2(wR) ? length(w - wR) : 1e9),
            max(isFiniteVec2(wD) ? length(w - wD) : 1e9, isFiniteVec2(wU) ? length(w - wU) : 1e9)
        );
        if (dMax > u_maxComplexJump) ok = false;
    }

    vec3 p = ok ? manifoldMorph(w.x, w.y, u_manifoldId, u_progress) : vec3(0.0);
    vec3 pL = (ok && isFiniteVec2(wL)) ? manifoldMorph(wL.x, wL.y, u_manifoldId, u_progress) : p;
    vec3 pR = (ok && isFiniteVec2(wR)) ? manifoldMorph(wR.x, wR.y, u_manifoldId, u_progress) : p;
    vec3 pD = (ok && isFiniteVec2(wD)) ? manifoldMorph(wD.x, wD.y, u_manifoldId, u_progress) : p;
    vec3 pU = (ok && isFiniteVec2(wU)) ? manifoldMorph(wU.x, wU.y, u_manifoldId, u_progress) : p;

    vec3 dX = pR - pL;
    vec3 dY = pU - pD;
    vec3 nObj = cross(dY, dX);
    float nLen = length(nObj);
    nObj = nLen > 1e-6 ? (nObj / nLen) : vec3(0.0, 1.0, 0.0);

    v_uv = uv;
    v_viewNormal = normalize(normalMatrix * nObj);
    v_valid = ok ? 1.0 : 0.0;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
}
`;

const RASTER_MANIFOLD_FS = `
uniform sampler2D u_mediaTex;
uniform float u_opacity;

in vec2 v_uv;
in vec3 v_viewNormal;
in float v_valid;

out vec4 fragColor;

void main() {
    if (v_valid < 0.5) discard;
    vec4 tex = texture(u_mediaTex, v_uv);
    if (tex.a < 0.02) discard;

    vec3 N = normalize(v_viewNormal);
    if (!gl_FrontFacing) N = -N;
    vec3 L1 = normalize(vec3(0.45, 0.78, 0.43));
    vec3 L2 = normalize(vec3(-0.62, 0.42, -0.66));
    float light = 0.62 + 0.34 * max(dot(N, L1), 0.0) + 0.16 * max(dot(N, L2), 0.0);
    fragColor = vec4(tex.rgb * light, tex.a * u_opacity);
}
`;

const RASTER_BORDER_VS = `
in vec2 a_gridIJ;

uniform sampler2D u_fieldReTex;
uniform sampler2D u_fieldImTex;
uniform int u_manifoldId;
uniform float u_progress;

out float v_valid;

bool isFiniteVec2(vec2 w) {
    return !isnan(w.x) && !isnan(w.y) && !isinf(w.x) && !isinf(w.y) && abs(w.x) < 1e6 && abs(w.y) < 1e6;
}

${MANIFOLD_MORPH_GLSL}

void main() {
    ivec2 ij = ivec2(a_gridIJ + 0.5);
    vec2 w = vec2(texelFetch(u_fieldReTex, ij, 0).x, texelFetch(u_fieldImTex, ij, 0).x);
    bool ok = isFiniteVec2(w);
    vec3 p = ok ? manifoldMorph(w.x, w.y, u_manifoldId, u_progress) : vec3(0.0);
    v_valid = ok ? 1.0 : 0.0;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
}
`;

const RASTER_BORDER_FS = `
in float v_valid;
out vec4 fragColor;
void main() {
    if (v_valid < 0.5) discard;
    fragColor = vec4(0.220, 0.741, 0.973, 0.9);
}
`;

function createRasterGridGeometry(res) {
    const stride = res + 1;
    const vCount = stride * stride;
    const positions = new Float32Array(vCount * 3);
    const gridIJ = new Float32Array(vCount * 2);
    const uvs = new Float32Array(vCount * 2);
    for (let j = 0; j <= res; j++) {
        const vTex = j / res;
        for (let i = 0; i <= res; i++) {
            const uTex = i / res;
            const idx = j * stride + i;
            gridIJ[idx * 2] = i;
            gridIJ[idx * 2 + 1] = j;
            uvs[idx * 2] = uTex;
            uvs[idx * 2 + 1] = vTex;
        }
    }
    const indices = new Uint32Array(res * res * 6);
    let ptr = 0;
    for (let j = 0; j < res; j++) {
        for (let i = 0; i < res; i++) {
            const i0 = j * stride + i, i1 = i0 + 1, i2 = i0 + stride, i3 = i2 + 1;
            indices[ptr++] = i0; indices[ptr++] = i1; indices[ptr++] = i2;
            indices[ptr++] = i1; indices[ptr++] = i3; indices[ptr++] = i2;
        }
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('a_gridIJ', new THREE.BufferAttribute(gridIJ, 2));
    geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    geometry.setIndex(new THREE.BufferAttribute(indices, 1));
    geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 0, 0), 100);
    return geometry;
}

function createRasterBorderGeometry(res) {
    const segCount = res * 4;
    const positions = new Float32Array(segCount * 2 * 3);
    const gridIJ = new Float32Array(segCount * 2 * 2);
    let ptr = 0;
    const pushSeg = (i0, j0, i1, j1) => {
        gridIJ[ptr++] = i0; gridIJ[ptr++] = j0;
        gridIJ[ptr++] = i1; gridIJ[ptr++] = j1;
    };
    for (let k = 0; k < res; k++) pushSeg(k, 0, k + 1, 0);
    for (let k = 0; k < res; k++) pushSeg(res, k, res, k + 1);
    for (let k = 0; k < res; k++) pushSeg(res - k, res, res - k - 1, res);
    for (let k = 0; k < res; k++) pushSeg(0, res - k, 0, res - k - 1);

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('a_gridIJ', new THREE.BufferAttribute(gridIJ, 2));
    geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 0, 0), 100);
    return geometry;
}

function writePoint3(out, idx, pt) {
    out[idx * 3] = Number.isFinite(pt.X) ? pt.X : 0;
    out[idx * 3 + 1] = Number.isFinite(pt.Y) ? pt.Y : 0;
    out[idx * 3 + 2] = Number.isFinite(pt.Z) ? pt.Z : 0;
}

function createPosGeometry(positions, userData = null) {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    if (userData) geometry.userData = userData;
    return geometry;
}

const makeLine = (positions, materialOpts, userData = null) =>
    new THREE.Line(createPosGeometry(positions, userData), new THREE.LineBasicMaterial(materialOpts));

const makePoints = (positions, materialOpts, userData = null) =>
    new THREE.Points(createPosGeometry(positions, userData), new THREE.PointsMaterial({ sizeAttenuation: true, ...materialOpts }));

function validateFoldMapping(mapping, label) {
    if (!mapping || ![mapping.mappedCenterX, mapping.mappedCenterY, mapping.sourceCenter, mapping.scale].every(Number.isFinite) || mapping.scale <= 0) {
        throw new Error(`${label} requires a valid native fold mapping.`);
    }
}

export class ThreeManifoldsRenderer {
    constructor(containerElement, planeType = 'z', options = null) {
        this.container = containerElement;
        this.planeType = planeType;
        this.isDragging = false;
        this.probePoint = null;
        this.animationHandle = null;
        this.renderDirty = true;
        this.lastGeometryProgress = -1;
        this.activeMap = null;
        this.transformKey = null;
        this.currentManifoldId = state.selectedManifold || DEFAULT_MANIFOLD_ID;
        this.manifold = getManifold(this.currentManifoldId);
        this.onCameraChange = options?.onCameraChange || null;
        this._suppressCameraSync = false;
        this._userHasOrbited = false;

        this.canonicalSurfaceUVs = null;
        this.canonicalGridUVs = null;
        this.envTexture = null;
        this._currentSurfaceSize = 0;

        this.rasterManifoldMesh = this.rasterManifoldSource = null;
        this.rasterBorderLines = null;
        this.rasterManifoldUniforms = null;
        this.rasterBorderUniforms = null;
        this.rasterFieldKey = '';
        this.fieldEvaluator = null;
        this.rasterReExtTex = null;
        this.rasterImExtTex = null;
        this.rasterGridGeom = null;
        this.rasterBorderGeom = null;

        this.rasterSurfaceMesh = this.rasterSurfaceData = this.rasterSurfaceSource = this.rasterSurfaceKey = null;
        this.rasterSurfaceHeightScale = this.gridFoldHeightScale = 1;
        this.gridFoldSurfaceData = this.gridFoldSurfaceKey = null;
        this.foldSurfaceMode = options?.foldMode ?? null;

        this.#initScene();
        this.#initInteraction();
        this.container.__threeManifoldsRenderer = this;

        this.unsubscribeOpacities = subscribeState(() => {
            const progress = this.lastGeometryProgress < 0
                ? (state.manifoldTransformationEnabled ? 0.0 : 1.0)
                : this.lastGeometryProgress;
            this.syncSurfaceSize(progress);
            this.updateOpacities(progress);
            this.renderDirty = true;
            this.render();
        }, ['manifoldSurfaceOpacity', 'manifoldGridOpacity', 'manifoldSurfaceSize', 'themeId']);
    }

    #getFieldEvaluator() {
        if (!this.fieldEvaluator) {
            this.fieldEvaluator = new GpuFieldEvaluator(this.renderer.getContext());
        }
        return this.fieldEvaluator;
    }

    #initScene() {
        const aspect = (this.container.clientWidth || 1) / (this.container.clientHeight || 1);
        const initialCamPos = this.foldSurfaceMode === null ? this.manifold.cameraPosition : [12, 10, 16];
        const initialCamTarget = this.foldSurfaceMode === null ? this.manifold.cameraTarget : [0, 2.0, 0];

        Object.assign(this, createThreeSceneHost(this.container, {
            cameraType: 'perspective',
            cameraArgs: [42, aspect, 0.1, 1000],
            cameraPosition: initialCamPos,
            cameraTarget: initialCamTarget,
            fogDensity: 0.007,
            rendererOptions: { antialias: !IS_SOFTWARE_GL, powerPreference: 'high-performance' },
            maxPixelRatio: IS_SOFTWARE_GL ? 1 : 2,
            toneMapping: THREE.ACESFilmicToneMapping,
            toneMappingExposure: 1.12,
            controlsOptions: {
                enableDamping: !IS_SOFTWARE_GL,
                dampingFactor: 0.07,
                minDistance: 3.5,
                maxDistance: 55
            },
            onControlsChange: () => {
                this.renderDirty = true;
                if (!this._suppressCameraSync) this.onCameraChange?.(this);
                this.startAnimationLoop();
            },
            onResize: () => { this.renderDirty = true; this.render(); }
        }));
        if (this.container.clientWidth > 0 && this.container.clientHeight > 0) {
            this.renderer.setSize(this.container.clientWidth, this.container.clientHeight, false);
        }
        this.controls?.addEventListener?.('start', () => {
            this._userHasOrbited = true;
        });
        if (this.foldSurfaceMode === null) {
            this.frameManifold(this.manifold);
        }

        // Studio PBR environment reflection for crisp glass/ceramic manifold shading
        try {
            const pmrem = new THREE.PMREMGenerator(this.renderer);
            this.envTexture = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
            this.scene.environment = this.envTexture;
            pmrem.dispose();
        } catch {
            // Continue gracefully if environment generation is unavailable
        }

        // Warm/cool 3-point studio lighting rig
        const hemiLight = new THREE.HemisphereLight(0xdbeafe, 0x0f172a, 0.95);
        const keyLight = new THREE.DirectionalLight(0xfff4e6, 1.75);
        keyLight.position.set(14, 22, 16);
        const rimLight = new THREE.DirectionalLight(0x7dd3fc, 1.05);
        rimLight.position.set(-16, 10, -14);
        const underLight = new THREE.DirectionalLight(0xc084fc, 0.45);
        underLight.position.set(4, -12, -8);
        this.scene.add(hemiLight, keyLight, rimLight, underLight);

        // Generous ground reference grid (positioned dynamically below each manifold so it never cuts through)
        this.staticGrid = new THREE.GridHelper(64, 64, 0x262c42, 0x141826);
        this.staticGrid.position.y = this.foldSurfaceMode === null ? -0.04 : -0.05;
        this.staticGrid.material.transparent = true;
        this.staticGrid.material.opacity = 0.65;
        this.scene.add(this.staticGrid);

        // Subtle flat-plane Re/Im anchor axes at Y = 0 (fades out gently as plane lifts into manifold)
        const axisGeo = new THREE.BufferGeometry();
        axisGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([
            -32, 0.002, 0, 32, 0.002, 0,
            0, 0.002, -32, 0, 0.002, 32
        ]), 3));
        this.flatAxesMaterial = new THREE.LineBasicMaterial({
            color: 0x64748b,
            transparent: true,
            opacity: 0.45,
            depthWrite: false
        });
        this.flatAxesLines = new THREE.LineSegments(axisGeo, this.flatAxesMaterial);
        this.flatAxesLines.renderOrder = 0;
        this.scene.add(this.flatAxesLines);

        // Morphing translucent neutral dark-slate surface + crisp cool-slate coordinate curves
        this.surfaceMaterial = new THREE.MeshPhysicalMaterial({
            color: 0x1e293b,
            roughness: 0.34,
            metalness: 0.08,
            clearcoat: 0.45,
            clearcoatRoughness: 0.22,
            envMapIntensity: 0.65,
            side: THREE.DoubleSide,
            transparent: true,
            opacity: 0.30,
            depthWrite: false,
            polygonOffset: true,
            polygonOffsetFactor: 2.0,
            polygonOffsetUnits: 2.0
        });
        this.wireframeMaterial = new THREE.LineBasicMaterial({
            color: 0x64748b,
            transparent: true,
            opacity: 0.25,
            depthWrite: false
        });
        this.surfaceMesh = new THREE.Mesh(new THREE.BufferGeometry(), this.surfaceMaterial);
        this.surfaceMesh.renderOrder = 1;
        this.surfaceMesh.frustumCulled = false;
        this.wireframeMesh = new THREE.LineSegments(new THREE.BufferGeometry(), this.wireframeMaterial);
        this.wireframeMesh.renderOrder = 2;
        this.wireframeMesh.frustumCulled = false;
        this.scene.add(this.surfaceMesh, this.wireframeMesh);

        if (this.foldSurfaceMode === null) {
            this.rebuildCanonicalManifoldTopology();
            this.#updateCanonicalManifoldAtProgress(state.manifoldTransformationEnabled ? 0.0 : 1.0);
        } else {
            this.surfaceMesh.visible = false;
            this.wireframeMesh.visible = false;
            this.flatAxesLines.visible = false;
        }

        const addGroup = (renderOrder = 0, visible = true) => {
            const group = new THREE.Group();
            group.renderOrder = renderOrder;
            group.visible = visible;
            this.scene.add(group);
            return group;
        };
        this.linesGroup = addGroup(5, true);
        this.rasterSurfaceGroup = addGroup(0, false);
        this.rasterManifoldGroup = addGroup(0, true);
        this.gridFoldSurfaceGroup = addGroup(0, false);
        this.foldPreimageGroup = addGroup(50, false);
        this.foldPreimageKey = '';
        this.markersGroup = addGroup(8, false);

        this.activeMarker = new THREE.Mesh(
            new THREE.SphereGeometry(0.22, 24, 24),
            new THREE.MeshStandardMaterial({ color: 0xf43f5e, emissive: 0xf43f5e, emissiveIntensity: 0.45, roughness: 0.2 })
        );
        this.targetMarker = new THREE.Mesh(
            new THREE.SphereGeometry(0.16, 20, 20),
            new THREE.MeshStandardMaterial({ color: 0x38bdf8, emissive: 0x38bdf8, emissiveIntensity: 0.35, roughness: 0.25 })
        );
        this.projectionRay = new THREE.Line(
            new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3()]),
            new THREE.LineDashedMaterial({ color: 0xfcd34d, dashSize: 0.28, gapSize: 0.16, transparent: true, opacity: 0.78 })
        );
        this.projectionRay.computeLineDistances();
        this.markersGroup.add(this.activeMarker, this.targetMarker, this.projectionRay);
    }

    getCameraState() {
        return {
            position: [this.camera.position.x, this.camera.position.y, this.camera.position.z],
            target: [this.controls.target.x, this.controls.target.y, this.controls.target.z]
        };
    }

    applyCameraState(camState) {
        if (!camState || !this.camera || !this.controls) return;
        this._suppressCameraSync = true;
        this.camera.position.set(camState.position[0], camState.position[1], camState.position[2]);
        this.controls.target.set(camState.target[0], camState.target[1], camState.target[2]);
        this.controls.update();
        this._suppressCameraSync = false;
        this.renderDirty = true;
        this.render();
    }

    frameManifold(manifold = this.manifold) {
        if (!manifold || !this.camera || !this.controls || this.foldSurfaceMode !== null) return;
        this._suppressCameraSync = true;
        this._userHasOrbited = false;
        const w = this.container?.clientWidth || 0;
        const h = this.container?.clientHeight || 0;
        const aspect = (w > 1 && h > 1) ? (w / h) : (this.camera.aspect || 1);
        const aspectScale = aspect < 1 ? (1 / Math.max(0.56, aspect)) : 1;
        const [px, py, pz] = manifold.cameraPosition;
        const [tx, ty, tz] = manifold.cameraTarget;
        const dx = px - tx;
        const dy = py - ty;
        const dz = pz - tz;
        // Nudge look target slightly downward when transformation HUD is visible so sculpture floats clear above it
        const hudShiftY = state.manifoldTransformationEnabled ? -0.55 : 0;
        this.camera.position.set(
            tx + dx * aspectScale,
            ty + hudShiftY + dy * aspectScale,
            tz + dz * aspectScale
        );
        this.controls.target.set(tx, ty + hudShiftY, tz);
        this.controls.update();
        this._suppressCameraSync = false;
        this.renderDirty = true;
    }

    syncSurfaceSize(progress = this.lastGeometryProgress) {
        if (this.foldSurfaceMode !== null || !this.manifold) return;
        const raw = Number(state.manifoldSurfaceSize);
        const nextScale = Math.max(0.5, Math.min(4.0, Number.isFinite(raw) ? raw : 1.0));
        if (Math.abs((this._currentSurfaceSize || 0) - nextScale) < 1e-4) return;
        this.rebuildCanonicalManifoldTopology(nextScale);
        const p = Number.isFinite(progress) && progress >= 0
            ? progress
            : (state.manifoldTransformationEnabled ? 0.0 : 1.0);
        this.#updateCanonicalManifoldAtProgress(p);
        if (this.controls) {
            this.controls.maxDistance = Math.max(60, 40 * nextScale);
        }
        this.renderDirty = true;
    }

    updateOpacities(progress = 1.0) {
        if (this.foldSurfaceMode !== null) return;
        const surfOp = typeof state.manifoldSurfaceOpacity === 'number' ? state.manifoldSurfaceOpacity : 0.30;
        const gridOp = typeof state.manifoldGridOpacity === 'number' ? state.manifoldGridOpacity : 0.25;

        this.surfaceMaterial.opacity = surfOp;
        this.surfaceMesh.visible = surfOp > 0.001;
        this.wireframeMaterial.opacity = gridOp;
        this.wireframeMesh.visible = gridOp > 0.001;
        this.flatAxesLines.visible = true;
        this.flatAxesMaterial.opacity = Math.max(0.06, 0.45 * (1 - progress * 0.85));

        if (this.rasterManifoldUniforms) {
            this.rasterManifoldUniforms.u_opacity.value = Math.max(0.05, state.mediaOpacity);
        }
        this.renderDirty = true;
    }

    /**
     * Precomputes canonical surface mesh topology and intrinsic (u, v) parametric grid curves
     * once per manifold preset or surface size change.
     */
    rebuildCanonicalManifoldTopology(scaleOverride = undefined) {
        if (!this.manifold) return;
        const rawScale = scaleOverride !== undefined ? scaleOverride : Number(state.manifoldSurfaceSize);
        const surfaceScale = Math.max(0.5, Math.min(4.0, Number.isFinite(rawScale) ? rawScale : 1.0));
        this._currentSurfaceSize = surfaceScale;

        const resU = Math.max(this.manifold.surfaceResU || CANONICAL_SURFACE_RES, CANONICAL_SURFACE_RES);
        const resV = Math.max(this.manifold.surfaceResV || CANONICAL_SURFACE_RES, CANONICAL_SURFACE_RES);
        const vCount = resU * resV;

        const domainUVs = new Float32Array(vCount * 2);
        const positions = new Float32Array(vCount * 3);

        for (let i = 0; i < resU; i++) {
            const uNorm = i / (resU - 1);
            for (let j = 0; j < resV; j++) {
                const vNorm = j / (resV - 1);
                const idx = i * resV + j;
                const pt = this.manifold.getDomainPoint(uNorm, vNorm, surfaceScale);
                domainUVs[idx * 2] = pt.re;
                domainUVs[idx * 2 + 1] = pt.im;
            }
        }

        const indices = new Uint32Array((resU - 1) * (resV - 1) * 6);
        let ptr = 0;
        for (let i = 0; i < resU - 1; i++) {
            for (let j = 0; j < resV - 1; j++) {
                const a = i * resV + j;
                const b = a + 1;
                const c = a + resV;
                const d = c + 1;
                indices[ptr++] = a; indices[ptr++] = b; indices[ptr++] = d;
                indices[ptr++] = a; indices[ptr++] = d; indices[ptr++] = c;
            }
        }

        const surfGeom = new THREE.BufferGeometry();
        surfGeom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
        surfGeom.setIndex(new THREE.BufferAttribute(indices, 1));
        surfGeom.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 0, 0), 100);

        this.surfaceMesh.geometry.dispose();
        this.surfaceMesh.geometry = surfGeom;
        this.canonicalSurfaceUVs = domainUVs;

        // Clean intrinsic parametric coordinate curves (u-const & v-const), zero ugly triangle diagonals
        const linesU = this.manifold.gridLinesU || 16;
        const linesV = this.manifold.gridLinesV || 16;
        const samples = CANONICAL_GRID_SAMPLES;
        const segCount = (linesU + linesV) * (samples - 1);
        const gridUVs = new Float32Array(segCount * 2 * 2);
        const gridPositions = new Float32Array(segCount * 2 * 3);
        let gPtr = 0;

        for (let li = 0; li < linesU; li++) {
            const uNorm = linesU > 1 ? li / (linesU - 1) : 0.5;
            let prev = this.manifold.getDomainPoint(uNorm, 0, surfaceScale);
            for (let s = 1; s < samples; s++) {
                const next = this.manifold.getDomainPoint(uNorm, s / (samples - 1), surfaceScale);
                gridUVs[gPtr++] = prev.re; gridUVs[gPtr++] = prev.im;
                gridUVs[gPtr++] = next.re; gridUVs[gPtr++] = next.im;
                prev = next;
            }
        }
        for (let lj = 0; lj < linesV; lj++) {
            const vNorm = linesV > 1 ? lj / (linesV - 1) : 0.5;
            let prev = this.manifold.getDomainPoint(0, vNorm, surfaceScale);
            for (let s = 1; s < samples; s++) {
                const next = this.manifold.getDomainPoint(s / (samples - 1), vNorm, surfaceScale);
                gridUVs[gPtr++] = prev.re; gridUVs[gPtr++] = prev.im;
                gridUVs[gPtr++] = next.re; gridUVs[gPtr++] = next.im;
                prev = next;
            }
        }

        const wireGeom = new THREE.BufferGeometry();
        wireGeom.setAttribute('position', new THREE.BufferAttribute(gridPositions, 3));
        wireGeom.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 0, 0), 100);

        this.wireframeMesh.geometry.dispose();
        this.wireframeMesh.geometry = wireGeom;
        this.canonicalGridUVs = gridUVs;
    }

    #updateCanonicalManifoldAtProgress(progress) {
        if (!this.manifold || !this.canonicalSurfaceUVs || !this.canonicalGridUVs) return;

        // Smoothly morph canonical PBR surface vertices and recompute smooth normals
        const surfPos = this.surfaceMesh.geometry.attributes.position.array;
        const surfUVs = this.canonicalSurfaceUVs;
        const vCount = surfUVs.length / 2;
        for (let i = 0; i < vCount; i++) {
            const pt = this.manifold.morph(surfUVs[i * 2], surfUVs[i * 2 + 1], progress);
            writePoint3(surfPos, i, pt);
        }
        this.surfaceMesh.geometry.attributes.position.needsUpdate = true;
        this.surfaceMesh.geometry.computeVertexNormals();

        // Smoothly morph intrinsic (u, v) coordinate grid lines
        const gridPos = this.wireframeMesh.geometry.attributes.position.array;
        const gridUVs = this.canonicalGridUVs;
        const gCount = gridUVs.length / 2;
        for (let i = 0; i < gCount; i++) {
            const pt = this.manifold.morph(gridUVs[i * 2], gridUVs[i * 2 + 1], progress);
            writePoint3(gridPos, i, pt);
        }
        this.wireframeMesh.geometry.attributes.position.needsUpdate = true;

        // Smoothly position ground reference grid below the morphing manifold
        const s = progress * progress * (3 - 2 * progress);
        this.staticGrid.position.y = -0.04 * (1 - s) + this.manifold.groundY * s;
    }

    #initInteraction() {
        this.raycaster = new THREE.Raycaster();
        this.mouse = new THREE.Vector2();
        const dragPlaneGeo = new THREE.PlaneGeometry(1000, 1000);
        dragPlaneGeo.rotateX(-Math.PI / 2);
        this.dragPlane = new THREE.Mesh(dragPlaneGeo, new THREE.MeshBasicMaterial({ visible: false }));
        this.scene.add(this.dragPlane);

        const dom = this.renderer.domElement;
        const raycastFromEvent = event => {
            const rect = dom.getBoundingClientRect();
            this.mouse.x = ((event.clientX - rect.left) / Math.max(1, rect.width)) * 2 - 1;
            this.mouse.y = -((event.clientY - rect.top) / Math.max(1, rect.height)) * 2 + 1;
            this.raycaster.setFromCamera(this.mouse, this.camera);
        };

        if (this.planeType === 'z') {
            const pickDragPlane = (e, start) => {
                if (state.chainingEnabled || !state.probeActive || (!start && !this.isDragging)) return;
                raycastFromEvent(e);
                const hit = this.raycaster.intersectObject(this.dragPlane)[0];
                if (!hit) return;
                if (start) { this.isDragging = true; this.controls.enabled = false; }
                state.probeZ = { re: hit.point.x, im: hit.point.z };
                requestUiRedraw();
            };
            dom.addEventListener('pointerdown', e => pickDragPlane(e, true));
            dom.addEventListener('pointermove', e => pickDragPlane(e, false));
            this.onPointerUpClean = () => { if (this.isDragging) { this.isDragging = false; this.controls.enabled = true; } };
            window.addEventListener('pointerup', this.onPointerUpClean);
        } else {
            dom.addEventListener('click', event => {
                if (!state.preimageExplorerEnabled || !this.onFoldTargetSelected || !this.foldSurfaceMode) return;
                this.raycaster.params.Line.threshold = 0.18;
                raycastFromEvent(event);
                const group = this.foldSurfaceMode === 'raster' ? this.rasterSurfaceGroup : this.gridFoldSurfaceGroup;
                const hit = this.raycaster.intersectObject(group, true)[0];
                if (!hit || !this.foldMapping?.scale) return;
                this.onFoldTargetSelected({
                    re: hit.point.x / this.foldMapping.scale + this.foldMapping.mappedCenterX,
                    im: hit.point.z / this.foldMapping.scale + this.foldMapping.mappedCenterY
                });
            });
        }
    }

    setTransform(map = null) {
        const nextKey = map?.signature || null;
        const changed = this.transformKey !== nextKey;
        this.activeMap = map;
        this.transformKey = nextKey;
        if (changed) this.renderDirty = true;
        return changed;
    }

    clearManifoldGeometry() {
        clearThreeGroup(this.linesGroup);
        if (this.rasterManifoldMesh) this.rasterManifoldMesh.visible = false;
        if (this.rasterBorderLines) this.rasterBorderLines.visible = false;
    }

    setManifold(manifoldId, { reframeCamera = false } = {}) {
        manifoldId = manifoldId || DEFAULT_MANIFOLD_ID;
        if (this.currentManifoldId === manifoldId && this.manifold) return false;
        this.currentManifoldId = manifoldId;
        this.manifold = getManifold(manifoldId);
        const mId = MANIFOLD_IDS[manifoldId] ?? 0;
        if (this.rasterManifoldUniforms) this.rasterManifoldUniforms.u_manifoldId.value = mId;
        if (this.rasterBorderUniforms) this.rasterBorderUniforms.u_manifoldId.value = mId;
        if (this.foldSurfaceMode === null) {
            this.rebuildCanonicalManifoldTopology();
            const progress = this.lastGeometryProgress >= 0 ? this.lastGeometryProgress : (state.manifoldTransformationEnabled ? 0.0 : 1.0);
            this.#updateCanonicalManifoldAtProgress(progress);
            if (reframeCamera) this.frameManifold(this.manifold);
            this.updateOpacities(progress);
        }
        this.renderDirty = true;
        return true;
    }

    #applySurfaceMode(mode) {
        const changed = this.foldSurfaceMode !== mode;
        const isFold = mode !== null;
        this.foldSurfaceMode = mode;
        this.rasterSurfaceGroup.visible = mode === 'raster';
        this.gridFoldSurfaceGroup.visible = mode === 'grid';
        this.rasterManifoldGroup.visible = !isFold;
        this.staticGrid.visible = true;
        this.linesGroup.visible = !isFold;
        if (this.flatAxesLines) this.flatAxesLines.visible = !isFold;
        if (this.dragPlane) this.dragPlane.visible = !isFold;
        if (isFold) {
            this.clearManifoldGeometry();
            this.surfaceMesh.visible = this.wireframeMesh.visible = this.markersGroup.visible = false;
            this.staticGrid.position.y = -0.05;
        } else {
            this.rasterSurfaceKey = this.gridFoldSurfaceKey = null;
            this.markersGroup.visible = Boolean(this.probePoint);
            this.foldPreimageGroup.visible = false;
            this.foldPreimageKey = '';
            this.setManifold(state.selectedManifold);
            this.updateOpacities(this.lastGeometryProgress < 0 ? 0 : this.lastGeometryProgress);
        }
        if (changed) this.renderDirty = true;
        return changed;
    }

    setManifoldMode() { return this.#applySurfaceMode(null); }

    setFoldMode(mode) { return this.#applySurfaceMode(mode); }

    setRasterSurface(data, source, opacity, heightScale) {
        if (!data || typeof data !== 'object') throw new Error('Raster surface data is required.');
        if (!source) throw new Error('Raster surface source is required.');
        if (!(data.indices instanceof Uint16Array)) throw new Error('Raster surface requires native Uint16 indices.');
        if (!(data.foldPositions instanceof Float32Array) || data.foldPositions.length % 3 !== 0 ||
            !(data.foldUvs instanceof Float32Array) || data.foldUvs.length % 2 !== 0 ||
            data.foldPositions.length / 3 !== data.foldUvs.length / 2) {
            throw new Error('Raster surface has malformed native geometry.');
        }
        validateFoldMapping(data.foldMapping, 'Raster surface');

        const nextHeightScale = requireFiniteNumber(heightScale, 'Raster height scale');
        if (nextHeightScale <= 0) throw new Error('Raster height scale must be positive.');
        this.#applySurfaceMode('raster');
        this.foldMapping = data.foldMapping;

        if (!this.rasterSurfaceMesh) {
            this.rasterSurfaceMesh = new THREE.Mesh(
                new THREE.BufferGeometry(),
                new THREE.MeshBasicMaterial({ side: THREE.DoubleSide, transparent: true, alphaTest: 0.05, depthWrite: true, fog: false })
            );
            this.rasterSurfaceGroup.add(this.rasterSurfaceMesh);
        }
        const hasGeometry = data.indices.length > 0;
        this.rasterSurfaceMesh.visible = hasGeometry;

        if (!hasGeometry) {
            this.rasterSurfaceData = data;
            this.rasterSurfaceHeightScale = nextHeightScale;
        } else if (this.rasterSurfaceData !== data || this.rasterSurfaceHeightScale !== nextHeightScale) {
            const geometry = createPosGeometry(data.foldPositions);
            geometry.setAttribute('uv', new THREE.BufferAttribute(data.foldUvs, 2));
            geometry.setIndex(new THREE.BufferAttribute(data.indices, 1));
            geometry.computeBoundingSphere();
            this.rasterSurfaceMesh.geometry.dispose();
            this.rasterSurfaceMesh.geometry = geometry;
            this.rasterSurfaceData = data;
            this.rasterSurfaceHeightScale = nextHeightScale;
        }

        const material = this.rasterSurfaceMesh.material;
        if (this.rasterSurfaceSource !== source) {
            material.map?.dispose();
            material.map = createMediaTexture(THREE, source, true);
            this.rasterSurfaceSource = source;
            material.needsUpdate = true;
        }
        const nextOpacity = Math.max(0, Math.min(1, requireFiniteNumber(opacity, 'Raster opacity')));
        if (material.opacity !== nextOpacity) {
            material.opacity = nextOpacity;
            material.needsUpdate = true;
        }
        this.renderDirty = true;
        return true;
    }

    setFoldPreimageMarkers(roots, target, map) {
        const mapping = this.foldMapping;
        const heightScale = this.foldSurfaceMode === 'raster' ? this.rasterSurfaceHeightScale : this.gridFoldHeightScale;
        let nextKey = '';
        if (state.preimageExplorerEnabled) {
            if (!mapping || !Number.isFinite(mapping.scale) || mapping.scale <= 0 || !map?.signature || !isFiniteComplex(target) || !Array.isArray(roots)) {
                this.foldPreimageKey = '';
                clearThreeGroup(this.foldPreimageGroup);
                this.foldPreimageGroup.visible = false;
                this.renderDirty = true;
                return;
            }
            const validRoots = roots.filter(isFiniteComplex);
            if (validRoots.length) {
                nextKey = [
                    this.foldSurfaceMode, heightScale, mapping.mappedCenterX, mapping.mappedCenterY,
                    mapping.sourceCenter, mapping.scale, target.re, target.im,
                    map.signature, ...validRoots.flatMap(r => [r.re, r.im])
                ].join('|');
            }
        }
        if (this.foldPreimageKey === nextKey) return;
        this.foldPreimageKey = nextKey;
        clearThreeGroup(this.foldPreimageGroup);
        if (!state.preimageExplorerEnabled || !roots.length) {
            this.foldPreimageGroup.visible = false;
            this.renderDirty = true;
            return;
        }
        const res = queryComputeChannel('fold-preimage-markers', nextKey, 'buildNativeFoldPreimageMarkers', [
            { mapOptions: nativeOptionsForActiveMap(map), mapping, heightScale }, roots
        ], {
            onReady: positions => {
                if (this.foldPreimageKey !== nextKey) return;
                clearThreeGroup(this.foldPreimageGroup);
                this.foldPreimageGroup.visible = positions.length > 0;
                if (positions.length) this.foldPreimageGroup.add(makePoints(positions, { color: 0xfacc15, size: 0.2, depthTest: false }));
                this.renderDirty = true;
                this.render();
            }
        });
        if (!res.ready || !res.value) return;
        const positions = res.value;
        this.foldPreimageGroup.visible = positions.length > 0;
        if (positions.length) {
            this.foldPreimageGroup.add(makePoints(positions, { color: 0xfacc15, size: 0.2, depthTest: false }));
            this.renderDirty = true;
        }
    }

    setGridFoldSurface(data, heightScale) {
        if (!data || typeof data !== 'object') throw new Error('Grid-fold surface data is required.');
        if (!Array.isArray(data.lines) || !Array.isArray(data.points)) throw new Error('Grid-fold surface requires native line and point groups.');
        validateFoldMapping(data.mapping, 'Grid-fold surface');

        this.#applySurfaceMode('grid');
        this.foldMapping = data.mapping;
        const nextHeightScale = requireFiniteNumber(heightScale, 'Grid-fold height scale');
        if (nextHeightScale <= 0) throw new Error('Grid-fold height scale must be positive.');
        if (this.gridFoldSurfaceData === data && this.gridFoldHeightScale === nextHeightScale) return true;

        clearThreeGroup(this.gridFoldSurfaceGroup);
        data.lines.forEach((line, i) => {
            if (!(line?.positions instanceof Float32Array) || line.positions.length < 6 || line.positions.length % 3 !== 0) {
                throw new Error(`Grid-fold line ${i} has malformed native positions.`);
            }
            if (line.color == null) throw new Error(`Grid-fold line ${i} requires a color.`);
            this.gridFoldSurfaceGroup.add(makeLine(line.positions, { color: new THREE.Color(line.color), transparent: true, opacity: 0.82, depthWrite: true }));
        });
        data.points.forEach((pts, i) => {
            if (!(pts?.positions instanceof Float32Array) || pts.positions.length < 3 || pts.positions.length % 3 !== 0) {
                throw new Error(`Grid-fold point group ${i} has malformed native positions.`);
            }
            if (pts.color == null) throw new Error(`Grid-fold point group ${i} requires a color.`);
            const ptCount = pts.positions.length / 3;
            const density = Math.max(1, Math.sqrt(Math.max(1, ptCount)) - 1);
            const dotSize = Math.max(0.05, Math.min(0.26, 0.9 / Math.pow(density, 0.56)));
            this.gridFoldSurfaceGroup.add(makePoints(pts.positions, { color: pts.color, size: dotSize }));
        });
        this.gridFoldSurfaceData = data;
        this.gridFoldHeightScale = nextHeightScale;
        this.renderDirty = true;
        return true;
    }

    #resolveProgress(progressOverride, label) {
        return requireFiniteNumber(
            progressOverride !== undefined
                ? progressOverride
                : (this.planeType === 'z' ? state.manifoldTransformationProgressZ : state.manifoldTransformationProgressW),
            label
        );
    }

    #finishManifoldBuild(progress) {
        this.#updateCanonicalManifoldAtProgress(progress);
        this.lastGeometryProgress = progress;
        this.updateProbeGeometry();
        this.updateOpacities(progress);
        this.renderDirty = true;
        this.render();
    }

    #ensureRasterManifoldObjects(source) {
        if (!this.rasterManifoldMesh) {
            this.rasterReExtTex = new THREE.ExternalTexture(null);
            this.rasterReExtTex.minFilter = THREE.NearestFilter;
            this.rasterReExtTex.magFilter = THREE.NearestFilter;
            this.rasterReExtTex.generateMipmaps = false;

            this.rasterImExtTex = new THREE.ExternalTexture(null);
            this.rasterImExtTex.minFilter = THREE.NearestFilter;
            this.rasterImExtTex.magFilter = THREE.NearestFilter;
            this.rasterImExtTex.generateMipmaps = false;

            this.rasterGridGeom = createRasterGridGeometry(RASTER_GPU_RES);
            this.rasterBorderGeom = createRasterBorderGeometry(RASTER_GPU_RES);

            const mediaTex = createMediaTexture(THREE, source, true);
            this.rasterManifoldUniforms = {
                u_fieldReTex: { value: this.rasterReExtTex },
                u_fieldImTex: { value: this.rasterImExtTex },
                u_mediaTex: { value: mediaTex },
                u_gridSize: { value: new THREE.Vector2(RASTER_GPU_STRIDE, RASTER_GPU_STRIDE) },
                u_manifoldId: { value: MANIFOLD_IDS[this.currentManifoldId] ?? 0 },
                u_progress: { value: 0.0 },
                u_opacity: { value: Math.max(0.05, state.mediaOpacity) },
                u_maxComplexJump: { value: 0.0 }
            };
            this.rasterManifoldMesh = new THREE.Mesh(
                this.rasterGridGeom,
                new THREE.ShaderMaterial({
                    glslVersion: THREE.GLSL3,
                    vertexShader: RASTER_MANIFOLD_VS,
                    fragmentShader: RASTER_MANIFOLD_FS,
                    uniforms: this.rasterManifoldUniforms,
                    side: THREE.DoubleSide,
                    transparent: true,
                    depthWrite: true,
                    polygonOffset: true,
                    polygonOffsetFactor: -1.0,
                    polygonOffsetUnits: -1.0
                })
            );
            this.rasterManifoldMesh.frustumCulled = false;
            this.rasterManifoldMesh.renderOrder = 3;
            this.rasterManifoldGroup.add(this.rasterManifoldMesh);

            this.rasterBorderUniforms = {
                u_fieldReTex: { value: this.rasterReExtTex },
                u_fieldImTex: { value: this.rasterImExtTex },
                u_manifoldId: { value: MANIFOLD_IDS[this.currentManifoldId] ?? 0 },
                u_progress: { value: 0.0 }
            };
            this.rasterBorderLines = new THREE.LineSegments(
                this.rasterBorderGeom,
                new THREE.ShaderMaterial({
                    glslVersion: THREE.GLSL3,
                    vertexShader: RASTER_BORDER_VS,
                    fragmentShader: RASTER_BORDER_FS,
                    uniforms: this.rasterBorderUniforms,
                    transparent: true,
                    depthWrite: false
                })
            );
            this.rasterBorderLines.frustumCulled = false;
            this.rasterBorderLines.renderOrder = 5;
            this.rasterManifoldGroup.add(this.rasterBorderLines);
            this.rasterManifoldSource = source;
        } else if (this.rasterManifoldSource !== source) {
            this.rasterManifoldUniforms.u_mediaTex.value?.dispose?.();
            this.rasterManifoldUniforms.u_mediaTex.value = createMediaTexture(THREE, source, true);
            this.rasterManifoldSource = source;
        }
    }

    buildRasterManifold(source, progressOverride = undefined) {
        if (!source) throw new Error('Raster manifold rendering requires a media source.');
        const { width, height } = getMediaDisplayDimensions();
        const w = Math.max(0.1, width), h = Math.max(0.1, height);
        const a0 = Number.isFinite(state.a0) ? state.a0 : 0, b0 = Number.isFinite(state.b0) ? state.b0 : 0;
        const xMin = a0 - w / 2, xMax = a0 + w / 2, yMin = b0 - h / 2, yMax = b0 + h / 2;
        const mapW = this.planeType === 'w' && Boolean(this.activeMap);

        this.setManifold(state.selectedManifold);
        this.resize();
        this.setManifoldMode();
        this.clearManifoldGeometry();
        const progress = this.#resolveProgress(progressOverride, 'Raster manifold progress');
        this.#ensureRasterManifoldObjects(source);

        const fieldKey = `${mapW ? this.activeMap.signature : 'identity'}|${xMin}|${yMin}|${xMax}|${yMax}`;
        if (this.rasterFieldKey !== fieldKey) {
            const evalState = mapW
                ? state
                : { ...state, currentFunction: 'identity', chainingEnabled: false, taylorSeriesEnabled: false, mapPresentation: 'value', dynamicPlotting: { enabled: false } };
            const compiled = compileStateToUnifiedExpression(evalState, { allowDynamic: mapW });
            const evaluator = this.#getFieldEvaluator();
            const fieldRes = evaluator.evaluate({
                width: RASTER_GPU_STRIDE,
                height: RASTER_GPU_STRIDE,
                compiled,
                runtimeState: evalState,
                bounds: [xMin, yMin, xMax, yMax],
                gridMode: 1,
                chainCount: mapW ? null : 1,
                recurrenceMode: 0,
                allowFastTier0: true
            });
            this.renderer.resetState();
            this.rasterReExtTex.sourceTexture = fieldRes.reTex;
            this.rasterImExtTex.sourceTexture = fieldRes.imTex;
            this.rasterFieldKey = fieldKey;
        }

        const mId = MANIFOLD_IDS[this.currentManifoldId] ?? 0;
        this.rasterManifoldUniforms.u_manifoldId.value = mId;
        this.rasterManifoldUniforms.u_progress.value = progress;
        this.rasterManifoldUniforms.u_opacity.value = Math.max(0.05, state.mediaOpacity);
        this.rasterManifoldUniforms.u_maxComplexJump.value = mapW ? Math.max(6.0, Math.hypot(w, h) * 1.5) : 0.0;
        this.rasterBorderUniforms.u_manifoldId.value = mId;
        this.rasterBorderUniforms.u_progress.value = progress;
        this.rasterManifoldMesh.visible = true;
        this.rasterBorderLines.visible = true;

        this.#finishManifoldBuild(progress);
    }

    buildGridFromPointSets(pointSets, progressOverride = undefined, extraKey = '') {
        if (!Array.isArray(pointSets)) throw new Error('Manifold point sets must be an array.');
        this.setManifold(state.selectedManifold);
        this.setManifoldMode();

        const mapOpts = this.planeType === 'w' && this.activeMap
            ? nativeOptionsForActiveMap(this.activeMap)
            : nativeMapOptions(state, { functionKey: 'identity', chainingEnabled: false, chainCount: 1 });
        const dotSets = [];
        const curveSets = [];
        for (const ps of pointSets) {
            if (!Array.isArray(ps?.points) || !ps.points.length) continue;
            if (ps.role === 'grid-dots') dotSets.push(ps);
            else if (ps.points.length >= 2) curveSets.push(ps);
        }

        const isSphere = this.currentManifoldId === 'sphere';
        const curveOptions = {
            map: mapOpts,
            curves: curveSets.map(ps => ps.points),
            boundLimit: isSphere ? 1e6 : 24,
            toleranceSq: isSphere ? 1.6e-5 : 4e-4,
            maxSegmentSq: isSphere ? 0.01 : 0.25,
            jumpThresholdSq: isSphere ? 0.64 : 16.0,
            maxDepth: 12,
            stereographic: isSphere,
            hasBranchCuts: this.planeType === 'w' && (baseExpressionHasBranches(state) || state.currentFunction === 'power'),
            branchCutAngle: state.branchCutAngle
        };

        const key = [
            this.planeType,
            this.currentManifoldId,
            this.activeMap?.signature || 'id',
            state.currentInputShape,
            state.gridDensity,
            state.gridColor1,
            state.gridColor2,
            curveSets.length,
            dotSets.length,
            state.branchCutAngle,
            extraKey
        ].join('|');
        this._pendingGridKey = key;

        const res = queryComputeChannel(`manifolds-3d-${this.planeType}`, key, 'buildManifoldFrame', [{
            curves: curveSets.length ? curveOptions.curves : null,
            curveOptions,
            dotSets: dotSets.map(ps => ps.points),
            mapPoints: Boolean(this.planeType === 'w' && this.activeMap),
            mapOptions: mapOpts
        }], {
            onReady: () => {
                if (this._pendingGridKey === key) {
                    const liveProgress = state.manifoldTransformationEnabled
                        ? (this.planeType === 'z' ? state.manifoldTransformationProgressZ : state.manifoldTransformationProgressW)
                        : 1.0;
                    this.buildGridFromPointSets(pointSets, liveProgress, extraKey);
                }
            }
        });
        if (!res.ready || !res.value) return;

        // Swap geometry atomically only once worker data is ready (prevents flicker)
        this.resize();
        this.clearManifoldGeometry();
        const progress = this.#resolveProgress(progressOverride, 'Manifold morph progress');

        const refinedCurves = res.value.curves || [];
        refinedCurves.forEach((pairs, idx) => {
            const ps = curveSets[idx];
            const color = new THREE.Color(ps.color || 0x818cf8);
            const shared = { color, transparent: true, opacity: 0.96, depthWrite: false, depthTest: true };
            let segStart = 0;
            const flushSegment = segEnd => {
                const count = (segEnd - segStart) / 2;
                if (count < 2) return;
                const positions = new Float32Array(count * 3);
                const pointsData = new Array(count);
                for (let k = 0; k < count; k++) {
                    const u = pairs[segStart + k * 2];
                    const v = pairs[segStart + k * 2 + 1];
                    pointsData[k] = { u, v };
                    writePoint3(positions, k, this.manifold.morph(u, v, progress));
                }
                this.linesGroup.add(makeLine(positions, shared, { pointsData }));
            };
            for (let i = 0; i < pairs.length; i += 2) {
                if (!Number.isFinite(pairs[i]) || !Number.isFinite(pairs[i + 1])) {
                    flushSegment(i);
                    segStart = i + 2;
                }
            }
            flushSegment(pairs.length);
        });

        const mappedDots = res.value.dots || [];
        dotSets.forEach((ps, idx) => {
            const color = new THREE.Color(ps.color || 0x818cf8);
            const shared = { color, transparent: true, opacity: 0.96, depthWrite: false, depthTest: true };
            const validPts = (mappedDots[idx] || []).filter(isFiniteComplex);
            if (!validPts.length) return;
            const positions = new Float32Array(validPts.length * 3);
            const pointsData = validPts.map((pt, k) => {
                writePoint3(positions, k, this.manifold.morph(pt.re, pt.im, progress));
                return { u: pt.re, v: pt.im };
            });
            const density = Math.max(1, Math.sqrt(Math.max(1, validPts.length)) - 1);
            const dotSize = Math.max(0.06, Math.min(0.32, 1.0 / Math.pow(density, 0.56)));
            this.linesGroup.add(makePoints(positions, { ...shared, size: dotSize }, { pointsData }));
        });

        this.#finishManifoldBuild(progress);
    }

    updateProbe(probePoint) {
        if (state.chainingEnabled || !isFiniteComplex(probePoint)) {
            const changed = this.markersGroup.visible || this.probePoint !== null;
            this.markersGroup.visible = false;
            this.probePoint = null;
            if (changed) this.renderDirty = true;
            return changed;
        }
        const same = this.markersGroup.visible && this.probePoint?.re === probePoint.re && this.probePoint?.im === probePoint.im;
        this.markersGroup.visible = true;
        this.probePoint = { re: probePoint.re, im: probePoint.im };
        this.updateProbeGeometry();
        if (!same) this.renderDirty = true;
        return !same;
    }

    updateProbeGeometry() {
        if (!this.probePoint || !this.manifold || this.foldSurfaceMode !== null) return;
        const progress = state.manifoldTransformationEnabled
            ? (this.planeType === 'z' ? state.manifoldTransformationProgressZ : state.manifoldTransformationProgressW)
            : 1.0;
        let uv = { u: this.probePoint.re, v: this.probePoint.im };
        if (this.planeType === 'w' && this.activeMap) {
            const pKey = `${this.activeMap.signature}|${this.probePoint.re}|${this.probePoint.im}`;
            const res = queryComputeChannel('manifold-probe-w', pKey, 'evaluateNativePoints', [
                nativeOptionsForActiveMap(this.activeMap), [this.probePoint]
            ], { onReady: () => { this.updateProbeGeometry(); this.renderDirty = true; this.render(); } });
            if (!res.ready || !res.value?.valid?.[0] || !isFiniteComplex(res.value.values?.[0])) return;
            uv = { u: res.value.values[0].re, v: res.value.values[0].im };
        }
        const { u, v } = uv;
        const activePos = this.manifold.morph(u, v, progress);
        const finalPos = this.manifold.project(u, v);
        this.activeMarker.position.set(activePos.X, activePos.Y, activePos.Z);
        this.targetMarker.position.set(finalPos.X, finalPos.Y, finalPos.Z);
        const positions = this.projectionRay.geometry.attributes.position.array;
        positions.set([u, 0, v, activePos.X, activePos.Y, activePos.Z]);
        this.projectionRay.geometry.attributes.position.needsUpdate = true;
        this.projectionRay.computeLineDistances();
    }

    updateGeometry(progress) {
        progress = requireFiniteNumber(progress, 'Manifold geometry progress');
        if (progress < 0 || progress > 1) throw new Error('Manifold progress must be between 0 and 1.');
        this.setManifold(state.selectedManifold);
        const changed = Math.abs(this.lastGeometryProgress - progress) > 1e-6;
        if (changed && this.manifold) {
            this.#updateCanonicalManifoldAtProgress(progress);
            this.linesGroup.children.forEach(obj => {
                const pts = obj.geometry?.userData?.pointsData;
                if (!pts) return;
                const pos = obj.geometry.attributes.position.array;
                for (let k = 0; k < pts.length; k++) {
                    writePoint3(pos, k, this.manifold.morph(pts[k].u, pts[k].v, progress));
                }
                obj.geometry.attributes.position.needsUpdate = true;
            });
            if (this.rasterManifoldUniforms) this.rasterManifoldUniforms.u_progress.value = progress;
            if (this.rasterBorderUniforms) this.rasterBorderUniforms.u_progress.value = progress;
            this.lastGeometryProgress = progress;
            this.updateProbeGeometry();
            this.updateOpacities(progress);
            this.renderDirty = true;
        }
        return changed;
    }

    startAnimationLoop() {
        if (this.animationHandle) return;
        this.animationHandle = requestAnimationFrame(() => {
            this.animationHandle = null;
            const controlsChanged = Boolean(this.controls?.update?.());
            if (controlsChanged || this.renderDirty) this.render();
            if (controlsChanged && !IS_SOFTWARE_GL) this.startAnimationLoop();
        });
    }

    stopAnimationLoop() {
        if (this.animationHandle) { cancelAnimationFrame(this.animationHandle); this.animationHandle = null; }
    }

    render() {
        if (!this.renderer || !this.scene || !this.camera) return;
        this.syncBackground();
        this.renderer.render(this.scene, this.camera);
        this.renderDirty = false;
    }

    dispose() {
        this.stopAnimationLoop();
        this.unsubscribeOpacities?.();
        this.unsubscribeOpacities = null;
        if (this.onPointerUpClean) { window.removeEventListener('pointerup', this.onPointerUpClean); this.onPointerUpClean = null; }
        this.envTexture?.dispose?.();
        this.envTexture = null;
        this.fieldEvaluator?.dispose?.();
        this.fieldEvaluator = null;
        this.rasterGridGeom?.dispose?.();
        this.rasterBorderGeom?.dispose?.();
        this.rasterManifoldUniforms?.u_mediaTex?.value?.dispose?.();
        this.rasterManifoldMesh?.material?.dispose?.();
        this.rasterBorderLines?.material?.dispose?.();
        this.rasterReExtTex?.dispose?.();
        this.rasterImExtTex?.dispose?.();
        this.rasterManifoldMesh = null;
        this.rasterBorderLines = null;
        this.disposeSceneHost?.();
        this.renderer = this.controls = null;
    }
}
