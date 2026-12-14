const TOKEN = Object.freeze({ NUMBER: 'number', IDENTIFIER: 'identifier', OPERATOR: 'operator', PUNCTUATION: 'punctuation', EOF: 'eof' });

export const EXPRESSION_LIMITS = Object.freeze({
    sourceLength: 8192, tokenCount: 4096, nodeCount: 4096, depth: 1024, identifierLength: 64, functionArguments: 32
});

export const FUNCTION_ARITY = Object.freeze({
    sin: [1, 1], cos: [1, 1], tan: [1, 1], sec: [1, 1], asin: [1, 1], atan: [1, 1],
    exp: [1, 1], ln: [1, 1], log: [1, 1], gamma: [1, 1], loggamma: [1, 1],
    bessel: [1, 2], sinh: [1, 1], cosh: [1, 1], tanh: [1, 1], sqrt: [1, 1],
    zeta: [1, 1], zeta_ac: [1, 1], abs: [1, 1], arg: [1, 1], re: [1, 1],
    im: [1, 1], conj: [1, 1], complex: [1, 2], floor: [1, 1], ceil: [1, 1],
    round: [1, 1], trunc: [1, 1], sign: [1, 1], min: [1, Infinity], max: [1, Infinity],
    mod: [2, 2], gcd: [2, 2], factorial: [1, 1], isPrime: [1, 1], pow: [2, 2],
    selected: [1, 1], selectedFunction: [1, 1], f: [1, 1], mobius: [1, 1],
    polynomial: [1, 1], power: [1, 1]
});

export class ExpressionSyntaxError extends Error {
    constructor(message, position, source) {
        super(`${message} at column ${position + 1}`);
        this.name = 'ExpressionSyntaxError';
        this.position = position;
        this.source = source;
    }
}

const syntax = (msg, pos, src) => { throw new ExpressionSyntaxError(msg, pos, src); };
const isDigit = c => c >= 48 && c <= 57;
const isIdentStart = c => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
const isIdentPart = c => isIdentStart(c) || isDigit(c);
const isSpace = c => c === 32 || (c >= 9 && c <= 13) || c === 160 || c === 0xfeff;
const TWO_CHAR_OPS = new Set(['<=', '>=', '==', '!=', '&&', '||']);
const ONE_CHAR_OPS = new Set(['+', '-', '*', '/', '^', '!', '<', '>', '?', ':']);
const PUNCT = new Set(['(', ')', ',']);
const KEYWORD_OPS = Object.freeze({ and: '&&', or: '||', not: 'not' });

function tokenize(source) {
    const input = String(source ?? '');
    const len = input.length;
    if (len > EXPRESSION_LIMITS.sourceLength) {
        syntax(`Expression is too long; use at most ${EXPRESSION_LIMITS.sourceLength} characters`, EXPRESSION_LIMITS.sourceLength, input);
    }
    const tokens = [];
    let i = 0;
    while (i < len) {
        const c = input.charCodeAt(i);
        if (isSpace(c)) { i++; continue; }
        if (isDigit(c) || (c === 46 && isDigit(input.charCodeAt(i + 1)))) {
            const start = i;
            let sawDigit = false;
            while (i < len && isDigit(input.charCodeAt(i))) { sawDigit = true; i++; }
            if (input.charCodeAt(i) === 46) { i++; while (i < len && isDigit(input.charCodeAt(i))) { sawDigit = true; i++; } }
            if (!sawDigit) syntax('Invalid numeric literal', start, input);
            const e = input.charCodeAt(i);
            if (e === 69 || e === 101) {
                const expStart = i++;
                if (input.charCodeAt(i) === 43 || input.charCodeAt(i) === 45) i++;
                const dStart = i;
                while (i < len && isDigit(input.charCodeAt(i))) i++;
                if (dStart === i) syntax('Invalid exponent', expStart, input);
            }
            const value = Number(input.slice(start, i));
            if (!Number.isFinite(value)) syntax('Numeric literal is outside the supported range', start, input);
            tokens.push({ type: TOKEN.NUMBER, value, start, end: i });
            continue;
        }
        if (isIdentStart(c)) {
            const start = i++;
            while (i < len && isIdentPart(input.charCodeAt(i))) i++;
            const raw = input.slice(start, i);
            if (raw.length > EXPRESSION_LIMITS.identifierLength) {
                syntax(`Identifiers may contain at most ${EXPRESSION_LIMITS.identifierLength} characters`, start, input);
            }
            const kw = KEYWORD_OPS[raw.toLowerCase()];
            tokens.push({ type: kw ? TOKEN.OPERATOR : TOKEN.IDENTIFIER, value: kw || raw, start, end: i });
            continue;
        }
        const pair = input.slice(i, i + 2);
        if (TWO_CHAR_OPS.has(pair)) { tokens.push({ type: TOKEN.OPERATOR, value: pair, start: i, end: i + 2 }); i += 2; continue; }
        const ch = input[i];
        if (ONE_CHAR_OPS.has(ch)) { tokens.push({ type: TOKEN.OPERATOR, value: ch, start: i, end: i + 1 }); i++; continue; }
        if (PUNCT.has(ch)) { tokens.push({ type: TOKEN.PUNCTUATION, value: ch, start: i, end: i + 1 }); i++; continue; }
        syntax(`Unexpected character "${ch}"`, i, input);
    }
    tokens.push({ type: TOKEN.EOF, value: '', start: len, end: len });
    if (tokens.length - 1 > EXPRESSION_LIMITS.tokenCount) {
        syntax(`Expression has too many tokens; use at most ${EXPRESSION_LIMITS.tokenCount}`, len, input);
    }
    return tokens;
}

