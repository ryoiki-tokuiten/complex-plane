import * as THREE from 'three';
import { state, subscribeState } from '../store/state.js';
import { requestUiRedraw } from './redraw-scheduler.js';
import { clearThreeGroup, createMediaTexture, createThreeSceneHost } from './three-utils.js';
import { requireFiniteNumber, isFiniteComplex } from '../utils/numeric-contracts.js';
import { getManifold, DEFAULT_MANIFOLD_ID } from './manifold-registry.js';
import { nativeMapOptions } from '../native/complex-engine.js';
import { queryComputeChannel } from '../native/compute-scheduler.js';
import { nativeOptionsForActiveMap } from '../native/map-runtime.js';
import { baseExpressionHasBranches } from '../analysis/riemann-surface.js';
import { getMediaDisplayDimensions } from '../utils/raster-media.js';
import { GpuFieldEvaluator, compileStateToUnifiedExpression } from './gpu-math-core.js';

const CANONICAL_SURFACE_RES = 48;
const RASTER_GPU_RES = 128;
const RASTER_GPU_STRIDE = RASTER_GPU_RES + 1;

const MANIFOLD_IDS = Object.freeze({
    sphere: 0,
    cylinder: 1,
    torus: 2,
    helicoid: 3,
    catenoid: 4,
    enneper: 5,
    bonnet: 6,
    klein_bottle: 7,
    pseudosphere: 8,
    scherk: 9
});

