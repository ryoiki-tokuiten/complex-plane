import { computed, signal } from '@preact/signals';
import { state, subscribeState } from '../store/state.js';
import { setupVisualParameters } from '../utils/dom-utils.js';
import { requestDomainRedraw } from '../rendering/redraw-scheduler.js';

const GAP = 24, MIN_W = 220, MIN_H = 180, MAX_W = 2560, MAX_H = 2000, SNAP = 28;
const STORAGE_PREFIX = 'complex_panelLayout_';
const LAYOUT_VERSION = 'v8';
const NORMAL_PANELS = ['z_plane_column', 'w_plane_column', 'graph_column'];

const layout = signal({});
const edgePanel = signal(null);
const workspaceSize = signal({ width: 0, height: 0 });
const activePanel = signal(null);
export const snapIndicator = signal(null);

let workspace = null, resizeObserver = null, stopLayoutEffect = null;
let layoutKey = '', zIndex = 10, redrawFrame = null;

const px = v => `${Math.round(v)}px`;
const num = v => Number.parseFloat(v) || 0;
const rect = (l, t, w, h) => ({ left: px(l), top: px(t), width: px(w), height: px(h) });
const vertical = () => Boolean(state.verticalLayoutEnabled);
const mode = () => state.laplaceModeEnabled ? 'laplace' : state.realPlotsEnabled ? 'real_plots' : 'normal';
const storageKey = () => `${STORAGE_PREFIX}${mode()}_${vertical() ? 'vert' : 'horiz'}_${LAYOUT_VERSION}`;

const panelSize = (w, h) => ({
    width: Math.max(MIN_W, vertical() ? w : Math.floor((Math.max(480, w) - GAP) / 2)),
    height: Math.max(MIN_H, vertical() ? Math.floor((Math.max(400, h) - GAP) / 2) : h)
});

function visiblePanelIds() {
    const c2d = state.show2DContourPlot ? ['contour_2d_column'] : [];
    if (state.realPlotsEnabled) return ['real_plots_column', ...c2d];
    if (state.laplaceModeEnabled) {
        return ['z_plane_column', 'w_plane_column', 'fourier_3d_column', 'laplace_com_column', 'laplace_spectrum_column', 'laplace_3d_column', ...c2d];
    }
    return ['z_plane_column', 'w_plane_column', ...(state.graphViewEnabled ? ['graph_column'] : []), ...c2d];
}

function computeNormalModeLayout(width, height) {
    const s = panelSize(width, height);
    return Object.fromEntries(NORMAL_PANELS.map((id, i) => [id, rect(
        vertical() ? 0 : i * (s.width + GAP), vertical() ? i * (s.height + GAP) : 0, s.width, s.height
    )]));
}

function computeRealPlotsLayout(width, height) {
    if (!state.show2DContourPlot) return { real_plots_column: rect(0, 0, Math.max(300, width), Math.max(300, height)) };
    const s = panelSize(width, height);
    return {
        real_plots_column: rect(0, 0, s.width, s.height),
        contour_2d_column: vertical() ? rect(0, s.height + GAP, s.width, s.height) : rect(s.width + GAP, 0, s.width, s.height)
    };
}

function computeLaplaceModeLayout(width, height) {
    if (vertical()) {
        const pw = Math.max(MIN_W, width), ph = Math.max(MIN_H, Math.floor((Math.max(400, height) - GAP) / 2));
        const hw = Math.max(MIN_W, Math.floor((pw - GAP) / 2));
        const r3 = Math.max(340, Math.floor(ph * 0.85)), r4 = Math.max(280, Math.floor(ph * 0.7)), r5 = Math.max(500, Math.floor(ph * 1.4));
        const t2 = ph + GAP, t3 = t2 + ph + GAP, t4 = t3 + r3 + GAP, t5 = t4 + r4 + GAP;
        return {
            z_plane_column: rect(0, 0, pw, ph), w_plane_column: rect(0, t2, pw, ph),
            fourier_3d_column: rect(0, t3, pw, r3), laplace_com_column: rect(0, t4, hw, r4),
            laplace_spectrum_column: rect(hw + GAP, t4, hw, r4), laplace_3d_column: rect(0, t5, pw, r5)
        };
    }
    const track = Math.max(460, Math.floor((Math.max(800, width) - GAP) / 2)), comb = track * 2 + GAP;
    const sh = Math.max(480, height), r2 = Math.max(380, Math.floor(sh * 0.75)), r3 = Math.max(340, Math.floor(sh * 0.6));
    const t2 = sh + GAP, t3 = t2 + r2 + GAP;
    return {
        z_plane_column: rect(0, 0, track, sh), w_plane_column: rect(track + GAP, 0, track, sh),
        fourier_3d_column: rect(0, t2, comb, r2), laplace_com_column: rect(0, t3, track, r3),
        laplace_spectrum_column: rect(track + GAP, t3, track, r3),
        laplace_3d_column: rect(comb + GAP, 0, Math.max(680, track), Math.max(700, t3 + r3))
    };
}

