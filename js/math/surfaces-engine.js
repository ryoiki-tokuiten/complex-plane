/**
 * Pure JS surface, mesh, fold, domain-coloring, and CPU contour rendering engine.
 * Replaces image_mesh.c, fold.c, heightfield.c, and domain.c.
 */

import { PI, TWO_PI, INV_TWO_PI, LIMITS } from '../constants/numerical.js';
import { DOMAIN_COLOR_LOG_MAGNITUDE_MIN } from '../constants/domain-dynamics.js';
import {
    requireBool, requireFiniteComplex, requireFiniteRange, requireIntIn, requirePosNum
} from '../utils/numeric-contracts.js';
import { compileMapEvaluator, evalExpressionAt, OPS } from './map-evaluator.js';
import { adaptiveSampleCurve } from './geometry-engine.js';
import { createPreciseImageSampler } from './precision-bigint.js';

const SURF = LIMITS.surface;
const DOMAIN_LOG_MAG_MIN = DOMAIN_COLOR_LOG_MAGNITUDE_MIN;
const DOMAIN_INV_LOG_MAG_SPAN = 1 / 759.85308068803507572594;
const HUE_LUT_SIZE = SURF.hueLutSize;
const INV_HUE_LUT_SIZE = 1 / HUE_LUT_SIZE;

const CONTOUR_COMPONENTS = Object.freeze({ real: 0, imaginary: 1, imag: 1, magnitude: 2, phase: 3 });

function requirePalette(palette, label) {
    if (!(palette instanceof Float32Array) || palette.length < 6 || palette.length % 3 ||
        !palette.every(v => Number.isFinite(v) && v >= 0 && v <= 1)) {
        throw new Error(`${label} requires a normalized RGB Float32 palette.`);
    }
}

// ---------------------------------------------------------------------------
// Adaptive quadtree image mesh (replaces image_mesh.c)
// ---------------------------------------------------------------------------

