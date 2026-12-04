import { parseExpression } from './parser.js';

export const STANDARD_CUSTOM_FUNCTIONS = Object.freeze([
    'cos', 'sin', 'tan', 'sec', 'exp', 'ln', 'sinh', 'tanh',
    'asin', 'atan', 'power', 'mobius', 'zeta', 'gamma', 'loggamma', 'bessel', 'polynomial'
]);

export const BUILDER_FUNCTION_SET = new Set(['c', 'identity', ...STANDARD_CUSTOM_FUNCTIONS]);

const EPS = 1e-12;
const near = (a, b) => Math.abs(a - b) < EPS;
const fmtNum = v => {
    const n = Number(v);
    if (!Number.isFinite(n) || n === 0) return '0';
    return String(Number(n.toPrecision(12)));
};

export const createFactor = (func = 'cos', extra = null) => ({
    func,
    chainedFunc: 'none',
    power: 1,
    reciprocal: false,
    log: false,
    exp: false,
    ...(extra || {})
});

export const defaultTermsForFunction = fnKey => ([{
    coeff: { re: 1, im: 0 },
    factors: [createFactor(BUILDER_FUNCTION_SET.has(fnKey) ? fnKey : 'cos')]
}]);

export const defaultExprForFunction = fnKey => {
    if (fnKey === 'identity') return 'z';
    if (fnKey === 'c') return 'c';
    return `${fnKey}(z)`;
};

const isSimpleAtom = s => /^[a-zA-Z0-9_.]+(\([^()]*\))?$/.test(s);
const wrapIfNeeded = s => (isSimpleAtom(s) ? s : `(${s})`);

function formatFactorExpr(factor, zArg) {
    const func = factor?.func;
    if (!func || func === 'none') return '';
    const inner = factor.chainedFunc && factor.chainedFunc !== 'none'
        ? (factor.chainedFunc === 'c' ? 'c' : factor.chainedFunc === 'identity' ? zArg : `${factor.chainedFunc}(${zArg})`)
        : zArg;
    let out = func === 'c' ? 'c' : func === 'identity' ? inner : `${func}(${inner})`;
    const power = typeof factor.power === 'number' ? factor.power : 1;
    if (!near(power, 1)) out = `${wrapIfNeeded(out)}^${fmtNum(power)}`;
    if (factor.reciprocal) out = `1/${wrapIfNeeded(out)}`;
    if (factor.log) out = `ln(${out})`;
    if (factor.exp) out = `exp(${out})`;
    return out;
}

function formatCoeffExpr(coeff, hasFactors) {
    const re = Number(coeff?.re) || 0;
    const im = Number(coeff?.im) || 0;
    if (re === 0 && im === 0) return { zero: true, neg: false, text: '0' };
    if (im === 0) {
        const neg = re < 0;
        const absRe = Math.abs(re);
        if (hasFactors && near(absRe, 1)) return { zero: false, neg, text: '' };
        return { zero: false, neg, text: fmtNum(absRe) };
    }
    if (re === 0) {
        const neg = im < 0;
        const absIm = Math.abs(im);
        const imText = near(absIm, 1) ? 'i' : `${fmtNum(absIm)}*i`;
        return { zero: false, neg, text: imText };
    }
    const imAbs = Math.abs(im);
    const imText = near(imAbs, 1) ? 'i' : `${fmtNum(imAbs)}*i`;
    return { zero: false, neg: false, text: `(${fmtNum(re)} ${im >= 0 ? '+' : '-'} ${imText})` };
}

export function termsToExpression(terms, zExpr = 'z') {
    const zArg = String(zExpr ?? 'z').trim() || 'z';
    if (!Array.isArray(terms) || !terms.length) return '0';
    const pieces = [];
    for (const term of terms) {
        const activeFactors = (term?.factors || []).filter(f => f?.func && f.func !== 'none');
        const c = formatCoeffExpr(term?.coeff, activeFactors.length > 0);
        if (c.zero) continue;
        const factorParts = activeFactors.map(f => formatFactorExpr(f, zArg)).filter(Boolean);
        let body;
        if (!factorParts.length) {
            body = c.text || '1';
        } else if (factorParts.length === 1 && !c.text && !c.neg) {
            body = factorParts[0];
        } else {
            const prod = factorParts.length === 1
                ? (c.text || c.neg ? wrapIfNeeded(factorParts[0]) : factorParts[0])
                : factorParts.map(wrapIfNeeded).join(' * ');
            body = c.text ? `${c.text}*${prod}` : prod;
        }
        pieces.push({ neg: c.neg, body });
    }
    if (!pieces.length) return '0';
    return pieces.map((p, i) => (i === 0 ? (p.neg ? `-${p.body}` : p.body) : `${p.neg ? ' - ' : ' + '}${p.body}`)).join('');
}

