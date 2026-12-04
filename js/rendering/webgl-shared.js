import { state } from '../store/state.js';
import {
  DOMAIN_DYNAMICS_MAX_FINITE_MAGNITUDE
} from '../constants/domain-dynamics.js';
import {
    isDynamicAggregateGLSLActive
} from '../math/expression/glsl.js';
/**
 * Shared WebGL utility functions and common GLSL shaders for complex arithmetic.
 */
export function buildComplexMathLibraryGLSL({ usedFids, useZeta, useGamma, useBessel, usePoly }) {
  return `
uniform vec2 u_expBase;
uniform vec2 u_logBase;
uniform vec2 u_besselOrder;
uniform float u_branchCutAngle;
const float PI = 3.1415926535897932384626433832795;
const float TWO_PI = 6.283185307179586476925286766559;
const float LOG_TWO = 0.6931471805599453094172321214582;
const float LOG_PI = 1.1447298858494002;

float safeExp(float x) { return exp(x); }
float coshCompat(float x) { return 0.5 * (exp(x) + exp(-x)); }
float sinhCompat(float x) { return 0.5 * (exp(x) - exp(-x)); }
bool isFiniteFloatCompat(float value) { return (value == value) && abs(value) < ${DOMAIN_DYNAMICS_MAX_FINITE_MAGNITUDE.toExponential(1)}; }
bool isFiniteVec2Compat(vec2 value) { return isFiniteFloatCompat(value.x) && isFiniteFloatCompat(value.y); }
vec2 complexAdd(vec2 a, vec2 b) { return a + b; }
vec2 complexMul(vec2 a, vec2 b) { return vec2(a.x * b.x - a.y * b.y, a.x * b.y + a.y * b.x); }
vec2 complexDiv(vec2 num, vec2 den) {
  float m = max(abs(den.x), abs(den.y));
  if (m == 0.0) return vec2(1.0e38);
  vec2 ds = den / m;
  float denMagSq = dot(ds, ds);
  return vec2((num.x * ds.x + num.y * ds.y) / (denMagSq * m), (num.y * ds.x - num.x * ds.y) / (denMagSq * m));
}
vec2 complexExp(vec2 z) { float e = exp(z.x); return vec2(e * cos(z.y), e * sin(z.y)); }
vec2 complexLn(vec2 z) { return vec2(log(length(z)), atan(z.y, z.x)); }
float activeBranchArgument(vec2 z) {
  float argument = atan(z.y, z.x);
  if (argument > u_branchCutAngle) argument -= TWO_PI;
  if (argument <= u_branchCutAngle - TWO_PI) argument += TWO_PI;
  return argument;
}
vec2 complexLnActive(vec2 z) { return vec2(log(length(z)), activeBranchArgument(z)); }
vec2 complexSin(vec2 z) { return vec2(sin(z.x) * coshCompat(z.y), cos(z.x) * sinhCompat(z.y)); }
vec2 complexCos(vec2 z) { return vec2(cos(z.x) * coshCompat(z.y), -sin(z.x) * sinhCompat(z.y)); }
vec2 complexTan(vec2 z) {
  if (abs(z.y) >= 18.0) return vec2(0.0, z.y >= 0.0 ? 1.0 : -1.0);
  vec2 d = complexCos(z);
  return dot(d, d) == 0.0 ? vec2(1.0e38) : complexDiv(complexSin(z), d);
}
vec2 complexSec(vec2 z) {
  if (abs(z.y) >= 18.0) {
    float mag = 2.0 * exp(-abs(z.y));
    return vec2(mag * cos(z.x), (z.y >= 0.0 ? mag : -mag) * sin(z.x));
  }
  vec2 d = complexCos(z);
  return dot(d, d) == 0.0 ? vec2(1.0e38) : complexDiv(vec2(1.0, 0.0), d);
}
vec2 complexLogSinPi(vec2 z) {
  float ay = abs(z.y);
  float xr = z.x - 2.0 * floor(z.x * 0.5);
  if (ay > 15.0) {
    float re = PI * ay - LOG_TWO;
    float im = z.y > 0.0 ? (0.5 * PI - PI * xr) : (-0.5 * PI + PI * xr);
    im -= TWO_PI * floor((im + PI) / TWO_PI);
    return vec2(re, im);
  }
  return complexLn(complexSin(vec2(PI * xr, PI * z.y)));
}
vec2 complexSqrt(vec2 z) { float r = length(z); if (r < 1.0e-20) return vec2(0.0); float a = atan(z.y, z.x) * 0.5; float sr = sqrt(r); return vec2(sr * cos(a), sr * sin(a)); }
vec2 complexExpWithBase(vec2 z) {
  if (dot(u_expBase, u_expBase) < 1.0e-20) return vec2(1.0e31);
  return complexExp(complexMul(z, complexLn(u_expBase)));
}
vec2 complexLogWithBase(vec2 z) {
  vec2 denominator = complexLn(u_logBase);
  if (dot(denominator, denominator) < 1.0e-20) return vec2(1.0e31);
  return complexDiv(complexLnActive(z), denominator);
}
vec2 complexArcsin(vec2 z) { vec2 s = complexSqrt(vec2(1.0, 0.0) - complexMul(z, z)); vec2 lv = complexLn(vec2(-z.y, z.x) + s); return vec2(lv.y, -lv.x); }
vec2 complexArctan(vec2 z) { vec2 upper = complexLn(vec2(1.0 - z.y, z.x)); vec2 lower = complexLn(vec2(1.0 + z.y, -z.x)); vec2 d = upper - lower; return vec2(0.5 * d.y, -0.5 * d.x); }

${useGamma ? `vec2 complexLogGammaPositive(vec2 z) {
  vec2 zm = z - vec2(1.0, 0.0);
  vec2 x = vec2(0.99999999999980993, 0.0);
  x += complexDiv(vec2(676.5203681218851, 0.0), zm + vec2(1.0, 0.0));
  x += complexDiv(vec2(-1259.1392167224028, 0.0), zm + vec2(2.0, 0.0));
  x += complexDiv(vec2(771.3234287776531, 0.0), zm + vec2(3.0, 0.0));
  x += complexDiv(vec2(-176.6150291621406, 0.0), zm + vec2(4.0, 0.0));
  x += complexDiv(vec2(12.507343278686905, 0.0), zm + vec2(5.0, 0.0));
  x += complexDiv(vec2(-0.13857109526572012, 0.0), zm + vec2(6.0, 0.0));
  x += complexDiv(vec2(9.984369578019572e-6, 0.0), zm + vec2(7.0, 0.0));
  x += complexDiv(vec2(1.5056327351493116e-7, 0.0), zm + vec2(8.0, 0.0));
  vec2 t = z + vec2(6.5, 0.0);
  return vec2(0.9189385332046727, 0.0) + complexMul(z - vec2(0.5, 0.0), complexLn(t)) - t + complexLn(x);
}
vec2 complexLogGamma(vec2 z) {
  if (z.x < 0.5) return vec2(LOG_PI, 0.0) - complexLogSinPi(z) - complexLogGammaPositive(vec2(1.0 - z.x, -z.y));
  return complexLogGammaPositive(z);
}
vec2 complexGamma(vec2 z) {
  if (z.y == 0.0 && z.x <= 0.0 && floor(z.x) == z.x) return vec2(1.0e38);
  return complexExp(complexLogGamma(z));
}` : `
vec2 complexLogGamma(vec2 z) { return vec2(0.0); }
vec2 complexGamma(vec2 z) { return vec2(0.0); }
`}

${useBessel ? `vec2 complexBesselHankel(vec2 z, vec2 orderValue) {
  vec2 mu = 4.0 * complexMul(orderValue, orderValue);
  vec2 inv8z = complexDiv(vec2(0.125, 0.0), z);
  vec2 p = vec2(1.0, 0.0), q = vec2(0.0), term = vec2(1.0, 0.0);
  float prevMag = 1.0;
  for (int k = 1; k <= 12; k++) {
    float odd = float(2 * k - 1);
    vec2 next = complexDiv(complexMul(complexMul(term, vec2(mu.x - odd * odd, mu.y)), inv8z), vec2(float(k), 0.0));
    float mag = length(next);
    if (!isFiniteFloatCompat(mag) || (k > 2 && mag > prevMag)) break;
    term = next; prevMag = mag;
    float sgn = mod(floor(float(k) * 0.5), 2.0) > 0.5 ? -1.0 : 1.0;
    if (mod(float(k), 2.0) > 0.5) q += sgn * term; else p += sgn * term;
    if (mag <= 1.0e-7) break;
  }
  vec2 omega = vec2(z.x - 0.5 * PI * orderValue.x - 0.25 * PI, z.y - 0.5 * PI * orderValue.y);
  vec2 scale = complexSqrt(complexDiv(vec2(2.0 / PI, 0.0), z));
  return complexMul(scale, complexMul(p, complexCos(omega)) - complexMul(q, complexSin(omega)));
}
vec2 complexBesselJ(vec2 z, vec2 orderValue) {
  vec2 nu = orderValue;
  float signValue = 1.0;
  float nearest = floor(-nu.x + 0.5);
  if (abs(nu.y) < 1.0e-6 && nu.x < 0.0 && abs(-nu.x - nearest) < 1.0e-5) { nu.x = -nu.x; if (mod(nearest, 2.0) > 0.5) signValue = -1.0; }
  if (dot(z, z) < 1.0e-20) return (abs(nu.x) < 1.0e-6 && abs(nu.y) < 1.0e-6) ? vec2(signValue, 0.0) : (nu.x > 0.0 ? vec2(0.0) : vec2(1.0e38));
  if (length(z) >= 16.0 + 0.35 * dot(nu, nu)) {
    if (z.x < 0.0) {
      vec2 zp = -z;
      vec2 phase = complexExp(complexMul(nu, complexLnActive(z) - complexLn(zp)));
      return signValue * complexMul(phase, complexBesselHankel(zp, nu));
    }
    return signValue * complexBesselHankel(z, nu);
  }
  vec2 term = complexExp(complexMul(nu, complexLnActive(z * 0.5)) - complexLogGamma(nu + vec2(1.0, 0.0)));
  vec2 sum = term;
  vec2 stepValue = -0.25 * complexMul(z, z);
  for (int k = 0; k < 128; k++) {
    float kp = float(k + 1);
    term = complexDiv(complexMul(term, stepValue), complexMul(vec2(kp, 0.0), nu + vec2(kp, 0.0)));
    sum += term;
    if (length(term) <= 1.0e-6 * max(1.0, length(sum))) break;
  }
  return signValue * sum;
}` : `vec2 complexBesselJ(vec2 z, vec2 orderValue) { return vec2(0.0); }`}

${usePoly ? `vec2 evalPolynomial(vec2 z, int degree, vec2 coeffs[11]) { vec2 acc = vec2(0.0, 0.0); vec2 zPow = vec2(1.0, 0.0); for (int i = 0; i <= 10; i++) { if (i <= degree) { acc = complexAdd(acc, complexMul(coeffs[i], zPow)); } zPow = complexMul(zPow, z); } return acc; }` : `vec2 evalPolynomial(vec2 z, int degree, vec2 coeffs[11]) { return vec2(0.0); }`}

vec2 complexPowPositiveRealBase(float positiveBase, vec2 exponent) { float lnBase = log(max(positiveBase, 1.0e-30)); float magnitude = safeExp(exponent.x * lnBase); float angle = exponent.y * lnBase; return vec2(magnitude * cos(angle), magnitude * sin(angle)); }

${useZeta ? `bool evaluateZetaEm(vec2 s, out vec2 value) {
  vec2 sm1 = vec2(s.x - 1.0, s.y);
  if (dot(sm1, sm1) < 1.0e-12) return false;
  const int M = 16;
  const float invM = 1.0 / 16.0;
  const float invM2 = invM * invM;
  vec2 negS = -s;
  vec2 sum = vec2(1.0, 0.0);
  vec2 mPow = vec2(0.0);
  for (int n = 2; n <= M; n++) {
    vec2 t = complexPowPositiveRealBase(float(n), negS);
    if (n < M) sum += t; else mPow = t;
  }
  sum += complexDiv(mPow * float(M), sm1) + 0.5 * mPow;
  vec2 term = complexMul(s, mPow * invM);
  sum += term * (1.0 / 12.0);
  term = complexMul(term, complexMul(s + vec2(1.0, 0.0), s + vec2(2.0, 0.0))) * invM2;
  sum += term * (-1.0 / 720.0);
  term = complexMul(term, complexMul(s + vec2(3.0, 0.0), s + vec2(4.0, 0.0))) * invM2;
  sum += term * (1.0 / 30240.0);
  term = complexMul(term, complexMul(s + vec2(5.0, 0.0), s + vec2(6.0, 0.0))) * invM2;
  sum += term * (-1.0 / 1209600.0);
  value = sum;
  return isFiniteVec2Compat(value);
}
bool evaluateZeta(vec2 s, float contEnabled, float reflBoundary, out vec2 value) {
  if (dot(s - vec2(1.0, 0.0), s - vec2(1.0, 0.0)) < 1.0e-12) return false;
  if (contEnabled < 0.5) {
    if (s.x <= reflBoundary) return false;
    return evaluateZetaEm(s, value);
  }
  if (s.x == 0.0 && s.y == 0.0) { value = vec2(-0.5, 0.0); return true; }
  if (s.y == 0.0 && s.x < 0.0 && floor(s.x) == s.x && mod(abs(s.x), 2.0) < 0.5) { value = vec2(0.0); return true; }
  if (s.x >= 0.5) return evaluateZetaEm(s, value);
  vec2 oneMinusS = vec2(1.0 - s.x, -s.y);
  vec2 zetaRef = vec2(0.0);
  if (!evaluateZetaEm(oneMinusS, zetaRef)) return false;
  vec2 logPref = s * LOG_TWO + (s - vec2(1.0, 0.0)) * LOG_PI + complexLogSinPi(0.5 * s) + complexLogGamma(oneMinusS);
  value = complexMul(complexExp(logPref), zetaRef);
  return isFiniteVec2Compat(value);
}` : `bool evaluateZeta(vec2 s, float contEnabled, float reflBoundary, out vec2 value) { value = vec2(0.0); return false; }`}

vec2 complexSinh(vec2 z) { return vec2(sinhCompat(z.x) * cos(z.y), coshCompat(z.x) * sin(z.y)); }
vec2 complexCosh(vec2 z) { return vec2(coshCompat(z.x) * cos(z.y), sinhCompat(z.x) * sin(z.y)); }
vec2 complexTanh(vec2 z) {
  if (abs(z.x) >= 18.0) return vec2(z.x >= 0.0 ? 1.0 : -1.0, 0.0);
  vec2 den = complexCosh(z);
  if (dot(den, den) == 0.0) return vec2(1.0e38);
  return complexDiv(complexSinh(z), den);
}

bool evaluateBasicFuncShared(float fId, vec2 z, vec2 mA, vec2 mB, vec2 mC, vec2 mD, int polyDeg, vec2 polyCoeffs[11], float zetaCont, float zetaRefl, float fracPower, out vec2 mapped) {
  ${(!usedFids || usedFids.has(1)) ? `if (abs(fId - 1.0) < 0.5) { mapped = complexCos(z); return isFiniteVec2Compat(mapped); }` : ''}
  ${(!usedFids || usedFids.has(2)) ? `if (abs(fId - 2.0) < 0.5) { mapped = complexSin(z); return isFiniteVec2Compat(mapped); }` : ''}
  ${(!usedFids || usedFids.has(3)) ? `if (abs(fId - 3.0) < 0.5) { mapped = complexTan(z); return isFiniteVec2Compat(mapped); }` : ''}
  ${(!usedFids || usedFids.has(4)) ? `if (abs(fId - 4.0) < 0.5) { mapped = complexSec(z); return isFiniteVec2Compat(mapped); }` : ''}
  ${(!usedFids || usedFids.has(5)) ? `if (abs(fId - 5.0) < 0.5) { mapped = complexExpWithBase(z); return isFiniteVec2Compat(mapped); }` : ''}
  ${(!usedFids || usedFids.has(6)) ? `if (abs(fId - 6.0) < 0.5) { if (dot(z, z) == 0.0) return false; mapped = complexLogWithBase(z); return isFiniteVec2Compat(mapped); }` : ''}
  ${(!usedFids || usedFids.has(8)) ? `if (abs(fId - 8.0) < 0.5) { vec2 num = complexAdd(complexMul(mA, z), mB); vec2 den = complexAdd(complexMul(mC, z), mD); if (dot(den, den) == 0.0) return false; mapped = complexDiv(num, den); return isFiniteVec2Compat(mapped); }` : ''}
  ${(!usedFids || usedFids.has(9)) ? `if (abs(fId - 9.0) < 0.5) { mapped = evalPolynomial(z, polyDeg, polyCoeffs); return isFiniteVec2Compat(mapped); }` : ''}
  ${(!usedFids || usedFids.has(11)) ? `if (abs(fId - 11.0) < 0.5) { return evaluateZeta(z, zetaCont, zetaRefl, mapped); }` : ''}
  ${(!usedFids || usedFids.has(12)) ? `if (abs(fId - 12.0) < 0.5) { mapped = complexSinh(z); return isFiniteVec2Compat(mapped); }` : ''}
  ${(!usedFids || usedFids.has(14)) ? `if (abs(fId - 14.0) < 0.5) { mapped = complexTanh(z); return isFiniteVec2Compat(mapped); }` : ''}
  ${(!usedFids || usedFids.has(15)) ? `if (abs(fId - 15.0) < 0.5) { if (dot(z, z) == 0.0) { if (fracPower > 0.0) { mapped = vec2(0.0); return true; } if (fracPower == 0.0) { mapped = vec2(1.0, 0.0); return true; } return false; } vec2 lnZ = complexLnActive(z); mapped = complexExp(vec2(fracPower * lnZ.x, fracPower * lnZ.y)); return isFiniteVec2Compat(mapped); }` : ''}
  ${(!usedFids || usedFids.has(18)) ? `if (abs(fId - 18.0) < 0.5) { mapped = complexArcsin(z); return isFiniteVec2Compat(mapped); }` : ''}
  ${(!usedFids || usedFids.has(19)) ? `if (abs(fId - 19.0) < 0.5) { mapped = complexArctan(z); return isFiniteVec2Compat(mapped); }` : ''}
  ${(!usedFids || usedFids.has(20)) ? `if (abs(fId - 20.0) < 0.5) { mapped = complexGamma(z); return isFiniteVec2Compat(mapped); }` : ''}
  ${(!usedFids || usedFids.has(21)) ? `if (abs(fId - 21.0) < 0.5) { mapped = complexLogGamma(z); return isFiniteVec2Compat(mapped); }` : ''}
  ${(!usedFids || usedFids.has(22)) ? `if (abs(fId - 22.0) < 0.5) { mapped = complexBesselJ(z, u_besselOrder); return isFiniteVec2Compat(mapped); }` : ''}
  return false;
}
`;
};

