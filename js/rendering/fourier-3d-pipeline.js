import * as THREE from 'three';
import { state, context } from '../store/state.js';
import {
    addCanvasTextSprite, addThreeLineSegments, addThreePointCloud,
    appendPolylineSegments, clearThreeGroup, createOrthographicSceneHost, scaleSignedOutput
} from './three-utils.js';
import { computeCenterOfMassFrequencySweep } from '../analysis/laplace-transform.js';

const INPUT_AXIS_HALF = 4.4;
const OUTPUT_AXIS_HALF = 2.05;
const STACK_X_SPACING = 11.0;
const STACK_Z_SPACING = 7.5;
let activeRenderer = null;

const lerp = (a, b, t) => a + (b - a) * t;
const addLabel = (group, text, pos, opts = {}) => addCanvasTextSprite(THREE, group, text, pos, {
    color: opts.color || 'rgba(235, 239, 250, 0.95)',
    fontSize: opts.fontSize || 40,
    weight: opts.weight || 600,
    shadowColor: 'rgba(0, 0, 0, 0.75)',
    shadowBlur: 12,
    height: opts.height || (opts.scale ? opts.scale[1] : 0.35)
});

function getDecomposedFrequencies() {
    const count = Math.max(1, Math.min(16, state.fourier3DParallelGraphs || 4));
    const baseFreq = Math.max(0.2, Math.abs(state.laplaceFrequency || 1.0));
    const duration = Math.max(0.5, state.laplaceTimeWindow || 4.0);
    const freqs = [];
    if (Array.isArray(state.laplaceSpectrum) && state.laplaceSpectrum.length > 1) {
        const sorted = [...state.laplaceSpectrum]
            .filter(pt => pt.k > 0 && (pt.magnitude || 0) > 1e-3)
            .sort((a, b) => (b.magnitude || 0) - (a.magnitude || 0));
        for (const pt of sorted) {
            const f = pt.k / duration;
            if (f >= 0.1 && f <= 30.0 && !freqs.some(e => Math.abs(e - f) < 0.25)) {
                freqs.push(f);
                if (freqs.length >= count) break;
            }
        }
    }
    for (let mult = 1; freqs.length < count; mult++) {
        const f = mult * baseFreq;
        if (!freqs.some(e => Math.abs(e - f) < 0.25)) freqs.push(f);
    }
    return freqs.sort((a, b) => a - b).slice(0, count);
}

class Fourier3DPipelineRenderer {
    constructor(container) {
        this.container = container;
        Object.assign(this, createOrthographicSceneHost(container, {
            cameraBounds: [-18, 18, 11, -11, 0.08, 10000],
            cameraTarget: [0, 0, 0],
            cameraOffset: [6.7, 4.9, 6.5],
            cameraDistance: 2500,
            getSize: () => ({ width: container.clientWidth || window.innerWidth || 1, height: container.clientHeight || window.innerHeight || 1 }),
            getFrustum: aspect => ({ halfHeight: 12, halfWidth: 12 * aspect }),
            render: () => this.render()
        }));
        this.resize();
    }