export function buildNativeImageMesh(options) {
    const baseRes = requireIntIn(options.baseResolution, 1, 127, 'Native image-mesh base resolution');
    const maxDepth = requireIntIn(options.maxDepth, 0, 12, 'Native image-mesh depth');
    const maxCells = requireIntIn(options.maxCells, baseRes ** 2, 16383, 'Native image-mesh cell budget');
    const maxVerts = requireIntIn(options.maxVertices, 1, 65535, 'Native image-mesh vertex budget');
    const maxSamples = requireIntIn(options.maxSamples, 1, Infinity, 'Native image-mesh sample budget');
    const pw = requireIntIn(options.pixelWidth, 1, Infinity, 'Native image-mesh pixel width');
    const ph = requireIntIn(options.pixelHeight, 1, Infinity, 'Native image-mesh pixel height');
    const srcC = requireFiniteComplex(options.sourceCenter, 'Native image-mesh source center');
    const srcW = requirePosNum(options.sourceSize?.width, 'Native image-mesh source width');
    const srcH = requirePosNum(options.sourceSize?.height, 'Native image-mesh source height');
    const buildFold = options.buildFold === true;
    const foldScale = requirePosNum(options.foldHeightScale, 'Native image-fold height scale');

    let viewXMin = -1, viewXMax = 1, viewYMin = -1, viewYMax = 1;
    let preciseSampler = null;
    let evalPt = null;

    if (options.preciseViewport) {
        if (buildFold) throw new Error('Arbitrary-precision raster folds are not supported.');
        preciseSampler = createPreciseImageSampler(options.mapOptions, srcC, srcW, srcH, options.preciseViewport);
    } else {
        const bx = requireFiniteRange([options.bounds?.x0, options.bounds?.x1], 'Native image-mesh x bounds');
        const by = requireFiniteRange([options.bounds?.y0, options.bounds?.y1], 'Native image-mesh y bounds');
        viewXMin = bx[0]; viewXMax = bx[1];
        viewYMin = by[0]; viewYMax = by[1];
        evalPt = compileMapEvaluator(options.mapOptions);
    }

    const viewXSpan = viewXMax - viewXMin;
    const viewYSpan = viewYMax - viewYMin;
    const invXSpan = 2 / viewXSpan;
    const invYSpan = 2 / viewYSpan;
    const gridSize = baseRes << maxDepth;
    const strideKey = gridSize + 1;
    const edgeError = 0.5 * Math.min(2 / Math.max(1, pw), 2 / Math.max(1, ph));

    const pointCache = new Map();
    const tmp = new Float64Array(2);
    let sampleCount = 0;
    let sampleBudgetExceeded = false;

    const getSample = (gx, gy) => {
        const key = gx * strideKey + gy;
        let slot = pointCache.get(key);
        if (slot !== undefined) return slot;
        if (sampleCount >= maxSamples) {
            sampleBudgetExceeded = true;
            slot = { x: NaN, y: NaN, valid: false };
            pointCache.set(key, slot);
            return slot;
        }
        const u = gx / gridSize;
        const v = gy / gridSize;
        let ok = false;
        let sx = NaN, sy = NaN;
        if (preciseSampler) {
            ok = preciseSampler(u, v, tmp);
            if (ok) { sx = tmp[0]; sy = tmp[1]; }
        } else {
            const zRe = srcC.re + (u * 2 - 1) * srcW * 0.5;
            const zIm = srcC.im - (v * 2 - 1) * srcH * 0.5;
            if (evalPt(zRe, zIm, tmp) && Number.isFinite(tmp[0]) && Number.isFinite(tmp[1])) {
                sx = (tmp[0] - viewXMin) * invXSpan - 1;
                sy = (tmp[1] - viewYMin) * invYSpan - 1;
                ok = Number.isFinite(sx) && Number.isFinite(sy);
            }
        }
        sampleCount++;
        slot = { x: sx, y: sy, valid: ok };
        pointCache.set(key, slot);
        return slot;
    };

    const initialStep = gridSize / baseRes;
    let frontier = [];
    for (let y = 0; y < baseRes; y++) {
        for (let x = 0; x < baseRes; x++) {
            frontier.push({ x0: x * initialStep, y0: y * initialStep, x1: (x + 1) * initialStep, y1: (y + 1) * initialStep, depth: 0 });
        }
    }

    const leaves = [];
    let processed = 0;
    const checks = [[4, 0, 1], [5, 1, 3], [6, 2, 3], [7, 0, 2]];
    const spans = [[0, 1], [0, 2], [1, 3], [2, 3], [0, 3], [1, 2]];

    while (frontier.length) {
        const priority = [];
        const deferred = [];
        processed += frontier.length;

        for (let ci = 0; ci < frontier.length; ci++) {
            const cell = frontier[ci];
            const cx = (cell.x0 + cell.x1) >>> 1;
            const cy = (cell.y0 + cell.y1) >>> 1;
            const s = [
                getSample(cell.x0, cell.y0),
                getSample(cell.x1, cell.y0),
                getSample(cell.x0, cell.y1),
                getSample(cell.x1, cell.y1),
                getSample(cx, cell.y0),
                getSample(cell.x1, cy),
                getSample(cx, cell.y1),
                getSample(cell.x0, cy),
                getSample(cx, cy)
            ];
            let validCount = 0;
            for (let k = 0; k < 9; k++) if (s[k].valid) validCount++;
            if (validCount !== 9) {
                const cand = { cell, relErr: Infinity, outside: false };
                if (validCount) priority.push(cand);
                else deferred.push(cand);
                continue;
            }

            let maxErr = 0, maxRel = 0;
            for (let k = 0; k < 4; k++) {
                const mid = s[checks[k][0]], f = s[checks[k][1]], sec = s[checks[k][2]];
                const ex = (f.x + sec.x) * 0.5, ey = (f.y + sec.y) * 0.5;
                const err = Math.hypot(mid.x - ex, mid.y - ey);
                const sp = Math.max(Math.hypot(f.x - sec.x, f.y - sec.y), SURF.imageMinSpan);
                if (err > maxErr) maxErr = err;
                if (err / sp > maxRel) maxRel = err / sp;
            }
            const ex = (s[0].x + s[1].x + s[2].x + s[3].x) * 0.25;
            const ey = (s[0].y + s[1].y + s[2].y + s[3].y) * 0.25;
            const cErr = Math.hypot(s[8].x - ex, s[8].y - ey);
            let cornerSpan = SURF.imageMinSpan;
            for (let k = 0; k < 6; k++) {
                const a = s[spans[k][0]], b = s[spans[k][1]];
                const d = Math.hypot(a.x - b.x, a.y - b.y);
                if (d > cornerSpan) cornerSpan = d;
            }
            if (cErr > maxErr) maxErr = cErr;
            if (cErr / cornerSpan > maxRel) maxRel = cErr / cornerSpan;

            let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
            for (let k = 0; k < 9; k++) {
                if (s[k].x < minX) minX = s[k].x; if (s[k].x > maxX) maxX = s[k].x;
                if (s[k].y < minY) minY = s[k].y; if (s[k].y > maxY) maxY = s[k].y;
            }
            const outside = maxX + maxErr < -1 || minX - maxErr > 1 || maxY + maxErr < -1 || minY - maxErr > 1;
            if (maxErr > edgeError || maxRel > SURF.imageDiscontinuity) {
                priority.push({ cell, relErr: maxRel, outside });
            } else if (!outside && leaves.length < maxCells) {
                leaves.push(cell);
            }
        }

        const candCount = priority.length + deferred.length;
        const remaining = processed < maxCells ? maxCells - processed : 0;
        let expCount = 0;
        if (!sampleBudgetExceeded && frontier[0].depth < maxDepth) {
            expCount = Math.min(candCount, Math.floor(remaining / 4));
        }
        const next = [];
        for (let i = 0; i < expCount; i++) {
            const c = i < priority.length ? priority[i].cell : deferred[i - priority.length].cell;
            const cx = (c.x0 + c.x1) >>> 1;
            const cy = (c.y0 + c.y1) >>> 1;
            const d = c.depth + 1;
            next.push(
                { x0: c.x0, y0: c.y0, x1: cx, y1: cy, depth: d },
                { x0: cx, y0: c.y0, x1: c.x1, y1: cy, depth: d },
                { x0: c.x0, y0: cy, x1: cx, y1: c.y1, depth: d },
                { x0: cx, y0: cy, x1: c.x1, y1: c.y1, depth: d }
            );
        }
        for (let i = expCount; i < priority.length; i++) {
            if (!priority[i].outside && priority[i].relErr <= SURF.imageDiscontinuity && leaves.length < maxCells) {
                leaves.push(priority[i].cell);
            }
        }
        frontier = next;
    }

    // Build T-junction-free triangulation
    const topEdges = new Map();
    const rightEdges = new Map();
    const bottomEdges = new Map();
    const leftEdges = new Map();
    const pushEdge = (map, k, s, e) => {
        let arr = map.get(k);
        if (!arr) { arr = []; map.set(k, arr); }
        arr.push(s, e);
    };
    for (let i = 0; i < leaves.length; i++) {
        const l = leaves[i];
        pushEdge(topEdges, l.y0, l.x0, l.x1);
        pushEdge(rightEdges, l.x1, l.y0, l.y1);
        pushEdge(bottomEdges, l.y1, l.x0, l.x1);
        pushEdge(leftEdges, l.x0, l.y0, l.y1);
    }

    const collectBreaks = (map, boundary, start, end) => {
        const list = [start, end];
        const arr = map.get(boundary);
        if (arr) {
            for (let i = 0; i < arr.length; i += 2) {
                const es = arr[i], ee = arr[i + 1];
                if (es >= end || ee <= start) continue;
                list.push(es > start ? es : start, ee < end ? ee : end);
            }
        }
        list.sort((a, b) => a - b);
        const uniq = [list[0]];
        for (let i = 1; i < list.length; i++) if (list[i] !== uniq[uniq.length - 1]) uniq.push(list[i]);
        return uniq;
    };

    const vertexMap = new Map();
    const texCoords = new Float32Array(maxVerts * 2);
    const mappedPos = new Float32Array(maxVerts * 2);
    const indexCap = maxCells * 24;
    const indicesBuf = new Uint16Array(indexCap);
    let vertexCount = 0;
    let indexCount = 0;

    const getVertex = (gx, gy) => {
        const key = gx * strideKey + gy;
        const existing = vertexMap.get(key);
        if (existing !== undefined) return existing;
        const pt = getSample(gx, gy);
        if (!pt.valid || vertexCount >= maxVerts) return -1;
        const idx = vertexCount++;
        texCoords[idx * 2] = gx / gridSize;
        texCoords[idx * 2 + 1] = gy / gridSize;
        mappedPos[idx * 2] = pt.x;
        mappedPos[idx * 2 + 1] = pt.y;
        vertexMap.set(key, idx);
        return idx;
    };

    for (let li = 0; li < leaves.length; li++) {
        const l = leaves[li];
        const bx = [], by = [];
        const addB = (px, py) => {
            if (!bx.length || bx[bx.length - 1] !== px || by[by.length - 1] !== py) { bx.push(px); by.push(py); }
        };
        let br = collectBreaks(bottomEdges, l.y0, l.x0, l.x1);
        for (let i = 0; i < br.length; i++) addB(br[i], l.y0);
        br = collectBreaks(leftEdges, l.x1, l.y0, l.y1);
        for (let i = 0; i < br.length; i++) addB(l.x1, br[i]);
        br = collectBreaks(topEdges, l.y1, l.x0, l.x1);
        for (let i = br.length - 1; i >= 0; i--) addB(br[i], l.y1);
        br = collectBreaks(rightEdges, l.x0, l.y0, l.y1);
        for (let i = br.length - 1; i >= 0; i--) addB(l.x0, br[i]);
        if (bx.length > 1 && bx[0] === bx[bx.length - 1] && by[0] === by[by.length - 1]) { bx.pop(); by.pop(); }

        if (bx.length === 4) {
            const tl = getVertex(l.x0, l.y0);
            const bl = getVertex(l.x0, l.y1);
            const tr = getVertex(l.x1, l.y0);
            const brv = getVertex(l.x1, l.y1);
            if (tl < 0 || bl < 0 || tr < 0 || brv < 0) continue;
            if (indexCount + 6 > indexCap) throw new Error('Native image mesh failed with status -3.');
            indicesBuf[indexCount++] = tl; indicesBuf[indexCount++] = bl; indicesBuf[indexCount++] = tr;
            indicesBuf[indexCount++] = tr; indicesBuf[indexCount++] = bl; indicesBuf[indexCount++] = brv;
        } else {
            const center = getVertex((l.x0 + l.x1) >>> 1, (l.y0 + l.y1) >>> 1);
            if (center < 0) continue;
            const bVerts = new Int32Array(bx.length);
            let ok = true;
            for (let i = 0; i < bx.length; i++) {
                bVerts[i] = getVertex(bx[i], by[i]);
                if (bVerts[i] < 0) { ok = false; break; }
            }
            if (!ok) continue;
            if (indexCount + bx.length * 3 > indexCap) throw new Error('Native image mesh failed with status -3.');
            for (let i = 0; i < bx.length; i++) {
                indicesBuf[indexCount++] = center;
                indicesBuf[indexCount++] = bVerts[(i + 1) % bx.length];
                indicesBuf[indexCount++] = bVerts[i];
            }
        }
    }

    const res = {
        vertices: texCoords.slice(0, vertexCount * 2),
        mappedPositions: mappedPos.slice(0, vertexCount * 2),
        indices: indicesBuf.slice(0, indexCount),
        cellCount: leaves.length,
        sampleCount
    };

    if (!buildFold) return res;

    const foldPositions = new Float32Array(vertexCount * 3);
    const foldUvs = new Float32Array(vertexCount * 2);
    let foldMapping = { mappedCenterX: 0, mappedCenterY: 0, sourceCenter: 0, scale: 1 };
    if (vertexCount > 0) {
        let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
        for (let i = 0; i < vertexCount; i++) {
            const x = viewXMin + (res.mappedPositions[i * 2] + 1) * viewXSpan * 0.5;
            const y = viewYMin + (res.mappedPositions[i * 2 + 1] + 1) * viewYSpan * 0.5;
            if (x < minX) minX = x; if (x > maxX) maxX = x;
            if (y < minY) minY = y; if (y > maxY) maxY = y;
        }
        const cx = 0.5 * (minX + maxX), cy = 0.5 * (minY + maxY);
        const span = Math.max(maxX - minX, maxY - minY, srcW, 1e-6);
        const scale = 10 / span;
        for (let i = 0; i < vertexCount; i++) {
            const u = res.vertices[i * 2];
            const x = viewXMin + (res.mappedPositions[i * 2] + 1) * viewXSpan * 0.5;
            const y = viewYMin + (res.mappedPositions[i * 2 + 1] + 1) * viewYSpan * 0.5;
            foldPositions[i * 3] = (x - cx) * scale;
            foldPositions[i * 3 + 1] = (u * 2 - 1) * srcW * 0.5 * scale * foldScale;
            foldPositions[i * 3 + 2] = (y - cy) * scale;
            foldUvs[i * 2] = u;
            foldUvs[i * 2 + 1] = 1 - res.vertices[i * 2 + 1];
        }
        foldMapping = { mappedCenterX: cx, mappedCenterY: cy, sourceCenter: srcC.re, scale };
    }
    return Object.assign(res, { foldPositions, foldUvs, foldMapping });
}