export function createWebGLProgramShared(gl, vertexSource, fragmentSource) {
    if (gl.isContextLost()) throw new Error('Cannot link a program after WebGL context loss.');

    const vertexShader = gl.createShader(gl.VERTEX_SHADER);
    const fragmentShader = gl.createShader(gl.FRAGMENT_SHADER);
    if (!vertexShader || !fragmentShader) {
        if (vertexShader) gl.deleteShader(vertexShader);
        if (fragmentShader) gl.deleteShader(fragmentShader);
        throw new Error('WebGL failed to allocate shaders.');
    }

    gl.shaderSource(vertexShader, vertexSource);
    gl.shaderSource(fragmentShader, fragmentSource);

    // Launch both shader compilations simultaneously so driver compiles them in parallel
    gl.compileShader(vertexShader);
    gl.compileShader(fragmentShader);

    const program = gl.createProgram();
    if (!program) {
        gl.deleteShader(vertexShader);
        gl.deleteShader(fragmentShader);
        throw new Error('WebGL failed to allocate a program.');
    }

    gl.attachShader(program, vertexShader);
    gl.attachShader(program, fragmentShader);
    gl.linkProgram(program);

    gl.deleteShader(vertexShader);
    gl.deleteShader(fragmentShader);

    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        const vsOk = gl.getShaderParameter(vertexShader, gl.COMPILE_STATUS);
        const fsOk = gl.getShaderParameter(fragmentShader, gl.COMPILE_STATUS);
        const vsLog = !vsOk ? (gl.getShaderInfoLog(vertexShader) || '') : '';
        const fsLog = !fsOk ? (gl.getShaderInfoLog(fragmentShader) || '') : '';
        const progLog = gl.getProgramInfoLog(program) || 'No linker diagnostic was provided.';
        gl.deleteProgram(program);
        const errorDetail = vsLog || fsLog || progLog;
        throw new Error(`WebGL shader/program error: ${errorDetail}`);
    }

    return program;
}

