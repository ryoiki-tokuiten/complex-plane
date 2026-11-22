import * as THREE from 'three';
import { state, context, zPlaneParams } from '../store/state.js';
import { resolveActiveMap } from '../math/active-map.js';
import { nativeOptionsForActiveMap } from '../native/map-runtime.js';
import { parseExpression, validateExpression } from '../math/expression/parser.js';
import { buildNativeRealSurface, compileNativeExpressionProgram, nativeMapOptions, renderNativeRealContour } from '../native/complex-engine.js';
import { queryComputeChannel, cancelComputeChannel } from '../native/compute-scheduler.js';
import { MAX_STATE_ZOOM_LEVEL, MIN_STATE_ZOOM_LEVEL, ZOOM_IN_FACTOR, ZOOM_OUT_FACTOR } from '../constants/numerical.js';
import { REAL_SURFACE_FRAME } from '../constants/surface-rendering.js';
import { paletteLutFor } from '../constants/surface-palettes.js';
import { setupVisualParameters } from '../utils/dom-utils.js';
import { requestUiRedraw } from './redraw-scheduler.js';
import { clearThreeGroup, createCanvasTextSprite, createThreeSceneHost } from './three-utils.js';
import { requireVisibleViewport, requireFiniteNumber, requireInteger } from '../utils/numeric-contracts.js';

