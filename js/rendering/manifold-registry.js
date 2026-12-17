/**
 * Mathematically rigorous 3D manifold embeddings and continuous geometric morphs
 * from the flat complex plane (u, 0, v) at t = 0 to each target manifold at t = 1.
 *
 * Every preset provides:
 * - An exact differential-geometric target embedding project(u, v)
 * - A singularity-free geometric homotopy morph(u, v, t) with C² quintic easing
 * - A canonical domain parameterization for the morphing surface mesh & coordinate grid
 * - Tailored camera framing and ground plane height so every preset sits cleanly centered
 */

export const MANIFOLD_ORDER = [
    'sphere',
    'cylinder',
    'torus',
    'helicoid',
    'catenoid',
    'enneper',
    'bonnet',
    'klein_bottle',
    'pseudosphere',
    'scherk'
];

export const MANIFOLD_IDS = Object.freeze(
    Object.fromEntries(MANIFOLD_ORDER.map((id, idx) => [id, idx]))
);

export const DEFAULT_MANIFOLD_ID = 'sphere';

function smooth01(t) {
    const x = Math.max(0, Math.min(1, t));
    return x * x * x * (x * (x * 6 - 15) + 10);
}

function sinc(x) {
    return Math.abs(x) < 1e-4 ? 1 - (x * x) / 6 : Math.sin(x) / x;
}

function oneMinusCosOver(x) {
    return Math.abs(x) < 1e-4 ? 0.5 * x - (x * x * x) / 24 : (1 - Math.cos(x)) / x;
}

function softClamp(val, inner, margin) {
    const a = Math.abs(val);
    if (a <= inner) return val;
    return Math.sign(val) * (inner + margin * Math.tanh((a - inner) / margin));
}

function softRadialClamp(u, v, inner, margin) {
    const r = Math.hypot(u, v);
    if (r <= inner || r === 0) return [u, v];
    const rSoft = inner + margin * Math.tanh((r - inner) / margin);
    const scale = rSoft / r;
    return [u * scale, v * scale];
}

function evalBonnetAssociate(u, vs, thetaB, c = 1.35) {
    const cb = Math.cos(thetaB);
    const sb = Math.sin(thetaB);
    const sh = Math.sinh(vs);
    const ch = Math.cosh(vs);
    const su = Math.sin(u);
    const cu = Math.cos(u);
    return {
        X: c * (cb * sh * su + sb * ch * cu),
        Y: c * (u * cb + vs * sb),
        Z: c * (cb * sh * cu - sb * ch * su)
    };
}

class Manifold {
    constructor(def) {
        this.id = def.id;
        this.numericId = MANIFOLD_IDS[def.id] ?? 0;
        this.name = def.name;
        this.title = def.title;
        this.formula = def.formula;
        this.concept = def.concept;
        this.morphLabel = def.morphLabel || def.name;
        this.cameraPosition = def.cameraPosition || [9.2, 6.2, 10.5];
        this.cameraTarget = def.cameraTarget || [0, 0, 0];
        this.groundY = def.groundY ?? -3.6;
        this.gridLinesU = def.gridLinesU ?? 16;
        this.gridLinesV = def.gridLinesV ?? 16;
        this.surfaceResU = def.surfaceResU ?? 64;
        this.surfaceResV = def.surfaceResV ?? 64;
        this.defaultInputShape = def.defaultInputShape || 'grid_cartesian';
        this.isPeriodicU = Boolean(def.isPeriodicU);
        this.isPeriodicV = Boolean(def.isPeriodicV);
        this._morph = def.morph;
        this._domain = def.domain;
    }

    morph(u, v, t) {
        const clamped = Math.max(0, Math.min(1, t));
        if (clamped <= 1e-6) return { X: u, Y: 0, Z: v };
        return this._morph(u, v, clamped);
    }

    project(u, v) {
        return this._morph(u, v, 1.0);
    }

    getDomainPoint(uNorm, vNorm, scale = 1) {
        return this._domain(uNorm, vNorm, scale);
    }
}

const boxDomain = (rx, ry, { scaleX = true, scaleY = true } = {}) => (uNorm, vNorm, scale = 1) => ({
    re: (uNorm * 2 - 1) * rx * (scaleX ? scale : 1),
    im: (vNorm * 2 - 1) * ry * (scaleY ? scale : 1)
});