// ---------------------------------------------------------------------------
// 3D Grid Fold & Preimage Markers (replaces fold.c)
// ---------------------------------------------------------------------------

export function buildNativeGridFold(options, pointSets) {
    if (!Array.isArray(pointSets) || !pointSets.length) throw new Error('Native grid-fold rendering requires at least one point set.');
    const [sx0, sx1] = requireFiniteRange(options.sourceXRange, 'Native grid-fold source x');
    const [ox0, ox1] = requireFiniteRange(options.outputXRange, 'Native grid-fold output x');
    const [oy0, oy1] = requireFiniteRange(options.outputYRange, 'Native grid-fold output y');
    const hScale = requirePosNum(options.heightScale, 'Native grid-fold height scale');

    let totalInput = 0;
    for (let i = 0; i < pointSets.length; i++) {
        const set = pointSets[i];
        if (!Array.isArray(set?.points)) throw new Error(`Native grid-fold set ${i} requires points.`);
        if (set.color === undefined || set.color === null) throw new Error(`Native grid-fold set ${i} requires a color.`);
        for (const p of set.points) requireFiniteComplex(p, `Native grid-fold point`);
        totalInput += set.points.length;
    }
    if (!totalInput) throw new Error('Native grid-fold rendering requires source points.');

    const evalPt = compileMapEvaluator(options.mapOptions);
    const maxSpan = Math.max(ox1 - ox0, oy1 - oy0);
    const curveCfg = {
        boxX0: ox0, boxX1: ox1, boxY0: oy0, boxY1: oy1,
        anchorRe: 0.5 * (ox0 + ox1), anchorIm: 0.5 * (oy0 + oy1),
        originX: 0, originY: 0, scaleX: 1, scaleY: 1,
        renderLimit: Math.max(Math.abs(ox0), Math.abs(ox1)) * 8 + maxSpan * 4,
        toleranceSq: (maxSpan * SURF.foldTolRatio) ** 2,
        maxSegmentSq: (maxSpan * 0.04) ** 2,
        minSegmentSq: (maxSpan * 1e-4) ** 2,
        maxDepth: 14, budget: SURF.foldMaxPts,
        outputWorld: true, useBoxCull: true, stereographic: false
    };

    const bufZ = new Float64Array(SURF.foldMaxPts * 2);
    const bufW = new Float64Array(SURF.foldMaxPts * 2);
    const tmp = new Float64Array(2);
    const lineGroups = [];
    const pointGroups = [];
    let minMx = Infinity, maxMx = -Infinity, minMy = Infinity, maxMy = -Infinity;

    for (let s = 0; s < pointSets.length; s++) {
        const set = pointSets[s];
        const pts = set.points;
        if (set.role === 'grid-dots') {
            const collected = [];
            for (let i = 0; i < pts.length; i++) {
                const p = pts[i];
                if (!evalPt(p.re, p.im, tmp) || !Number.isFinite(tmp[0]) || !Number.isFinite(tmp[1])) continue;
                const mx = tmp[0], my = tmp[1];
                if (mx < ox0 || mx > ox1 || my < oy0 || my > oy1) continue;
                collected.push(p.re, mx, my);
                if (mx < minMx) minMx = mx; if (mx > maxMx) maxMx = mx;
                if (my < minMy) minMy = my; if (my > maxMy) maxMy = my;
            }
            if (collected.length) pointGroups.push({ data: collected, color: set.color });
            continue;
        }
        if (pts.length < 2) continue;
        const n = adaptiveSampleCurve(evalPt, pts, 0, pts.length, curveCfg, bufZ, bufW, SURF.foldMaxPts);
        let cur = null;
        for (let i = 0; i < n; i++) {
            const mx = bufW[i * 2], my = bufW[i * 2 + 1];
            if (!Number.isFinite(mx) || !Number.isFinite(my) || mx < ox0 || mx > ox1 || my < oy0 || my > oy1) {
                if (cur && cur.length >= 6) lineGroups.push({ data: cur, color: set.color });
                cur = null;
                continue;
            }
            if (!cur) cur = [];
            cur.push(bufZ[i * 2], mx, my);
            if (mx < minMx) minMx = mx; if (mx > maxMx) maxMx = mx;
            if (my < minMy) minMy = my; if (my > maxMy) maxMy = my;
        }
        if (cur && cur.length >= 6) lineGroups.push({ data: cur, color: set.color });
    }

    if (!lineGroups.length && !pointGroups.length) {
        return {
            lines: [], points: [],
            mapping: { mappedCenterX: 0, mappedCenterY: 0, sourceCenter: 0, scale: 1 }
        };
    }

    const srcC = 0.5 * (sx0 + sx1);
    const mxC = 0.5 * (minMx + maxMx);
    const myC = 0.5 * (minMy + maxMy);
    const span = Math.max(maxMx - minMx, maxMy - minMy, sx1 - sx0, 1e-6);
    const scale = (2 * SURF.foldRadius) / span;

    const toPositions = group => {
        const d = group.data;
        const pos = new Float32Array(d.length);
        for (let i = 0; i < d.length; i += 3) {
            pos[i] = (d[i + 1] - mxC) * scale;
            pos[i + 1] = (d[i] - srcC) * scale * hScale;
            pos[i + 2] = (d[i + 2] - myC) * scale;
        }
        return { positions: pos, color: group.color };
    };

    return {
        lines: lineGroups.map(toPositions),
        points: pointGroups.map(toPositions),
        mapping: { mappedCenterX: mxC, mappedCenterY: myC, sourceCenter: srcC, scale }
    };
}

