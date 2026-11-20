import { generateDiscreteSource } from '../../analysis/discrete-sources.js';
import { generateSequenceBindingSeries, synchronizeSequenceBindings } from '../../analysis/sequence-bindings.js';
import { parseExpression, FUNCTION_ARITY } from './parser.js';
import { requireFiniteComplex, requireFiniteNumber, requireInteger } from '../../utils/numeric-contracts.js';

const CSE_MIN_COST = 20;
const aggregateShaderCache = new Map();
const expressionCache = new Map();
const cseExpressionCache = new Map();
const TEXT_HASH_CACHE = new Map();

const CONST_VECS = Object.freeze({
    i: 'vec2(0.0, 1.0)', pi: 'vec2(PI, 0.0)', e: 'vec2(2.718281828459045, 0.0)',
    true: 'vec2(1.0, 0.0)', false: 'vec2(0.0)'
});
const BOOL_OPS = new Set(['&&', '||', '==', '!=', '<', '<=', '>', '>=']);

function lruSet(cache, limit, key, value) {
    cache.set(key, value);
    if (cache.size > limit) cache.delete(cache.keys().next().value);
    return value;
}

function glslFloat(value) {
    const n = requireFiniteNumber(value, 'GLSL numeric literal');
    if (Object.is(n, -0)) return '0.0';
    const s = Number(n.toPrecision(12)).toString();
    return s.includes('.') || /e/i.test(s) ? s : `${s}.0`;
}

const vec2 = value => {
    const p = requireFiniteComplex(value, 'GLSL complex literal');
    return `vec2(${glslFloat(p.re)}, ${glslFloat(p.im)})`;
};

function assertNode(node) {
    if (!node || typeof node !== 'object' || typeof node.type !== 'string') {
        throw new Error('Invalid expression AST node received by the GPU expression compiler');
    }
}

function assertGPUArity(node) {
    const args = Array.isArray(node.args) ? node.args : [];
    const range = FUNCTION_ARITY[node.name];
    if (!range) throw new Error(`Unsupported GPU function "${node.name}"`);
    if (args.length < range[0] || args.length > range[1]) {
        const exp = range[0] === range[1] ? `${range[0]}` : `${range[0]} to ${range[1] === Infinity ? 'many' : range[1]}`;
        throw new Error(`Function "${node.name}" expects ${exp} argument(s), received ${args.length}`);
    }
}

function dynamicEnabled(appState) {
    const cfg = appState?.dynamicPlotting;
    if (!cfg?.enabled || cfg.mode === 'map') return false;
    if (cfg.mode !== 'aggregate' || (cfg.reduction?.kind !== 'sum' && cfg.reduction?.kind !== 'product')) {
        throw new Error('GPU dynamic plotting requires a valid aggregate reduction.');
    }
    return true;
}

function variableExpr(node, ctx) {
    const n = node.name;
    if (n === 'd' || n === 'z' || n === 's') return n;
    if (n === 'j') return 'vec2(float(idx), 0.0)';
    if (CONST_VECS[n]) return CONST_VECS[n];
    if (ctx.variables?.[n]) return ctx.variables[n];
    throw new Error(`Variable "${n}" is not supported by the GPU expression compiler`);
}

function hashText(text) {
    const s = String(text);
    const cached = TEXT_HASH_CACHE.get(s);
    if (cached !== undefined) return cached;
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619) >>> 0;
    if (TEXT_HASH_CACHE.size > 512) TEXT_HASH_CACHE.clear();
    TEXT_HASH_CACHE.set(s, h);
    return h;
}
const hMix = (h, p) => Math.imul(h ^ (p >>> 0), 16777619) >>> 0;
const hTag = t => Math.imul(2166136261 ^ t, 16777619) >>> 0;

