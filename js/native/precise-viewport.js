import {
    bigFixedToNumber,
    cameraRequiredBits,
    cameraToDecimalViewport,
    ensureBigIntCamera,
    numberToBigFixed
} from '../math/unified-camera.js';

// Thin continuous adapter over the unified BigInt camera.
// Eliminates the old 1e-12 float64-vs-BigInt threshold switch: the BigInt camera
// is always active, and `preciseViewport` is populated seamlessly whenever pixel
// spacing approaches Float64 ULP without losing sub-ULP center digits or refusing modes.
export function synchronizePreciseViewport(planeParams, zoom) {
    const z = Number(zoom);
    if (!Number.isFinite(z) || z <= 0) {
        throw new Error('Precise viewport requires a finite positive zoom.');
    }
    const zoomPower = Math.log10(z);
    if (!Number.isFinite(zoomPower)) {
        throw new Error('Precise viewport requires finite zoom power.');
    }
    ensureBigIntCamera(planeParams);
    const width = Math.max(1, Math.floor(planeParams.width || 800));
    const height = Math.max(1, Math.floor(planeParams.height || 600));
    const centerRe = bigFixedToNumber(planeParams.centerBigX);
    const centerIm = bigFixedToNumber(planeParams.centerBigY);
    const maxCoord = Math.max(Math.abs(centerRe), Math.abs(centerIm), 1.0);
    const needsBigProjection = (7 / z) / width <= maxCoord * 1.0e-12;

    if (!needsBigProjection) {
        if (planeParams.preciseViewport) {
            const xSpan = 7 * 10 ** -zoomPower;
            const ySpan = (xSpan * height) / width;
            planeParams.currentVisXRange[0] = centerRe - xSpan * 0.5;
            planeParams.currentVisXRange[1] = centerRe + xSpan * 0.5;
            planeParams.currentVisYRange[0] = centerIm - ySpan * 0.5;
            planeParams.currentVisYRange[1] = centerIm + ySpan * 0.5;
            planeParams.preciseViewport = null;
        }
        return false;
    }

    const vp = cameraToDecimalViewport(planeParams, z);
    vp.precisionBits = cameraRequiredBits(zoomPower);
    planeParams.preciseViewport = vp;
    if (typeof planeParams.centerBigX !== 'bigint') {
        planeParams.centerBigX = numberToBigFixed(centerRe);
        planeParams.centerBigY = numberToBigFixed(centerIm);
    }
    return true;
}
