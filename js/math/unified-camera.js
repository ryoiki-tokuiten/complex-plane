import bendEngine from '../rendering/bend_engine.mjs';

// ============================================================================
// UNIFIED DYNAMIC-WIDTH BIGINT + 96-BIT QUAD-SINGLE CAMERA
// Single scale-invariant coordinate source of truth for all planar, 3D,
// contour, raster, and deep-zoom visualizations. Zero Float64-vs-BigInt
// threshold switches or zoom refusal guards.
// ============================================================================

const f32 = Math.fround;
const BIG_DIGITS = 110;
const FIVE_POW_110 = 5n ** 110n;
const _f32Buf = new Float32Array(1);
const _u32Buf = new Uint32Array(_f32Buf.buffer);

export function cameraRequiredBits(zoomExp10 = 0) {
    const absExp = Number.isFinite(zoomExp10) ? Math.max(0, Math.ceil(Math.abs(zoomExp10))) : 0;
    return Number(bendEngine.camera_required_bits(absExp));
}

export function numberToBigFixed(val, exp10Offset = 0) {
    if (!Number.isFinite(val) || val === 0) return 0n;
    const sign = val < 0 ? -1n : 1n;
    const abs = Math.abs(val);
    const log10 = Math.floor(Math.log10(abs));
    const norm = abs / Math.pow(10, log10); // [1, 10)
    const scaledMant = BigInt(Math.round(norm * 1e15));
    const totalShift = BIG_DIGITS + log10 + exp10Offset - 15;
    if (totalShift >= 0) {
        return sign * scaledMant * (10n ** BigInt(totalShift));
    }
    const divShift = -totalShift;
    if (divShift > BIG_DIGITS + 20) return 0n;
    return (sign * scaledMant) / (10n ** BigInt(divShift));
}

function float32ToBigFixed(val) {
    _f32Buf[0] = val;
    const bits = _u32Buf[0];
    const sign = bits >>> 31 ? -1n : 1n;
    const exp = (bits >>> 23) & 0xff;
    const mant = bits & 0x7fffff;
    if (exp === 0 && mant === 0) return 0n;
    const sig = exp === 0 ? BigInt(mant) : BigInt(mant | 0x800000);
    const e2 = (exp === 0 ? -126 : exp - 127) - 23;
    const shift2 = BIG_DIGITS + e2;
    if (shift2 >= 0) {
        return sign * sig * FIVE_POW_110 * (1n << BigInt(shift2));
    }
    const rshift = -shift2;
    if (rshift > 240) return 0n;
    return (sign * sig * FIVE_POW_110) >> BigInt(rshift);
}

export function bigFixedToNumber(bigVal) {
    if (bigVal === 0n) return 0.0;
    const sign = bigVal < 0n ? -1.0 : 1.0;
    const absStr = (bigVal < 0n ? -bigVal : bigVal).toString();
    const len = absStr.length;
    const head = absStr.slice(0, Math.min(17, len));
    const headNum = Number(head);
    const exp10 = len - head.length - BIG_DIGITS;
    return sign * headNum * Math.pow(10, exp10);
}

export function bigFixedToString(bigVal, maxFracDigits = 36) {
    if (typeof bigVal !== 'bigint' || bigVal === 0n) return '0';
    const neg = bigVal < 0n;
    const absVal = neg ? -bigVal : bigVal;
    const raw = absVal.toString().padStart(BIG_DIGITS + 1, '0');
    const intPart = raw.slice(0, raw.length - BIG_DIGITS) || '0';
    let fracPart = raw.slice(
        raw.length - BIG_DIGITS,
        raw.length - BIG_DIGITS + Math.max(1, Math.min(BIG_DIGITS, maxFracDigits))
    );
    fracPart = fracPart.replace(/0+$/, '');
    const signPrefix = neg ? '-' : '';
    return fracPart.length > 0 ? `${signPrefix}${intPart}.${fracPart}` : `${signPrefix}${intPart}`;
}

export function stringToBigFixed(str) {
    if (typeof str !== 'string') return null;
    const s = str.trim();
    const m = s.match(/^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/);
    if (!m) return null;
    const sign = m[1] === '-' ? -1n : 1n;
    const intDigits = m[2] || '0';
    const fracDigits = m[3] !== undefined ? m[3] : (m[4] || '');
    const exp10 = m[5] ? parseInt(m[5], 10) : 0;
    if (!Number.isFinite(exp10) || Math.abs(exp10) > 300) return null;
    const combined = (intDigits + fracDigits).replace(/^0+/, '') || '0';
    if (combined === '0') return 0n;
    const shift = BIG_DIGITS - fracDigits.length + exp10;
    if (shift >= 0) {
        return sign * BigInt(combined) * (10n ** BigInt(shift));
    }
    const cut = -shift;
    if (cut >= combined.length) return 0n;
    return sign * BigInt(combined.slice(0, combined.length - cut));
}

