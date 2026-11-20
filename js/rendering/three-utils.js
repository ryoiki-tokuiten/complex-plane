import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { getCanvasBackgroundColor } from '../frontend/theme.js';

export function disposeThreeObject(object) {
    if (!object) return;
    const geometries = new Set();
    const materials = new Set();
    object.traverse(child => {
        if (child.geometry) geometries.add(child.geometry);
        if (Array.isArray(child.material)) child.material.forEach(m => materials.add(m));
        else if (child.material) materials.add(child.material);
    });
    geometries.forEach(g => g.dispose?.());
    materials.forEach(m => {
        m.map?.dispose?.();
        m.dispose?.();
    });
}

export function clearThreeGroup(group) {
    while (group.children.length) {
        const child = group.children[0];
        group.remove(child);
        disposeThreeObject(child);
    }
}

export function createMediaTexture(threeLib, source, flipY = true) {
    const isVideo = typeof HTMLVideoElement !== 'undefined' && source instanceof HTMLVideoElement;
    const texture = isVideo ? new threeLib.VideoTexture(source) : new threeLib.Texture(source);
    texture.colorSpace = threeLib.SRGBColorSpace;
    texture.flipY = flipY;
    texture.wrapS = threeLib.ClampToEdgeWrapping;
    texture.wrapT = threeLib.ClampToEdgeWrapping;
    texture.minFilter = threeLib.LinearFilter;
    texture.magFilter = threeLib.LinearFilter;
    texture.generateMipmaps = false;
    texture.needsUpdate = true;
    return texture;
}

export function createThreeSceneHost(container, {
    cameraType = 'perspective',
    cameraArgs = [45, 1, 0.1, 1000],
    cameraPosition = [0, 0, 10],
    cameraTarget = [0, 0, 0],
    fogDensity = 0,
    rendererOptions = {},
    maxPixelRatio = 2,
    toneMapping = null,
    toneMappingExposure = 1,
    shadowMap = false,
    controlsOptions = {},
    saveControlsState = false,
    onControlsChange = null,
    getSize = () => ({ width: container.clientWidth, height: container.clientHeight }),
    getFrustum = null,
    onResize = null
} = {}) {
    const bgColor = new THREE.Color(getCanvasBackgroundColor());
    const scene = new THREE.Scene();
    if (fogDensity > 0) scene.fog = new THREE.FogExp2(bgColor.clone(), fogDensity);

    const camera = cameraType === 'orthographic'
        ? new THREE.OrthographicCamera(...cameraArgs)
        : new THREE.PerspectiveCamera(...cameraArgs);
    camera.position.set(...cameraPosition);

    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false, ...rendererOptions });
    renderer.setClearColor(bgColor);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    if (toneMapping !== null) {
        renderer.toneMapping = toneMapping;
        renderer.toneMappingExposure = toneMappingExposure;
    }
    if (shadowMap) {
        renderer.shadowMap.enabled = true;
        renderer.shadowMap.type = THREE.PCFShadowMap;
    }
    const syncPixelRatio = () => renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, maxPixelRatio));
    syncPixelRatio();
    container.replaceChildren(renderer.domElement);

    const controls = new OrbitControls(camera, renderer.domElement);
    Object.assign(controls, controlsOptions);
    controls.target.set(...cameraTarget);
    controls.update();
    if (saveControlsState) controls.saveState();
    if (onControlsChange) controls.addEventListener('change', onControlsChange);

    const syncBackground = () => {
        bgColor.set(getCanvasBackgroundColor());
        renderer.setClearColor(bgColor);
        if (scene.fog) scene.fog.color.copy(bgColor);
    };

    const host = { scene, camera, renderer, controls, syncBackground, syncPixelRatio };
    host.resize = () => {
        const { width, height } = getSize();
        if (!width || !height) return;
        syncPixelRatio();
        if (cameraType === 'orthographic' && getFrustum) {
            const { halfWidth, halfHeight } = getFrustum(width / height);
            Object.assign(camera, { left: -halfWidth, right: halfWidth, top: halfHeight, bottom: -halfHeight });
        } else {
            camera.aspect = width / height;
        }
        camera.updateProjectionMatrix();
        renderer.setSize(width, height, false);
        onResize?.();
    };
    host.resizeObserver = new ResizeObserver(() => host.resize());
    host.resizeObserver.observe(container);
    host.disposeSceneHost = () => {
        host.resizeObserver.disconnect();
        controls.dispose();
        disposeThreeObject(scene);
        renderer.dispose();
        renderer.domElement.remove();
    };
    return host;
}

