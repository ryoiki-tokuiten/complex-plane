import test from 'node:test';
import assert from 'node:assert/strict';
import { state, zPlaneParams } from '../js/store/state.js';
import { getAllManifolds, getManifold } from '../js/rendering/manifold-registry.js';
import {
    buildInputShapeGeometryConfig,
    generateInputShapePointSets
} from '../js/rendering/shape-generators.js';
import {
    buildNativeGridFold,
    buildNativeImageMesh,
    nativeMapOptions,
    renderNativeMapContour
} from '../js/native/complex-engine.js';
import {
    buildRealPlotSurface,
    renderRealPlotContour,
    validateRealPlotExpression
} from '../js/rendering/real-plots-renderer.js';
import { buildTransformationGraphData } from '../js/rendering/transformation-graph.js';
import { resolveActiveMap } from '../js/math/active-map.js';

const BASELINE = structuredClone(state);
const resetState = () => {
    Object.assign(state, structuredClone(BASELINE));
    zPlaneParams.currentVisXRange = [-2.5, 2.5];
    zPlaneParams.currentVisYRange = [-2.5, 2.5];
    zPlaneParams.width = 400;
    zPlaneParams.height = 400;
    zPlaneParams.preciseViewport = null;
};

test('every registered 3D manifold satisfies finite projection and morph boundary conditions', () => {
    const manifolds = getAllManifolds();
    assert.ok(manifolds.length >= 6);

    for (const manifold of manifolds) {
        const pt = manifold.getDomainPoint(0.35, 0.65);
        assert.ok(Number.isFinite(pt.re) && Number.isFinite(pt.im), `${manifold.id} finite domain point`);

        const projected = manifold.project(pt.re, pt.im);
        assert.ok([projected.X, projected.Y, projected.Z].every(Number.isFinite), `${manifold.id} finite projection`);

        const flat = manifold.morph(pt.re, pt.im, 0);
        assert.ok(
            Math.abs(flat.X - pt.re) < 1e-9 && Math.abs(flat.Y) < 1e-9 && Math.abs(flat.Z - pt.im) < 1e-9,
            `${manifold.id} morph(0) is flat plane`
        );

        const morphed = manifold.morph(pt.re, pt.im, 1);
        assert.ok(
            Math.hypot(morphed.X - projected.X, morphed.Y - projected.Y, morphed.Z - projected.Z) < 1e-9,
            `${manifold.id} morph(1) equals project(u,v)`
        );
    }

    // Riemann sphere maps every (u,v) onto a sphere centered at (0, R, 0) with radius R
    const sphere = getManifold('sphere');
    const p0 = sphere.project(0, 0);
    const p1 = sphere.project(1.7, -2.3);
    const pInf = sphere.project(1e4, 0);
    const centerY = (p0.Y + pInf.Y) * 0.5;
    const r0 = Math.hypot(p0.X, p0.Y - centerY, p0.Z);
    const r1 = Math.hypot(p1.X, p1.Y - centerY, p1.Z);
    assert.ok(Math.abs(r0 - r1) < 1e-4, 'Riemann sphere constant radius');
});

test('input shape generators produce finite point sets and scale with grid density', () => {
    resetState();
    for (const shape of ['grid_cartesian', 'grid_polar', 'circle', 'line', 'grid_dots']) {
        const sets = generateInputShapePointSets(buildInputShapeGeometryConfig(zPlaneParams, { currentInputShape: shape }));
        assert.ok(sets.length > 0, `${shape} produces point sets`);
        for (const set of sets) {
            assert.ok(set.points.length > 0);
            for (const pt of set.points) {
                assert.ok(Number.isFinite(pt.re) && Number.isFinite(pt.im), `${shape} finite points`);
            }
        }
    }

    const sparse = generateInputShapePointSets(buildInputShapeGeometryConfig(zPlaneParams, { currentInputShape: 'grid_cartesian', gridDensity: 6 }));
    const dense = generateInputShapePointSets(buildInputShapeGeometryConfig(zPlaneParams, { currentInputShape: 'grid_cartesian', gridDensity: 14 }));
    assert.ok(dense.length > sparse.length, 'higher density produces more grid lines');
});

