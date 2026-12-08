/*
 * Static evaluation of GitHub Actions expressions (`${{ ... }}`), for reading a workflow without running it.
 *
 * Only what is statically readable resolves: literals, the `github` context of a push to a known branch
 * (ref, ref_name, ref_type, event_name...), `env` values the caller can read from the workflow, operators
 * (`! == != < <= > >= && ||`, GitHub's loose comparison, case-insensitive strings), `startsWith`,
 * `endsWith`, `contains`, `format`, and the status functions of a normal run (`success()`, `always()`
 * true; `failure()`, `cancelled()` false). Everything else (`vars`, `secrets`, `inputs`, `steps`,
 * `matrix`, other functions, objects) is UNKNOWN, and UNKNOWN propagates unless `&&` / `||`
 * short-circuit around it.
 */

export const UNKNOWN: unique symbol = Symbol('unknown');
export type ExprValue = string | number | boolean | null | typeof UNKNOWN;

/** Resolves a context property path (`['github', 'ref']`, `['env', 'WPE_INSTALL']`); UNKNOWN when not static. */
export type ContextResolver = (path: readonly string[]) => ExprValue;

type Node =
  | { t: 'lit'; v: string | number | boolean | null }
  | { t: 'ident'; name: string }
  | { t: 'member'; obj: Node; key: Node | string }
  | { t: 'call'; name: string; args: Node[] }
  | { t: 'not'; arg: Node }
  | { t: 'bin'; op: string; l: Node; r: Node }
  | { t: 'star' };

type Token = { k: 'str'; v: string } | { k: 'num'; v: number } | { k: 'id'; v: string } | { k: 'op'; v: string };

const OPS = ['&&', '||', '==', '!=', '<=', '>=', '<', '>', '!', '(', ')', '[', ']', '.', ',', '*'];

function tokenize(src: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (c === "'") {
      let v = '';
      i++;
      for (;;) {
        if (i >= src.length) throw new Error('unterminated string');
        if (src[i] === "'") {
          if (src[i + 1] === "'") {
            v += "'";
            i += 2;
            continue;
          }
          i++;
          break;
        }
        v += src[i++];
      }
      out.push({ k: 'str', v });
      continue;
    }
    const num = /^(?:0x[0-9a-f]+|-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)/i.exec(src.slice(i));
    if (num && (c !== '-' || out.length === 0 || out.at(-1)!.k === 'op')) {
      const n = Number(num[0]);
      if (Number.isNaN(n)) throw new Error(`bad number ${num[0]}`);
      out.push({ k: 'num', v: n });
      i += num[0].length;
      continue;
    }
    const id = /^[A-Za-z_][A-Za-z0-9_-]*/.exec(src.slice(i));
    if (id) {
      out.push({ k: 'id', v: id[0] });
      i += id[0].length;
      continue;
    }
    const op = OPS.find((o) => src.startsWith(o, i));
    if (!op) throw new Error(`unexpected "${c}"`);
    out.push({ k: 'op', v: op });
    i += op.length;
  }
  return out;
}

class Parser {
  private i = 0;
  constructor(private readonly toks: Token[]) {}

  parse(): Node {
    const n = this.or();
    if (this.i < this.toks.length) throw new Error('unexpected trailing input');
    return n;
  }

  private peekOp(...ops: string[]): string | undefined {
    const t = this.toks[this.i];
    return t?.k === 'op' && ops.includes(t.v) ? t.v : undefined;
  }

  private expect(op: string): void {
    if (!this.peekOp(op)) throw new Error(`expected "${op}"`);
    this.i++;
  }

  private bin(next: () => Node, ops: string[]): Node {
    let l = next();
    for (let op = this.peekOp(...ops); op; op = this.peekOp(...ops)) {
      this.i++;
      l = { t: 'bin', op, l, r: next() };
    }
    return l;
  }

  private or = (): Node => this.bin(this.and, ['||']);
  private and = (): Node => this.bin(this.eq, ['&&']);
  private eq = (): Node => this.bin(this.cmp, ['==', '!=']);
  private cmp = (): Node => this.bin(this.unary, ['<', '<=', '>', '>=']);

  private unary = (): Node => {
    if (this.peekOp('!')) {
      this.i++;
      return { t: 'not', arg: this.unary() };
    }
    return this.postfix();
  };

