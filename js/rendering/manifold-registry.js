class Manifold {
    constructor({ id, name, title, formula, concept, project, morphIntermediate, domain }) {
        this.id = id;
        this.name = name;
        this.title = title;
        this.formula = formula;
        this.concept = concept;
        this._project = project;
        this._morphIntermediate = morphIntermediate || null;
        this._domain = domain || null;
    }

    project(u, v) { return this._project(u, v); }

    morph(u, v, t) {
        if (t <= 0.0001) return { X: u, Y: 0, Z: v };
        if (t >= 0.9999) return this.project(u, v);
        const eased = (1 - Math.cos(Math.PI * t)) / 2;
        if (this._morphIntermediate) return this._morphIntermediate(u, v, eased);
        const target = this.project(u, v);
        return { X: (1 - eased) * u + eased * target.X, Y: eased * target.Y, Z: (1 - eased) * v + eased * target.Z };
    }

    getDomainPoint(uNorm, vNorm) {
        return this._domain ? this._domain(uNorm, vNorm) : { re: (uNorm * 2 - 1) * 4.5, im: (vNorm * 2 - 1) * 4.5 };
    }
}

const boxDomain = (rx, ry) => (u, v) => ({ re: (u * 2 - 1) * rx, im: (v * 2 - 1) * ry });

function evalBonnet(u, v, thetaB, scale = 2.4) {
    const us = u * 0.35;
    const vs = Math.max(-3, Math.min(3, v * 0.35));
    const cb = Math.cos(thetaB), sb = Math.sin(thetaB);
    const sh = Math.sinh(vs), ch = Math.cosh(vs), su = Math.sin(us), cu = Math.cos(us);
    return {
        X: (cb * sh * su + sb * ch * cu) * scale,
        Y: (us * cb + vs * sb) * scale,
        Z: (-cb * sh * cu + sb * ch * su) * scale
    };
}