function analyzeTree(root, ctx) {
    const meta = new WeakMap();
    const counts = new Map();
    const salt = ok => (ok && ctx.sheet ? 0x9e3779b9 : 0);
    const visit = node => {
        assertNode(node);
        let hash, cost = 1;
        switch (node.type) {
            case 'literal':
                hash = hMix(hTag(1), hashText(`${glslFloat(node.value?.re)},${glslFloat(node.value?.im)}`));
                break;
            case 'variable':
                hash = hMix(hMix(hTag(2), hashText(node.name)), hashText(variableExpr(node, ctx)));
                break;
            case 'group': {
                const c = visit(node.expression);
                hash = hMix(hTag(3), c.hash); cost = c.cost + 1;
                break;
            }
            case 'unary': {
                const c = visit(node.argument);
                hash = hMix(hMix(hTag(4), hashText(node.op)), c.hash); cost = c.cost + 2;
                break;
            }
            case 'postfix': {
                const c = visit(node.argument);
                hash = hMix(hMix(hTag(5), hashText(node.op || '!')), c.hash); cost = c.cost + 6;
                break;
            }
            case 'binary': {
                const l = visit(node.left), r = visit(node.right);
                hash = hMix(hMix(hMix(hMix(hTag(6), hashText(node.op)), salt(node.op === '^')), l.hash), r.hash);
                cost = l.cost + r.cost + (node.op === '^' ? 14 : BOOL_OPS.has(node.op) ? 5 : 3);
                break;
            }
            case 'conditional': {
                const t = visit(node.test), c = visit(node.consequent), a = visit(node.alternate);
                hash = hMix(hMix(hMix(hTag(7), t.hash), c.hash), a.hash);
                cost = t.cost + c.cost + a.cost + 5;
                break;
            }
            case 'call': {
                const args = node.args || [];
                hash = hMix(hMix(hTag(8), hashText(node.name)), salt(/^(ln|log|sqrt|pow)$/.test(node.name)));
                for (const arg of args) {
                    const c = visit(arg);
                    cost += c.cost;
                    hash = hMix(hash, c.hash);
                }
                cost += node.name === 'pow' ? 14 : 8;
                break;
            }
            default:
                throw new Error(`Expression node "${node.type}" is not supported by the GPU expression compiler`);
        }
        const entry = { hash, cost };
        meta.set(node, entry);
        counts.set(hash, (counts.get(hash) || 0) + 1);
        return entry;
    };
    visit(root);
    return { meta, counts };
}

function realIntLiteral(node) {
    if (node?.type !== 'literal') return null;
    const re = Number(node.value?.re), im = Number(node.value?.im);
    if (!Number.isFinite(re) || !Number.isFinite(im) || Math.abs(im) > 1e-12) return null;
    const r = Math.round(re);
    return Math.abs(re - r) < 1e-12 ? r : null;
}

function compilePow(left, right, rightNode, ctx) {
    const exp = realIntLiteral(rightNode);
    if (exp === 1) return left;
    if (exp === 2 && left.length <= 48) return `complexMul(${left}, ${left})`;
    if (exp === 3 && left.length <= 36) return `complexMul(complexMul(${left}, ${left}), ${left})`;
    return ctx.sheet ? `dynamicComplexPowOnSheet(${left}, ${right}, branchIndex, branchCutWidth)` : `dynamicComplexPow(${left}, ${right})`;
}

const UNARY_CALLS = Object.freeze({
    sin: x => `complexSin(${x})`, cos: x => `complexCos(${x})`,
    tan: x => `complexDiv(complexSin(${x}), complexCos(${x}))`,
    sec: x => `complexDiv(vec2(1.0, 0.0), complexCos(${x}))`,
    exp: x => `complexExpWithBase(${x})`, asin: x => `complexArcsin(${x})`,
    atan: x => `complexArctan(${x})`, gamma: x => `complexGamma(${x})`,
    loggamma: x => `complexLogGamma(${x})`, sinh: x => `complexSinh(${x})`,
    tanh: x => `complexTanh(${x})`, abs: x => `vec2(length(${x}), 0.0)`,
    arg: x => `vec2(atan((${x}).y, (${x}).x), 0.0)`, re: x => `vec2((${x}).x, 0.0)`,
    im: x => `vec2((${x}).y, 0.0)`, conj: x => `vec2((${x}).x, -(${x}).y)`,
    floor: x => `vec2(floor(dynamicReal(${x})), 0.0)`, ceil: x => `vec2(ceil(dynamicReal(${x})), 0.0)`,
    round: x => `vec2(floor(dynamicReal(${x}) + 0.5), 0.0)`, trunc: x => `vec2(dynamicTrunc(dynamicReal(${x})), 0.0)`,
    sign: x => `vec2(sign(dynamicReal(${x})), 0.0)`, factorial: x => `vec2(dynamicFactorial(dynamicReal(${x})), 0.0)`
});

