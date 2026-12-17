import { domainPalettes, getDomainPaletteStops } from '../constants/domain-palettes.js';

export const PALETTE_LUT_WIDTH = 1024;

export function catmullRomSpline(p0, p1, p2, p3, t) {
    const t2 = t * t;
    const t3 = t2 * t;
    return (
        0.5 *
        (2.0 * p1 +
            (-p0 + p2) * t +
            (2.0 * p0 - 5.0 * p1 + 4.0 * p2 - p3) * t2 +
            (-p0 + 3.0 * p1 - 3.0 * p2 + p3) * t3)
    );
}

export function getClosedPaletteStops(paletteId) {
    const stops = getDomainPaletteStops(paletteId);
    const last = stops[stops.length - 1];
    return stops.length > 1 && stops[0][0] === last[0] && stops[0][1] === last[1] && stops[0][2] === last[2]
        ? stops.slice(0, -1)
        : stops;
}

export function sampleCatmullRomStops(rgbs, normPhase) {
    const N = rgbs.length;
    const u = (((normPhase % 1.0) + 1.0) % 1.0) * N;
    const i = Math.floor(u) % N;
    const t = u - Math.floor(u);
    const p0 = rgbs[(i - 1 + N) % N];
    const p1 = rgbs[i];
    const p2 = rgbs[(i + 1) % N];
    const p3 = rgbs[(i + 2) % N];
    return [
        Math.max(0.0, Math.min(1.0, catmullRomSpline(p0[0], p1[0], p2[0], p3[0], t))),
        Math.max(0.0, Math.min(1.0, catmullRomSpline(p0[1], p1[1], p2[1], p3[1], t))),
        Math.max(0.0, Math.min(1.0, catmullRomSpline(p0[2], p1[2], p2[2], p3[2], t)))
    ];
}

export function buildPaletteLUTData(width = PALETTE_LUT_WIDTH) {
    const W = width;
    const H = domainPalettes.length;
    const data = new Float32Array(W * H * 4);

    domainPalettes.forEach((p, row) => {
        const rgbs = getClosedPaletteStops(p.id);
        for (let x = 0; x < W; x++) {
            const [r, g, b] = sampleCatmullRomStops(rgbs, x / W);
            const idx = (row * W + x) * 4;
            data[idx] = r;
            data[idx + 1] = g;
            data[idx + 2] = b;
            data[idx + 3] = 1.0;
        }
    });

    return { width: W, height: H, data };
}

export function buildPaletteLUTTexture(gl) {
    const { width: W, height: H, data } = buildPaletteLUTData(PALETTE_LUT_WIDTH);
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    const hasLinearFloat = !!gl.getExtension('OES_texture_float_linear');
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, hasLinearFloat ? gl.LINEAR : gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, hasLinearFloat ? gl.LINEAR : gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, W, H, 0, gl.RGBA, gl.FLOAT, data);
    return tex;
}

export function getPaletteRowIndex(paletteId) {
    const idx = domainPalettes.findIndex(p => p.id === paletteId);
    return idx >= 0 ? idx : 0;
}