    render() {
        clearThreeGroup(this.contentGroup);
        const duration = Math.max(0.5, state.laplaceTimeWindow || 4.0);
        const sampleCount = Math.max(32, state.laplaceSamples || 1024);
        const sigma = Number.isFinite(state.laplaceSigma) ? state.laplaceSigma : 0;
        const progress = Math.max(0, Math.min(1, state.laplaceAnimationTime ?? 1.0));
        const frequencies = getDecomposedFrequencies();
        const maxFreq = Math.max(8.0, (frequencies[frequencies.length - 1] || 4.0) * 1.5);
        const centerIndex = frequencies.length * 0.5;
        const windingFreqHz = Math.abs(state.laplaceOmega || 1.0) / (2 * Math.PI);
        const [stackX1, stackX2, stackX3] = [-STACK_X_SPACING, 0, STACK_X_SPACING];

        let maxWavePeak = 1e-4, maxComPeak = 1e-4;
        const constituentSignals = [];
        const constituentSweeps = frequencies.map(freq => {
            const sig = Array.from({ length: sampleCount }, (_, i) => {
                const t = (i / (sampleCount - 1)) * duration;
                const value = Math.cos(2 * Math.PI * freq * t);
                maxWavePeak = Math.max(maxWavePeak, Math.abs(value * Math.exp(-sigma * t)));
                return { t, value };
            });
            constituentSignals.push(sig);
            const sweep = computeCenterOfMassFrequencySweep(sig, { sigma, minFreq: 0, maxFreq, steps: 200 });
            sweep.forEach(pt => { maxComPeak = Math.max(maxComPeak, Math.abs(pt.real), Math.abs(pt.imag)); });
            return sweep;
        });

        let activeSumSignal = state.laplaceTimeDomainSignal;
        if (!Array.isArray(activeSumSignal) || activeSumSignal.length < 2) {
            activeSumSignal = Array.from({ length: sampleCount }, (_, i) => ({
                t: (i / (sampleCount - 1)) * duration,
                value: constituentSignals.reduce((acc, s) => acc + s[i].value, 0)
            }));
        }
        activeSumSignal.forEach(pt => { maxWavePeak = Math.max(maxWavePeak, Math.abs(pt.value)); });
        const sumComSweep = computeCenterOfMassFrequencySweep(activeSumSignal, { sigma, minFreq: 0, maxFreq, steps: 200 });
        sumComSweep.forEach(pt => { maxComPeak = Math.max(maxComPeak, Math.abs(pt.real), Math.abs(pt.imag)); });

        const scaleWaveY = v => scaleSignedOutput(v, maxWavePeak, OUTPUT_AXIS_HALF * 0.82, 0);
        const scaleComY = v => scaleSignedOutput(v, maxComPeak, OUTPUT_AXIS_HALF * 0.82, 0);

        const layers = { axes: [], grids: [], ticks: [], wave: [], comX: [], comY: [], sumWave: [], sumComX: [], sumComY: [], peakLines: [] };
        const cursors = [], peakMarkers = [];

        const headerZ = -centerIndex * STACK_Z_SPACING - 2.8;
        [
            [stackX1, 'Stack 1: Time Domain Signal g(t)', 'x: Time t (s)  |  y: Amplitude g(t)', 'rgba(255, 222, 124, 0.98)'],
            [stackX2, 'Stack 2: x-coordinate of Center of Mass', 'x: Frequency f (Hz)  |  y: Re[COM](f)', 'rgba(255, 120, 180, 0.98)'],
            [stackX3, 'Stack 3: y-coordinate of Center of Mass', 'x: Frequency f (Hz)  |  y: Im[COM](f)', 'rgba(122, 219, 236, 0.98)']
        ].forEach(([x, title, sub, color]) => {
            addLabel(this.contentGroup, title, new THREE.Vector3(x, OUTPUT_AXIS_HALF + 1.4, headerZ), { color, height: 0.48, fontSize: 44 });
            addLabel(this.contentGroup, sub, new THREE.Vector3(x, OUTPUT_AXIS_HALF + 0.85, headerZ), { color: 'rgba(200, 215, 245, 0.78)', height: 0.28, fontSize: 32 });
        });

        const buildFrame = (cx, z, xMinL, xMidL, xMaxL, yTopL, yUnit) => {
            const x0 = cx - INPUT_AXIS_HALF, x1 = cx + INPUT_AXIS_HALF, y0 = -OUTPUT_AXIS_HALF, y1 = OUTPUT_AXIS_HALF;
            layers.axes.push([new THREE.Vector3(x0, 0, z), new THREE.Vector3(x1, 0, z)], [new THREE.Vector3(x0, y0, z), new THREE.Vector3(x0, y1, z)]);
            for (let i = 0; i <= 6; i++) {
                const gx = lerp(x0, x1, i / 6);
                layers.grids.push([new THREE.Vector3(gx, y0, z), new THREE.Vector3(gx, y1, z)]);
                layers.ticks.push([new THREE.Vector3(gx, -0.08, z), new THREE.Vector3(gx, 0.08, z)]);
            }
            [-1, -0.5, 0.5, 1].forEach(r => layers.grids.push([new THREE.Vector3(x0, r * y1, z), new THREE.Vector3(x1, r * y1, z)]));
            addLabel(this.contentGroup, xMinL, new THREE.Vector3(x0, y0 - 0.28, z), { color: 'rgba(174, 184, 204, 0.82)', height: 0.22, fontSize: 30 });
            addLabel(this.contentGroup, xMidL, new THREE.Vector3(cx, y0 - 0.28, z), { color: 'rgba(220, 230, 250, 0.88)', height: 0.26, fontSize: 34 });
            addLabel(this.contentGroup, xMaxL, new THREE.Vector3(x1, y0 - 0.28, z), { color: 'rgba(174, 184, 204, 0.82)', height: 0.22, fontSize: 30 });
            addLabel(this.contentGroup, yTopL, new THREE.Vector3(x0 - 0.55, y1 + 0.25, z), { color: 'rgba(255, 235, 160, 0.95)', height: 0.26, fontSize: 34 });
            addLabel(this.contentGroup, `+${yUnit}`, new THREE.Vector3(x0 - 0.45, y1 * 0.72, z), { color: 'rgba(174, 184, 204, 0.75)', height: 0.20, fontSize: 28 });
            addLabel(this.contentGroup, `-${yUnit}`, new THREE.Vector3(x0 - 0.45, y0 * 0.72, z), { color: 'rgba(174, 184, 204, 0.75)', height: 0.20, fontSize: 28 });
        };

        const renderRow = (laneZ, sig, sweep, { waveTarget, comXTarget, comYTarget, yLabels, peakFreqs, captions, damp = false }) => {
            buildFrame(stackX1, laneZ, '0s', 'Time t (s) →', `${duration.toFixed(1)}s`, yLabels[0], maxWavePeak.toFixed(2));
            const wavePts = sig.map(pt => new THREE.Vector3(
                lerp(stackX1 - INPUT_AXIS_HALF, stackX1 + INPUT_AXIS_HALF, pt.t / duration),
                scaleWaveY(damp ? pt.value * Math.exp(-sigma * pt.t) : pt.value),
                laneZ
            ));
            appendPolylineSegments(waveTarget, wavePts);
            const tIdx = Math.min(sig.length - 1, Math.floor(progress * (sig.length - 1)));
            if (wavePts[tIdx]) cursors.push(wavePts[tIdx]);

            [
                { cx: stackX2, target: comXTarget, yLabel: yLabels[1], prop: 'real', peaks: peakFreqs },
                { cx: stackX3, target: comYTarget, yLabel: yLabels[2], prop: 'imag', peaks: [] }
            ].forEach(({ cx, target, yLabel, prop, peaks }) => {
                buildFrame(cx, laneZ, '0 Hz', 'Frequency f (Hz) →', `${maxFreq.toFixed(1)} Hz`, yLabel, maxComPeak.toFixed(2));
                const x0 = cx - INPUT_AXIS_HALF, x1 = cx + INPUT_AXIS_HALF;
                appendPolylineSegments(target, sweep.map(pt => new THREE.Vector3(lerp(x0, x1, pt.freq / maxFreq), scaleComY(pt[prop]), laneZ)));
                peaks.forEach(f => {
                    const px = lerp(x0, x1, f / maxFreq);
                    const sample = sweep.reduce((best, pt) => Math.abs(pt.freq - f) < Math.abs(best.freq - f) ? pt : best, sweep[0]);
                    const p = new THREE.Vector3(px, scaleComY(sample ? sample[prop] : 0), laneZ);
                    peakMarkers.push(p);
                    layers.peakLines.push([new THREE.Vector3(px, 0, laneZ), p]);
                });
                if (windingFreqHz <= maxFreq) {
                    const pt = sweep.find(p => p.freq >= windingFreqHz) || sweep[0];
                    cursors.push(new THREE.Vector3(lerp(x0, x1, windingFreqHz / maxFreq), scaleComY(pt ? pt[prop] : 0), laneZ));
                }
            });

            captions.forEach(([x, text, opts]) => addLabel(this.contentGroup, text, new THREE.Vector3(x, -OUTPUT_AXIS_HALF - 0.65, laneZ), opts));
        };

        frequencies.forEach((freq, k) => renderRow((k - centerIndex) * STACK_Z_SPACING, constituentSignals[k], constituentSweeps[k], {
            waveTarget: layers.wave, comXTarget: layers.comX, comYTarget: layers.comY,
            yLabels: ['gₖ(t)', 'Re(COM)', 'Im(COM)'],
            peakFreqs: [freq], damp: true,
            captions: [[stackX1, `Harmonic: fₖ = ${freq.toFixed(1)} Hz`, { color: 'rgba(255, 222, 124, 0.95)', height: 0.32, fontSize: 36 }]]
        }));

        renderRow((frequencies.length - centerIndex) * STACK_Z_SPACING, activeSumSignal, sumComSweep, {
            waveTarget: layers.sumWave, comXTarget: layers.sumComX, comYTarget: layers.sumComY,
            yLabels: ['g(t)', 'Re(COM_Σ)', 'Im(COM_Σ)'],
            peakFreqs: frequencies,
            captions: [
                [stackX1, 'Σ Signal: g(t) [Active Waveform]', { color: 'rgba(255, 212, 59, 0.98)', height: 0.34, fontSize: 38, weight: 700 }],
                [stackX2, 'Σ Fourier Transform: Re[COM_Σ(f)]', { color: 'rgba(52, 211, 153, 0.98)', height: 0.34, fontSize: 38, weight: 700 }],
                [stackX3, 'Σ Fourier Transform: Im[COM_Σ(f)]', { color: 'rgba(56, 189, 248, 0.98)', height: 0.34, fontSize: 38, weight: 700 }]
            ]
        });

        [
            [layers.axes, 0xaeb8cc, 0.65], [layers.grids, 0x43506b, 0.18], [layers.ticks, 0xf3f6ff, 0.5],
            [layers.wave, 0xffd45f, 0.92], [layers.comX, 0xff70a6, 0.95], [layers.comY, 0x5dd8e8, 0.92],
            [layers.sumWave, 0xffd43b, 0.98], [layers.sumComX, 0x10b981, 0.98], [layers.sumComY, 0x38bdf8, 0.98],
            [layers.peakLines, 0xff528f, 0.45]
        ].forEach(([segs, color, opacity]) => addThreeLineSegments(THREE, this.contentGroup, segs, { color, opacity, depthWrite: false }));

        addThreePointCloud(THREE, this.contentGroup, peakMarkers, { color: 0xff528f, size: 7, opacity: 0.95, depthWrite: false });
        addThreePointCloud(THREE, this.contentGroup, cursors, { color: 0xff9add, size: 7, opacity: 0.95, depthWrite: false });
        this.renderer.render(this.scene, this.camera);
    }

    dispose() { this.disposeSceneHost(); }
}

export function drawFourier3DPipeline() {
    const container = context.controls.fourier3DContainer;
    if (!container) return;
    if (!activeRenderer || activeRenderer.container !== container) {
        activeRenderer?.dispose();
        activeRenderer = new Fourier3DPipelineRenderer(container);
    }
    activeRenderer.render();
}

export function disposeFourier3DPipeline() {
    activeRenderer?.dispose();
    activeRenderer = null;
}