const DEFAULT_CAMERA = Object.freeze({ x: 6.0, y: 5.0, z: 8.0 });
const DEFAULT_FRAME = Object.freeze({ width: 6, depth: 6, yMin: -1.75, yMax: 1.75, floorY: -1.75 });
const rendererByContainer = new WeakMap();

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
                        float contourCoord = v_contourValue / safeInterval;
                        float distToContour = abs(contourCoord - floor(contourCoord + 0.5)) * safeInterval;
                        float pixelDist = distToContour / valDeriv;
                        float lineIntensity = 1.0 - smoothstep(max(0.0, uContourThickness - 0.5), uContourThickness + 0.5, pixelDist);
                        float contourLum = dot(gl_FragColor.rgb, vec3(0.2126, 0.7152, 0.0722));
                        vec3 contourInk = contourLum < 0.45 ? vec3(0.965, 0.976, 1.0) : vec3(0.025, 0.030, 0.055);
                        gl_FragColor.rgb = mix(gl_FragColor.rgb, contourInk, lineIntensity * 0.88);
                    }
                }`);
        };
        return material;
    }

    setData(data) {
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

    setContours({ enabled, interval, thickness }) {
        const iv = requireFiniteNumber(interval, 'Surface contour interval');
        const th = requireFiniteNumber(thickness, 'Surface contour thickness');
        if (iv <= 0 || th <= 0) throw new Error('Surface contour interval and thickness must be positive.');
        this.contourUniforms.uContoursEnabled.value = enabled ? 1.0 : 0.0;
        this.contourUniforms.uContourInterval.value = iv;
        this.contourUniforms.uContourThickness.value = th;
    }

    dispose() {
        this.geometry?.dispose?.();
        this.material.dispose?.();
        this.wireMaterial.dispose?.();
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
        this.surfaceGroup.add(this.surfaceStore.mesh, this.surfaceStore.wireframe);
        this.frameKey = '';
        this.overlayKey = '';
        this.geometryKey = null;

        this.#addLights();
        this.resize();
        this.render();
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
        if (!view || typeof view.buildGeometry !== 'function') throw new Error('Scalar surface views require a geometry builder.');
        if (view.geometryKey !== this.geometryKey) {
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
        compileNativeExpressionProgram(ast, ['x', 'y']);
        return null;
    } catch (error) {
        return error instanceof Error ? error.message : 'Invalid expression';
    }
}

function realPlotSurfaceKey() {
    requireVisibleViewport(zPlaneParams, 'Real-plot viewport');
    return [
        resolveActiveMap().signature, state.realPlotsInputExpr, state.realPlotsImagExpr,
        state.realPlotsOutputComponent, state.surfacePalette, state.realPlotsBrightness ?? 0.5,
        state.realPlotsContrast ?? 1.0, state.realPlotsSaturation ?? 1.0, state.realPlotsColorMode,
        state.realPlotsHeightScale, ...zPlaneParams.currentVisXRange, ...zPlaneParams.currentVisYRange
    ].join('|');
}

function resolveRealPlotDefinition(options) {
    const inputExpr = options.inputExpr ?? state.realPlotsInputExpr;
    const imagExpr = options.imagExpr ?? state.realPlotsImagExpr;
    const baseMapOptions = options.mapOptions?.functionKey
        ? nativeMapOptions(state, options.mapOptions)
        : nativeOptionsForActiveMap(resolveActiveMap());
    return {
        mapOptions: options.mapOptions && !options.mapOptions.functionKey
            ? { ...baseMapOptions, ...options.mapOptions }
            : baseMapOptions,
        xRange: options.xRange ?? zPlaneParams.currentVisXRange,
        yRange: options.yRange ?? zPlaneParams.currentVisYRange,
        inputUProgram: compileNativeExpressionProgram(parseExpression(String(inputExpr)), ['x', 'y']),
        inputVProgram: compileNativeExpressionProgram(parseExpression(String(imagExpr)), ['x', 'y']),
        component: componentMeta(options.outputComponent ?? state.realPlotsOutputComponent).mode,
        palette: paletteLutFor(options.palette ?? state.surfacePalette, {
            brightness: options.brightness ?? state.realPlotsBrightness ?? 0.5,
            contrast: options.contrast ?? state.realPlotsContrast ?? 1.0,
            saturation: options.saturation ?? state.realPlotsSaturation ?? 1.0
        })
    };
}

export function buildRealPlotSurface(options = {}) {
    const segments = requireInteger(options.segments ?? 96, 'Real-plot segment count');
    if (segments < 1) throw new Error('Real-plot segment count must be positive.');
    const result = buildNativeRealSurface({
        ...resolveRealPlotDefinition(options), segments,
        heightScale: options.heightScale ?? state.realPlotsHeightScale,
        phaseColor: (options.colorMode ?? state.realPlotsColorMode) === 'phase',
        valuesOnly: options.valuesOnly === true
    });
    return result.positions ? { ...result, contourValues: result.rawValues } : result;
}

export function resolveRealPlotContourOptions(options = {}) {
    const contourInterval = requireFiniteNumber(options.contourInterval ?? state.contourInterval, 'Real-plot contour interval');
    const contourThickness = requireFiniteNumber(options.contourThickness ?? state.contourThickness, 'Real-plot contour thickness');
    if (contourInterval <= 0 || contourThickness <= 0) throw new Error('Real-plot contour interval and thickness must be positive.');
    const width = requireInteger(options.width, 'Real-plot contour width');
    const height = requireInteger(options.height, 'Real-plot contour height');
    const contoursEnabled = options.contoursEnabled ?? state.contoursEnabled;
    const args = {
        ...(options.scalarGrid ? {} : resolveRealPlotDefinition(options)),
        scalarGrid: options.scalarGrid,
        width, height, contoursEnabled, contourInterval, contourThickness
    };
    const key = `real|${realPlotSurfaceKey()}|${width}x${height}|${contoursEnabled}|${contourInterval}|${contourThickness}`;
    return { key, args };
}

export function renderRealPlotContour(options = {}) {
    return renderNativeRealContour(resolveRealPlotContourOptions(options).args);
}

export function drawRealPlot() {
    const container = context.controls.realPlots3DContainer;
    if (!container) return;
    const xRange = [...zPlaneParams.currentVisXRange], yRange = [...zPlaneParams.currentVisYRange];
    const yLabel = componentMeta(state.realPlotsOutputComponent).label;
    const geomKey = realPlotSurfaceKey();
    drawScalarSurface(container, {
        geometryKey: geomKey,
        buildGeometry: () => {
            const res = queryComputeChannel('real-3d', geomKey, 'buildNativeRealSurface', [{
                ...resolveRealPlotDefinition({}), segments: 192,
                heightScale: state.realPlotsHeightScale,
                phaseColor: state.realPlotsColorMode === 'phase',
                valuesOnly: false
            }]);
            if (!res.ready || !res.value) return null;
            return res.value.positions ? { ...res.value, contourValues: res.value.rawValues } : res.value;
        },
        frameKey: [yLabel, ...xRange, ...yRange].join('|'),
        frame: { ...REAL_SURFACE_FRAME, axisLabels: { x: 'x', z: 'y', y: yLabel }, coordinateBounds: { xRange, zRange: yRange } },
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
    cancelComputeChannel('real-3d');
    disposeScalarSurface(context.controls.realPlots3DContainer);
}