/**
 * Global reusable WebGL program pipeline with KHR_parallel_shader_compile
 * non-blocking link polling and fail-fast diagnostics.
 */
export class WebGLProgramPipeline {
    constructor(gl) {
        if (!gl) throw new Error('WebGLProgramPipeline requires a WebGL rendering context.');
        this.gl = gl;
        this.parallelExt = typeof gl.getExtension === 'function'
            ? gl.getExtension('KHR_parallel_shader_compile')
            : null;
        this.ready = new Map();
        this.pending = new Map();
        this.stats = { compilesStarted: 0, compilesCompleted: 0, syncFinalizations: 0 };
    }

    has(key) {
        return this.ready.has(key);
    }

    isPending(key) {
        return this.pending.has(key);
    }

    get(key) {
        return this.ready.get(key) || null;
    }

    startCompile(key, vertexSource, fragmentSource, onBuildMetadata = null) {
        if (this.ready.has(key) || this.pending.has(key)) return;
        const gl = this.gl;
        if (gl.isContextLost()) throw new Error('Cannot compile WebGL program after context loss.');

        const vertexShader = gl.createShader(gl.VERTEX_SHADER);
        const fragmentShader = gl.createShader(gl.FRAGMENT_SHADER);
        if (!vertexShader || !fragmentShader) {
            if (vertexShader) gl.deleteShader(vertexShader);
            if (fragmentShader) gl.deleteShader(fragmentShader);
            throw new Error('WebGL failed to allocate shaders.');
        }

        gl.shaderSource(vertexShader, vertexSource);
        gl.shaderSource(fragmentShader, fragmentSource);
        gl.compileShader(vertexShader);
        gl.compileShader(fragmentShader);

        const program = gl.createProgram();
        if (!program) {
            gl.deleteShader(vertexShader);
            gl.deleteShader(fragmentShader);
            throw new Error('WebGL failed to allocate a program.');
        }

        gl.attachShader(program, vertexShader);
        gl.attachShader(program, fragmentShader);
        gl.linkProgram(program);

        this.stats.compilesStarted++;
        this.pending.set(key, { program, vertexShader, fragmentShader, onBuildMetadata });
    }

