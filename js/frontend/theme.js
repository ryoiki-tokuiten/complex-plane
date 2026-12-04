import { state } from '../store/state.js';

// Curated & Locked UI Themes
export const themes = [
    { id: "rose", name: "Rosé Pine", desc: "Deepened soho vibes, natural pine and rose.", colors: { bg: '#000000', panel: '#050507', border: '#1E1A2E', text: '#E0DEF4', textMuted: '#908CAA', accent: '#EBBCBA', accentGlow: 'rgba(235,188,186,0.3)', gridPri: '#FB923C', gridSec: '#C084FC', canvasBg: '#000000' } },
    { id: "tide", name: "Tide", desc: "Deep slate with muted teal.", colors: { bg: '#030507', panel: '#070A0D', border: '#1E2732', text: '#E6E6E6', textMuted: '#708291', accent: '#5E8B8B', accentGlow: 'rgba(94,139,139,0.3)', gridPri: '#5E8B8B', gridSec: '#826859', canvasBg: '#000000' } },
    { id: "sage", name: "Sage", desc: "Muted forest green — calm and soft.", colors: { bg: '#030604', panel: '#070B08', border: '#1E2922', text: '#E0E6E2', textMuted: '#89998F', accent: '#8B9E77', accentGlow: 'rgba(139,158,119,0.3)', gridPri: '#8B9E77', gridSec: '#6F8091', canvasBg: '#000000' } },
    { id: "caffeine", name: "Caffeine", desc: "Warm coffee tones — cream and espresso.", colors: { bg: '#060403', panel: '#0B0807', border: '#2B221E', text: '#E8DCD1', textMuted: '#A69285', accent: '#D4A373', accentGlow: 'rgba(212,163,115,0.3)', gridPri: '#D4A373', gridSec: '#8A6F62', canvasBg: '#000000' } },
    { id: "gradient", name: "Gradient", desc: "Original app theme, deep obsidian and vivid accents.", colors: { bg: '#040510', panel: '#080918', border: 'rgba(128, 137, 255, 0.3)', text: '#e0e4ff', textMuted: '#a0a8d8', accent: '#a78bfa', accentGlow: 'rgba(160, 170, 255, 0.7)', gridPri: '#FB923C', gridSec: '#C084FC', canvasBg: '#000000' } },
    {
        id: "snow_storm",
        name: "Snow Storm",
        desc: "Nord snow storm — frosty slate and cool whites.",
        isLight: true,
        colors: {
            bg: '#E5E9F0',
            panel: '#ECEFF4',
            border: '#D8DEE9',
            text: '#2E3440',
            textMuted: '#4C566A',
            accent: '#5E81AC',
            accentGlow: 'rgba(94, 129, 172, 0.28)',
            gridPri: '#5E81AC',
            gridSec: '#88C0D0',
            canvasBg: '#ECEFF4',
            canvasText: '#2E3440',
            canvasAxes: 'rgba(46, 52, 64, 0.55)',
            gridMinor: 'rgba(46, 52, 64, 0.05)',
            gridMajor: 'rgba(46, 52, 64, 0.13)'
        }
    }
];