// Pure Monotonic 4-Limb IEEE-754 Extraction (Zero Fallbacks, Zero Modular Wraps)
function bigFixedToQS(bigVal) {
    let rem = bigVal;
    const w0 = f32(bigFixedToNumber(rem));
    rem -= float32ToBigFixed(w0);
    const w1 = f32(bigFixedToNumber(rem));
    rem -= float32ToBigFixed(w1);
    const w2 = f32(bigFixedToNumber(rem));
    rem -= float32ToBigFixed(w2);
    const w3 = f32(bigFixedToNumber(rem));
    return new Float32Array([w0, w1, w2, w3]);
}

export function splitDoubleToQS(val) {
    const w0 = f32(val);
    const r1 = val - w0;
    const w1 = f32(r1);
    const r2 = r1 - w1;
    const w2 = f32(r2);
    const w3 = f32(r2 - w2);
    return new Float32Array([w0, w1, w2, w3]);
}

export function glslFloat(v) {
    if (!Number.isFinite(v) || v === 0) return '0.0';
    const s = v.toString();
    return s.includes('.') || s.includes('e') || s.includes('E') ? s : `${s}.0`;
}

function glslQS(words) {
    return `vec4(${Array.from(words, glslFloat).join(', ')})`;
}

// Split the full decimal value once. Both the shader literal and Dekker's
// high/low products must use the very same rounded FP32 words.
function preSplitVec3GLSL(decimal) {
    const words = bigFixedToQS(stringToBigFixed(decimal));
    const hs = [];
    const ls = [];
    for (const v of words.subarray(0, 3)) {
        _f32Buf[0] = v;
        const full = _f32Buf[0];
        _u32Buf[0] &= 0xfffff000;
        const h = _f32Buf[0];
        _f32Buf[0] = full - h;
        const l = _f32Buf[0];
        hs.push(glslFloat(h));
        ls.push(glslFloat(l));
    }
    return { value: glslQS(words), hi: `vec3(${hs.join(', ')})`, lo: `vec3(${ls.join(', ')})` };
}

export const SPLIT_PIO2    = preSplitVec3GLSL('1.570796326794896619231321691639751442099');
export const SPLIT_PI      = preSplitVec3GLSL('3.141592653589793238462643383279502884197');
export const SPLIT_INV_TAU = preSplitVec3GLSL('0.1591549430918953357688837633725143620345');
export const SPLIT_LN2     = preSplitVec3GLSL('0.6931471805599453094172321214581765680755');
export const SPLIT_LOG2E   = preSplitVec3GLSL('1.442695040888963407359924681001892137427');

export function reciprocalFactorial(n) {
    let f = 1n;
    const bn = BigInt(n);
    for (let i = 2n; i <= bn; i++) f *= i;
    return glslQS(bigFixedToQS(10n ** BigInt(BIG_DIGITS) / f));
}

// Single unified BigInt camera across all zoom scales (zero float64-vs-BigInt threshold switches)
export function ensureBigIntCamera(planeParams, forceFromFloat = false) {
    if (!planeParams) return false;
    const w = Math.max(1, planeParams.width || 800);
    const h = Math.max(1, planeParams.height || 600);
    const minDim = Math.min(w, h);
    const scalePx = Number(planeParams.scale?.x) || 100;
    const rawScale = (0.5 * minDim) / scalePx;
    const originX = Number(planeParams.origin?.x) || 0;
    const originY = Number(planeParams.origin?.y) || 0;

    const floatGeometryUnchanged =
        planeParams._lastSyncedOriginX === originX &&
        planeParams._lastSyncedOriginY === originY &&
        planeParams._lastSyncedScaleX === scalePx &&
        planeParams._lastSyncedWidth === w &&
        planeParams._lastSyncedHeight === h;

    const hasBigCamera =
        typeof planeParams.centerBigX === 'bigint' &&
        typeof planeParams.centerBigY === 'bigint' &&
        Number.isFinite(planeParams.scaleMant) &&
        Number.isFinite(planeParams.scaleExp10);

    if (!forceFromFloat && hasBigCamera && floatGeometryUnchanged) {
        return true;
    }

    const centerRe = (0.5 * w - originX) / scalePx;
    const centerIm = (originY - 0.5 * h) / scalePx;
    const exp10 = rawScale > 0 && Number.isFinite(rawScale) ? Math.floor(Math.log10(rawScale)) : 0;
    const scaleMant = rawScale > 0 && Number.isFinite(rawScale) ? rawScale / Math.pow(10, exp10) : 2.4;

    planeParams.centerBigX = numberToBigFixed(centerRe);
    planeParams.centerBigY = numberToBigFixed(centerIm);
    planeParams.scaleMant = scaleMant;
    planeParams.scaleExp10 = exp10;
    planeParams._lastSyncedOriginX = originX;
    planeParams._lastSyncedOriginY = originY;
    planeParams._lastSyncedScaleX = scalePx;
    planeParams._lastSyncedWidth = w;
    planeParams._lastSyncedHeight = h;
    return true;
}