export function buildNativeFoldPreimageMarkers(options, roots) {
    if (!Array.isArray(roots) || !roots.length) return new Float32Array();
    const scale = Number(options.mapping.scale);
    if (!Number.isFinite(scale) || scale === 0) throw new Error('Native fold preimage geometry failed with status -1.');
    const evalPt = compileMapEvaluator(options.mapOptions);
    const mxC = Number(options.mapping.mappedCenterX);
    const myC = Number(options.mapping.mappedCenterY);
    const srcC = Number(options.mapping.sourceCenter);
    const hScale = Number(options.heightScale);
    const tmp = new Float64Array(2);
    const pos = new Float32Array(roots.length * 3);
    let count = 0;
    for (let i = 0; i < roots.length; i++) {
        const r = requireFiniteComplex(roots[i], `Native fold preimage ${i}`);
        if (!evalPt(r.re, r.im, tmp) || !Number.isFinite(tmp[0]) || !Number.isFinite(tmp[1])) continue;
        pos[count * 3] = (tmp[0] - mxC) * scale;
        pos[count * 3 + 1] = (r.re - srcC) * scale * hScale;
        pos[count * 3 + 2] = (tmp[1] - myC) * scale;
        count++;
    }
    return pos.slice(0, count * 3);
}

// ---------------------------------------------------------------------------
// Real 3D surfaces & 2D contours (replaces heightfield.c & domain.c)
// ---------------------------------------------------------------------------

function validateRealInputs(o, label) {
    const xr = requireFiniteRange(o.xRange, `${label} x range`);
    const yr = requireFiniteRange(o.yRange, `${label} y range`);
    const comp = requireIntIn(o.component, 0, 2, `${label} component`);
    if (!o.inputUProgram?.instructions?.length || !o.inputVProgram?.instructions?.length) {
        throw new Error(`${label} inputs require compiled expression programs.`);
    }
    return { xr, yr, comp };
}

