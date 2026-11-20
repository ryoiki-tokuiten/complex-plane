import { requireVisibleViewport } from '../utils/numeric-contracts.js';

const precisionFor = zoomPower => Math.max(256, Math.min(4096, Math.ceil((Math.abs(zoomPower) + 30) * Math.LOG2E * Math.LN10)));

function planeCenter(planeParams) {
    requireVisibleViewport(planeParams, 'Precise viewport');
    const [x0, x1] = planeParams.currentVisXRange;
    const [y0, y1] = planeParams.currentVisYRange;
    return { re: (Number(x0) + Number(x1)) * 0.5, im: (Number(y0) + Number(y1)) * 0.5 };
}

function shouldBePrecise(planeParams, zoom) {
    const center = planeCenter(planeParams);
    const maxCoord = Math.max(Math.abs(center.re), Math.abs(center.im), 1.0);
    const z = Number(zoom);
    if (!Number.isFinite(z) || z <= 0) throw new Error('Precise viewport requires a finite positive zoom.');
    if (!Number.isFinite(planeParams.width) || planeParams.width <= 0) throw new Error('Precise viewport requires a finite positive width.');
    return (7 / z) / planeParams.width <= maxCoord * 1.0e-12;
}

export function synchronizePreciseViewport(planeParams, zoom) {
    const zoomPower = Math.log10(Number(zoom));
    if (!Number.isFinite(zoomPower)) throw new Error('Precise viewport requires finite zoom power.');
    if (!shouldBePrecise(planeParams, zoom)) {
        const vp = planeParams.preciseViewport;
        if (vp) {
            const cx = Number(vp.centerRe), cy = Number(vp.centerIm);
            const xSpan = 7 * 10 ** -zoomPower;
            const ySpan = xSpan * planeParams.height / planeParams.width;
            planeParams.currentVisXRange[0] = cx - xSpan * 0.5;
            planeParams.currentVisXRange[1] = cx + xSpan * 0.5;
            planeParams.currentVisYRange[0] = cy - ySpan * 0.5;
            planeParams.currentVisYRange[1] = cy + ySpan * 0.5;
            planeParams.preciseViewport = null;
        }
        return false;
    }
    const width = Math.max(1, Math.floor(planeParams.width));
    const height = Math.max(1, Math.floor(planeParams.height));
    if (!planeParams.preciseViewport) {
        const center = planeCenter(planeParams);
        planeParams.preciseViewport = {
            centerRe: String(center.re), centerIm: String(center.im),
            zoomPower, precisionBits: precisionFor(zoomPower), width, height
        };
    } else {
        Object.assign(planeParams.preciseViewport, { zoomPower, precisionBits: precisionFor(zoomPower), width, height });
    }
    return true;
}