    #finalizeEntry(key, entry) {
        const gl = this.gl;
        this.pending.delete(key);
        const { program, vertexShader, fragmentShader, onBuildMetadata } = entry;
        const linked = gl.getProgramParameter(program, gl.LINK_STATUS);
        if (!linked) {
            const vsOk = gl.getShaderParameter(vertexShader, gl.COMPILE_STATUS);
            const fsOk = gl.getShaderParameter(fragmentShader, gl.COMPILE_STATUS);
            const vsLog = !vsOk ? (gl.getShaderInfoLog(vertexShader) || '') : '';
            const fsLog = !fsOk ? (gl.getShaderInfoLog(fragmentShader) || '') : '';
            const progLog = gl.getProgramInfoLog(program) || 'No linker diagnostic was provided.';
            gl.deleteShader(vertexShader);
            gl.deleteShader(fragmentShader);
            gl.deleteProgram(program);
            throw new Error(`WebGL shader/program error [${key}]: ${vsLog || fsLog || progLog}`);
        }
        gl.deleteShader(vertexShader);
        gl.deleteShader(fragmentShader);
        const value = typeof onBuildMetadata === 'function' ? onBuildMetadata(gl, program) : { program };
        this.ready.set(key, value);
        this.stats.compilesCompleted++;
        return value;
    }

    poll(key) {
        if (this.ready.has(key)) return this.ready.get(key);
        const entry = this.pending.get(key);
        if (!entry) return null;
        if (this.parallelExt) {
            const complete = this.gl.getProgramParameter(entry.program, this.parallelExt.COMPLETION_STATUS_KHR);
            if (!complete) return null;
        }
        return this.#finalizeEntry(key, entry);
    }

    pollAll() {
        for (const key of Array.from(this.pending.keys())) {
            this.poll(key);
        }
    }

    getOrCompileSync(key, buildSources, onBuildMetadata = null) {
        const existing = this.ready.get(key);
        if (existing) return existing;
        let entry = this.pending.get(key);
        if (!entry) {
            const [vsSrc, fsSrc] = typeof buildSources === 'function' ? buildSources() : buildSources;
            this.startCompile(key, vsSrc, fsSrc, onBuildMetadata);
            entry = this.pending.get(key);
        }
        this.stats.syncFinalizations++;
        return this.#finalizeEntry(key, entry);
    }

    dispose() {
        const gl = this.gl;
        const canDelete = gl && typeof gl.isContextLost === 'function' && !gl.isContextLost();
        if (canDelete) {
            for (const entry of this.pending.values()) {
                if (entry.vertexShader) gl.deleteShader(entry.vertexShader);
                if (entry.fragmentShader) gl.deleteShader(entry.fragmentShader);
                if (entry.program) gl.deleteProgram(entry.program);
            }
            for (const value of this.ready.values()) {
                const prog = value?.program || value?.prog?.program;
                if (prog) gl.deleteProgram(prog);
            }
        }
        this.pending.clear();
        this.ready.clear();
    }
}

export function getWebGLFunctionIdShared(functionName, ignoreDynamic = false) {
    if (!ignoreDynamic && isDynamicAggregateGLSLActive(state)) return 17;
    switch (functionName) {
        case 'sin': return 2;
        case 'cos': return 1;
        case 'tan': return 3;
        case 'sec': return 4;
        case 'exp': return 5;
        case 'ln': return 6;
        case 'mobius': return 8;
        case 'polynomial': return 9;
        case 'zeta': return 11;
        case 'sinh': return 12;
        case 'tanh': return 14;
        case 'power': return 15;
        case 'asin': return 18;
        case 'atan': return 19;
        case 'gamma': return 20;
        case 'loggamma': return 21;
        case 'bessel': return 22;
        case 'algebraic_chaining': return 16;
        case 'dynamic_aggregate': return 17;
        default: throw new Error(`Unsupported WebGL complex function: ${functionName}.`);
    }
}