const span = (a, b) => ({ start: a?.start ?? 0, end: b?.end ?? a?.end ?? 0 });

class Parser {
    constructor(source) {
        this.source = String(source ?? '');
        this.tokens = tokenize(this.source);
        this.index = 0;
    }
    prev() { return this.tokens[this.index - 1] || this.tokens[0]; }
    advance() { const t = this.tokens[this.index]; if (t.type !== TOKEN.EOF) this.index++; return t; }
    match(v) { if (this.tokens[this.index].value !== v) return false; this.advance(); return true; }
    expect(v, msg = `Expected "${v}"`) { if (!this.match(v)) syntax(msg, this.tokens[this.index].start, this.source); return this.prev(); }

    parse() {
        if (this.tokens[this.index].type === TOKEN.EOF) syntax('Expression cannot be empty', 0, this.source);
        const expr = this.parseConditional();
        const tok = this.tokens[this.index];
        if (tok.type !== TOKEN.EOF) syntax(`Unexpected token "${tok.value}"`, tok.start, this.source);
        return expr;
    }
    parseConditional() {
        const test = this.parseBin(0);
        if (!this.match('?')) return test;
        const consequent = this.parseConditional();
        this.expect(':', 'Expected ":" in conditional expression');
        const alternate = this.parseConditional();
        return { type: 'conditional', test, consequent, alternate, ...span(test, alternate) };
    }
    parseBin(level) {
        const ops = Parser.PREC[level];
        if (!ops) return this.parseMultiplicative();
        let left = this.parseBin(level + 1);
        while (ops.includes(this.tokens[this.index].value)) {
            const op = this.advance().value;
            const right = this.parseBin(level + 1);
            left = { type: 'binary', op, left, right, ...span(left, right) };
        }
        return left;
    }
    parseMultiplicative() {
        let expr = this.parseUnary();
        for (;;) {
            const t = this.tokens[this.index];
            if (t.value === '*' || t.value === '/') {
                const op = this.advance().value;
                const right = this.parseUnary();
                expr = { type: 'binary', op, left: expr, right, implicit: false, ...span(expr, right) };
            } else if (t.type === TOKEN.NUMBER || t.type === TOKEN.IDENTIFIER || (t.type === TOKEN.PUNCTUATION && t.value === '(')) {
                const right = this.parseUnary();
                expr = { type: 'binary', op: '*', left: expr, right, implicit: true, ...span(expr, right) };
            } else return expr;
        }
    }
    parseUnary() {
        const v = this.tokens[this.index].value;
        if (v === '+' || v === '-' || v === '!' || v === 'not') {
            const op = this.advance();
            const argument = this.parseUnary();
            return { type: 'unary', op: op.value === 'not' ? '!' : op.value, argument, start: op.start, end: argument.end };
        }
        return this.parsePower();
    }
    parsePower() {
        let expr = this.parsePostfix();
        if (this.match('^')) {
            const right = this.parseUnary();
            expr = { type: 'binary', op: '^', left: expr, right, ...span(expr, right) };
        }
        return expr;
    }
    parsePostfix() {
        let expr = this.parsePrimary();
        while (this.match('!')) expr = { type: 'postfix', op: '!', argument: expr, start: expr.start, end: this.prev().end };
        return expr;
    }
    parsePrimary() {
        const t = this.tokens[this.index];
        if (t.type === TOKEN.NUMBER) { this.index++; return { type: 'literal', value: { re: t.value, im: 0 }, start: t.start, end: t.end }; }
        if (t.type === TOKEN.IDENTIFIER) {
            this.index++;
            if (!this.match('(')) return { type: 'variable', name: t.value, start: t.start, end: t.end };
            const args = [];
            if (!this.match(')')) {
                do {
                    args.push(this.parseConditional());
                    if (args.length > EXPRESSION_LIMITS.functionArguments) {
                        syntax(`Functions may receive at most ${EXPRESSION_LIMITS.functionArguments} arguments`, this.tokens[this.index].start, this.source);
                    }
                } while (this.match(','));
                this.expect(')', 'Expected ")" after function arguments');
            }
            return { type: 'call', name: t.value, args, start: t.start, end: this.prev().end };
        }
        if (this.match('(')) {
            const open = this.prev();
            const expression = this.parseConditional();
            const close = this.expect(')', 'Expected ")" after expression');
            return { type: 'group', expression, start: open.start, end: close.end };
        }
        syntax(`Expected a value, found "${t.value || 'end of expression'}"`, t.start, this.source);
    }
}
Parser.PREC = [['||'], ['&&'], ['==', '!='], ['<', '<=', '>', '>='], ['+', '-']];