export function syncBigIntCameraFromPlaneParams(planeParams, forceFromFloat = false) {
    if (!planeParams) {
        return {
            centerReQS: splitDoubleToQS(0),
            centerImQS: splitDoubleToQS(0),
            scaleQS: splitDoubleToQS(2.4),
            requiredBits: cameraRequiredBits(0)
        };
    }
    ensureBigIntCamera(planeParams, forceFromFloat);
    const scaleBig = numberToBigFixed(planeParams.scaleMant, planeParams.scaleExp10);
    return {
        centerReQS: bigFixedToQS(planeParams.centerBigX),
        centerImQS: bigFixedToQS(planeParams.centerBigY),
        scaleQS: bigFixedToQS(scaleBig),
        requiredBits: cameraRequiredBits(Math.max(0, -planeParams.scaleExp10))
    };
}

export function buildCameraSignature(planeParams) {
    ensureBigIntCamera(planeParams);
    const { centerBigX, centerBigY, scaleMant, scaleExp10, width, height } = planeParams;
    return `${centerBigX}:${centerBigY}:${scaleMant}:${scaleExp10}|${width}x${height}`;
}

// Convert the continuous BigInt camera into a lossless decimal-string viewport descriptor
// for arbitrary-precision CPU projections (curves, probes, preimages) with Bend-certified bit width.
export function cameraToDecimalViewport(planeParams, zoom = null) {
    ensureBigIntCamera(planeParams);
    const width = Math.max(1, Math.floor(planeParams.width || 800));
    const height = Math.max(1, Math.floor(planeParams.height || 600));
    const minDim = Math.min(width, height);
    const halfSpanLog10 = Math.log10(Math.max(1e-300, planeParams.scaleMant || 2.4)) + (planeParams.scaleExp10 || 0);
    const xSpanLog10 = halfSpanLog10 + Math.log10((2 * width) / minDim);
    const zoomPower = Number.isFinite(Number(zoom)) && Number(zoom) > 0
        ? Math.log10(Number(zoom))
        : (Math.log10(7) - xSpanLog10);
    const fracDigits = Math.max(36, Math.min(BIG_DIGITS, Math.ceil(Math.max(0, zoomPower)) + 24));
    return {
        centerRe: bigFixedToString(planeParams.centerBigX, fracDigits),
        centerIm: bigFixedToString(planeParams.centerBigY, fracDigits),
        zoomPower,
        precisionBits: cameraRequiredBits(Math.max(0, zoomPower)),
        width,
        height
    };
}

// Bend-certified adaptive arithmetic width selector (0=FP32 24b, 1=DF48 48b, 2=QS96 96b)
// Derived continuously from viewport bit dynamic range + mode/function error guards.
export function computeCertifiedPrecisionTier(planeParams, compiled, runtimeState, fboDim = 1200, effectiveChainCount = 1, allowFastTier0 = false) {
    ensureBigIntCamera(planeParams);
    const scaleMant = Number.isFinite(planeParams?.scaleMant) && planeParams.scaleMant > 0
        ? planeParams.scaleMant
        : 2.4;
    const scaleExp10 = Number.isFinite(planeParams?.scaleExp10) ? planeParams.scaleExp10 : 0;
    const log2HalfSpan = Math.log2(scaleMant) + scaleExp10 * Math.LOG2E * Math.LN10;

    const cRe = typeof planeParams?.centerBigX === 'bigint' ? Math.abs(bigFixedToNumber(planeParams.centerBigX)) : 0;
    const cIm = typeof planeParams?.centerBigY === 'bigint' ? Math.abs(bigFixedToNumber(planeParams.centerBigY)) : 0;
    const centerMag = Math.max(cRe, cIm);
    const log2Center = centerMag > 0 && Number.isFinite(centerMag) ? Math.log2(centerMag) : -126;

    const resolvedFboDim = Math.max(256, Number(fboDim) || 1200);
    const pixelBits = Math.log2(resolvedFboDim);
    const panelFloor = (!allowFastTier0 && resolvedFboDim > 256) ? 25 : 1;
    const coordBits = Math.max(0, Math.max(0, log2Center) - log2HalfSpan) + pixelBits + 4;
    const derivGuard = compiled?.isDerivative ? 18 : 0;
    const specialGuard = compiled?.isHeavy ? 12 : 0;
    const totalSteps = Math.max(1, Number(effectiveChainCount || 1) * Math.max(1, compiled?.outerChainCount ?? 1));
    const iterGuard = totalSteps > 1 ? Math.min(8, Math.ceil(Math.log2(Math.min(totalSteps, 4096)) * 0.75)) : 0;

    const reqBits = Math.max(panelFloor, Math.min(96, Math.ceil(coordBits + derivGuard + specialGuard + iterGuard)));
    return Number(bendEngine.certified_precision_tier(reqBits));
}