function evalBasicCall(fnId, arg, ctx) {
    return ctx.sheet
        ? `dynamicEvaluateBasicOnSheet(${glslFloat(fnId)}, ${arg}, branchIndex, branchCutWidth, mA, mB, mC, mD, polyDeg, polyCoeffs, zetaCont, zetaRefl, fracPower)`
        : `dynamicEvaluateBasic(${glslFloat(fnId)}, ${arg}, mA, mB, mC, mD, polyDeg, polyCoeffs, zetaCont, zetaRefl, fracPower)`;
}

function compileCall(node, args, ctx) {
    assertGPUArity(node);
    const a0 = args[0] || 'vec2(0.0)';
    if (UNARY_CALLS[node.name]) return UNARY_CALLS[node.name](a0);
    switch (node.name) {
        case 'bessel': return args.length === 1 ? `complexBesselJ(${a0}, u_besselOrder)` : `complexBesselJ(${args[1]}, ${a0})`;
        case 'ln': case 'log':
            return ctx.sheet ? `dynamicLnOnSheet(${a0}, branchIndex, branchCutWidth)` : `complexLogWithBase(${a0})`;
        case 'sqrt':
            return ctx.sheet ? `dynamicComplexPowOnSheet(${a0}, vec2(0.5, 0.0), branchIndex, branchCutWidth)` : `dynamicComplexPow(${a0}, vec2(0.5, 0.0))`;
        case 'complex': return `vec2(dynamicReal(${a0}), dynamicReal(${args[1] || 'vec2(0.0)'}))`;
        case 'min': case 'max':
            return `vec2(${args.reduce((acc, x, i) => i ? `${node.name}(${acc}, dynamicReal(${x}))` : `dynamicReal(${x})`, '0.0')}, 0.0)`;
        case 'mod': {
            const l = `dynamicReal(${a0})`, r = `dynamicReal(${args[1]})`;
            return `vec2(${l} - ${r} * dynamicTrunc(${l} / ${r}), 0.0)`;
        }
        case 'gcd': return `vec2(dynamicGcd(dynamicReal(${a0}), dynamicReal(${args[1]})), 0.0)`;
        case 'isPrime': throw new Error('isPrime() is evaluated by the exact CPU backend');
        case 'pow': return compilePow(a0, args[1], node.args?.[1], ctx);
        case 'selected': case 'selectedFunction': case 'f':
            return evalBasicCall(ctx.selectedFunctionId, a0, ctx);
        default: {
            const id = ctx.getFunctionId(node.name);
            if (!id || id === 16 || id === 17) {
                throw new Error(`Function "${node.name}" is not supported by the GPU expression compiler`);
            }
            return evalBasicCall(id, a0, ctx);
        }
    }
}

function compileBool(node, ctx, cse) {
    if (node.type === 'unary' && node.op === '!') return `(!${compileBool(node.argument, ctx, cse)})`;
    if (node.type === 'binary') {
        if (node.op === '&&' || node.op === '||') return `(${compileBool(node.left, ctx, cse)} ${node.op} ${compileBool(node.right, ctx, cse)})`;
        const l = compileNode(node.left, ctx, cse, true), r = compileNode(node.right, ctx, cse, true);
        if (node.op === '==') return `(distance(${l}, ${r}) < 1.0e-6)`;
        if (node.op === '!=') return `(distance(${l}, ${r}) >= 1.0e-6)`;
        if (node.op === '<' || node.op === '<=' || node.op === '>' || node.op === '>=') {
            return `(dynamicReal(${l}) ${node.op} dynamicReal(${r}))`;
        }
    }
    if (node.type === 'call' && node.name === 'isPrime') throw new Error('isPrime() is evaluated by the exact CPU backend');
    return `dynamicTruthy(${compileNode(node, ctx, cse, true)})`;
}