function pushChildrenReversed(node, push) {
    switch (node?.type) {
        case 'group': if (node.expression) push(node.expression); break;
        case 'unary': case 'postfix': if (node.argument) push(node.argument); break;
        case 'binary': if (node.right) push(node.right); if (node.left) push(node.left); break;
        case 'conditional': if (node.alternate) push(node.alternate); if (node.consequent) push(node.consequent); if (node.test) push(node.test); break;
        case 'call': for (let i = (node.args?.length || 0) - 1; i >= 0; i--) push(node.args[i]); break;
    }
}

export function parseExpression(source) {
    const input = String(source ?? '');
    const ast = new Parser(input).parse();
    const stack = [[ast, 1]];
    let count = 0;
    while (stack.length) {
        const [node, depth] = stack.pop();
        if (++count > EXPRESSION_LIMITS.nodeCount) {
            syntax(`Expression is too complex; use at most ${EXPRESSION_LIMITS.nodeCount} operations and values`, node?.start || 0, input);
        }
        if (depth > EXPRESSION_LIMITS.depth) {
            syntax(`Expression nesting is too deep; use at most ${EXPRESSION_LIMITS.depth} levels`, node?.start || 0, input);
        }
        pushChildrenReversed(node, child => stack.push([child, depth + 1]));
    }
    return ast;
}

export function walkExpression(node, visitor) {
    if (!node || typeof visitor !== 'function') return;
    const stack = [node];
    while (stack.length) {
        const cur = stack.pop();
        visitor(cur);
        pushChildrenReversed(cur, child => stack.push(child));
    }
}

export function collectExpressionDependencies(ast) {
    const variables = new Set();
    const functions = new Set();
    walkExpression(ast, node => {
        if (node.type === 'variable') variables.add(node.name);
        else if (node.type === 'call') functions.add(node.name);
    });
    return { variables, functions };
}

const CONSTANTS = new Set(['i', 'pi', 'e', 'true', 'false']);

export function validateExpression(source, options = {}) {
    const ast = typeof source === 'string' ? parseExpression(source) : source;
    const deps = collectExpressionDependencies(ast);
    const allowed = options.allowedVariables ? new Set(options.allowedVariables) : null;
    if (allowed) {
        for (const variable of deps.variables) {
            if (!allowed.has(variable) && !CONSTANTS.has(variable)) {
                throw new Error(`Variable "${variable}" is not allowed`);
            }
        }
    }
    walkExpression(ast, node => {
        if (node.type !== 'call') return;
        const range = FUNCTION_ARITY[node.name];
        if (!range) throw new Error(`Unknown function "${node.name}"`);
        if (node.args.length < range[0] || node.args.length > range[1]) {
            const expected = range[0] === range[1] ? `${range[0]}` : `${range[0]} to ${range[1] === Infinity ? 'many' : range[1]}`;
            throw new Error(`Function "${node.name}" expects ${expected} argument(s), received ${node.args.length}`);
        }
    });
    return { ast, dependencies: deps };
}

