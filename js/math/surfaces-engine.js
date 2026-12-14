/**
 * Pure JS surface, mesh, fold, domain-coloring, and CPU contour rendering engine.
 * Replaces image_mesh.c, fold.c, heightfield.c, and domain.c.
 */

import { LIMITS } from '../constants/numerical.js';
import {
    requireFiniteComplex, requireFiniteRange, requireIntIn, requirePosNum
} from '../utils/numeric-contracts.js';
import { compileMapEvaluator } from './map-evaluator.js';
import { adaptiveSampleCurve } from './geometry-engine.js';

const SURF = LIMITS.surface;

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

    const bx = requireFiniteRange([options.bounds?.x0, options.bounds?.x1], 'Native image-mesh x bounds');
    const by = requireFiniteRange([options.bounds?.y0, options.bounds?.y1], 'Native image-mesh y bounds');
    const viewXMin = bx[0], viewXMax = bx[1];
    const viewYMin = by[0], viewYMax = by[1];
    const evalPt = compileMapEvaluator(options.mapOptions);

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
        const zRe = srcC.re + (u * 2 - 1) * srcW * 0.5;
        const zIm = srcC.im - (v * 2 - 1) * srcH * 0.5;
        if (evalPt(zRe, zIm, tmp) && Number.isFinite(tmp[0]) && Number.isFinite(tmp[1])) {
            sx = (tmp[0] - viewXMin) * invXSpan - 1;
            sy = (tmp[1] - viewYMin) * invYSpan - 1;
            ok = Number.isFinite(sx) && Number.isFinite(sy);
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