// --- Expression AST -> Builder terms ---

const unwrap = node => (node?.type === 'group' ? unwrap(node.expression) : node);

const cAdd = (a, b) => ({ re: a.re + b.re, im: a.im + b.im });
const cSub = (a, b) => ({ re: a.re - b.re, im: a.im - b.im });
const cMul = (a, b) => ({ re: a.re * b.re - a.im * b.im, im: a.re * b.im + a.im * b.re });
const cDiv = (a, b) => {
    const m = Math.max(Math.abs(b.re), Math.abs(b.im));
    if (m === 0) return null;
    const br = b.re / m, bi = b.im / m;
    const d = (br * br + bi * bi) * m;
    return { re: (a.re * br + a.im * bi) / d, im: (a.im * br - a.re * bi) / d };
};

function evalConst(raw) {
    const n = unwrap(raw);
    if (!n) return null;
    if (n.type === 'literal') return { re: Number(n.value?.re ?? n.value) || 0, im: Number(n.value?.im) || 0 };
    if (n.type === 'variable') {
        if (n.name === 'i') return { re: 0, im: 1 };
        if (n.name === 'pi') return { re: Math.PI, im: 0 };
        if (n.name === 'e') return { re: Math.E, im: 0 };
        return null;
    }
    if (n.type === 'unary') {
        const v = evalConst(n.argument);
        if (!v) return null;
        return n.op === '-' ? { re: -v.re, im: -v.im } : n.op === '+' ? v : null;
    }
    if (n.type === 'binary') {
        const l = evalConst(n.left), r = evalConst(n.right);
        if (!l || !r) return null;
        if (n.op === '+') return cAdd(l, r);
        if (n.op === '-') return cSub(l, r);
        if (n.op === '*') return cMul(l, r);
        if (n.op === '/') return cDiv(l, r);
        if (n.op === '^' && near(l.im, 0) && near(r.im, 0)) {
            const p = Math.pow(l.re, r.re);
            return Number.isFinite(p) ? { re: p, im: 0 } : null;
        }
    }
    return null;
}

function splitSum(raw, sign = 1, out = []) {
    const n = unwrap(raw);
    if (n.type === 'binary' && (n.op === '+' || n.op === '-')) {
        splitSum(n.left, sign, out);
        splitSum(n.right, n.op === '+' ? sign : -sign, out);
        return out;
    }
    if (n.type === 'unary' && (n.op === '+' || n.op === '-')) {
        splitSum(n.argument, n.op === '-' ? -sign : sign, out);
        return out;
    }
    out.push({ sign, node: n });
    return out;
}

function splitProduct(raw, denom = false, out = []) {
    const n = unwrap(raw);
    if (n.type === 'binary' && (n.op === '*' || n.op === '/')) {
        splitProduct(n.left, denom, out);
        splitProduct(n.right, n.op === '/' ? !denom : denom, out);
        return out;
    }
    if (n.type === 'unary' && (n.op === '+' || n.op === '-')) {
        if (n.op === '-') out.push({ denom: false, node: { type: 'literal', value: { re: -1, im: 0 } } });
        splitProduct(n.argument, denom, out);
        return out;
    }
    out.push({ denom, node: n });
    return out;
}

const normalizeFuncName = name => (name === 'log' ? 'ln' : name);

