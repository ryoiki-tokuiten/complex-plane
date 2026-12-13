import { defineConfig } from 'vite';
import { spawn, spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';

// Ask switcheroo-control for the OS's offload settings before starting
// Chromium. The WebGL context cannot move an existing browser to another GPU.
export function graphicsLaunch() {
  const env = { ...process.env };
  let device;
  if (process.platform === 'linux' && !env.DRI_PRIME && !env.__NV_PRIME_RENDER_OFFLOAD) {
    const service = 'net.hadess.SwitcherooControl';
    const result = spawnSync('busctl', [
      '--system', '--json=short', 'get-property', service,
      '/net/hadess/SwitcherooControl', service, 'GPUs'
    ], { encoding: 'utf8', timeout: 1500 });
    if (result.status === 0) {
      const adapters = JSON.parse(result.stdout).data;
      if (!adapters.some(gpu => gpu.Default?.data && gpu.Discrete?.data)) {
        device = adapters.find(gpu => gpu.Discrete?.data);
      }
      const settings = device?.Environment?.data ?? [];
      for (let i = 0; i + 1 < settings.length; i += 2) {
        env[settings[i]] ??= settings[i+1];
      }
    }
  }
  // Headless EGL on hybrid NVIDIA systems can bind the display GPU even
  // with PRIME enabled. ANGLE's Vulkan backend honors OS device selection.
  const nvidia = env.__NV_PRIME_RENDER_OFFLOAD === '1';
  const args = ['--enable-gpu'];
  if (process.platform === 'linux') args.push(nvidia ? '--use-angle=vulkan' : '--use-angle=gl');
  if (nvidia && env.DISPLAY) args.push('--ozone-platform=x11');
  return { env, args, name: device?.Name?.data, nvidia };
}

export default defineConfig({
  base: '/complex-plane/',
  plugins: [{
    name: 'local-gpu-browser',
    apply: 'serve',
    configureServer(server) {
      if (process.platform !== 'linux' || process.env.BROWSER) return;
      const openDefault = server.openBrowser;
      server.openBrowser = () => {
        const { env, args, name, nvidia } = graphicsLaunch();
        const browser = (name || nvidia || env.DRI_PRIME) && ['google-chrome', 'chromium', 'chromium-browser'].find(
          command => spawnSync('which', [command], { stdio: 'ignore' }).status === 0
        );
        const base = server.resolvedUrls?.local[0] ?? server.resolvedUrls?.network[0];
        if (!browser || !base) return openDefault();
        const { open } = server.config.server;
        const url = new URL(typeof open === 'string' ? open : base, base);
        if (!['http:', 'https:'].includes(url.protocol)) throw Error('Invalid local app URL');
        // Isolate the app from a browser already running on the integrated GPU.
        const profile = join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'complex-plane', 'browser');
        if (name) server.config.logger.info('Requesting ' + name);
        const child = spawn(browser, [
          ...args, '--no-first-run', '--no-default-browser-check', '--user-data-dir=' + profile, '--app=' + url.href
        ], { env, detached: true, stdio: 'ignore' });
        child.on('error', err => server.config.logger.error(err.message));
        child.unref();
      };
    }
  }],
  worker: {
    format: 'es'
  },
  server: {
    host: '0.0.0.0',
    port: 3000,
    watch: {
      ignored: ['**/.cache/**', '**/dist/**']
    }
  }
});