function surfaceValue(re, im, component) {
    if (!Number.isFinite(re) || !Number.isFinite(im)) return NaN;
    if (component === 1) return im;
    if (component === 2) {
        const m = Math.hypot(re, im);
        return Number.isFinite(m) ? m : NaN;
    }
    return re;
}

function compileFastRealInput(ins) {
    if (ins.length !== 1) return null;
    const op = ins[0];
    if (op.opcode === OPS.variable) return op.argument === 0 ? { kind: 'x' } : op.argument === 1 ? { kind: 'y' } : null;
    if (op.opcode === OPS.constant) return { kind: 'const', re: op.re, im: op.im };
    return null;
}

function evalRealGrid(evalPt, xMin, xMax, yMin, yMax, width, height, topDown, uIns, vIns) {
    const count = width * height;
    const outRe = new Float64Array(count);
    const outIm = new Float64Array(count);
    const valid = new Uint8Array(count);
    const xStep = width > 1 ? (xMax - xMin) / (width - 1) : 0;
    const yStep = height > 1 ? (yMax - yMin) / (height - 1) : 0;
    const mOut = new Float64Array(2);

    const fastU = compileFastRealInput(uIns);
    const fastV = compileFastRealInput(vIns);
    if (fastU && fastV) {
        for (let row = 0; row < height; row++) {
            const y = topDown ? yMax - row * yStep : yMin + row * yStep;
            const rowOff = row * width;
            for (let col = 0; col < width; col++) {
                const x = xMin + col * xStep;
                const uRe = fastU.kind === 'x' ? x : fastU.kind === 'y' ? y : fastU.re;
                const uIm = fastU.kind === 'const' ? fastU.im : 0;
                const vRe = fastV.kind === 'x' ? x : fastV.kind === 'y' ? y : fastV.re;
                const vIm = fastV.kind === 'const' ? fastV.im : 0;
                const zr = uRe - vIm, zi = uIm + vRe;
                const idx = rowOff + col;
                if (evalPt(zr, zi, mOut)) {
                    outRe[idx] = mOut[0]; outIm[idx] = mOut[1]; valid[idx] = 1;
                } else {
                    outRe[idx] = NaN; outIm[idx] = NaN;
                }
            }
        }
        return { outRe, outIm, valid };
    }

    const cfg = evalPt.config;
    const varsRe = new Float64Array(2);
    const varsIm = new Float64Array(2);
    const uOut = new Float64Array(2);
    const vOut = new Float64Array(2);

    for (let row = 0; row < height; row++) {
        const y = topDown ? yMax - row * yStep : yMin + row * yStep;
        varsRe[1] = y;
        for (let col = 0; col < width; col++) {
            const idx = row * width + col;
            varsRe[0] = xMin + col * xStep;
            if (evalExpressionAt(cfg, uIns, varsRe, varsIm, 2, 0, uOut) === 0 &&
                evalExpressionAt(cfg, vIns, varsRe, varsIm, 2, 0, vOut) === 0) {
                const zr = uOut[0] - vOut[1];
                const zi = uOut[1] + vOut[0];
                if (Number.isFinite(zr) && Number.isFinite(zi) && evalPt(zr, zi, mOut)) {
                    outRe[idx] = mOut[0]; outIm[idx] = mOut[1]; valid[idx] = 1;
                    continue;
                }
            }
            outRe[idx] = NaN;
            outIm[idx] = NaN;
        }
    }
    return { outRe, outIm, valid };
}