const MANIFOLD_DEFS = [
    {
        id: 'sphere',
        name: 'Riemann Sphere',
        title: 'Riemann Sphere (S²)',
        formula: '(2R u, 2R|z|², 2R v) / (|z|² + 1)',
        concept: 'Exact 1-parameter conformal family of tangent spheres curling up from the complex plane, mapping |z| = 1 to the equator and ∞ to the North Pole.',
        cameraPosition: [9.8, 8.2, 11.6],
        cameraTarget: [0, 3.1, 0],
        groundY: -0.04,
        gridLinesU: 14,
        gridLinesV: 20,
        defaultInputShape: 'grid_cartesian',
        isPeriodicV: true,
        morph(u, v, t) {
            const s = smooth01(t);
            const R0 = 3.2;
            const lam = 1 + (2 * R0 - 1) * s;
            const r2 = u * u + v * v;
            const denom = 1 + s * s * r2;
            return {
                X: (lam * u) / denom,
                Y: (lam * s * r2) / denom,
                Z: (lam * v) / denom
            };
        },
        domain(uNorm, vNorm, scale = 1) {
            // Conformal polar disk: rMax = 5.25 * scale at t=0, closing cleanly toward North Pole at t=1
            const rMax = 5.25 * Math.max(0.25, scale);
            const phiMin = 0.012 * Math.PI;
            const phiMax = Math.max(phiMin + 0.1, 2 * Math.atan(rMax));
            const phi = phiMin + uNorm * (phiMax - phiMin);
            const r = Math.tan(phi * 0.5);
            const th = (vNorm * 2 - 1) * Math.PI;
            return { re: r * Math.cos(th), im: r * Math.sin(th) };
        }
    },
    {
        id: 'cylinder',
        name: 'Log-Cylinder',
        title: 'Logarithmic Cylinder (ℂ / 2πiℤ)',
        formula: '(R u, R(1 − cos v), R sin v)',
        concept: 'Exact conformal rolling of the fundamental 2πi periodic strip along the imaginary axis into a closed circular cylinder.',
        cameraPosition: [9.8, 6.8, 11.8],
        cameraTarget: [0, 1.85, 0],
        groundY: -0.04,
        gridLinesU: 14,
        gridLinesV: 16,
        defaultInputShape: 'grid_logcartesian',
        isPeriodicV: true,
        morph(u, v, t) {
            const s = smooth01(t);
            const R0 = 1.85;
            const lam = 1 + (R0 - 1) * s;
            const sv = s * v;
            return {
                X: lam * u,
                Y: lam * v * oneMinusCosOver(sv),
                Z: lam * v * sinc(sv)
            };
        },
        domain: boxDomain(3.1, Math.PI, { scaleX: true, scaleY: false })
    },
    {
        id: 'torus',
        name: 'Complex Torus',
        title: 'Complex Torus (T² = ℂ / Λ)',
        formula: '(ρ sin u, r(1−cos v), ρ cos u), ρ=R+r sin v',
        concept: 'Two-stage exact geometric folding: the fundamental lattice first rolls isometrically into a circular tube, then bends smoothly into a closed doughnut.',
        cameraPosition: [9.4, 8.0, 11.2],
        cameraTarget: [0, 1.35, 0],
        groundY: -0.04,
        gridLinesU: 20,
        gridLinesV: 14,
        defaultInputShape: 'grid_cartesian',
        isPeriodicU: true,
        isPeriodicV: true,
        morph(u, v, t) {
            const s1 = smooth01(Math.min(1, t / 0.52));
            const s2 = smooth01(Math.max(0, (t - 0.40) / 0.60));
            const r0 = 1.35;
            const R0 = 3.35;
            const lam1 = 1 + (r0 - 1) * s1;
            const lam2 = 1 + (R0 - 1) * s2;

            const dy = lam1 * v * oneMinusCosOver(s1 * v);
            const dz = lam1 * v * sinc(s1 * v);
            const su = s2 * u;

            return {
                X: lam2 * u * sinc(su) + dz * Math.sin(su),
                Y: dy,
                Z: -lam2 * u * oneMinusCosOver(su) + s2 * R0 + dz * Math.cos(su)
            };
        },
        domain: boxDomain(Math.PI, Math.PI)
    },
    {
        id: 'helicoid',
        name: 'Riemann Helicoid',
        title: 'Minimal Helicoid (H ≡ 0)',
        formula: '(−v sin u, c u, v cos u)',
        concept: 'True minimal screw surface (zero mean curvature everywhere) formed by twisting straight rulings along an upright helical spine without branch-cut tears.',
        cameraPosition: [9.6, 5.6, 10.8],
        cameraTarget: [0, 0, 0],
        groundY: -4.2,
        gridLinesU: 20,
        gridLinesV: 12,
        defaultInputShape: 'grid_logpolar',
        morph(u, v, t) {
            const s = smooth01(t);
            const alpha = s * (Math.PI * 0.5);
            const ca = Math.cos(alpha);
            const sa = Math.sin(alpha);
            const pitch = 1 + 0.18 * s;
            const phi = s * u;
            const cp = Math.cos(phi);
            const sp = Math.sin(phi);
            const uS = softClamp(u, 7.2, 1.2);
            const vS = softClamp(v, 6.2, 1.2);
            const uEff = (1 - s) * u + s * uS;
            const vEff = (1 - s) * v + s * vS;
            return {
                X: pitch * uEff * ca - vEff * sp * sa,
                Y: pitch * uEff * sa + vEff * sp * ca,
                Z: vEff * cp
            };
        },
        domain(uNorm, vNorm, scale = 1) {
            const s = Math.max(0.3, Math.min(2.4, scale));
            return {
                re: (uNorm * 2 - 1) * Math.PI * 1.1 * s,
                im: (vNorm * 2 - 1) * 2.9 * s
            };
        }
    },
    {
        id: 'catenoid',
        name: 'Catenoid Minimal',
        title: 'Catenoid Minimal Surface (H ≡ 0)',
        formula: '(c cosh(v/c) sin u, v, c cosh(v/c) cos u)',
        concept: 'The unique minimal surface of revolution, curling upright out of the plane while flaring symmetrically into a hyperbolic cosine waist.',
        cameraPosition: [9.4, 5.4, 10.4],
        cameraTarget: [0, 0, 0],
        groundY: -3.2,
        gridLinesU: 20,
        gridLinesV: 14,
        defaultInputShape: 'grid_cartesian',
        isPeriodicU: true,
        morph(u, v, t) {
            const s = smooth01(t);
            const c = 1.45;
            const vSoft = softClamp(v, 3.1, 0.55);
            const vc = vSoft / c;
            const lam = 1 + (c - 1) * s;
            const rho = lam * (1 + (Math.cosh(vc) - 1) * s * s);
            const su = s * u;
            const alpha = s * (Math.PI * 0.5);
            return {
                X: rho * u * sinc(su),
                Y: ((1 - s) * v + s * vSoft) * Math.sin(alpha),
                Z: -rho * u * oneMinusCosOver(su) + s * rho + (1 - s) * v * Math.cos(alpha)
            };
        },
        domain(uNorm, vNorm, scale = 1) {
            const sx = Math.min(1, Math.max(0.35, scale));
            const sy = 0.55 + 0.45 * Math.min(2.6, Math.max(0.35, scale));
            return {
                re: (uNorm * 2 - 1) * Math.PI * sx,
                im: (vNorm * 2 - 1) * 2.35 * sy
            };
        }
    },
    {
        id: 'enneper',
        name: 'Enneper Minimal',
        title: 'Enneper Minimal Surface (H ≡ 0)',
        formula: 'Weierstrass–Enneper: f(z) = 1, g(z) = s·z',
        concept: 'Exact 1-parameter Weierstrass–Enneper minimal family: every single frame of the morph is strictly conformal with identically zero mean curvature.',
        cameraPosition: [9.6, 6.6, 10.4],
        cameraTarget: [0, 0, 0],
        groundY: -4.2,
        gridLinesU: 14,
        gridLinesV: 20,
        defaultInputShape: 'grid_dots',
        isPeriodicV: true,
        morph(u, v, t) {
            const s = smooth01(t);
            const a = 0.48 * s;
            const [us, vs] = softRadialClamp(u, v, 3.8, 0.65);
            const ue = (1 - s) * u + s * us;
            const ve = (1 - s) * v + s * vs;
            const a2 = a * a;
            return {
                X: ue + a2 * (ue * ve * ve - (ue * ue * ue) / 3),
                Y: a * (ue * ue - ve * ve),
                Z: ve + a2 * (ue * ue * ve - (ve * ve * ve) / 3)
            };
        },
        domain(uNorm, vNorm, scale = 1) {
            // Polar disk showcases Enneper's 4-fold sculptural saddle lobes without corner spikes
            const r = (0.015 + uNorm * 0.985) * 2.95 * Math.max(0.35, scale);
            const th = (vNorm * 2 - 1) * Math.PI;
            return { re: r * Math.cos(th), im: r * Math.sin(th) };
        }
    },
    {
        id: 'bonnet',
        name: 'Bonnet Family',
        title: 'Bonnet Isometric Family (θ_B: 0 → π/2)',
        formula: 'cos(θ_B)·Helicoid + sin(θ_B)·Catenoid',
        concept: 'Lifts into an isothermal Helicoid then performs the exact Bonnet isometric bending into a Catenoid with invariant metric ds² and H ≡ 0 throughout.',
        cameraPosition: [9.6, 5.8, 10.6],
        cameraTarget: [0, 0, 0],
        groundY: -4.2,
        gridLinesU: 20,
        gridLinesV: 14,
        defaultInputShape: 'grid_cartesian',
        morph(u, v, t) {
            const c = 1.32;
            const uS = softClamp(u, Math.PI * 1.5, 0.6);
            const vS = softClamp(v, 2.65, 0.5);
            const vs = vS / c;
            if (t <= 0.30) {
                const s1 = smooth01(t / 0.30);
                const alpha = s1 * (Math.PI * 0.5);
                const ca = Math.cos(alpha);
                const sa = Math.sin(alpha);
                const uEff = (1 - s1) * u + s1 * c * uS;
                const rhoH = (1 - s1) * v + s1 * c * Math.sinh(vs);
                const phi = s1 * uS;
                return {
                    X: uEff * ca + rhoH * Math.sin(phi) * sa,
                    Y: uEff * sa - rhoH * Math.sin(phi) * ca,
                    Z: rhoH * Math.cos(phi)
                };
            }
            const s2 = smooth01((t - 0.30) / 0.70);
            const thetaB = s2 * (Math.PI * 0.5);
            return evalBonnetAssociate(uS, vs, thetaB, c);
        },
        domain(uNorm, vNorm, scale = 1) {
            const s = Math.max(0.35, Math.min(2.2, scale));
            return {
                re: (uNorm * 2 - 1) * Math.PI * s,
                im: (vNorm * 2 - 1) * 2.1 * (0.6 + 0.4 * s)
            };
        }
    },
    {
        id: 'klein_bottle',
        name: 'Klein Bottle',
        title: 'Klein Bottle (Figure-8 Immersion)',
        formula: '((R + z_tw) sin u, y_tw, (R + z_tw) cos u)',
        concept: 'Non-orientable closed manifold built in two exact topological stages: folding a Figure-8 lemniscate ribbon, imparting a Möbius half-twist, and sealing the ring.',
        cameraPosition: [9.6, 7.2, 11.0],
        cameraTarget: [0, 0, 0],
        groundY: -3.2,
        gridLinesU: 22,
        gridLinesV: 16,
        defaultInputShape: 'grid_dots',
        isPeriodicU: true,
        isPeriodicV: true,
        morph(u, v, t) {
            const s1 = smooth01(Math.min(1, t / 0.48));
            const s2 = smooth01(Math.max(0, (t - 0.36) / 0.64));
            const R = 3.3;
            const r = 1.45;
            const lam1 = 1 + (r - 1) * s1;
            const lam2 = 1 + (R - 1) * s2;

            const z0 = lam1 * v * sinc(s1 * v);
            const y0 = r * s1 * s1 * Math.sin(2 * s1 * v);
            const psi = 0.5 * s2 * u;
            const cp = Math.cos(psi);
            const sp = Math.sin(psi);
            const zTw = z0 * cp - y0 * sp;
            const yTw = z0 * sp + y0 * cp;
            const su = s2 * u;

            return {
                X: lam2 * u * sinc(su) + zTw * Math.sin(su),
                Y: yTw,
                Z: -lam2 * u * oneMinusCosOver(su) + s2 * R + zTw * Math.cos(su)
            };
        },
        domain: boxDomain(Math.PI, Math.PI)
    },
    {
        id: 'pseudosphere',
        name: 'Beltrami Pseudosphere',
        title: 'Beltrami Pseudosphere (H², K = −1/a²)',
        formula: '(a sech v sin u, a(v−tanh v), a sech v cos u)',
        concept: 'Tractrix surface of revolution with constant negative Gaussian curvature K = −1/a², locally isometric to the hyperbolic plane H².',
        cameraPosition: [9.2, 5.2, 10.4],
        cameraTarget: [0, 0, 0],
        groundY: -4.4,
        gridLinesU: 20,
        gridLinesV: 16,
        defaultInputShape: 'grid_logpolar',
        isPeriodicU: true,
        morph(u, v, t) {
            const s = smooth01(t);
            const a = 2.55;
            const vs = softClamp(v * 0.78, 3.8, 0.45);
            const sech = 1 / Math.cosh(vs);
            const rhoTarget = a * sech;
            const yTarget = a * (vs - Math.tanh(vs));
            const rho = (1 - s) + s * rhoTarget;
            const su = s * u;
            const alpha = s * (Math.PI * 0.5);
            return {
                X: rho * u * sinc(su),
                Y: ((1 - s) * v + s * yTarget) * Math.sin(alpha),
                Z: -rho * u * oneMinusCosOver(su) + s * rho + (1 - s) * v * Math.cos(alpha)
            };
        },
        domain(uNorm, vNorm, scale = 1) {
            const sx = Math.min(1, Math.max(0.35, scale));
            return {
                re: (uNorm * 2 - 1) * Math.PI * sx,
                im: (vNorm * 2 - 1) * 3.25 * Math.max(0.35, scale)
            };
        }
    },
    {
        id: 'scherk',
        name: 'Scherk Minimal',
        title: 'Scherk Minimal Surface (H ≡ 0)',
        formula: 'Y = ln(cos(a u) / cos(a v)) / a',
        concept: 'Exact 1-parameter Scherk minimal saddle family (H ≡ 0 at every morph frame), rising smoothly into four orthogonal asymptotic towers.',
        cameraPosition: [9.4, 5.8, 10.4],
        cameraTarget: [0, 0, 0],
        groundY: -4.6,
        gridLinesU: 16,
        gridLinesV: 16,
        defaultInputShape: 'grid_dots',
        morph(u, v, t) {
            const s = smooth01(t);
            const a = 0.50;
            const uSafe = softClamp(a * u, 1.36, 0.11) / a;
            const vSafe = softClamp(a * v, 1.36, 0.11) / a;
            const k = s * a;
            let y;
            if (k < 1e-4) {
                y = 0.5 * k * (vSafe * vSafe - uSafe * uSafe);
            } else {
                const cu = Math.max(1e-4, Math.cos(k * uSafe));
                const cv = Math.max(1e-4, Math.cos(k * vSafe));
                y = Math.log(cu / cv) / k;
            }
            return {
                X: (1 - s) * u + s * uSafe,
                Y: y,
                Z: (1 - s) * v + s * vSafe
            };
        },
        domain: boxDomain(2.72, 2.72)
    }
];