function nextSlot(panels, w, h) {
    const vals = Object.values(panels);
    if (!vals.length) return rect(0, 0, w, h);
    let right = 0, bottom = 0, top = Infinity;
    for (const p of vals) {
        right = Math.max(right, num(p.left) + (num(p.width) || w));
        bottom = Math.max(bottom, num(p.top) + (num(p.height) || h));
        top = Math.min(top, num(p.top));
    }
    return vertical() ? rect(0, bottom + GAP, w, h) : rect(right + GAP, top, w, h);
}

function compactAxis(boxes, axis) {
    const isX = axis === 'x';
    const [pos, end, size, oPos, oEnd] = isX
        ? ['left', 'right', 'width', 'top', 'bottom']
        : ['top', 'bottom', 'height', 'left', 'right'];
    boxes.sort((a, b) => a[pos] - b[pos] || a[oPos] - b[oPos]);
    for (const b of boxes) {
        let barrier = 0;
        for (const o of boxes) {
            if (o === b) continue;
            if (Math.min(b[oEnd], o[oEnd]) - Math.max(b[oPos], o[oPos]) > 0 && o[end] <= b[pos] + GAP) {
                barrier = Math.max(barrier, o[end] + GAP);
            }
        }
        if (barrier < b[pos]) { b[pos] = barrier; b[end] = barrier + b[size]; }
    }
}

function resolvePanelCollisions(panels, activeId = null) {
    const result = Object.fromEntries(Object.entries(panels).map(([id, p]) => [id, { ...p }]));
    const boxes = Object.entries(result).map(([id, p]) => {
        const left = num(p.left), top = num(p.top), width = num(p.width) || 500, height = num(p.height) || 400;
        return { id, left, top, width, height, right: left + width, bottom: top + height };
    });
    const pushAway = (pusher, target, forceY) => {
        const ox = Math.min(pusher.right, target.right) - Math.max(pusher.left, target.left);
        const oy = Math.min(pusher.bottom, target.bottom) - Math.max(pusher.top, target.top);
        if (ox <= 0 || oy <= 0) return false;
        if (forceY || (ox > oy && (vertical() || target.top >= pusher.top + Math.floor(pusher.height * 0.4)))) {
            target.top = pusher.bottom + GAP; target.bottom = target.top + target.height;
        } else {
            target.left = pusher.right + GAP; target.right = target.left + target.width;
        }
        return true;
    };
    for (let pass = 0; pass < 8; pass++) {
        let moved = false;
        const active = activeId ? boxes.find(b => b.id === activeId) : null;
        if (active) for (const o of boxes) if (o !== active && pushAway(active, o, false)) moved = true;
        for (let i = 0; i < boxes.length; i++) {
            for (let j = i + 1; j < boxes.length; j++) {
                let a = boxes[i], b = boxes[j];
                if (active && (a === active || b === active)) continue;
                if (vertical() ? a.top > b.top : (a.left > b.left || (a.left === b.left && a.top > b.top))) [a, b] = [b, a];
                if (pushAway(a, b, vertical())) moved = true;
            }
        }
        if (!moved) break;
    }
    if (!vertical()) compactAxis(boxes, 'x');
    compactAxis(boxes, 'y');
    for (const b of boxes) { result[b.id].left = px(b.left); result[b.id].top = px(b.top); }
    return result;
}

