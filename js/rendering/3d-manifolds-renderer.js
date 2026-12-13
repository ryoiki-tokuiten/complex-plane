import * as THREE from 'three';
import { state, subscribeState } from '../store/state.js';
import { requestUiRedraw } from './redraw-scheduler.js';
import { clearThreeGroup, createMediaTexture, createThreeSceneHost } from './three-utils.js';
import { requireFiniteComplex, requireFiniteNumber, isFiniteComplex } from '../utils/numeric-contracts.js';
import { getManifold, DEFAULT_MANIFOLD_ID } from './manifold-registry.js';
import { nativeMapOptions } from '../native/complex-engine.js';
import { queryComputeChannel } from '../native/compute-scheduler.js';
import { nativeOptionsForActiveMap } from '../native/map-runtime.js';
import { baseExpressionHasBranches } from '../analysis/riemann-surface.js';
import { getMediaDisplayDimensions } from '../utils/raster-media.js';

const CANONICAL_SURFACE_RES = 48;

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
        if (this.rasterManifoldMesh?.material) this.rasterManifoldMesh.material.opacity = Math.max(0.05, state.mediaOpacity);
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
        clearThreeGroup(this.rasterManifoldGroup);
        this.rasterManifoldMesh = this.rasterManifoldSource = null;
    }

    setManifold(manifoldId) {
        manifoldId = manifoldId || DEFAULT_MANIFOLD_ID;
        if (this.currentManifoldId === manifoldId && this.manifold) return false;
        this.currentManifoldId = manifoldId;
        this.manifold = getManifold(manifoldId);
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

    buildRasterManifold(source, progressOverride = undefined) {
        if (!source) throw new Error('Raster manifold rendering requires a media source.');
        const { width, height } = getMediaDisplayDimensions();
        const w = Math.max(0.1, width), h = Math.max(0.1, height);
        const a0 = Number.isFinite(state.a0) ? state.a0 : 0, b0 = Number.isFinite(state.b0) ? state.b0 : 0;
        const xMin = a0 - w / 2, xMax = a0 + w / 2, yMin = b0 - h / 2, yMax = b0 + h / 2;
        const res = 64, stride = res + 1, numVerts = stride * stride, segs = 40;
        const mapW = this.planeType === 'w' && Boolean(this.activeMap);

        let mappedData = null;
        if (mapW) {
            const key = `${this.activeMap.signature}|${this.currentManifoldId}|${xMin}|${yMin}|${w}|${h}`;
            this._pendingRasterKey = key;
            const r = queryComputeChannel('manifolds-3d-raster-w', key, 'buildRasterManifoldTask', [{
                mapOptions: nativeOptionsForActiveMap(this.activeMap), xMin, yMin, width: w, height: h, res, edgeSegs: segs
            }], {
                onReady: () => { if (this._pendingRasterKey === key) this.buildRasterManifold(source, progressOverride); }
            });
            if (!r.ready || !r.value) return;
            mappedData = r.value;
        }

        const progress = this.#prepareManifoldBuild(progressOverride, 'Raster manifold progress');
        const positions = new Float32Array(numVerts * 3), uvs = new Float32Array(numVerts * 2), gridData = new Array(numVerts);

        for (let j = 0; j <= res; j++) {
            const vTex = j / res, y = yMin + vTex * h;
            for (let i = 0; i <= res; i++) {
                const uTex = i / res, x = xMin + uTex * w, idx = j * stride + i;
                let u = x, v = y, valid = true;
                if (mappedData) {
                    const m = mappedData.gridValues[idx];
                    if (mappedData.gridValid[idx] && isFiniteComplex(m)) { u = m.re; v = m.im; }
                    else valid = false;
                }
                gridData[idx] = { u, v, x, y, uTex, vTex, valid };
                uvs[idx * 2] = uTex; uvs[idx * 2 + 1] = vTex;
                if (valid) writePoint3(positions, idx, this.manifold.morph(u, v, progress));
            }
        }

        const dSq = (a, b) => (a.u - b.u) ** 2 + (a.v - b.v) ** 2;
        let maxEdgeSq = Infinity;
        if (this.planeType === 'w') {
            const edgeSamples = [];
            for (let j = 0; j < res; j++) {
                for (let i = 0; i < res; i++) {
                    const i0 = j * stride + i, i1 = i0 + 1, i2 = i0 + stride, i3 = i2 + 1;
                    const g0 = gridData[i0], g1 = gridData[i1], g2 = gridData[i2], g3 = gridData[i3];
                    if (!g0.valid || !g1.valid || !g2.valid || !g3.valid) continue;
                    edgeSamples.push(Math.max(dSq(g0, g1), dSq(g0, g2), dSq(g1, g3), dSq(g2, g3)));
                }
            }
            if (edgeSamples.length > 0) {
                edgeSamples.sort((a, b) => a - b);
                const medianSq = edgeSamples[Math.floor(edgeSamples.length * 0.5)];
                maxEdgeSq = Math.max(400, medianSq * 256);
            }
        }
        const indices = [];
        for (let j = 0; j < res; j++) {
            for (let i = 0; i < res; i++) {
                const i0 = j * stride + i, i1 = i0 + 1, i2 = i0 + stride, i3 = i2 + 1;
                const g0 = gridData[i0], g1 = gridData[i1], g2 = gridData[i2], g3 = gridData[i3];
                if (!g0.valid || !g1.valid || !g2.valid || !g3.valid) continue;
                if (this.planeType === 'w') {
                    if (dSq(g0, g1) > maxEdgeSq || dSq(g0, g2) > maxEdgeSq || dSq(g1, g3) > maxEdgeSq || dSq(g2, g3) > maxEdgeSq) continue;
                }
                indices.push(i0, i1, i2, i1, i3, i2);
            }
        }

        const geometry = createPosGeometry(positions, { gridData, isRaster: true });
        geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
        geometry.setIndex(indices);
        geometry.computeVertexNormals();

        this.rasterManifoldMesh = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({
            map: createMediaTexture(THREE, source, true),
            side: THREE.DoubleSide, transparent: true, opacity: Math.max(0.05, state.mediaOpacity),
            roughness: 0.7, metalness: 0.1, depthWrite: true,
            polygonOffset: true, polygonOffsetFactor: -1.0, polygonOffsetUnits: -1.0
        }));
        this.rasterManifoldMesh.renderOrder = 3;
        this.rasterManifoldGroup.add(this.rasterManifoldMesh);
        this.rasterManifoldSource = source;

        const rawEdges = [
            Array.from({ length: segs + 1 }, (_, k) => ({ re: xMin + (k / segs) * w, im: yMin })),
            Array.from({ length: segs + 1 }, (_, k) => ({ re: xMax, im: yMin + (k / segs) * h })),
            Array.from({ length: segs + 1 }, (_, k) => ({ re: xMax - (k / segs) * w, im: yMax })),
            Array.from({ length: segs + 1 }, (_, k) => ({ re: xMin, im: yMax - (k / segs) * h }))
        ];
        rawEdges.forEach((edgePoints, edgeIdx) => {
            const edgePositions = new Float32Array(edgePoints.length * 3);
            const pointsData = edgePoints.map((pt, k) => {
                let uv = { u: pt.re, v: pt.im };
                if (mappedData) {
                    const m = mappedData.edgeValues[edgeIdx][k];
                    if (mappedData.edgeValid[edgeIdx][k] && isFiniteComplex(m)) uv = { u: m.re, v: m.im };
                }
                writePoint3(edgePositions, k, this.manifold.morph(uv.u, uv.v, progress));
                return uv;
            });
            this.linesGroup.add(makeLine(edgePositions, { color: 0x38bdf8, transparent: true, opacity: 0.9, depthWrite: false }, { pointsData }));
        });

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
            const gridData = this.rasterManifoldMesh?.geometry?.userData?.gridData;
            if (gridData) {
                const pos = this.rasterManifoldMesh.geometry.attributes.position.array;
                gridData.forEach((pt, k) => {
                    if (pt.valid) writePoint3(pos, k, this.manifold.morph(pt.u, pt.v, progress));
                    else { pos[k * 3] = 0; pos[k * 3 + 1] = 0; pos[k * 3 + 2] = 0; }
                });
                this.rasterManifoldMesh.geometry.attributes.position.needsUpdate = true;
                this.rasterManifoldMesh.geometry.computeVertexNormals();
            }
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
        this.rasterManifoldMesh = null;
        this.disposeSceneHost?.();
        this.renderer = this.controls = null;
    }
}