  private postfix(): Node {
    let n = this.primary();
    for (;;) {
      if (this.peekOp('.')) {
        this.i++;
        const t = this.toks[this.i++];
        if (t?.k === 'id') n = { t: 'member', obj: n, key: t.v };
        else if (t?.k === 'op' && t.v === '*') n = { t: 'member', obj: n, key: { t: 'star' } };
        else throw new Error('expected a property name');
      } else if (this.peekOp('[')) {
        this.i++;
        let key: Node;
        if (this.peekOp('*')) {
          this.i++;
          key = { t: 'star' };
        } else {
          key = this.or();
        }
        this.expect(']');
        n = { t: 'member', obj: n, key };
      } else {
        return n;
      }
    }
  }

  private primary(): Node {
    const t = this.toks[this.i++];
    if (!t) throw new Error('unexpected end of expression');
    if (t.k === 'str' || t.k === 'num') return { t: 'lit', v: t.v };
    if (t.k === 'op' && t.v === '(') {
      const n = this.or();
      this.expect(')');
      return n;
    }
    if (t.k === 'id') {
      const lower = t.v.toLowerCase();
      if (lower === 'true' || lower === 'false') return { t: 'lit', v: lower === 'true' };
      if (lower === 'null') return { t: 'lit', v: null };
      if (this.peekOp('(')) {
        this.i++;
        const args: Node[] = [];
        if (!this.peekOp(')')) {
          args.push(this.or());
          while (this.peekOp(',')) {
            this.i++;
            args.push(this.or());
          }
        }
        this.expect(')');
        return { t: 'call', name: lower, args };
      }
      return { t: 'ident', name: t.v };
    }
    throw new Error(`unexpected "${t.v}"`);
  }
}

/** Parse an expression (the text inside `${{ }}`). Throws on syntax errors. */
function parseExpression(src: string): Node {
  return new Parser(tokenize(src)).parse();
}

function truthy(v: Exclude<ExprValue, typeof UNKNOWN>): boolean {
  return !(v === false || v === null || v === '' || v === 0 || (typeof v === 'number' && Number.isNaN(v)));
}

function toNumber(v: Exclude<ExprValue, typeof UNKNOWN>): number {
  if (v === null) return 0;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'number') return v;
  const s = v.trim();
  if (s === '') return 0;
  return /^(?:0x[0-9a-f]+|[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)$/i.test(s) ? Number(s) : NaN;
}

/** Expression value → string, as GitHub interpolates it (null → '', booleans → 'true'/'false'). */
export function exprToString(v: Exclude<ExprValue, typeof UNKNOWN>): string {
  if (v === null) return '';
  return String(v);
}

function compare(op: string, a: Exclude<ExprValue, typeof UNKNOWN>, b: Exclude<ExprValue, typeof UNKNOWN>): boolean {
  if (typeof a === 'string' && typeof b === 'string') {
    const x = a.toLowerCase();
    const y = b.toLowerCase();
    switch (op) {
      case '==': return x === y;
      case '!=': return x !== y;
      case '<': return x < y;
      case '<=': return x <= y;
      case '>': return x > y;
      default: return x >= y;
    }
  }
  if (op === '==' && a === null && b === null) return true;
  const x = toNumber(a);
  const y = toNumber(b);
  switch (op) {
    case '==': return x === y;
    case '!=': return x !== y; // NaN != NaN is true, as in GitHub
    case '<': return x < y;
    case '<=': return x <= y;
    case '>': return x > y;
    default: return x >= y;
  }
}

/** Context path of a member chain (`github.ref`, `env['X']`), or undefined when a key is not static. */
function refPath(n: Node, resolve: ContextResolver): string[] | undefined {
  if (n.t === 'ident') return [n.name];
  if (n.t !== 'member') return undefined;
  const base = refPath(n.obj, resolve);
  if (!base) return undefined;
  if (typeof n.key === 'string') return [...base, n.key];
  if (n.key.t === 'star') return undefined;
  const k = evalNode(n.key, resolve);
  return typeof k === 'string' ? [...base, k] : undefined;
}

function strArgs(args: ExprValue[]): string[] | undefined {
  if (args.some((a) => a === UNKNOWN)) return undefined;
  return args.map((a) => exprToString(a as Exclude<ExprValue, typeof UNKNOWN>));
}