function triggerRedraw() {
    if (redrawFrame !== null) return;
    redrawFrame = requestAnimationFrame(() => {
        redrawFrame = null;
        setupVisualParameters(false, false);
        requestDomainRedraw(true);
    });
}

export function refreshPanelLayout(force = false) {
    if (!workspace || activePanel.peek()) return;
    const ids = visiblePanelIds();
    const nextKey = `${storageKey()}:${[...ids].sort().join(',')}`;
    if (!force && nextKey === layoutKey) return;
    layoutKey = nextKey;
    const w = workspace.clientWidth || window.innerWidth, h = workspace.clientHeight || window.innerHeight;
    const defaults = state.realPlotsEnabled ? computeRealPlotsLayout(w, h)
        : state.laplaceModeEnabled ? computeLaplaceModeLayout(w, h) : computeNormalModeLayout(w, h);
    const rawSaved = localStorage.getItem(storageKey());
    const saved = rawSaved ? JSON.parse(rawSaved) : {};
    const sz = panelSize(w, h);
    const next = {};
    for (const id of ids) next[id] = saved[id] || defaults[id] || nextSlot(next, sz.width, sz.height);
    layout.value = resolvePanelCollisions(next);
    triggerRedraw();
}

export function attachWorkspace(el) {
    if (workspace === el) return;
    resizeObserver?.disconnect();
    workspace = el;
    if (!workspace) return;
    workspaceSize.value = { width: workspace.clientWidth, height: workspace.clientHeight };
    resizeObserver = new ResizeObserver(() => {
        workspaceSize.value = { width: workspace.clientWidth, height: workspace.clientHeight };
        refreshPanelLayout(true);
    });
    resizeObserver.observe(workspace);
    refreshPanelLayout(true);
}

export function getPanelProps(id) {
    const active = activePanel.value;
    return {
        style: layout.value[id],
        dragging: active?.id === id && active.kind === 'move',
        resizing: active?.id === id && active.kind === 'resize',
        edgeVisible: edgePanel.value === id,
        onPointerDown: e => {
            if (e.button === 0 && layout.peek()[id]) layout.value = { ...layout.peek(), [id]: { ...layout.peek()[id], zIndex: ++zIndex } };
        },
        onPointerMove: e => {
            if (activePanel.peek()) return;
            const r = e.currentTarget.getBoundingClientRect();
            edgePanel.value = r.right - e.clientX < 60 || r.bottom - e.clientY < 60 ? id : null;
        },
        onPointerLeave: () => { if (edgePanel.peek() === id) edgePanel.value = null; }
    };
}

export const workspaceExtent = computed(() => {
    let w = 0, h = 0;
    for (const p of Object.values(layout.value)) {
        w = Math.max(w, num(p.left) + num(p.width));
        h = Math.max(h, num(p.top) + num(p.height));
    }
    const b = workspaceSize.value;
    if (activePanel.value) return { width: px(w + 4000), height: px(h + 4000) };
    return { width: w > b.width ? px(w + GAP) : '0px', height: h > b.height ? px(h + GAP) : '0px' };
});

function calculateSnap(id, panels, left, top) {
    const w = num(panels[id].width) || 500, h = num(panels[id].height) || 400;
    const xs = [0], ys = [0];
    for (const [oid, o] of Object.entries(panels)) {
        if (oid === id) continue;
        const ol = num(o.left), ot = num(o.top);
        xs.push(ol + num(o.width) + GAP, ol - w - GAP, ol);
        ys.push(ot + num(o.height) + GAP, ot - h - GAP, ot);
    }
    const nearest = (val, cands) => {
        let best = val, dist = SNAP + 1;
        for (const c of cands) { const d = Math.abs(c - val); if (c >= 0 && d <= SNAP && d < dist) { best = c; dist = d; } }
        return best;
    };
    const sl = nearest(left, xs), st = nearest(top, ys);
    return sl !== left || st !== top ? { left: px(sl), top: px(st), width: px(w), height: px(h) } : null;
}