export function buildNativeRealSurface(options) {
    const segments = requireIntIn(options.segments, 1, Infinity, 'Native real-surface segment count');
    const { xr, yr, comp } = validateRealInputs(options, 'Native real-surface');
    const hScale = requirePosNum(options.heightScale, 'Native real-surface height scale');
    const valuesOnly = options.valuesOnly === true;
    if (!valuesOnly) requirePalette(options.palette, 'Native real surface');

    const evalPt = compileMapEvaluator(options.mapOptions);
    const stride = segments + 1;
    const vCount = stride * stride;
    const { outRe, outIm, valid } = evalRealGrid(
        evalPt, xr[0], xr[1], yr[0], yr[1], stride, stride, false,
        options.inputUProgram.instructions, options.inputVProgram.instructions
    );

    const values = new Float64Array(vCount);
    const positions = valuesOnly ? null : new Float32Array(vCount * 3);
    const normals = valuesOnly ? null : new Float32Array(vCount * 3);
    const colors = valuesOnly ? null : new Float32Array(vCount * 3);
    const rawValues = valuesOnly ? null : new Float32Array(vCount);
    const phases = valuesOnly ? null : new Float32Array(vCount);

    let low = Infinity, high = -Infinity, finite = 0;
    const heightMul = (SURF.heightHalf * hScale) / SURF.clamp;
    const gridStep = SURF.size / segments;

    for (let row = 0; row < stride; row++) {
        for (let col = 0; col < stride; col++) {
            const idx = row * stride + col;
            let value = NaN;
            let phase = 0.5;
            if (valid[idx]) {
                value = surfaceValue(outRe[idx], outIm[idx], comp);
                if (Number.isFinite(value)) {
                    phase = (Math.atan2(outIm[idx], outRe[idx]) + PI) / TWO_PI;
                    if (value < low) low = value;
                    if (value > high) high = value;
                    finite++;
                }
            }
            values[idx] = value;
            if (valuesOnly) continue;
            const off = idx * 3;
            rawValues[idx] = value;
            phases[idx] = phase;
            positions[off] = col * gridStep - SURF.half;
            positions[off + 1] = Number.isFinite(value) ? value * heightMul : 0;
            positions[off + 2] = row * gridStep - SURF.half;
        }
    }

    const res = {
        segments, vertexCount: vCount, values,
        minValue: finite ? low : NaN,
        maxValue: finite ? high : NaN,
        finiteResultCount: finite
    };
    if (valuesOnly) return res;

    const palette = options.palette;
    const palCount = palette.length / 3;
    const span = high - low;
    const invSpan = Number.isFinite(span) && span !== 0 ? 1 / span : 1;
    const phaseColor = Boolean(options.phaseColor);

    for (let i = 0; i < vCount; i++) {
        const off = i * 3;
        if (Number.isFinite(values[i])) {
            let ratio = phaseColor ? phases[i] : (values[i] - low) * invSpan;
            if (ratio < 0) ratio = 0; else if (ratio > 1) ratio = 1;
            const pIdx = Math.floor(ratio * (palCount - 1) + 0.5) * 3;
            colors[off] = palette[pIdx];
            colors[off + 1] = palette[pIdx + 1];
            colors[off + 2] = palette[pIdx + 2];
        }
    }

    for (let row = 0; row < stride; row++) {
        const prevRow = (row ? row - 1 : 0) * stride;
        const nextRow = (row < segments ? row + 1 : segments) * stride;
        const curRow = row * stride;
        for (let col = 0; col < stride; col++) {
            const idx = curRow + col;
            if (!Number.isFinite(values[idx]) || !Number.isFinite(positions[idx * 3 + 1])) {
                normals[idx * 3] = 0; normals[idx * 3 + 1] = 1; normals[idx * 3 + 2] = 0;
                continue;
            }
            const prevC = (col && Number.isFinite(values[curRow + col - 1])) ? col - 1 : col;
            const nextC = (col < segments && Number.isFinite(values[curRow + col + 1])) ? col + 1 : col;
            const prevR = (row && Number.isFinite(values[prevRow + col])) ? prevRow : curRow;
            const nextR = (row < segments && Number.isFinite(values[nextRow + col])) ? nextRow : curRow;
            const xSpan = (nextC - prevC) * gridStep;
            const zSpan = ((nextR - prevR) / stride) * gridStep;
            const nx = xSpan > 0 ? -(positions[(curRow + nextC) * 3 + 1] - positions[(curRow + prevC) * 3 + 1]) / xSpan : 0;
            const nz = zSpan > 0 ? -(positions[(nextR + col) * 3 + 1] - positions[(prevR + col) * 3 + 1]) / zSpan : 0;
            const len = Math.hypot(Math.hypot(nx, nz), 1);
            if (Number.isFinite(len) && len > 0) {
                normals[idx * 3] = nx / len;
                normals[idx * 3 + 1] = 1 / len;
                normals[idx * 3 + 2] = nz / len;
            } else {
                normals[idx * 3] = 0; normals[idx * 3 + 1] = 1; normals[idx * 3 + 2] = 0;
            }
        }
    }

    const indicesBuf = new Uint32Array(segments * segments * 6);
    let cursor = 0;
    for (let row = 0; row < segments; row++) {
        for (let col = 0; col < segments; col++) {
            const a = row * stride + col;
            const b = a + 1;
            const c = a + stride;
            const d = c + 1;
            if (!Number.isFinite(values[a]) || !Number.isFinite(values[b]) ||
                !Number.isFinite(values[c]) || !Number.isFinite(values[d]) ||
                !Number.isFinite(positions[a * 3 + 1]) || !Number.isFinite(positions[b * 3 + 1]) ||
                !Number.isFinite(positions[c * 3 + 1]) || !Number.isFinite(positions[d * 3 + 1])) continue;
            indicesBuf[cursor++] = a; indicesBuf[cursor++] = c; indicesBuf[cursor++] = b;
            indicesBuf[cursor++] = b; indicesBuf[cursor++] = c; indicesBuf[cursor++] = d;
        }
    }

    return Object.assign(res, {
        positions, normals, colors, rawValues, phases,
        indices: indicesBuf.slice(0, cursor)
    });
}

// ---------------------------------------------------------------------------
// Domain coloring LUT & anti-aliased contours (CPU fallback & unit-test engine)
// ---------------------------------------------------------------------------

function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }

function domainByte(v) { return (clamp(v, 0, 1) * 255 + 0.5) | 0; }

function smoothstep(e0, e1, v) {
    if (e0 === e1) return v < e0 ? 0 : 1;
    const t = clamp((v - e0) / (e1 - e0), 0, 1);
    return t * t * (3 - 2 * t);
}

function ieeeRemainder(x, y) {
    return x - Math.round(x / y) * y;
}

function applyContours(values, width, height, interval, thickness, lightInk, darkInk, wrapPhase, rgba) {
    const lower = Math.max(0, thickness - 0.5);
    const upper = thickness + 0.5;
    const lineMixScale = clamp(0.72 + thickness * 0.08, 0.72, 1.0);

    for (let row = 0; row < height; row++) {
        const rowOff = row * width;
        for (let col = 0; col < width; col++) {
            const idx = rowOff + col;
            const val = values[idx];
            if (!Number.isFinite(val)) continue;
            const left = col ? values[idx - 1] : val;
            const right = col + 1 < width ? values[idx + 1] : val;
            const top = row ? values[idx - width] : val;
            const bottom = row + 1 < height ? values[idx + width] : val;
            if (!Number.isFinite(left) || !Number.isFinite(right) || !Number.isFinite(top) || !Number.isFinite(bottom)) continue;

            let rawDx = right - left, rawDy = bottom - top;
            if (wrapPhase) {
                rawDx = ieeeRemainder(rawDx, TWO_PI);
                rawDy = ieeeRemainder(rawDy, TWO_PI);
            }
            const dx = rawDx * (col && col + 1 < width ? 0.5 : 1.0);
            const dy = rawDy * (row && row + 1 < height ? 0.5 : 1.0);
            const grad = Math.hypot(dx, dy);
            if (!(grad > 0)) continue;
            const dist = Math.abs(val - Math.round(val / interval) * interval);
            const ratio = dist / grad;
            if (!Number.isFinite(ratio)) continue;
            const mix = (1 - smoothstep(lower, upper, ratio)) * lineMixScale;
            if (mix <= 0) continue;

            const off = idx * 4;
            const lum = 0.2126 * rgba[off] + 0.7152 * rgba[off + 1] + 0.0722 * rgba[off + 2];
            const ink = lum < 118 ? lightInk : darkInk;
            const inv = 1 - mix;
            rgba[off] = Math.round(rgba[off] * inv + ink[0] * mix);
            rgba[off + 1] = Math.round(rgba[off + 1] * inv + ink[1] * mix);
            rgba[off + 2] = Math.round(rgba[off + 2] * inv + ink[2] * mix);
        }
    }
}