function compileNode(node, ctx, cse = null, allowMat = false) {
    assertNode(node);
    if (cse && allowMat && node.type !== 'literal' && node.type !== 'variable' && node.type !== 'group') {
        const entry = cse.analysis.meta.get(node);
        if (entry.cost >= CSE_MIN_COST && (cse.analysis.counts.get(entry.hash) || 0) > 1) {
            const existing = cse.names.get(entry.hash);
            if (existing) return existing;
            const expr = compileNode(node, ctx, cse, false);
            const name = `${cse.prefix}Tmp_${cse.index++}`;
            cse.names.set(entry.hash, name);
            cse.statements.push(`    vec2 ${name} = ${expr};\n`);
            return name;
        }
    }
    switch (node.type) {
        case 'literal': return vec2(node.value);
        case 'variable': return variableExpr(node, ctx);
        case 'group': return `(${compileNode(node.expression, ctx, cse, true)})`;
        case 'unary':
            if (node.op === '+') return compileNode(node.argument, ctx, cse, true);
            if (node.op === '-') return `(-${compileNode(node.argument, ctx, cse, true)})`;
            if (node.op === '!') return `dynamicBool(${compileBool(node, ctx, cse)})`;
            throw new Error(`Unary operator "${node.op}" is not supported by the GPU expression compiler`);
        case 'postfix': return `vec2(dynamicFactorial(dynamicReal(${compileNode(node.argument, ctx, cse, true)})), 0.0)`;
        case 'binary': {
            if (BOOL_OPS.has(node.op)) return `dynamicBool(${compileBool(node, ctx, cse)})`;
            const l = compileNode(node.left, ctx, cse, true), r = compileNode(node.right, ctx, cse, true);
            if (node.op === '+' || node.op === '-') return `(${l} ${node.op} ${r})`;
            if (node.op === '*') return `complexMul(${l}, ${r})`;
            if (node.op === '/') return `complexDiv(${l}, ${r})`;
            if (node.op === '^') return compilePow(l, r, node.right, ctx);
            throw new Error(`Operator "${node.op}" is not supported by the GPU expression compiler`);
        }
        case 'conditional':
            return `(${compileBool(node.test, ctx, cse)} ? ${compileNode(node.consequent, ctx, cse, true)} : ${compileNode(node.alternate, ctx, cse, true)})`;
        case 'call':
            return compileCall(node, (node.args || []).map(a => compileNode(a, ctx, cse, true)), ctx);
        default:
            throw new Error(`Expression node "${node.type}" is not supported by the GPU expression compiler`);
    }
}

function compileWithCSE(source, ctx) {
    const vars = ctx.variables || {};
    const sig = `${ctx.sheet ? 1 : 0}|${glslFloat(ctx.selectedFunctionId || 0)}|${Object.keys(vars).sort().map(k => `${k}=${vars[k]}`).join('|')}\n${source}`;
    const cached = cseExpressionCache.get(sig);
    if (cached) return cached;
    const ast = parseExpression(source);
    const cse = { analysis: analyzeTree(ast, ctx), names: new Map(), statements: [], index: 0, prefix: 'dyn' };
    const expression = compileNode(ast, ctx, cse, true);
    return lruSet(cseExpressionCache, 128, sig, { statements: cse.statements.join(''), expression, tempCount: cse.index });
}