const MANIFOLD_DEFS = [
    {
        id: 'sphere', name: 'Riemann Sphere', title: 'Riemann Sphere (S²)',
        formula: 'Stereographic: (2u, 2u²+2v², 2v) / (u²+v²+1)',
        concept: 'A true geometric conformal stereographic morph. The complex plane bends upwards into a sphere, mapping the unit circle to the equator and ∞ to the North Pole.',
        project(u, v) {
            const r2 = u * u + v * v, d = r2 + 1;
            return { X: (10 * u) / d, Y: (10 * r2) / d, Z: (10 * v) / d };
        },
        morphIntermediate(u, v, eased) {
            const r = Math.hypot(u, v), alpha = 2 * Math.atan(r);
            if (alpha < 0.0001) return { X: u, Y: 0, Z: v };
            const theta = Math.atan2(v, u), cur = eased * alpha;
            const rt = (r / cur) * (1 - eased) + 5 * eased;
            return { X: rt * Math.sin(cur) * Math.cos(theta), Y: rt * (1 - Math.cos(cur)), Z: rt * Math.sin(cur) * Math.sin(theta) };
        },
        domain(u, v) {
            const r = Math.tan((u * Math.PI * 0.96) / 2), th = (v * 2 - 1) * Math.PI;
            return { re: r * Math.cos(th), im: r * Math.sin(th) };
        }
    },
    {
        id: 'cylinder', name: 'Log-Cylinder', title: 'Logarithmic Cylinder',
        formula: '(u, R(1 - cos(v/R)), R sin(v/R))',
        concept: 'The plane is physically rolled into a cylinder along the imaginary axis, wrapping periodic periods into closed orbits.',
        project(u, v) { return { X: u, Y: 2.8 * (1 - Math.cos(v / 2.8)), Z: 2.8 * Math.sin(v / 2.8) }; },
        morphIntermediate(u, v, eased) {
            const R = 2.8 / eased, a = v / R;
            return { X: u, Y: R * (1 - Math.cos(a)), Z: R * Math.sin(a) };
        },
        domain: boxDomain(14, Math.PI * 2.8)
    },
    {
        id: 'torus', name: 'Complex Torus', title: 'Complex Torus (T²)',
        formula: '((R + r cos θ) cos φ, r sin θ, (R + r cos θ) sin φ)',
        concept: 'Double-periodic lattice folding. The plane is rolled horizontally into a tube, then curled vertically to close into a doughnut.',
        project(u, v) {
            const th = u / 1.8, ph = v / 4.5, rho = 4.5 + 1.8 * Math.cos(th);
            return { X: rho * Math.cos(ph), Y: 1.8 * Math.sin(th), Z: rho * Math.sin(ph) };
        },
        morphIntermediate(u, v, eased) {
            const r1 = Math.min(eased * 1.8, 1), r2 = Math.max((eased - 0.4) / 0.6, 0);
            const R1 = 1.8 / Math.max(0.001, r1), a1 = u / R1;
            const X1 = R1 * Math.sin(a1), Y1 = R1 * (1 - Math.cos(a1)), Z1 = v;
            if (r2 <= 0.0001) return { X: X1, Y: Y1, Z: Z1 };
            const t = this.project(u, v);
            return { X: (1 - r2) * X1 + r2 * t.X, Y: (1 - r2) * Y1 + r2 * t.Y, Z: (1 - r2) * Z1 + r2 * t.Z };
        },
        domain: boxDomain(Math.PI * 1.8, Math.PI * 4.5)
    },
    {
        id: 'helicoid', name: 'Riemann Helicoid', title: 'Riemann Helicoid',
        formula: '(u, c · arg(w), v)',
        concept: 'Unrolling multi-valued branch cuts vertically into an infinite minimal screw-surface where sheets seamlessly connect.',
        project(u, v) { return { X: u, Y: 1.3 * Math.atan2(v, u), Z: v }; },
        morphIntermediate(u, v, eased) { return { X: u, Y: eased * 1.3 * Math.atan2(v, u), Z: v }; },
        domain(u, v) {
            const r = u * 5.5, th = (v * 2 - 1) * Math.PI * 2;
            return { re: r * Math.cos(th), im: r * Math.sin(th) };
        }
    },
    {
        id: 'catenoid', name: 'Catenoid Minimal', title: 'Catenoid Minimal Surface',
        formula: '(c cosh(v/c) cos(u/c), v, c cosh(v/c) sin(u/c))',
        concept: 'The only minimal surface of revolution. Holomorphically conjugate to the Helicoid under the Weierstrass representation.',
        project(u, v) {
            const vc = Math.max(-3.5, Math.min(3.5, v / 2)), ch = Math.cosh(vc), ua = u / 2;
            return { X: 2 * ch * Math.cos(ua), Y: vc * 2, Z: 2 * ch * Math.sin(ua) };
        },
        domain: boxDomain(Math.PI * 2, 6)
    },
    {
        id: 'enneper', name: 'Enneper Minimal', title: 'Enneper Minimal Surface',
        formula: 'Weierstrass-Enneper (f=1, g=z)',
        concept: 'Self-intersecting minimal surface with zero mean curvature, generated by Weierstrass representation with algebraic growth.',
        project(u, v) {
            const us = u * 0.32, vs = v * 0.32;
            return {
                X: (us - (us ** 3) / 3 + us * vs * vs) * 2,
                Y: (us * us - vs * vs) * 2,
                Z: (vs - (vs ** 3) / 3 + us * us * vs) * 2
            };
        },
        domain: boxDomain(3.5, 3.5)
    },
    {
        id: 'bonnet', name: 'Bonnet Family', title: 'Bonnet Isometric Family',
        formula: 'cos(θ_B) · Helicoid + sin(θ_B) · Catenoid',
        concept: 'A 1-parameter continuous isometric deformation family connecting Helicoid and Catenoid with invariant Riemannian metric.',
        project(u, v) { return evalBonnet(u, v, Math.PI / 2); },
        morphIntermediate(u, v, eased) {
            const p = evalBonnet(u, v, eased * (Math.PI / 2));
            return { X: (1 - eased) * u + eased * p.X, Y: eased * p.Y, Z: (1 - eased) * v + eased * p.Z };
        },
        domain: boxDomain(4, 2.2)
    },
    {
        id: 'klein_bottle', name: 'Klein Bottle', title: 'Klein Bottle Immersion',
        formula: 'Figure-8 Immersion in R³',
        concept: 'Non-orientable closed 2D manifold immersed in 3D. Features one continuous boundaryless surface with self-intersection.',
        project(u, v) {
            const h = u * 0.5, ch = Math.cos(h), sh = Math.sin(h), sv = Math.sin(v), s2 = Math.sin(2 * v);
            const r = 4 + 1.6 * ch * sv - 1.6 * sh * s2;
            return { X: r * Math.cos(u), Y: 1.6 * sh * sv + 1.6 * ch * s2, Z: r * Math.sin(u) };
        },
        domain: boxDomain(Math.PI, Math.PI)
    },
    {
        id: 'pseudosphere', name: 'Beltrami Pseudosphere', title: 'Beltrami Pseudosphere (H²)',
        formula: '(a sech(v) cos(u), a(v - tanh(v)), a sech(v) sin(u))',
        concept: 'Surface of constant negative Gaussian curvature -1/a², providing a local isometric embedding of the hyperbolic plane H².',
        project(u, v) {
            const vc = Math.max(-3.5, Math.min(3.5, v * 0.6)), sech = 1 / Math.cosh(vc);
            return { X: 3 * sech * Math.cos(u), Y: 3 * (vc - Math.tanh(vc)), Z: 3 * sech * Math.sin(u) };
        },
        domain: boxDomain(Math.PI, 3.5)
    },
    {
        id: 'scherk', name: 'Scherk Minimal', title: 'Scherk Minimal Surface',
        formula: 'Y = ln(cos(a u) / cos(a v)) / a',
        concept: 'Doubly periodic minimal surface discovered by Heinrich Scherk in 1834, forming an infinite checkerboard of saddle towers.',
        project(u, v) {
            const ratio = Math.max(1e-4, Math.abs(Math.cos(0.5 * u))) / Math.max(1e-4, Math.abs(Math.cos(0.5 * v)));
            return { X: u, Y: Math.max(-6.5, Math.min(6.5, 2 * Math.log(ratio))), Z: v };
        },
        morphIntermediate(u, v, eased) { return { X: u, Y: eased * this.project(u, v).Y, Z: v }; },
        domain: boxDomain(3.5, 3.5)
    }
];

const MANIFOLD_INSTANCES = new Map(MANIFOLD_DEFS.map(def => [def.id, new Manifold(def)]));
const DOTS_DEFAULT_MANIFOLDS = new Set(['enneper', 'klein_bottle', 'bonnet', 'pseudosphere', 'scherk']);

export const DEFAULT_MANIFOLD_ID = 'sphere';
export const getManifold = id => MANIFOLD_INSTANCES.get(id) || MANIFOLD_INSTANCES.get(DEFAULT_MANIFOLD_ID);
export const getAllManifolds = () => Array.from(MANIFOLD_INSTANCES.values());
export const getDefaultInputShapeForManifold = id => (DOTS_DEFAULT_MANIFOLDS.has(id) ? 'grid_dots' : 'grid_logcartesian');
