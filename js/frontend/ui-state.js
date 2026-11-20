import { signal } from '@preact/signals';
import { getStateSignal, mutateState } from '../store/state.js';
import { applyDynamicPlottingPreset, invalidateDynamicPlotting } from '../analysis/dynamic-plotting.js';
import { synchronizeSequenceBindings } from '../analysis/sequence-bindings.js';
import { requestDomainRedraw, requestUiRedraw } from '../rendering/redraw-scheduler.js';

export const useAppState = key => getStateSignal(key).value;

export const controlKeyFromId = id => String(id)
    .replace(/[-_]+([A-Za-z0-9])/g, (_, ch) => ch.toUpperCase())
    .replace(/(\d)([a-z])/g, (_, digit, ch) => `${digit}${ch.toUpperCase()}`);

// Theme modal
export const isThemeModalOpen = signal(false);
export const openThemeModal = () => { isThemeModalOpen.value = true; };
export const closeThemeModal = () => { isThemeModalOpen.value = false; };

// Plane context menu
let openMenuHandler = null;
let closeMenuHandler = null;
export function setPlaneContextMenuHandlers(open, close) {
    openMenuHandler = open;
    closeMenuHandler = close;
    return () => {
        if (openMenuHandler === open) openMenuHandler = null;
        if (closeMenuHandler === close) closeMenuHandler = null;
    };
}
export const openPlaneContextMenu = (event, planeType) => openMenuHandler?.(event, planeType);
export const hidePlaneContextMenu = () => closeMenuHandler?.();

// Tooltip
let tooltip = { visible: false, content: '', x: 0, y: 0, isStatic: false, target: null };
const tooltipSubscribers = new Set();
function publishTooltip(patch) {
    tooltip = { ...tooltip, ...patch };
    tooltipSubscribers.forEach(fn => fn(tooltip));
}
export function subscribeTooltip(subscriber) {
    tooltipSubscribers.add(subscriber);
    subscriber(tooltip);
    return () => tooltipSubscribers.delete(subscriber);
}
export const showDynamicTooltip = (content, x, y, isStatic = false, target = null) =>
    publishTooltip({ visible: true, content: String(content), x, y, isStatic, target });
export const moveStaticTooltip = (x, y, target) => {
    if (tooltip.visible && tooltip.isStatic && tooltip.target === target) publishTooltip({ x, y });
};
export const hideDynamicTooltip = (target = null) => {
    if (target && tooltip.target !== target) return;
    publishTooltip({ visible: false, isStatic: false, target: null });
};

// Riemann surface HUD (single w-plane)
export const riemannSurfaceHud = signal({ visible: false, text: '' });
export function publishRiemannSurfaceHud(patch) {
    riemannSurfaceHud.value = { ...riemannSurfaceHud.peek(), ...patch };
}

// Dynamic plotting studio mutations
function synchronizeBindings(dynamic) {
    if (dynamic.term?.kind === 'expression') {
        dynamic.term.bindings = synchronizeSequenceBindings(dynamic.term.expression, dynamic.term.bindings);
    }
}
export function updateDynamicPlotting(mutator, options = {}) {
    mutateState('dynamicPlotting', dynamic => {
        mutator(dynamic);
        synchronizeBindings(dynamic);
        if (!options.preservePreset) dynamic.preset = 'custom';
    });
    invalidateDynamicPlotting();
    if (options.domainDirty === false) requestUiRedraw();
    else requestDomainRedraw();
}
export function applyDynamicPlottingPresetFromUI(presetId) {
    if (!presetId) return;
    applyDynamicPlottingPreset(presetId);
    mutateState('dynamicPlotting', synchronizeBindings, 'dynamicPlotting.term.bindings');
    requestDomainRedraw();
}