export function renderNativeMapContour(options) {
    const w = requireIntIn(options.width, 1, Infinity, 'Native contour width');
    const h = requireIntIn(options.height, 1, Infinity, 'Native contour height');
    if (w * h > SURF.maxPixels) throw new Error('Native contour dimensions overflow.');
    const component = CONTOUR_COMPONENTS[options.component];
    if (component === undefined) throw new Error(`Unsupported native contour component: ${options.component}`);
    const contoursEnabled = requireBool(options.contoursEnabled, 'Native contour contoursEnabled');
    const [xMin, xMax] = requireFiniteRange(options.xRange, 'Native contour x range');
    const [yMin, yMax] = requireFiniteRange(options.yRange, 'Native contour y range');
    const interval = requirePosNum(options.contourInterval, 'Native contour interval');
    const thickness = requirePosNum(options.contourThickness, 'Native contour thickness');
    const st = options.style;
    if (!st || ![st.brightness, st.contrast, st.saturation, st.lightnessCycles].every(Number.isFinite)) {
        throw new Error('Native contour rendering requires finite style parameters.');
    }
    const stops = options.paletteStops;
    if (!Array.isArray(stops) || stops.length < 2) throw new Error('Native domain rendering requires at least two palette stops.');
    for (let i = 0; i < stops.length; i++) {
        if (!Array.isArray(stops[i]) || stops[i].length < 3 || !stops[i].slice(0, 3).every(Number.isFinite)) {
            throw new Error(`Invalid native domain palette stop at index ${i}.`);
        }
    }

    const evalPt = compileMapEvaluator(options.mapOptions);

    // Build 4096-entry hue LUT matching domain.c
    const sat = clamp(st.saturation, 0, 1);
    const invSat = 1 - sat;
    const cycles = st.lightnessCycles;
    const isFlat = cycles <= 0.0001;
    const brightness = st.brightness;
    const contrast = st.contrast;
    const palLast = stops.length - 1;
    const hueLut = new Float32Array((HUE_LUT_SIZE + 1) * 3);
    const flatLut = new Uint8ClampedArray((HUE_LUT_SIZE + 1) * 4);
    const flatL = clamp(0.5 * brightness, 0.05, 0.95);
    const flatBias = flatL < 0.5 ? 0 : (flatL - 0.5) * 2;
    const flatScale = flatL < 0.5 ? flatL * 2 : 1 - flatBias;

    for (let i = 0; i <= HUE_LUT_SIZE; i++) {
        const hue = i === HUE_LUT_SIZE ? 0.999999 : i * INV_HUE_LUT_SIZE;
        const val = hue * palLast;
        let p = Math.floor(val);
        if (p >= palLast) p = palLast - 1;
        const blend = val - p, invBlend = 1 - blend;
        const r = stops[p][0] * invBlend + stops[p + 1][0] * blend;
        const g = stops[p][1] * invBlend + stops[p + 1][1] * blend;
        const b = stops[p][2] * invBlend + stops[p + 1][2] * blend;
        const gray = 0.299 * r + 0.587 * g + 0.114 * b;
        const or = gray * invSat + r * sat;
        const og = gray * invSat + g * sat;
        const ob = gray * invSat + b * sat;
        hueLut[i * 3] = or; hueLut[i * 3 + 1] = og; hueLut[i * 3 + 2] = ob;
        flatLut[i * 4] = domainByte(flatScale * or + flatBias);
        flatLut[i * 4 + 1] = domainByte(flatScale * og + flatBias);
        flatLut[i * 4 + 2] = domainByte(flatScale * ob + flatBias);
        flatLut[i * 4 + 3] = 255;
    }

    const pixelCount = w * h;
    const rgba = new Uint8ClampedArray(pixelCount * 4);
    const values = contoursEnabled ? new Float64Array(pixelCount) : null;
    const xStep = w > 1 ? (xMax - xMin) / (w - 1) : 0;
    const yStep = h > 1 ? (yMax - yMin) / (h - 1) : 0;
    const out = new Float64Array(2);
    const cycMul = Math.max(0.05, cycles);

    for (let row = 0; row < h; row++) {
        const y = yMax - row * yStep;
        const rowOff = row * w;
        for (let col = 0; col < w; col++) {
            const idx = rowOff + col;
            const off = idx * 4;
            if (!evalPt(xMin + col * xStep, y, out) || !Number.isFinite(out[0]) || !Number.isFinite(out[1])) {
                rgba[off] = 6; rgba[off + 1] = 8; rgba[off + 2] = 15; rgba[off + 3] = 255;
                if (values) values[idx] = NaN;
                continue;
            }
            const wr = out[0], wi = out[1];
            const phase = Math.atan2(wi, wr);
            let hue = phase * INV_TWO_PI;
            hue -= Math.floor(hue);
            let lutIdx = (hue * HUE_LUT_SIZE) | 0;
            if (lutIdx >= HUE_LUT_SIZE) lutIdx = HUE_LUT_SIZE - 1;
            else if (lutIdx < 0) lutIdx = 0;

            if (isFlat) {
                rgba[off] = flatLut[lutIdx * 4];
                rgba[off + 1] = flatLut[lutIdx * 4 + 1];
                rgba[off + 2] = flatLut[lutIdx * 4 + 2];
                rgba[off + 3] = 255;
            } else {
                const sc = Math.max(Math.abs(wr), Math.abs(wi));
                let logMag;
                if (sc === 0) logMag = DOMAIN_LOG_MAG_MIN;
                else {
                    const sr = wr / sc, si = wi / sc;
                    logMag = Math.log(sc) + 0.5 * Math.log(sr * sr + si * si);
                }
                const norm = clamp((logMag - DOMAIN_LOG_MAG_MIN) * DOMAIN_INV_LOG_MAG_SPAN, 0, 1);
                const tone = clamp(0.5 + (norm - 0.5) * cycMul, 0, 1);
                const baseL = 0.34 + 0.38 * tone;
                const lightness = clamp((0.5 + (baseL - 0.5) * contrast) * brightness, 0.05, 0.95);
                const bias = lightness < 0.5 ? 0 : (lightness - 0.5) * 2;
                const scale = lightness < 0.5 ? lightness * 2 : 1 - bias;
                const base = lutIdx * 3;
                rgba[off] = domainByte(scale * hueLut[base] + bias);
                rgba[off + 1] = domainByte(scale * hueLut[base + 1] + bias);
                rgba[off + 2] = domainByte(scale * hueLut[base + 2] + bias);
                rgba[off + 3] = 255;
            }

            if (values) {
                if (component === 0) values[idx] = wr;
                else if (component === 1) values[idx] = wi;
                else if (component === 2) values[idx] = Math.hypot(wr, wi);
                else values[idx] = phase;
            }
        }
    }

    if (contoursEnabled) {
        applyContours(values, w, h, interval, thickness, [247, 247, 247], [9, 9, 9], component === 3, rgba);
    }
    return rgba;
}

