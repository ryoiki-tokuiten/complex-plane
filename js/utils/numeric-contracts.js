export function requireFiniteNumber(value, label) {
    const number = Number(value);
    if (!Number.isFinite(number)) throw new Error(`${label} must be finite.`);
    return number;
}

export function requireInteger(value, label) {
    const number = requireFiniteNumber(value, label);
    if (!Number.isInteger(number)) throw new Error(`${label} must be an integer.`);
    return number;
}

export function requireBool(value, label) {
    if (typeof value !== 'boolean') throw new Error(`${label} must be boolean.`);
    return value;
}

export function requireIntIn(value, lo, hi, label) {
    const n = requireInteger(value, label);
    if (n < lo || n > hi) throw new Error(`${label} must be an integer in [${lo}, ${hi}].`);
    return n;
}

export function requirePosNum(value, label) {
    const n = requireFiniteNumber(value, label);
    if (!(n > 0)) throw new Error(`${label} must be positive.`);
    return n;
}

export function requireFiniteComplex(value, label) {
    if (!Number.isFinite(value?.re) || !Number.isFinite(value?.im)) {
        throw new Error(`${label} requires finite real and imaginary components.`);
    }
    return value;
}

export function isFiniteNumber(value) {
    return typeof value === 'number' && Number.isFinite(value);
}

export function isFiniteComplex(value) {
    return typeof value?.re === 'number' && Number.isFinite(value.re) &&
           typeof value?.im === 'number' && Number.isFinite(value.im);
}

export function asComplex(value) {
    if (value && typeof value === 'object' && typeof value.re === 'number' && typeof value.im === 'number') return value;
    if (typeof value === 'number') return { re: value, im: 0 };
    if (typeof value === 'boolean') return { re: value ? 1 : 0, im: 0 };
    return { re: NaN, im: NaN };
}

export function requireFiniteRange(range, label) {
    if (!Array.isArray(range) || range.length < 2 ||
        !Number.isFinite(range[0]) || !Number.isFinite(range[1]) ||
        !(range[1] > range[0])) {
        throw new Error(`${label} requires a finite increasing range.`);
    }
    return range;
}

export function requireVisibleViewport(planeParams, label = 'Plane viewport') {
    if (!planeParams || typeof planeParams !== 'object') throw new Error(`${label} is missing.`);
    requireFiniteRange(planeParams.currentVisXRange, `${label} x-axis`);
    requireFiniteRange(planeParams.currentVisYRange, `${label} y-axis`);
    return planeParams;
}