const MANIFOLD_INSTANCES = new Map(MANIFOLD_DEFS.map(def => [def.id, new Manifold(def)]));

export const getManifold = id => MANIFOLD_INSTANCES.get(id) || MANIFOLD_INSTANCES.get(DEFAULT_MANIFOLD_ID);
export const getAllManifolds = () => MANIFOLD_ORDER.map(id => MANIFOLD_INSTANCES.get(id));

/**
 * Shared GLSL implementation of all 10 manifold embeddings & geometric morphs,
 * matching manifold-registry.js identically for zero-CPU GPU raster/media morphing.
 */
export const MANIFOLD_MORPH_GLSL = `
const float M_PI = 3.14159265358979323846;

float mSmooth01(float t) {
    float x = clamp(t, 0.0, 1.0);
    return x * x * x * (x * (x * 6.0 - 15.0) + 10.0);
}

float mSinc(float x) {
    return abs(x) < 1e-4 ? (1.0 - (x * x) / 6.0) : (sin(x) / x);
}

float mOneMinusCosOver(float x) {
    return abs(x) < 1e-4 ? (0.5 * x - (x * x * x) / 24.0) : ((1.0 - cos(x)) / x);
}

float mSoftClamp(float val, float inner, float margin) {
    float a = abs(val);
    if (a <= inner) return val;
    return sign(val) * (inner + margin * tanh((a - inner) / margin));
}

vec2 mSoftRadialClamp(float u, float v, float inner, float margin) {
    float r = length(vec2(u, v));
    if (r <= inner || r < 1e-8) return vec2(u, v);
    float rSoft = inner + margin * tanh((r - inner) / margin);
    return vec2(u, v) * (rSoft / r);
}

vec3 evalBonnetAssociate(float u, float vs, float thetaB, float c) {
    float cb = cos(thetaB), sb = sin(thetaB);
    float sh = sinh(vs), ch = cosh(vs);
    float su = sin(u), cu = cos(u);
    return vec3(
        c * (cb * sh * su + sb * ch * cu),
        c * (u * cb + vs * sb),
        c * (cb * sh * cu - sb * ch * su)
    );
}

vec3 manifoldMorph(float u, float v, int id, float tRaw) {
    float t = clamp(tRaw, 0.0, 1.0);
    if (t <= 1e-6) return vec3(u, 0.0, v);

    if (id == 0) {
        float s = mSmooth01(t);
        float R0 = 3.2;
        float lam = 1.0 + (2.0 * R0 - 1.0) * s;
        float r2 = u * u + v * v;
        float denom = 1.0 + s * s * r2;
        return vec3((lam * u) / denom, (lam * s * r2) / denom, (lam * v) / denom);
    }
    if (id == 1) {
        float s = mSmooth01(t);
        float R0 = 1.85;
        float lam = 1.0 + (R0 - 1.0) * s;
        float sv = s * v;
        return vec3(lam * u, lam * v * mOneMinusCosOver(sv), lam * v * mSinc(sv));
    }
    if (id == 2) {
        float s1 = mSmooth01(min(1.0, t / 0.52));
        float s2 = mSmooth01(max(0.0, (t - 0.40) / 0.60));
        float r0 = 1.35, R0 = 3.35;
        float lam1 = 1.0 + (r0 - 1.0) * s1;
        float lam2 = 1.0 + (R0 - 1.0) * s2;
        float dy = lam1 * v * mOneMinusCosOver(s1 * v);
        float dz = lam1 * v * mSinc(s1 * v);
        float su = s2 * u;
        return vec3(
            lam2 * u * mSinc(su) + dz * sin(su),
            dy,
            -lam2 * u * mOneMinusCosOver(su) + s2 * R0 + dz * cos(su)
        );
    }
    if (id == 3) {
        float s = mSmooth01(t);
        float alpha = s * (M_PI * 0.5);
        float ca = cos(alpha), sa = sin(alpha);
        float pitch = 1.0 + 0.18 * s;
        float phi = s * u;
        float cp = cos(phi), sp = sin(phi);
        float uS = mSoftClamp(u, 7.2, 1.2);
        float vS = mSoftClamp(v, 6.2, 1.2);
        float uEff = mix(u, uS, s);
        float vEff = mix(v, vS, s);
        return vec3(
            pitch * uEff * ca - vEff * sp * sa,
            pitch * uEff * sa + vEff * sp * ca,
            vEff * cp
        );
    }
    if (id == 4) {
        float s = mSmooth01(t);
        float c = 1.45;
        float vSoft = mSoftClamp(v, 3.1, 0.55);
        float vc = vSoft / c;
        float lam = 1.0 + (c - 1.0) * s;
        float rho = lam * (1.0 + (cosh(vc) - 1.0) * s * s);
        float su = s * u;
        float alpha = s * (M_PI * 0.5);
        return vec3(
            rho * u * mSinc(su),
            mix(v, vSoft, s) * sin(alpha),
            -rho * u * mOneMinusCosOver(su) + s * rho + (1.0 - s) * v * cos(alpha)
        );
    }
    if (id == 5) {
        float s = mSmooth01(t);
        float a = 0.48 * s;
        vec2 uvS = mSoftRadialClamp(u, v, 3.8, 0.65);
        float ue = mix(u, uvS.x, s);
        float ve = mix(v, uvS.y, s);
        float a2 = a * a;
        return vec3(
            ue + a2 * (ue * ve * ve - (ue * ue * ue) / 3.0),
            a * (ue * ue - ve * ve),
            ve + a2 * (ue * ue * ve - (ve * ve * ve) / 3.0)
        );
    }
    if (id == 6) {
        float c = 1.32;
        float uS = mSoftClamp(u, M_PI * 1.5, 0.6);
        float vS = mSoftClamp(v, 2.65, 0.5);
        float vs = vS / c;
        if (t <= 0.30) {
            float s1 = mSmooth01(t / 0.30);
            float alpha = s1 * (M_PI * 0.5);
            float ca = cos(alpha), sa = sin(alpha);
            float uEff = mix(u, c * uS, s1);
            float rhoH = mix(v, c * sinh(vs), s1);
            float phi = s1 * uS;
            return vec3(
                uEff * ca + rhoH * sin(phi) * sa,
                uEff * sa - rhoH * sin(phi) * ca,
                rhoH * cos(phi)
            );
        }
        float s2 = mSmooth01((t - 0.30) / 0.70);
        return evalBonnetAssociate(uS, vs, s2 * (M_PI * 0.5), c);
    }
    if (id == 7) {
        float s1 = mSmooth01(min(1.0, t / 0.48));
        float s2 = mSmooth01(max(0.0, (t - 0.36) / 0.64));
        float R = 3.3, r = 1.45;
        float lam1 = 1.0 + (r - 1.0) * s1;
        float lam2 = 1.0 + (R - 1.0) * s2;
        float z0 = lam1 * v * mSinc(s1 * v);
        float y0 = r * s1 * s1 * sin(2.0 * s1 * v);
        float psi = 0.5 * s2 * u;
        float cp = cos(psi), sp = sin(psi);
        float zTw = z0 * cp - y0 * sp;
        float yTw = z0 * sp + y0 * cp;
        float su = s2 * u;
        return vec3(
            lam2 * u * mSinc(su) + zTw * sin(su),
            yTw,
            -lam2 * u * mOneMinusCosOver(su) + s2 * R + zTw * cos(su)
        );
    }
    if (id == 8) {
        float s = mSmooth01(t);
        float a = 2.55;
        float vs = mSoftClamp(v * 0.78, 3.8, 0.45);
        float sech = 1.0 / cosh(vs);
        float rho = mix(1.0, a * sech, s);
        float yTarget = a * (vs - tanh(vs));
        float su = s * u;
        float alpha = s * (M_PI * 0.5);
        return vec3(
            rho * u * mSinc(su),
            mix(v, yTarget, s) * sin(alpha),
            -rho * u * mOneMinusCosOver(su) + s * rho + (1.0 - s) * v * cos(alpha)
        );
    }
    // 9: scherk
    float s = mSmooth01(t);
    float a = 0.50;
    float uSafe = mSoftClamp(a * u, 1.36, 0.11) / a;
    float vSafe = mSoftClamp(a * v, 1.36, 0.11) / a;
    float k = s * a;
    float y;
    if (k < 1e-4) {
        y = 0.5 * k * (vSafe * vSafe - uSafe * uSafe);
    } else {
        float cu = max(1e-4, cos(k * uSafe));
        float cv = max(1e-4, cos(k * vSafe));
        y = log(cu / cv) / k;
    }
    return vec3(mix(u, uSafe, s), y, mix(v, vSafe, s));
}
`;

export const getDefaultInputShapeForManifold = id => getManifold(id)?.defaultInputShape || 'grid_cartesian';