export function createOrthographicSceneHost(container, {
    cameraBounds,
    cameraTarget,
    cameraOffset,
    cameraDistance,
    getFrustum,
    getSize = () => ({ width: container.clientWidth || 1, height: container.clientHeight || 1 }),
    render
}) {
    const target = new THREE.Vector3(...cameraTarget);
    const pos = target.clone().add(new THREE.Vector3(...cameraOffset).normalize().multiplyScalar(cameraDistance));
    const host = createThreeSceneHost(container, {
        cameraType: 'orthographic',
        cameraArgs: cameraBounds,
        cameraPosition: [pos.x, pos.y, pos.z],
        cameraTarget,
        rendererOptions: { powerPreference: 'high-performance', depth: true, stencil: false, preserveDrawingBuffer: true },
        maxPixelRatio: 2.5,
        toneMapping: THREE.ACESFilmicToneMapping,
        toneMappingExposure: 1.05,
        controlsOptions: { enableDamping: false, enablePan: true, enableZoom: true, zoomToCursor: true, screenSpacePanning: true },
        saveControlsState: true,
        onControlsChange: render,
        getSize,
        getFrustum,
        onResize: render
    });
    const contentGroup = new THREE.Group();
    host.scene.add(contentGroup);
    host.scene.add(new THREE.AmbientLight(0xffffff, 0.34));
    host.scene.add(new THREE.HemisphereLight(0xe9f1ff, 0x050510, 1.55));
    const key = new THREE.DirectionalLight(0xffffff, 2.2);
    key.position.set(5, 7, 5);
    const rim = new THREE.DirectionalLight(0x8ed8ff, 1.15);
    rim.position.set(-5, 3, -5);
    host.scene.add(key, rim);
    host.contentGroup = contentGroup;
    return host;
}

export function scaleSignedOutput(value, outputScale, halfExtent, invalidValue = NaN) {
    if (!Number.isFinite(value)) return invalidValue;
    const ratio = value / Math.max(1e-10, outputScale);
    const magnitude = Math.abs(ratio);
    return (magnitude <= 1
        ? ratio
        : Math.sign(ratio) * (1 + Math.tanh((magnitude - 1) * 0.55) * 0.18)) * halfExtent;
}

export function createCanvasTextSprite(threeLib, text, options = {}) {
    const {
        color = 'rgba(236, 241, 255, 0.95)',
        fontSize = 52,
        weight = 700,
        fontFamily = '"STIX Two Math", "Cambria Math", "Inter", sans-serif',
        font = `${weight} ${fontSize}px ${fontFamily}`,
        shadowColor = 'rgba(0, 0, 0, 0.6)',
        shadowBlur = 12,
        scale = null,
        height = null,
        maxWidth = 2048,
        padding = 32
    } = options;

    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    ctx.font = font;
    const width = Math.min(maxWidth, Math.max(192, Math.ceil(ctx.measureText(text).width + padding * 2)));
    const canvasHeight = Math.ceil(fontSize + padding * 2);
    canvas.width = width;
    canvas.height = canvasHeight;
    ctx.font = font;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.shadowColor = shadowColor;
    ctx.shadowBlur = shadowBlur;
    ctx.fillStyle = color;
    ctx.fillText(text, width / 2, canvasHeight / 2, width - padding);

    const texture = new threeLib.CanvasTexture(canvas);
    texture.colorSpace = threeLib.SRGBColorSpace;
    texture.anisotropy = 4;
    texture.generateMipmaps = false;
    texture.minFilter = threeLib.LinearFilter;
    const sprite = new threeLib.Sprite(new threeLib.SpriteMaterial({ map: texture, transparent: true, depthWrite: false }));
    if (Array.isArray(scale)) sprite.scale.set(...scale);
    else if (typeof height === 'number') sprite.scale.set(height * (width / canvasHeight), height, 1);
    else sprite.scale.set(1.35, 0.5, 1);
    return sprite;
}

export function addCanvasTextSprite(threeLib, group, text, position, options) {
    const sprite = createCanvasTextSprite(threeLib, text, options);
    sprite.position.copy(position);
    group.add(sprite);
    return sprite;
}

export function appendPolylineSegments(target, points) {
    let previous = null;
    for (const point of points) {
        if (point && previous) target.push([previous, point]);
        previous = point;
    }
}

export function addThreeLineSegments(threeLib, group, segments, options = {}) {
    if (!segments.length) return null;
    const { color = 0xffffff, opacity = 1, vertexColors = null, depthWrite = opacity >= 0.85 } = options;
    const positions = new Float32Array(segments.length * 6);
    const colors = vertexColors ? new Float32Array(segments.length * 6) : null;
    segments.forEach(([start, end], index) => {
        const offset = index * 6;
        positions.set([start.x, start.y, start.z, end.x, end.y, end.z], offset);
        if (colors) {
            const [s, e = s] = vertexColors[index];
            colors.set([s.r, s.g, s.b, e.r, e.g, e.b], offset);
        }
    });
    const geometry = new threeLib.BufferGeometry();
    geometry.setAttribute('position', new threeLib.BufferAttribute(positions, 3));
    if (colors) geometry.setAttribute('color', new threeLib.BufferAttribute(colors, 3));
    const lines = new threeLib.LineSegments(geometry, new threeLib.LineBasicMaterial({
        color: colors ? 0xffffff : color,
        vertexColors: Boolean(colors),
        transparent: opacity < 1,
        opacity,
        depthWrite
    }));
    group.add(lines);
    return lines;
}

export function addThreePointCloud(threeLib, group, points, options = {}) {
    const finitePoints = points.filter(Boolean);
    if (!finitePoints.length) return null;
    const { color = 0xffffff, size = 4, opacity = 1, depthWrite = opacity >= 0.85 } = options;
    const cloud = new threeLib.Points(
        new threeLib.BufferGeometry().setFromPoints(finitePoints),
        new threeLib.PointsMaterial({ color, size, sizeAttenuation: false, transparent: opacity < 1, opacity, depthWrite })
    );
    group.add(cloud);
    return cloud;
}