function extractFactor(raw, initialRecip, source) {
    let cur = unwrap(raw);
    let exp = false, log = false, reciprocal = Boolean(initialRecip), power = 1;

    const peelCall = (node, target) => {
        if (node.type === 'call' && node.args?.length === 1 && normalizeFuncName(node.name) === target) return unwrap(node.args[0]);
        if (target === 'exp' && node.type === 'binary' && node.op === '^') {
            const base = unwrap(node.left);
            if (base.type === 'variable' && base.name === 'e') return unwrap(node.right);
        }
        return null;
    };

    const isSimpleBase = node => {
        const u = unwrap(node);
        if (u.type === 'variable' && (u.name === 'z' || u.name === 'c')) return true;
        if (u.type === 'call' && u.args?.length === 1) {
            const fn = normalizeFuncName(u.name);
            if (BUILDER_FUNCTION_SET.has(fn) && fn !== 'c' && fn !== 'identity') {
                const a = unwrap(u.args[0]);
                return a.type === 'variable' && (a.name === 'z' || a.name === 'c');
            }
        }
        return false;
    };

    if (!reciprocal) {
        const expInner = peelCall(cur, 'exp');
        if (expInner && !isSimpleBase(expInner)) { exp = true; cur = expInner; }
        const lnInner = peelCall(cur, 'ln');
        if (lnInner && !isSimpleBase(lnInner)) { log = true; cur = lnInner; }
    }

    if (cur.type === 'binary' && cur.op === '/') {
        const num = evalConst(cur.left);
        if (num && near(num.re, 1) && near(num.im, 0)) {
            reciprocal = !reciprocal;
            cur = unwrap(cur.right);
        }
    }

    if (cur.type === 'binary' && cur.op === '^') {
        const base = unwrap(cur.left);
        if (base.type === 'variable' && base.name === 'e') {
            cur = { type: 'call', name: 'exp', args: [cur.right], start: cur.start, end: cur.end };
        } else {
            const p = evalConst(cur.right);
            if (!p || !near(p.im, 0)) return null;
            power = p.re;
            cur = base;
        }
    }

    if (cur.type === 'variable') {
        if (cur.name === 'c') return { factor: createFactor('c', { power, reciprocal, log, exp }), argExpr: null };
        if (cur.name === 'z') return { factor: createFactor('identity', { power, reciprocal, log, exp }), argExpr: 'z' };
        return null;
    }

    if (cur.type === 'call' && cur.args?.length === 1) {
        const fn = normalizeFuncName(cur.name);
        if (!BUILDER_FUNCTION_SET.has(fn) || fn === 'c' || fn === 'identity') return null;
        const arg = unwrap(cur.args[0]);
        if (arg.type === 'variable' && arg.name === 'z') {
            return { factor: createFactor(fn, { power, reciprocal, log, exp }), argExpr: 'z' };
        }
        if (arg.type === 'variable' && arg.name === 'c') {
            return { factor: createFactor(fn, { chainedFunc: 'c', power, reciprocal, log, exp }), argExpr: null };
        }
        if (arg.type === 'call' && arg.args?.length === 1) {
            const innerFn = normalizeFuncName(arg.name);
            if (BUILDER_FUNCTION_SET.has(innerFn) && innerFn !== 'c' && innerFn !== 'identity') {
                const deepArg = unwrap(arg.args[0]);
                const deepExpr = deepArg.type === 'variable' && deepArg.name === 'z'
                    ? 'z'
                    : source.slice(deepArg.start, deepArg.end).trim();
                if (deepExpr) return { factor: createFactor(fn, { chainedFunc: innerFn, power, reciprocal, log, exp }), argExpr: deepExpr };
            }
        }
        const argSlice = source.slice(arg.start, arg.end).trim();
        if (argSlice) return { factor: createFactor(fn, { power, reciprocal, log, exp }), argExpr: argSlice };
    }

    return null;
}

export function expressionToTerms(source) {
    const trimmed = String(source ?? '').trim();
    const fallback = () => ({ terms: [createIdentityTerm()], zExpr: trimmed || 'z', exact: false });
    if (!trimmed) return fallback();

    let ast;
    try { ast = parseExpression(trimmed); } catch { return fallback(); }

    const summands = splitSum(ast);
    const terms = [];
    let sharedZExpr = null;

    for (const { sign, node } of summands) {
        let coeff = { re: sign, im: 0 };
        const factors = [];
        for (const { denom, node: item } of splitProduct(node)) {
            const c = evalConst(item);
            if (c) {
                coeff = denom ? cDiv(coeff, c) : cMul(coeff, c);
                if (!coeff) return fallback();
                continue;
            }
            const extracted = extractFactor(item, denom, trimmed);
            if (!extracted) return fallback();
            if (extracted.argExpr !== null) {
                if (sharedZExpr === null) sharedZExpr = extracted.argExpr;
                else if (sharedZExpr !== extracted.argExpr) return fallback();
            }
            factors.push(extracted.factor);
        }
        if (factors.length > 5) return fallback();
        terms.push({ coeff, factors });
    }

    if (!terms.length) return fallback();
    return { terms, zExpr: sharedZExpr || 'z', exact: true };
}

function createIdentityTerm() {
    return { coeff: { re: 1, im: 0 }, factors: [createFactor('identity')] };
}

export function isCleanFunctionState(fnKey, terms, zExpr) {
    if (!BUILDER_FUNCTION_SET.has(fnKey)) return false;
    if ((String(zExpr ?? 'z').trim() || 'z') !== 'z') return false;
    if (!Array.isArray(terms) || terms.length !== 1) return false;
    const t = terms[0];
    if (!near(Number(t?.coeff?.re) || 0, 1) || !near(Number(t?.coeff?.im) || 0, 0)) return false;
    const active = (t.factors || []).filter(f => f?.func && f.func !== 'none');
    if (active.length !== 1) return false;
    const f = active[0];
    return f.func === fnKey
        && (!f.chainedFunc || f.chainedFunc === 'none')
        && near(Number(f.power ?? 1), 1)
        && !f.reciprocal && !f.log && !f.exp;
}