export function createGlslExpressionHelpers({ drawnBranchCuts = false } = {}) {
    const branchCutGuard = drawnBranchCuts
        ? `if (pointTouchesActiveBranchCut(value, branchCutWidth)) return vec2(1.0e20);`
        : `vec2 ray = vec2(cos(u_branchCutAngle), sin(u_branchCutAngle));
  vec2 rotated = vec2(dot(value, ray), -value.x * ray.y + value.y * ray.x);
  if (branchCutWidth > 0.0 && rotated.x > 0.0 && abs(rotated.y) < branchCutWidth) return vec2(1.0e20);`;
    return `
float dynamicReal(vec2 value) { return value.x; }
bool dynamicTruthy(vec2 value) { return dot(value, value) > 1.0e-20; }
vec2 dynamicBool(bool value) { return value ? vec2(1.0, 0.0) : vec2(0.0); }
float dynamicTrunc(float value) { return value < 0.0 ? ceil(value) : floor(value); }
vec2 dynamicComplexPow(vec2 base, vec2 exponent) {
  if (dot(base, base) < 1.0e-20) return exponent.x > 0.0 ? vec2(0.0) : vec2(1.0e20);
  return complexExp(complexMul(exponent, complexLnActive(base)));
}
vec2 dynamicNaturalLnOnSheet(vec2 value, float branchIndex, float branchCutWidth) {
  if (dot(value, value) < 1.0e-20) return vec2(1.0e20);
  ${branchCutGuard}
  float argument = atan(value.y, value.x);
  if (argument > u_branchCutAngle) argument -= TWO_PI;
  if (argument <= u_branchCutAngle - TWO_PI) argument += TWO_PI;
  return vec2(log(length(value)), argument + branchIndex * TWO_PI);
}
vec2 dynamicLnOnSheet(vec2 value, float branchIndex, float branchCutWidth) {
  return complexDiv(dynamicNaturalLnOnSheet(value, branchIndex, branchCutWidth), complexLn(u_logBase));
}
vec2 dynamicComplexPowOnSheet(vec2 base, vec2 exponent, float branchIndex, float branchCutWidth) {
  if (dot(base, base) < 1.0e-20) return exponent.x > 0.0 ? vec2(0.0) : vec2(1.0e20);
  return complexExp(complexMul(exponent, dynamicNaturalLnOnSheet(base, branchIndex, branchCutWidth)));
}
float dynamicFactorial(float value) {
  float rounded = floor(value + 0.5);
  if (value < 0.0 || abs(value - rounded) > 1.0e-5 || rounded > 170.0) return 1.0e20;
  float result = 1.0;
  for (int i = 2; i <= 170; i++) { if (float(i) > rounded) break; result *= float(i); }
  return result;
}
float dynamicGcd(float leftValue, float rightValue) {
  float left = abs(floor(leftValue + 0.5)), right = abs(floor(rightValue + 0.5));
  for (int i = 0; i < 64; i++) { if (right < 0.5) break; float r = mod(left, right); left = right; right = r; }
  return left;
}
vec2 dynamicEvaluateBasic(float functionId, vec2 value, vec2 mA, vec2 mB, vec2 mC, vec2 mD, int polyDeg, vec2 polyCoeffs[11], float zetaCont, float zetaRefl, float fracPower) {
  vec2 mapped = vec2(0.0);
  return evaluateBasicFuncShared(functionId, value, mA, mB, mC, mD, polyDeg, polyCoeffs, zetaCont, zetaRefl, fracPower, mapped) ? mapped : vec2(1.0e20);
}
vec2 dynamicEvaluateBasicOnSheet(float functionId, vec2 value, float branchIndex, float branchCutWidth, vec2 mA, vec2 mB, vec2 mC, vec2 mD, int polyDeg, vec2 polyCoeffs[11], float zetaCont, float zetaRefl, float fracPower) {
  float fId = floor(functionId + 0.5);
  if (abs(fId - 6.0) < 0.5) return dynamicLnOnSheet(value, branchIndex, branchCutWidth);
  if (abs(fId - 15.0) < 0.5) {
    float n = floor(fracPower + 0.5);
    bool isInt = abs(fracPower - n) < 1.0e-5;
    return dynamicComplexPowOnSheet(value, vec2(fracPower, 0.0), isInt ? 0.0 : branchIndex, isInt ? 0.0 : branchCutWidth);
  }
  return dynamicEvaluateBasic(fId, value, mA, mB, mC, mD, polyDeg, polyCoeffs, zetaCont, zetaRefl, fracPower);
}
`;
}

function lookupFn(name, values) {
    return `vec2 ${name}(int idx) {\n${values.map((v, i) => `  if (idx == ${i}) return ${vec2(v)};\n`).join('')}  return vec2(0.0);\n}`;
}

function emitAssign(name, compiled) {
    return compiled.statements
        ? `    vec2 ${name};\n    {\n${compiled.statements.replace(/^    /gm, '      ')}      ${name} = ${compiled.expression};\n    }\n`
        : `    vec2 ${name} = ${compiled.expression};\n`;
}

function emitLoop(point, term, count, isProd, skipInvalid) {
    return [
        `  vec2 accumulator = ${isProd ? 'vec2(1.0, 0.0)' : 'vec2(0.0)'};\n`,
        `  for (int idx = 0; idx < ${count}; idx++) {\n`,
        `    vec2 d = dynamicDomainValue(idx);\n`,
        emitAssign('z', point),
        emitAssign('termValue', term),
        `    if (!isFiniteVec2Compat(z) || !isFiniteVec2Compat(termValue)) ${skipInvalid ? 'continue;' : 'return false;'}\n`,
        `    accumulator = ${isProd ? 'complexMul(accumulator, termValue)' : 'accumulator + termValue'};\n`,
        `  }\n  mapped = accumulator;\n  return isFiniteVec2Compat(mapped);\n`
    ].join('');
}