const MANIFOLD_MORPH_GLSL = `
const float M_PI = 3.14159265358979323846;

vec3 evalBonnetPos(float u, float v, float thetaB) {
    float us = u * 0.35;
    float vs = clamp(v * 0.35, -3.0, 3.0);
    float cb = cos(thetaB), sb = sin(thetaB);
    float sh = sinh(vs), ch = cosh(vs), su = sin(us), cu = cos(us);
    return vec3(
        (cb * sh * su + sb * ch * cu) * 2.4,
        (us * cb + vs * sb) * 2.4,
        (-cb * sh * cu + sb * ch * su) * 2.4
    );
}

vec3 manifoldProject(float u, float v, int id) {
    if (id == 0) {
        float r2 = u * u + v * v;
        float d = r2 + 1.0;
        return vec3((10.0 * u) / d, (10.0 * r2) / d, (10.0 * v) / d);
    }
    if (id == 1) {
        return vec3(u, 2.8 * (1.0 - cos(v / 2.8)), 2.8 * sin(v / 2.8));
    }
    if (id == 2) {
        float th = u / 1.8, ph = v / 4.5;
        float rho = 4.5 + 1.8 * cos(th);
        return vec3(rho * cos(ph), 1.8 * sin(th), rho * sin(ph));
    }
    if (id == 3) {
        return vec3(u, 1.3 * atan(v, u), v);
    }
    if (id == 4) {
        float vc = clamp(v * 0.5, -3.5, 3.5);
        float ch = cosh(vc), ua = u * 0.5;
        return vec3(2.0 * ch * cos(ua), vc * 2.0, 2.0 * ch * sin(ua));
    }
    if (id == 5) {
        float us = u * 0.32, vs = v * 0.32;
        return vec3(
            (us - (us * us * us) / 3.0 + us * vs * vs) * 2.0,
            (us * us - vs * vs) * 2.0,
            (vs - (vs * vs * vs) / 3.0 + us * us * vs) * 2.0
        );
    }
    if (id == 6) {
        return evalBonnetPos(u, v, M_PI * 0.5);
    }
    if (id == 7) {
        float h = u * 0.5, ch = cos(h), sh = sin(h), sv = sin(v), s2 = sin(2.0 * v);
        float r = 4.0 + 1.6 * ch * sv - 1.6 * sh * s2;
        return vec3(r * cos(u), 1.6 * sh * sv + 1.6 * ch * s2, r * sin(u));
    }
    if (id == 8) {
        float vc = clamp(v * 0.6, -3.5, 3.5);
        float sech = 1.0 / cosh(vc);
        return vec3(3.0 * sech * cos(u), 3.0 * (vc - tanh(vc)), 3.0 * sech * sin(u));
    }
    // 9: scherk
    float ratio = max(1e-4, abs(cos(0.5 * u))) / max(1e-4, abs(cos(0.5 * v)));
    return vec3(u, clamp(2.0 * log(ratio), -6.5, 6.5), v);
}

vec3 manifoldMorph(float u, float v, int id, float t) {
    if (t <= 0.0001) return vec3(u, 0.0, v);
    if (t >= 0.9999) return manifoldProject(u, v, id);
    float eased = 0.5 * (1.0 - cos(M_PI * t));
    if (id == 0) {
        float r = length(vec2(u, v));
        float alpha = 2.0 * atan(r);
        if (alpha < 0.0001) return vec3(u, 0.0, v);
        float theta = atan(v, u);
        float cur = eased * alpha;
        float rt = (r / cur) * (1.0 - eased) + 5.0 * eased;
        return vec3(rt * sin(cur) * cos(theta), rt * (1.0 - cos(cur)), rt * sin(cur) * sin(theta));
    }
    if (id == 1) {
        float R = 2.8 / eased;
        float a = v / R;
        return vec3(u, R * (1.0 - cos(a)), R * sin(a));
    }
    if (id == 2) {
        float r1 = min(eased * 1.8, 1.0);
        float r2 = max((eased - 0.4) / 0.6, 0.0);
        float R1 = 1.8 / max(0.001, r1);
        float a1 = u / R1;
        vec3 p1 = vec3(R1 * sin(a1), R1 * (1.0 - cos(a1)), v);
        if (r2 <= 0.0001) return p1;
        return mix(p1, manifoldProject(u, v, 2), r2);
    }
    if (id == 3) {
        return vec3(u, eased * 1.3 * atan(v, u), v);
    }
    if (id == 6) {
        vec3 p = evalBonnetPos(u, v, eased * (M_PI * 0.5));
        return vec3(mix(u, p.x, eased), eased * p.y, mix(v, p.z, eased));
    }
    if (id == 9) {
        return vec3(u, eased * manifoldProject(u, v, 9).y, v);
    }
    vec3 target = manifoldProject(u, v, id);
    return vec3(mix(u, target.x, eased), eased * target.y, mix(v, target.z, eased));
}
`;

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
    // 4 perimeter edges as pairs of consecutive grid coordinates for LineSegments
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
        this.lastGeometryProgress = 0.0;
        this.activeMap = null;
        this.transformKey = null;
        this.currentManifoldId = state.selectedManifold || DEFAULT_MANIFOLD_ID;
        this.manifold = getManifold(this.currentManifoldId);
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
            this.updateOpacities(this.lastGeometryProgress);
            this.renderDirty = true;
            this.render();
        }, ['manifoldSurfaceOpacity', 'manifoldGridOpacity']);
    }

    #getFieldEvaluator() {
        if (!this.fieldEvaluator) {
            this.fieldEvaluator = new GpuFieldEvaluator(this.renderer.getContext());
        }
        return this.fieldEvaluator;
    }

    #initScene() {
        const aspect = this.container.clientWidth / this.container.clientHeight || 1;
        Object.assign(this, createThreeSceneHost(this.container, {
            cameraType: 'perspective',
            cameraArgs: [45, aspect, 0.1, 1000],
            cameraPosition: [12, 10, 16],
            cameraTarget: [0, 2.0, 0],
            fogDensity: 0.009,
            maxPixelRatio: 2,
            controlsOptions: { enableDamping: true, dampingFactor: 0.05 },
            onControlsChange: () => { this.renderDirty = true; this.startAnimationLoop(); },
            onResize: () => { this.renderDirty = true; this.render(); }
        }));
        this.renderer.setSize(this.container.clientWidth, this.container.clientHeight, false);

        const dirLight = new THREE.DirectionalLight(0xffffff, 0.65);
        dirLight.position.set(15, 25, 20);
        const fillLight = new THREE.DirectionalLight(0xffffff, 0.35);
        fillLight.position.set(-15, 10, -15);
        this.scene.add(new THREE.AmbientLight(0xffffff, 0.85), dirLight, fillLight);

        this.staticGrid = new THREE.GridHelper(60, 48, 0x1e2030, 0x10121c);
        this.staticGrid.position.y = -0.05;
        this.scene.add(this.staticGrid);

        this.surfaceMaterial = new THREE.MeshStandardMaterial({
            color: 0x121420, vertexColors: false, roughness: 0.9, metalness: 0.05,
            side: THREE.DoubleSide, transparent: true, opacity: 0.35, depthWrite: false,
            polygonOffset: true, polygonOffsetFactor: 2.0, polygonOffsetUnits: 2.0
        });
        this.wireframeMaterial = new THREE.LineBasicMaterial({ color: 0x818cf8, transparent: true, opacity: 0.35, depthWrite: false });
        this.surfaceMesh = new THREE.Mesh(new THREE.BufferGeometry(), this.surfaceMaterial);
        this.surfaceMesh.renderOrder = 1;
        this.surfaceMesh.visible = false;
        this.wireframeMesh = new THREE.LineSegments(new THREE.BufferGeometry(), this.wireframeMaterial);
        this.wireframeMesh.renderOrder = 2;
        this.wireframeMesh.visible = false;
        this.scene.add(this.surfaceMesh, this.wireframeMesh);
        if (this.foldSurfaceMode === null) this.rebuildCanonicalManifoldSurface();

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
        this.markersGroup = addGroup(0, false);

        this.activeMarker = new THREE.Mesh(new THREE.SphereGeometry(0.32, 32, 32), new THREE.MeshBasicMaterial({ color: 0xf43f5e }));
        this.targetMarker = new THREE.Mesh(new THREE.SphereGeometry(0.28, 32, 32), new THREE.MeshBasicMaterial({ color: 0x818cf8 }));
        this.projectionRay = new THREE.Line(
            new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3()]),
            new THREE.LineDashedMaterial({ color: 0xfcd34d, dashSize: 0.35, gapSize: 0.2, linewidth: 2, transparent: true, opacity: 0.8 })
        );
        this.projectionRay.computeLineDistances();
        this.markersGroup.add(this.activeMarker, this.targetMarker, this.projectionRay);
    }

    updateOpacities(progress = 1.0) {
        if (this.foldSurfaceMode !== null) return;
        const surfOp = typeof state.manifoldSurfaceOpacity === 'number' ? state.manifoldSurfaceOpacity : 0.35;
        const gridOp = typeof state.manifoldGridOpacity === 'number' ? state.manifoldGridOpacity : 0.25;
        const show = !state.manifoldTransformationEnabled || progress >= 0.995;

        this.surfaceMaterial.vertexColors = false;
        this.surfaceMaterial.color.setHex(0x121420);
        this.surfaceMaterial.opacity = surfOp;
        this.surfaceMesh.visible = show && surfOp > 0.001;
        this.wireframeMaterial.opacity = gridOp;
        this.wireframeMesh.visible = show && gridOp > 0.001;
        if (this.rasterManifoldUniforms) {
            this.rasterManifoldUniforms.u_opacity.value = Math.max(0.05, state.mediaOpacity);
        }
        this.renderDirty = true;
    }

    rebuildCanonicalManifoldSurface() {
        if (!this.manifold) return;
        let geometry;
        if (this.currentManifoldId === 'sphere') {
            geometry = new THREE.SphereGeometry(5.0, 64, 48);
            geometry.translate(0, 5.0, 0);
        } else {
            const size = CANONICAL_SURFACE_RES;
            const positions = new Float32Array(size * size * 3);
            const indices = [];
            for (let i = 0; i < size; i++) {
                for (let j = 0; j < size; j++) {
                    const pt = this.manifold.getDomainPoint(i / (size - 1), j / (size - 1));
                    writePoint3(positions, i * size + j, this.manifold.project(pt.re, pt.im));
                }
            }
            for (let i = 0; i < size - 1; i++) {
                for (let j = 0; j < size - 1; j++) {
                    const a = i * size + j, b = a + 1, c = a + size, d = c + 1;
                    indices.push(a, b, d, a, d, c);
                }
            }
            geometry = createPosGeometry(positions);
            geometry.setIndex(indices);
            geometry.computeVertexNormals();
        }
        this.surfaceMesh.geometry.dispose();
        this.surfaceMesh.geometry = geometry;
        this.wireframeMesh.geometry.dispose();
        this.wireframeMesh.geometry = new THREE.WireframeGeometry(geometry);
        this.updateOpacities(this.lastGeometryProgress);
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

    setManifold(manifoldId) {
        manifoldId = manifoldId || DEFAULT_MANIFOLD_ID;
        if (this.currentManifoldId === manifoldId && this.manifold) return false;
        this.currentManifoldId = manifoldId;
        this.manifold = getManifold(manifoldId);
        const mId = MANIFOLD_IDS[manifoldId] ?? 0;
        if (this.rasterManifoldUniforms) this.rasterManifoldUniforms.u_manifoldId.value = mId;
        if (this.rasterBorderUniforms) this.rasterBorderUniforms.u_manifoldId.value = mId;
        this.rebuildCanonicalManifoldSurface();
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
        if (this.dragPlane) this.dragPlane.visible = !isFold;
        if (isFold) {
            this.clearManifoldGeometry();
            this.surfaceMesh.visible = this.wireframeMesh.visible = this.markersGroup.visible = false;
        } else {
            this.rasterSurfaceKey = this.gridFoldSurfaceKey = null;
            this.markersGroup.visible = Boolean(this.probePoint);
            this.foldPreimageGroup.visible = false;
            this.foldPreimageKey = '';
            this.setManifold(state.selectedManifold);
            this.updateOpacities(this.lastGeometryProgress);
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
            this.gridFoldSurfaceGroup.add(makePoints(pts.positions, { color: pts.color, size: 0.09 }));
        });
        this.gridFoldSurfaceData = data;
        this.gridFoldHeightScale = nextHeightScale;
        this.renderDirty = true;
        return true;
    }

    #prepareManifoldBuild(progressOverride, label) {
        this.setManifold(state.selectedManifold);
        this.resize();
        this.setManifoldMode();
        this.clearManifoldGeometry();
        return requireFiniteNumber(
            progressOverride !== undefined
                ? progressOverride
                : (this.planeType === 'z' ? state.manifoldTransformationProgressZ : state.manifoldTransformationProgressW),
            label
        );
    }

    #finishManifoldBuild(progress) {
        this.lastGeometryProgress = progress;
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

        const progress = this.#prepareManifoldBuild(progressOverride, 'Raster manifold progress');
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

    buildGridFromPointSets(pointSets, progressOverride = undefined) {
        if (!Array.isArray(pointSets)) throw new Error('Manifold point sets must be an array.');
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
        const firstCurve = curveSets[0]?.points?.[0];
        const lastCurve = curveSets[curveSets.length - 1]?.points?.at(-1);
        const key = [
            this.planeType, this.currentManifoldId, this.activeMap?.signature || 'id',
            curveSets.length, dotSets.length, firstCurve?.re, firstCurve?.im, lastCurve?.re, lastCurve?.im,
            state.branchCutAngle
        ].join('|');
        this._pendingGridKey = key;
        const res = queryComputeChannel(`manifolds-3d-${this.planeType}`, key, 'buildManifoldFrame', [{
            curves: curveSets.length ? curveOptions.curves : null,
            curveOptions,
            dotSets: dotSets.map(ps => ps.points),
            mapPoints: Boolean(this.planeType === 'w' && this.activeMap),
            mapOptions: mapOpts
        }], {
            onReady: () => { if (this._pendingGridKey === key) this.buildGridFromPointSets(pointSets, progressOverride); }
        });
        if (!res.ready || !res.value) return;

        const progress = this.#prepareManifoldBuild(progressOverride, 'Manifold morph progress');
        const refinedCurves = res.value.curves || [];
        refinedCurves.forEach((pairs, idx) => {
            const ps = curveSets[idx];
            const color = new THREE.Color(ps.color || 0x818cf8);
            const shared = { color, transparent: true, opacity: 0.95, depthWrite: false, depthTest: true };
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
            const shared = { color, transparent: true, opacity: 0.95, depthWrite: false, depthTest: true };
            const validPts = (mappedDots[idx] || []).filter(isFiniteComplex);
            if (!validPts.length) return;
            const positions = new Float32Array(validPts.length * 3);
            const pointsData = validPts.map((pt, k) => {
                writePoint3(positions, k, this.manifold.morph(pt.re, pt.im, progress));
                return { u: pt.re, v: pt.im };
            });
            this.linesGroup.add(makePoints(positions, { ...shared, size: 0.12 }, { pointsData }));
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
        if (this.markersGroup.visible && this.probePoint?.re === probePoint.re && this.probePoint?.im === probePoint.im) return false;
        this.markersGroup.visible = true;
        this.probePoint = { re: probePoint.re, im: probePoint.im };
        this.updateProbeGeometry();
        this.renderDirty = true;
        return true;
    }

    updateProbeGeometry() {
        if (!this.probePoint || !this.manifold) return;
        const progress = this.planeType === 'z' ? state.manifoldTransformationProgressZ : state.manifoldTransformationProgressW;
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
        const changed = this.lastGeometryProgress !== progress;
        if (changed && this.manifold) {
            this.linesGroup.children.forEach(obj => {
                const pts = obj.geometry?.userData?.pointsData;
                if (!pts) return;
                const pos = obj.geometry.attributes.position.array;
                pts.forEach((pt, k) => writePoint3(pos, k, this.manifold.morph(pt.u, pt.v, progress)));
                obj.geometry.attributes.position.needsUpdate = true;
            });
            // 0ms GPU uniform morph for raster manifolds (zero CPU vertex loop / computeVertexNormals)
            if (this.rasterManifoldUniforms) this.rasterManifoldUniforms.u_progress.value = progress;
            if (this.rasterBorderUniforms) this.rasterBorderUniforms.u_progress.value = progress;
            this.updateProbeGeometry();
            this.updateOpacities(progress);
            this.renderDirty = true;
        }
        this.lastGeometryProgress = progress;
        return changed;
    }

    startAnimationLoop() {
        if (this.animationHandle) return;
        this.animationHandle = requestAnimationFrame(() => {
            this.animationHandle = null;
            const controlsChanged = Boolean(this.controls?.update?.());
            if (controlsChanged || this.renderDirty) this.render();
            if (controlsChanged) this.startAnimationLoop();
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
