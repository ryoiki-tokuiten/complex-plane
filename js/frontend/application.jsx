/** @jsxImportSource preact */
import { render } from 'preact';
import { TopBar, ControlPanel } from './shell/control-panel.jsx';
import { Workspace } from './shell/workspace.jsx';
import { Overlays } from './shell/overlays.jsx';
import { PlaneContextMenu } from './components/plane-context-menu.jsx';
import { Tooltip } from './components/tooltip.jsx';
import { useAppState } from './ui-state.js';
import { themeVariables, themes } from './theme.js';

function Application() {
    const zoomControls = useAppState('canvasZoomControlsEnabled');
    const themeId = useAppState('themeId');
    const theme = themeVariables(themeId);
    const activeTheme = themes.find(t => t.id === themeId);
    const mode = activeTheme?.isLight ? 'light' : 'dark';
    return (
        <div class={`application-root${zoomControls ? ' canvas-zoom-controls-enabled' : ''}`}
            data-theme={themeId}
            data-theme-mode={mode}
            style={theme}>
            <div class="background-container" />
            <TopBar />
            <main class="workbench-main">
                <ControlPanel />
                <Workspace />
            </main>
            <Tooltip />
            <Overlays />
            <PlaneContextMenu theme={theme} />
        </div>
    );
}

export function mountApplication(container) {
    render(<Application />, container);
}