test('grid fold separates overlapping mapped branches and omits singular points', () => {
    resetState();
    const sqMap = nativeMapOptions(state, { functionKey: 'power', fractionalPowerN: 2 });
    const folded = buildNativeGridFold(
        {
            mapOptions: sqMap,
            sourceXRange: [-2, 2],
            outputXRange: [-4, 4],
            outputYRange: [-4, 4],
            heightScale: 1
        },
        [
            { points: [{ re: 1, im: 0 }, { re: 1.5, im: 0 }], color: '#38bdf8' },
            { points: [{ re: -1, im: 0 }, { re: -1.5, im: 0 }], color: '#f43f5e' }
        ]
    );
    assert.equal(folded.lines.length, 2);
    for (const line of folded.lines) {
        assert.ok(line.positions.length >= 6 && line.positions.every(Number.isFinite));
    }
    // z = 1 and z = -1 map to the same w = 1, so their fold heights (y coordinate) differ
    assert.notEqual(folded.lines[0].positions[1], folded.lines[1].positions[1], 'overlapping z and -z separated in fold height');
});

test('adaptive image mesh respects work budgets, omits poles, and rejects invalid dimensions', () => {
    resetState();
    const mesh = buildNativeImageMesh({
        mapOptions: nativeMapOptions(state, { functionKey: 'power', fractionalPowerN: -1 }),
        baseResolution: 4,
        maxDepth: 2,
        maxCells: 256,
        maxVertices: 2000,
        maxSamples: 4000,
        pixelWidth: 64,
        pixelHeight: 64,
        sourceCenter: { re: 0, im: 0 },
        sourceSize: { width: 4, height: 4 },
        bounds: { x0: -2, x1: 2, y0: -2, y1: 2 },
        foldHeightScale: 1
    });
    assert.ok(mesh.vertices.length > 0 && mesh.vertices.length / 2 <= 2000);
    assert.ok(mesh.indices.length > 0);
    assert.ok(mesh.mappedPositions.every(Number.isFinite));

    assert.throws(() => buildNativeImageMesh({
        mapOptions: nativeMapOptions(state, { functionKey: 'sin' }),
        baseResolution: 0,
        maxDepth: 2,
        maxCells: 100,
        maxVertices: 100,
        maxSamples: 100,
        pixelWidth: 64,
        pixelHeight: 64,
        sourceCenter: { re: 0, im: 0 },
        sourceSize: { width: 4, height: 4 },
        bounds: { x0: -2, x1: 2, y0: -2, y1: 2 },
        foldHeightScale: 1
    }));
});

test('real plot surfaces, 2D contours, and transformation graphs satisfy geometric contracts', () => {
    resetState();
    assert.equal(validateRealPlotExpression('sin(x) * cos(y)'), null);
    assert.equal(typeof validateRealPlotExpression('sin('), 'string');

    const surface = buildRealPlotSurface({
        inputExpr: 'x',
        imagExpr: 'y',
        xRange: [-2, 2],
        yRange: [-2, 2],
        segments: 16
    });
    assert.ok(surface.positions.length > 0 && surface.positions.every(Number.isFinite));
    assert.ok(surface.normals.length === surface.positions.length && surface.normals.every(Number.isFinite));

    const realContour = renderRealPlotContour({
        inputExpr: 'x',
        imagExpr: 'y',
        xRange: [-2, 2],
        yRange: [-2, 2],
        width: 32,
        height: 24,
        contoursEnabled: true,
        contourInterval: 0.5,
        contourThickness: 1.2
    });
    assert.equal(realContour.length, 32 * 24 * 4);

    const mapContour = renderNativeMapContour({
        mapOptions: nativeMapOptions(state, { functionKey: 'sin' }),
        xRange: [-2, 2],
        yRange: [-2, 2],
        width: 32,
        height: 24,
        component: 'magnitude',
        contoursEnabled: true,
        contourInterval: 0.5,
        contourThickness: 1.2,
        style: { brightness: 0.5, contrast: 1, saturation: 1, lightnessCycles: 1 },
        paletteStops: [[15, 23, 42], [56, 189, 248], [248, 250, 252]]
    });
    assert.equal(mapContour.length, 32 * 24 * 4);

    Object.assign(state, {
        currentFunction: 'sin',
        currentInputShape: 'circle',
        circleR: 1,
        a0: 0,
        b0: 0,
        graphViewEnabled: true,
        graphFullGridEnabled: false
    });
    const active = resolveActiveMap();
    const graph = buildTransformationGraphData(zPlaneParams);
    assert.ok(graph && graph.samples.length > 8);
    for (const sample of graph.samples.slice(0, 10)) {
        const expected = active.evaluate(sample.input.re, sample.input.im);
        assert.ok(Math.hypot(sample.output.re - expected.re, sample.output.im - expected.im) < 1e-6);
    }
});