export function buildDynamicAggregateGLSL(appState, getFunctionId) {
    if (!dynamicEnabled(appState)) return { enabled: false, source: '', termCount: 0 };
    const cacheKey = dynamicAggregateGLSLSignature(appState);
    const cached = aggregateShaderCache.get(cacheKey);
    if (cached) return cached;

    try {
        const cfg = appState.dynamicPlotting;
        if (!cfg.term || typeof cfg.term !== 'object') throw new Error('GPU dynamic plotting requires a term.');
        const rawSrc = cfg.source;
        if (!rawSrc || typeof rawSrc !== 'object') throw new Error('GPU dynamic plotting requires a source.');
        if (rawSrc.kind === 'custom_points' && !Array.isArray(rawSrc.points)) {
            throw new Error('GPU custom-point sources require a points array.');
        }
        const src = generateDiscreteSource({ ...rawSrc, ...(Array.isArray(rawSrc.points) ? { points: rawSrc.points.slice() } : {}) });
        const limit = requireInteger(cfg.playback?.visibleCount, 'GPU dynamic visible count');
        const records = src.records.slice(0, Math.max(0, Math.min(src.records.length, limit)));
        const bindings = cfg.term.kind === 'expression' ? synchronizeSequenceBindings(cfg.term.expression, cfg.term.bindings) : [];
        const bindingResult = generateSequenceBindingSeries(bindings, records.length, { aggregateParameter: cfg.aggregateParameter });

        const variables = { c: 'c' };
        for (const b of bindings) {
            variables[b.symbol] = b.kind === 'parameter' ? 's' : b.kind === 'parameter_real' ? 'vec2(s.x, 0.0)' : `dynamicBinding_${b.symbol}(idx)`;
        }
        const selectedFunctionId = getFunctionId(cfg.selectedFunction || appState.currentFunction, true);
        if (!selectedFunctionId || selectedFunctionId === 16 || selectedFunctionId === 17) {
            throw new Error('The selected function is not available in the GPU expression backend');
        }
        const ctx = { variables, selectedFunctionId, sheet: false, getFunctionId: n => getFunctionId(n, true) };
        const sCtx = { ...ctx, sheet: true };
        const ptSrc = String(cfg.pointExpression ?? 'd');
        const tmSrc = cfg.term.kind === 'selected-function' ? 'selected(z)' : String(cfg.term.expression ?? '');
        const isProd = cfg.reduction?.kind === 'product';
        const skipInv = cfg.reduction?.invalidPolicy === 'skip';
        const bindingFns = bindings
            .filter(b => b.kind !== 'parameter' && b.kind !== 'parameter_real')
            .map(b => `${lookupFn(`dynamicBinding_${b.symbol}`, bindingResult.series[b.symbol] || [])}\n`)
            .join('');
        const params = 'vec2 mA, vec2 mB, vec2 mC, vec2 mD, int polyDeg, vec2 polyCoeffs[11], float zetaCont, float zetaRefl, float fracPower, out vec2 mapped';
        const source = [
            lookupFn('dynamicDomainValue', records.map(r => r.domainValue)), '\n', bindingFns,
            `bool evaluateDynamicAggregate(vec2 s, vec2 c, ${params}) {\n`,
            emitLoop(compileWithCSE(ptSrc, ctx), compileWithCSE(tmSrc, ctx), records.length, isProd, skipInv), '}\n',
            `bool evaluateDynamicAggregateOnSheet(vec2 s, vec2 c, float branchIndex, float branchCutWidth, ${params}) {\n`,
            emitLoop(compileWithCSE(ptSrc, sCtx), compileWithCSE(tmSrc, sCtx), records.length, isProd, skipInv), '}\n'
        ].join('');

        return lruSet(aggregateShaderCache, 12, cacheKey, {
            enabled: true, source, termCount: records.length, truncated: false, error: null
        });
    } catch (error) {
        throw new Error(`Dynamic aggregate shader compilation failed: ${error?.message || String(error)}`);
    }
}

export function dynamicAggregateGLSLSignature(appState) {
    if (!dynamicEnabled(appState)) return 'off';
    const d = appState.dynamicPlotting;
    return JSON.stringify({
        currentFunction: appState.currentFunction, source: d.source, pointExpression: d.pointExpression,
        term: d.term, reduction: d.reduction, visibleCount: d.playback?.visibleCount
    });
}

export const isDynamicAggregateGLSLActive = appState => dynamicEnabled(appState);

export function compileCustomExpressionToGLSL(source, getFunctionId, options = null) {
    if (!source || source === 'z') return 'z';
    const key = `${options?.sheet ? '1' : '0'}:${source}`;
    const cached = expressionCache.get(key);
    if (cached) return cached;
    return lruSet(expressionCache, 64, key, compileNode(parseExpression(source), {
        variables: { z: 'z', i: CONST_VECS.i },
        sheet: Boolean(options?.sheet),
        getFunctionId: name => getFunctionId(name, true)
    }));
}