export function renderNativeRealContour(options) {
    const grid = options.scalarGrid;
    const gridEnabled = Boolean(grid);
    const w = requireIntIn(options.width, 1, Infinity, 'Native real-contour width');
    const h = requireIntIn(options.height, 1, Infinity, 'Native real-contour height');
    if (w * h > SURF.maxPixels) throw new Error('Native real-contour dimensions overflow.');
    const srcW = gridEnabled ? requireIntIn(grid.sourceWidth, 2, Infinity, 'Native real-contour source width') : 0;
    const srcH = gridEnabled ? requireIntIn(grid.sourceHeight, 2, Infinity, 'Native real-contour source height') : 0;
    if (gridEnabled && (!(grid.values instanceof Float32Array) || !(grid.colors instanceof Float32Array) ||
        grid.values.length !== srcW * srcH || grid.colors.length !== grid.values.length * 3)) {
        throw new Error('Native real-contour scalar grid dimensions are inconsistent.');
    }
    let xr = [0, 1], yr = [0, 1], comp = 0;
    if (!gridEnabled) {
        ({ xr, yr, comp } = validateRealInputs(options, 'Native real-contour'));
        requirePalette(options.palette, 'Native real-contour rendering');
    }
    const contoursEnabled = requireBool(options.contoursEnabled, 'Native real-contour contoursEnabled');
    const interval = requirePosNum(options.contourInterval, 'Native real-contour interval');
    const thickness = requirePosNum(options.contourThickness, 'Native real-contour thickness');

    const pixelCount = w * h;
    const rgba = new Uint8ClampedArray(pixelCount * 4);
    const values = new Float64Array(pixelCount);

    if (gridEnabled) {
        const srcVals = grid.values;
        const srcCols = grid.colors;
        for (let row = 0; row < h; row++) {
            const sy = (1 - (h > 1 ? row / (h - 1) : 0)) * (srcH - 1);
            const y0 = sy | 0;
            const y1 = y0 + 1 < srcH ? y0 + 1 : y0;
            const ty = sy - y0;
            const invTy = 1 - ty;
            for (let col = 0; col < w; col++) {
                const sx = (w > 1 ? col / (w - 1) : 0) * (srcW - 1);
                const x0 = sx | 0;
                const x1 = x0 + 1 < srcW ? x0 + 1 : x0;
                const tx = sx - x0;
                const invTx = 1 - tx;
                const c00 = y0 * srcW + x0, c10 = y0 * srcW + x1;
                const c01 = y1 * srcW + x0, c11 = y1 * srcW + x1;
                const w00 = invTx * invTy, w10 = tx * invTy, w01 = invTx * ty, w11 = tx * ty;
                const idx = row * w + col;
                values[idx] = srcVals[c00] * w00 + srcVals[c10] * w10 + srcVals[c01] * w01 + srcVals[c11] * w11;
                const off = idx * 4;
                const r = srcCols[c00 * 3] * w00 + srcCols[c10 * 3] * w10 + srcCols[c01 * 3] * w01 + srcCols[c11 * 3] * w11;
                const g = srcCols[c00 * 3 + 1] * w00 + srcCols[c10 * 3 + 1] * w10 + srcCols[c01 * 3 + 1] * w01 + srcCols[c11 * 3 + 1] * w11;
                const b = srcCols[c00 * 3 + 2] * w00 + srcCols[c10 * 3 + 2] * w10 + srcCols[c01 * 3 + 2] * w01 + srcCols[c11 * 3 + 2] * w11;
                rgba[off] = Math.round(clamp(r, 0, 1) * 255);
                rgba[off + 1] = Math.round(clamp(g, 0, 1) * 255);
                rgba[off + 2] = Math.round(clamp(b, 0, 1) * 255);
                rgba[off + 3] = 255;
            }
        }
    } else {
        const evalPt = compileMapEvaluator(options.mapOptions);
        const { outRe, outIm, valid } = evalRealGrid(
            evalPt, xr[0], xr[1], yr[0], yr[1], w, h, true,
            options.inputUProgram.instructions, options.inputVProgram.instructions
        );
        let low = Infinity, high = -Infinity;
        for (let i = 0; i < pixelCount; i++) {
            const v = valid[i] ? surfaceValue(outRe[i], outIm[i], comp) : NaN;
            values[i] = v;
            if (!Number.isFinite(v)) continue;
            if (v < low) low = v;
            if (v > high) high = v;
        }
        const palette = options.palette;
        const palCount = palette.length / 3;
        const span = high - low;
        const invSpan = Number.isFinite(span) && Math.abs(span) > 1e-9 ? 1 / span : 1;
        for (let i = 0; i < pixelCount; i++) {
            const off = i * 4;
            if (!Number.isFinite(values[i])) {
                rgba[off] = 6; rgba[off + 1] = 8; rgba[off + 2] = 15; rgba[off + 3] = 255;
                continue;
            }
            const ratio = clamp((values[i] - low) * invSpan, 0, 1);
            const pIdx = Math.floor(ratio * (palCount - 1) + 0.5) * 3;
            rgba[off] = Math.round(palette[pIdx] * 255);
            rgba[off + 1] = Math.round(palette[pIdx + 1] * 255);
            rgba[off + 2] = Math.round(palette[pIdx + 2] * 255);
            rgba[off + 3] = 255;
        }
    }

    if (contoursEnabled) {
        applyContours(values, w, h, interval, thickness, [246, 249, 255], [8, 10, 18], false, rgba);
    }
    return rgba;
}