const hexToRgbTuple = hex => {
    if (typeof hex !== 'string' || !/^#[0-9a-f]{6}$/i.test(hex)) return [128, 128, 128];
    return [
        parseInt(hex.slice(1, 3), 16),
        parseInt(hex.slice(3, 5), 16),
        parseInt(hex.slice(5, 7), 16)
    ];
};

const hexToRgbStr = hex => hexToRgbTuple(hex).join(', ');

const relativeLuminance = hex => {
    const [r, g, b] = hexToRgbTuple(hex).map(channel => {
        const s = channel / 255;
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

const THEME_PREFERENCES_KEY = 'complex-plane-theme-preferences';
const isHexColor = value => typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value);
const canvasColor = (themeId, key, fallback) => themes.find(theme => theme.id === themeId)?.colors?.[key] || fallback;

export function loadThemePreferences() {
    if (typeof localStorage === 'undefined') return;
    const serialized = localStorage.getItem(THEME_PREFERENCES_KEY);
    if (serialized === null) return;
    const saved = JSON.parse(serialized);
    if (!saved || typeof saved !== 'object') return;
    if (!themes.some(theme => theme.id === saved.themeId)) {
        state.themeId = themes[0].id;
        return;
    }
    state.themeId = saved.themeId;
    if (isHexColor(saved.gridColor1)) state.gridColor1 = saved.gridColor1;
    if (isHexColor(saved.gridColor2)) state.gridColor2 = saved.gridColor2;
}

export function persistThemePreferences() {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(THEME_PREFERENCES_KEY, JSON.stringify({
        themeId: state.themeId,
        gridColor1: state.gridColor1,
        gridColor2: state.gridColor2
    }));
}

export function applyTheme(themeId, { preserveGridColors = false } = {}) {
    const theme = themes.find(t => t.id === themeId);
    if (!theme) throw new Error(`Unknown theme: ${themeId}.`);
    state.themeId = themeId;
    if (!preserveGridColors) {
        state.gridColor1 = theme.colors.gridPri;
        state.gridColor2 = theme.colors.gridSec;
    }
}

export function getCanvasBackgroundColor(themeId = state.themeId) {
    return canvasColor(themeId, 'canvasBg', '#000000');
}

export function getCanvasTextColor(themeId = state.themeId) {
    return canvasColor(themeId, 'canvasText', '#d0d7e2');
}

export function getCanvasAxesColor(themeId = state.themeId) {
    return canvasColor(themeId, 'canvasAxes', 'rgba(130, 130, 180, 0.8)');
}

export function getCanvasGridColors(themeId = state.themeId) {
    const theme = themes.find(t => t.id === themeId);
    return {
        minorColor: theme?.colors?.gridMinor || 'rgba(128, 137, 255, 0.04)',
        majorColor: theme?.colors?.gridMajor || 'rgba(128, 137, 255, 0.12)'
    };
}

export function themeVariables(themeId) {
    const theme = themes.find(candidate => candidate.id === themeId);
    if (!theme) throw new Error(`Unknown theme: ${themeId}.`);
    const isLight = !!theme.isLight;
    const { bg, panel, border, text, textMuted, accent, accentGlow } = theme.colors;
    const accentLum = relativeLuminance(accent);
    const accentFg = accentLum > 0.36 ? '#111113' : '#FAFAFA';
    const panelSolid = `color-mix(in srgb, ${panel} 100%, ${bg})`;
    const surfaceRaised = isLight
        ? `color-mix(in srgb, ${panel} 52%, #ffffff)`
        : `color-mix(in srgb, ${panelSolid} 90%, ${text} 10%)`;
    const surfaceHover = isLight
        ? `color-mix(in srgb, ${text} 6%, ${panel})`
        : `color-mix(in srgb, ${text} 8%, ${panelSolid})`;
    const surfaceSubtle = isLight
        ? `color-mix(in srgb, ${bg} 65%, ${panel})`
        : `color-mix(in srgb, ${bg} 62%, ${panelSolid})`;
    const surfaceOverlay = isLight
        ? `color-mix(in srgb, #ffffff 90%, ${panel})`
        : `color-mix(in srgb, ${panelSolid} 94%, ${bg})`;
    const hairline = isLight
        ? `color-mix(in srgb, ${text} 12%, transparent)`
        : `color-mix(in srgb, ${text} 10%, transparent)`;
    const hairlineStrong = isLight
        ? `color-mix(in srgb, ${text} 22%, transparent)`
        : `color-mix(in srgb, ${text} 20%, transparent)`;
    const textSecondary = isLight
        ? `color-mix(in srgb, ${text} 74%, ${textMuted})`
        : `color-mix(in srgb, ${text} 56%, ${textMuted})`;
    const textMutedSafe = isLight
        ? `color-mix(in srgb, ${text} 56%, ${textMuted})`
        : `color-mix(in srgb, ${text} 26%, ${textMuted})`;
    const arrowHex = encodeURIComponent(isLight ? text : textMuted);
    const selectArrow = `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='${arrowHex}' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpolyline points='6 9 12 15 18 9'/%3E%3C/svg%3E")`;

    return {
        '--bg-color': bg,
        '--bg-color-rgb': hexToRgbStr(bg),
        '--card-bg-color': panelSolid,
        '--surface-panel': panelSolid,
        '--surface-raised': surfaceRaised,
        '--surface-hover': surfaceHover,
        '--surface-subtle': surfaceSubtle,
        '--surface-overlay': surfaceOverlay,
        '--border-color': hairline,
        '--border-strong': hairlineStrong,
        '--theme-raw-border': border,
        '--text-color': text,
        '--text-secondary-color': textSecondary,
        '--text-muted-color': textMutedSafe,
        '--accent': accent,
        '--accent-fg': accentFg,
        '--accent-subtle': isLight
            ? `color-mix(in srgb, ${accent} 13%, transparent)`
            : `color-mix(in srgb, ${accent} 14%, transparent)`,
        '--accent-border': isLight
            ? `color-mix(in srgb, ${accent} 44%, transparent)`
            : `color-mix(in srgb, ${accent} 40%, transparent)`,
        '--accent-purple': accent,
        '--accent-purple-dark': accent,
        '--glow-color': accentGlow,
        '--semantic-positive': isLight ? '#16a34a' : '#4cc38a',
        '--semantic-negative': isLight ? '#dc2626' : '#e5484d',
        '--semantic-warning': isLight ? '#b45309' : '#d99b38',
        '--canvas-bg-color': theme?.colors?.canvasBg || '#000000',
        '--canvas-text-color': theme?.colors?.canvasText || '#d0d7e2',
        '--panel-inset-bg': surfaceSubtle,
        '--overlay-glass-bg': surfaceOverlay,
        '--overlay-glass-border': hairlineStrong,
        '--select-arrow': selectArrow,
        '--shadow-sm': isLight ? '0 1px 2px rgba(0, 0, 0, 0.05)' : 'none',
        '--shadow-float': isLight ? '0 8px 24px rgba(0, 0, 0, 0.08)' : '0 12px 32px rgba(0, 0, 0, 0.42)',
        '--inset-highlight': isLight ? 'none' : 'inset 0 1px 0 rgba(255, 255, 255, 0.08)'
    };
}