function callFn(name: string, args: ExprValue[]): ExprValue {
  switch (name) {
    case 'success':
    case 'always':
      return args.length === 0 ? true : UNKNOWN;
    case 'failure':
    case 'cancelled':
      return args.length === 0 ? false : UNKNOWN;
    case 'startswith':
    case 'endswith':
    case 'contains': {
      const s = args.length === 2 ? strArgs(args) : undefined;
      if (!s) return UNKNOWN;
      const [a, b] = [s[0]!.toLowerCase(), s[1]!.toLowerCase()];
      return name === 'startswith' ? a.startsWith(b) : name === 'endswith' ? a.endsWith(b) : a.includes(b);
    }
    case 'format': {
      const s = args.length >= 1 ? strArgs(args) : undefined;
      if (!s) return UNKNOWN;
      const [fmt, ...rest] = s as [string, ...string[]];
      let bad = false;
      const out = fmt.replace(/\{\{|\}\}|\{(\d+)\}/g, (m, idx: string | undefined) => {
        if (m === '{{') return '{';
        if (m === '}}') return '}';
        const v = rest[Number(idx)];
        if (v === undefined) bad = true;
        return v ?? '';
      });
      return bad ? UNKNOWN : out;
    }
    default:
      return UNKNOWN;
  }
}

function evalNode(n: Node, resolve: ContextResolver): ExprValue {
  switch (n.t) {
    case 'lit':
      return n.v;
    case 'star':
      return UNKNOWN;
    case 'ident':
    case 'member': {
      const p = refPath(n, resolve);
      return p ? resolve(p) : UNKNOWN;
    }
    case 'call':
      return callFn(
        n.name,
        n.args.map((a) => evalNode(a, resolve)),
      );
    case 'not': {
      const v = evalNode(n.arg, resolve);
      return v === UNKNOWN ? UNKNOWN : !truthy(v);
    }
    case 'bin': {
      const l = evalNode(n.l, resolve);
      if (n.op === '&&' || n.op === '||') {
        if (l === UNKNOWN) return UNKNOWN;
        if (n.op === '&&' ? !truthy(l) : truthy(l)) return l;
        return evalNode(n.r, resolve);
      }
      const r = evalNode(n.r, resolve);
      if (l === UNKNOWN || r === UNKNOWN) return UNKNOWN;
      return compare(n.op, l, r);
    }
  }
}

/** Evaluate one expression (the text inside `${{ }}`). UNKNOWN when it is not statically readable or does not parse. */
export function evaluateExpression(src: string, resolve: ContextResolver): ExprValue {
  let node: Node;
  try {
    node = parseExpression(src);
  } catch {
    return UNKNOWN;
  }
  return evalNode(node, resolve);
}

/** `${{ ... }}` segments of a string: start index, end index (after `}}`), inner text. Undefined when one is unterminated. */
function templateSegments(text: string): { start: number; end: number; inner: string }[] | undefined {
  const out: { start: number; end: number; inner: string }[] = [];
  let from = 0;
  for (let start = text.indexOf('${{', from); start !== -1; start = text.indexOf('${{', from)) {
    let i = start + 3;
    let inString = false;
    for (; i < text.length; i++) {
      const c = text[i];
      if (c === "'") inString = !inString; // '' escapes toggle twice
      else if (!inString && c === '}' && text[i + 1] === '}') break;
    }
    if (i >= text.length) return undefined;
    out.push({ start, end: i + 2, inner: text.slice(start + 3, i) });
    from = i + 2;
  }
  return out;
}

/** True when a workflow value contains an expression. */
export function hasExpression(text: string): boolean {
  return text.includes('${{');
}

/**
 * Evaluate a workflow value that may contain `${{ }}` expressions. A value that is exactly one expression
 * keeps its type (`${{ false }}` → false); mixed text is interpolated into a string. UNKNOWN when any part is.
 */
export function evaluateTemplate(text: string, resolve: ContextResolver): ExprValue {
  const segs = templateSegments(text);
  if (!segs) return UNKNOWN;
  if (segs.length === 0) return text;
  if (segs.length === 1 && text.slice(0, segs[0]!.start).trim() === '' && text.slice(segs[0]!.end).trim() === '') {
    return evaluateExpression(segs[0]!.inner, resolve);
  }
  let out = '';
  let last = 0;
  for (const s of segs) {
    const v = evaluateExpression(s.inner, resolve);
    if (v === UNKNOWN) return UNKNOWN;
    out += text.slice(last, s.start) + exprToString(v);
    last = s.end;
  }
  return out + text.slice(last);
}

/**
 * Truthiness of an `if:` condition (`${{ }}` optional, YAML booleans accepted): true, false, or undefined
 * when it cannot be decided statically.
 */
export function evaluateCondition(cond: unknown, resolve: ContextResolver): boolean | undefined {
  if (cond === undefined || cond === null) return true;
  if (typeof cond === 'boolean') return cond;
  if (typeof cond === 'number') return truthy(cond);
  if (typeof cond !== 'string') return undefined;
  const v = hasExpression(cond) ? evaluateTemplate(cond, resolve) : evaluateExpression(cond, resolve);
  return v === UNKNOWN ? undefined : truthy(v);
}