function applyInteraction(s) {
    const dx = s.clientX - s.x + ((workspace?.scrollLeft || 0) - s.scrollLeft);
    const dy = s.clientY - s.y + ((workspace?.scrollTop || 0) - s.scrollTop);
    const panel = layout.peek()[s.id];
    const geom = s.kind === 'resize'
        ? { width: px(Math.max(MIN_W, Math.min(MAX_W, s.width + dx))), height: px(Math.max(MIN_H, Math.min(MAX_H, s.height + dy))) }
        : { left: px(Math.max(0, s.left + dx)), top: px(Math.max(0, s.top + dy)) };
    const next = { ...layout.peek(), [s.id]: { ...panel, ...geom } };
    layout.value = next;
    snapIndicator.value = s.kind === 'move' ? calculateSnap(s.id, next, num(geom.left), num(geom.top)) : null;
    triggerRedraw();
}

function autoScroll(s) {
    if (activePanel.peek()?.id !== s.id || s.kind !== 'move') return;
    const r = workspace.getBoundingClientRect();
    const dx = s.clientX < r.left + 45 && workspace.scrollLeft > 0 ? -12 : s.clientX > r.right - 45 ? 12 : 0;
    const dy = s.clientY < r.top + 45 && workspace.scrollTop > 0 ? -12 : s.clientY > r.bottom - 45 ? 12 : 0;
    if (dx || dy) { workspace.scrollLeft += dx; workspace.scrollTop += dy; applyInteraction(s); }
    s.frame = requestAnimationFrame(() => autoScroll(s));
}

export function beginPanelInteraction(id, kind, event) {
    if (event.button !== 0) return null;
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    const panel = layout.peek()[id];
    if (!panel) return null;
    activePanel.value = { id, kind };
    edgePanel.value = id;
    layout.value = { ...layout.peek(), [id]: { ...panel, zIndex: ++zIndex } };
    const s = {
        id, kind, x: event.clientX, y: event.clientY, clientX: event.clientX, clientY: event.clientY,
        left: num(panel.left), top: num(panel.top), width: num(panel.width), height: num(panel.height),
        scrollLeft: workspace?.scrollLeft || 0, scrollTop: workspace?.scrollTop || 0, frame: null
    };
    if (kind === 'move') s.frame = requestAnimationFrame(() => autoScroll(s));
    return s;
}

export function movePanelInteraction(s, event) {
    if (!s || activePanel.peek()?.id !== s.id) return;
    event.preventDefault();
    s.clientX = event.clientX; s.clientY = event.clientY;
    applyInteraction(s);
}

export function endPanelInteraction(s) {
    if (!s) return;
    if (s.frame !== null) cancelAnimationFrame(s.frame);
    let next = layout.peek();
    const snap = snapIndicator.peek();
    if (s.kind === 'move' && snap) next = { ...next, [s.id]: { ...next[s.id], left: snap.left, top: snap.top } };
    layout.value = resolvePanelCollisions(next, s.id);
    activePanel.value = edgePanel.value = snapIndicator.value = null;
    const saved = Object.fromEntries(Object.entries(layout.peek()).map(([id, p]) => [id, { left: p.left, top: p.top, width: p.width, height: p.height }]));
    localStorage.setItem(storageKey(), JSON.stringify(saved));
    triggerRedraw();
    window.dispatchEvent(new Event('resize'));
}

export function resetAllPanelLayouts() {
    for (let i = localStorage.length - 1; i >= 0; i--) {
        const k = localStorage.key(i);
        if (k?.startsWith(STORAGE_PREFIX)) localStorage.removeItem(k);
    }
    layoutKey = '';
    refreshPanelLayout(true);
    window.dispatchEvent(new Event('resize'));
}

export function initPanelLayoutManager() {
    if (!stopLayoutEffect) {
        stopLayoutEffect = subscribeState(() => refreshPanelLayout(true), [
            'laplaceModeEnabled', 'laplaceHide3DSurface', 'laplaceShowSpectrum', 'laplaceShowComGraph',
            'laplaceShowFourier3D', 'realPlotsEnabled', 'show2DContourPlot', 'riemannSurfaceEnabled', 'graphViewEnabled'
        ]);
    }
}
