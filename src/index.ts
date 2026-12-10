/**
 * ASUN (Array-Schema Unified Notation) — JavaScript/TypeScript runtime.
 *
 * The text codec implements ASUN text grammar v1.6
 * (`conformance/GRAMMAR.abnf`, semantic rules S1–S11).
 *
 * API:
 *   encode(value)                  → string  (structural bindings only)
 *   encodeTyped(value)             → string  (structural bindings + scalar hints)
 *   encodePretty(value)            → string
 *   encodePrettyTyped(value)       → string
 *   decode(text)                   → value
 *   encodeBinary(obj)              → Uint8Array
 *   decodeBinary(data, schema)     → object | object[]
 *
 * JS value mapping of the text format:
 *   _                    ↔ null (undefined is encoded as _ as well)
 *   true / false         ↔ boolean
 *   integer literal      ↔ number, or bigint outside the safe-integer range
 *   float literal        ↔ number (NaN/Infinity cannot be encoded; a literal
 *                          that overflows to Infinity is a decode error)
 *   string               ↔ string
 *   tuple under a schema ↔ plain object
 *   tuple without schema ↔ array of the positional values
 *   array                ↔ array
 *   map (`@[K:V]`)       ↔ Map (string keys; number/bigint for integer keys)
 *
 * Binary decode still requires an explicit schema because binary payloads do
 * not embed type information.
 */

export type AsunObj = Record<string, unknown>;
export type AsunResult = AsunObj | AsunObj[];

export class AsunError extends Error {
  constructor(msg: string) {
    super(`ASUN: ${msg}`);
    this.name = "AsunError";
  }
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/** Structural nesting cap (schemas, tuples, arrays, maps), as in asun-rs. */
const MAX_DEPTH = 128;

// Assign a decoded field onto a result object. Plain assignment with a
// user-controlled key of "__proto__" would mutate the object's prototype
// instead of creating an own property (prototype pollution); defineProperty
// always creates an own, enumerable data property regardless of the key.
function setField(obj: AsunObj, key: string, value: unknown): void {
  if (key === "__proto__" || key === "constructor" || key === "prototype") {
    Object.defineProperty(obj, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  } else {
    obj[key] = value;
  }
}

function isSafeKey(key: string): boolean {
  return key !== "__proto__" && key !== "constructor" && key !== "prototype";
}

// ===========================================================================
// Text bindings (parsed schema)
// ===========================================================================

const B_AUTO = 0; // no binding: S2 resolution
const B_INT = 1;
const B_FLOAT = 2;
const B_STR = 3;
const B_BOOL = 4;
const B_STRUCT = 5;
const B_ARRAY = 6;
const B_MAP = 7;

const KEY_ANY = 0; // `@[:V]` — keys resolved by S2 (string or integer)
const KEY_STR = 1;
const KEY_INT = 2;

interface Binding {
  kind: number;
  fields: TextField[] | null; // B_STRUCT
  elem: Binding | null; // B_ARRAY element / B_MAP value
  key: number; // B_MAP key type
}

interface TextField {
  name: string;
  bind: Binding;
  safe: boolean;
}

function mkBinding(
  kind: number,
  fields: TextField[] | null,
  elem: Binding | null,
  key: number,
): Binding {
  return { kind, fields, elem, key };
}

const AUTO_BIND = mkBinding(B_AUTO, null, null, 0);
const INT_BIND = mkBinding(B_INT, null, null, 0);
const FLOAT_BIND = mkBinding(B_FLOAT, null, null, 0);
const STR_BIND = mkBinding(B_STR, null, null, 0);
const BOOL_BIND = mkBinding(B_BOOL, null, null, 0);
const ARRAY_AUTO_BIND = mkBinding(B_ARRAY, null, AUTO_BIND, 0);

function scalarBinding(word: string): Binding | null {
  switch (word) {
    case "int":
      return INT_BIND;
    case "float":
      return FLOAT_BIND;
    case "str":
      return STR_BIND;
    case "bool":
      return BOOL_BIND;
  }
  return null;
}

// Character classes for plain (unquoted) strings, ASCII only. Everything at
// or above U+0080 is plain content except surrogates, which must pair up.
const PC_OK = 0; // pchar
const PC_WS = 1; // SP / HTAB: allowed between words
const PC_STOP = 2; // , ( ) [ ] { } " \ and control characters
const PC_SLASH = 3; // "/" — content unless it opens a comment
const PC_COLON = 4; // ":" — content, except that it ends a plain map key
const PLAIN_CLASS = new Uint8Array(128);
for (let c = 0; c < 0x20; c++) PLAIN_CLASS[c] = PC_STOP;
PLAIN_CLASS[0x09] = PC_WS;
PLAIN_CLASS[0x20] = PC_WS;
for (const ch of ',()[]{}"\\') PLAIN_CLASS[ch.charCodeAt(0)] = PC_STOP;
PLAIN_CLASS[0x2f] = PC_SLASH;
PLAIN_CLASS[0x3a] = PC_COLON;

// bare-name = 1*( ALPHA / DIGIT / "_" )
const NAME_CHAR = new Uint8Array(128);
for (let c = 0x30; c <= 0x39; c++) NAME_CHAR[c] = 1;
for (let c = 0x41; c <= 0x5a; c++) NAME_CHAR[c] = 1;
for (let c = 0x61; c <= 0x7a; c++) NAME_CHAR[c] = 1;
NAME_CHAR[0x5f] = 1;

function hexVal(c: number): number {
  if (c >= 0x30 && c <= 0x39) return c - 0x30;
  const l = c | 0x20;
  if (l >= 0x61 && l <= 0x66) return l - 0x57;
  return -1;
}

// Exact powers of ten: 10^0 .. 10^22 are representable doubles.
const POW10: number[] = [];
for (let i = 0, p = 1; i <= 22; i++, p *= 10) POW10.push(p);

/**
 * Value of a decimal literal with significand `m` (at most 15 digits, so
 * exact) scaled by 10^-scale, when one IEEE operation gives the correctly
 * rounded result (Clinger's fast path); NaN when the slow path is needed.
 */
function fastDecimal(m: number, digits: number, scale: number): number {
  if (digits > 15 || scale > 22 || scale < -22) return NaN;
  return scale >= 0 ? m / POW10[scale]! : m * POW10[-scale]!;
}

function bigOrNumber(token: string): number | bigint {
  const n = Number(token);
  // Beyond 2^53 a double can no longer represent every integer exactly;
  // preserve precision by returning a BigInt instead.
  return Number.isSafeInteger(n) ? n : BigInt(token);
}

// ===========================================================================
// Text decoder
// ===========================================================================

// Recently parsed top-level schemas, most recent first. A schema is a
// balanced "{...}" unit, so if the input continues with the exact text of a
// cached schema, parsing it again would yield the same fields.
const HEADER_CACHE_SIZE = 8;
const HEADER_CACHE_MAX_LEN = 2048;
const headerCache: { text: string; fields: TextField[] }[] = [];

/** Copies a (possibly sliced) string so the cache does not pin a large input. */
function detach(s: string): string {
  return (s + " ").slice(0, -1);
}

export function decode(text: string): AsunResult {
  return new Parser(text).document() as AsunResult;
}

class Parser {
  src: string;
  pos: number;
  len: number;
  depth: number;

  constructor(src: string) {
    this.src = src;
    this.pos = 0;
    this.len = src.length;
    this.depth = 0;
  }

  err(msg: string): never {
    throw new AsunError(`${msg} at pos ${this.pos}`);
  }

  enter(): void {
    if (++this.depth > MAX_DEPTH) this.err(`nesting deeper than ${MAX_DEPTH} levels`);
  }

  /** ows = *( WSP / CR / LF / comment ). Comments do not nest. */
  skipWs(): void {
    const s = this.src;
    const n = this.len;
    let p = this.pos;
    while (p < n) {
      const c = s.charCodeAt(p);
      if (c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09) {
        p++;
        continue;
      }
      if (c === 0x2f && s.charCodeAt(p + 1) === 0x2a) {
        const end = s.indexOf("*/", p + 2);
        if (end < 0) {
          this.pos = p;
          this.err(`unterminated comment`);
        }
        p = end + 2;
        continue;
      }
      break;
    }
    this.pos = p;
  }

  /** Skips layout and returns the next char code (NaN at end of input). */
  peek(): number {
    const c = this.src.charCodeAt(this.pos);
    if (c > 0x20 && c !== 0x2f) return c;
    this.skipWs();
    return this.src.charCodeAt(this.pos);
  }

  // -------------------------------------------------------------------------
  // Document / top-level forms
  // -------------------------------------------------------------------------

  document(): unknown {
    const s = this.src;
    if (s.charCodeAt(0) === 0xfeff) this.pos = 1; // S10: skip one BOM
    this.skipWs();
    if (this.pos >= this.len) this.err(`empty document`);
    const c = s.charCodeAt(this.pos);
    let out: unknown;
    if (c === 0x7b /* { */) {
      out = this.objectForm();
    } else if (c === 0x5b /* [ */) {
      const open = this.pos;
      this.pos++;
      this.skipWs();
      if (s.charCodeAt(this.pos) === 0x7b) {
        out = this.rowsForm();
      } else {
        this.pos = open;
        out = this.parseArray(AUTO_BIND);
      }
    } else if (c === 0x28 /* ( */) {
      this.err(`a tuple needs a schema: top-level tuples are not allowed`);
    } else {
      out = this.parseAuto();
    }
    this.skipWs();
    if (this.pos < this.len) this.err(`trailing content after the document`);
    return out;
  }

  /** Top-level schema, through the header cache. */
  topSchema(): TextField[] {
    const s = this.src;
    const p = this.pos;
    for (let i = 0; i < headerCache.length; i++) {
      const e = headerCache[i]!;
      // slice + === compares flat strings faster than startsWith.
      if (s.slice(p, p + e.text.length) === e.text) {
        if (i > 0) {
          headerCache.splice(i, 1);
          headerCache.unshift(e);
        }
        this.pos = p + e.text.length;
        return e.fields;
      }
    }
    const fields = this.schema();
    if (this.pos - p <= HEADER_CACHE_MAX_LEN) {
      headerCache.unshift({ text: detach(s.slice(p, this.pos)), fields });
      if (headerCache.length > HEADER_CACHE_SIZE) headerCache.pop();
    }
    return fields;
  }

  objectForm(): AsunObj {
    const fields = this.topSchema();
    const s = this.src;
    this.skipWs();
    if (s.charCodeAt(this.pos) !== 0x3a) this.err(`expected ':' after schema`);
    this.pos++;
    this.skipWs();
    if (s.charCodeAt(this.pos) !== 0x28) this.err(`expected '(' after '{schema}:'`);
    return this.parseTuple(fields);
  }

  rowsForm(): AsunObj[] {
    const fields = this.topSchema();
    const s = this.src;
    this.skipWs();
    if (s.charCodeAt(this.pos) !== 0x5d) this.err(`expected ']' after '[{schema}'`);
    this.pos++;
    this.skipWs();
    if (s.charCodeAt(this.pos) !== 0x3a) this.err(`expected ':' after '[{schema}]'`);
    this.pos++;
    this.skipWs();
    const rows: AsunObj[] = [];
    if (this.pos >= this.len) return rows; // S9: zero rows
    for (;;) {
      if (s.charCodeAt(this.pos) !== 0x28) {
        this.err(
          this.pos >= this.len
            ? `trailing comma after the last row`
            : `expected '(' to start a row (rows are never null)`,
        );
      }
      rows.push(this.parseTuple(fields));
      if (this.peek() !== 0x2c) return rows;
      this.pos++;
      this.peek();
    }
  }

  // -------------------------------------------------------------------------
  // Schema
  // -------------------------------------------------------------------------

  /** schema = "{" ows [ field *( ows "," ows field ) ows ] "}" */
  schema(): TextField[] {
    const s = this.src;
    this.enter();
    this.pos++; // {
    this.skipWs();
    const fields: TextField[] = [];
    if (s.charCodeAt(this.pos) === 0x7d) {
      this.pos++;
      this.depth--;
      return fields;
    }
    let seen: Set<string> | null = null;
    for (;;) {
      const at = this.pos;
      const name = this.fieldName();
      // S6: names are compared after unescaping.
      if (seen === null && fields.length < 16) {
        for (let i = 0; i < fields.length; i++) {
          if (fields[i]!.name === name) {
            this.pos = at;
            this.err(`duplicate field name '${name}'`);
          }
        }
      } else {
        if (seen === null) seen = new Set(fields.map((f) => f.name));
        if (seen.has(name)) {
          this.pos = at;
          this.err(`duplicate field name '${name}'`);
        }
        seen.add(name);
      }
      this.skipWs();
      let bind = AUTO_BIND;
      if (s.charCodeAt(this.pos) === 0x40 /* @ */) {
        this.pos++;
        this.skipWs();
        bind = this.bindingExpr();
        this.skipWs();
      }
      fields.push({ name, bind, safe: isSafeKey(name) });
      const c = s.charCodeAt(this.pos);
      if (c === 0x2c) {
        this.pos++;
        this.skipWs();
        continue;
      }
      if (c === 0x7d) {
        this.pos++;
        this.depth--;
        return fields;
      }
      this.err(
        this.pos >= this.len ? `unterminated schema` : `expected ',' or '}' in schema`,
      );
    }
  }

  /** field-name = bare-name / quoted-string */
  fieldName(): string {
    const s = this.src;
    const p = this.pos;
    const c = s.charCodeAt(p);
    if (c === 0x22) return this.parseQuoted();
    let i = p;
    while (i < this.len) {
      const d = s.charCodeAt(i);
      if (d < 0x80 && NAME_CHAR[d]) i++;
      else break;
    }
    if (i === p) {
      this.err(
        c === 0x7d
          ? `trailing comma in schema`
          : `expected a field name (names other than [A-Za-z0-9_]+ must be quoted)`,
      );
    }
    this.pos = i;
    return s.slice(p, i);
  }

  word(): string {
    const s = this.src;
    const p = this.pos;
    let i = p;
    while (i < this.len) {
      const d = s.charCodeAt(i);
      if (d < 0x80 && NAME_CHAR[d]) i++;
      else break;
    }
    this.pos = i;
    return s.slice(p, i);
  }

  /** binding = scalar-type / schema / array-type / map-type */
  bindingExpr(): Binding {
    const s = this.src;
    const c = s.charCodeAt(this.pos);
    if (c === 0x7b /* { */) return mkBinding(B_STRUCT, this.schema(), null, 0);
    if (c === 0x5b /* [ */) {
      this.enter();
      this.pos++;
      this.skipWs();
      const d = s.charCodeAt(this.pos);
      let out: Binding;
      if (d === 0x5d) {
        this.pos++;
        out = ARRAY_AUTO_BIND; // `@[]` untyped array
      } else if (d === 0x3a) {
        this.pos++;
        this.skipWs();
        out = this.mapTail(KEY_ANY);
      } else if (d < 0x80 && NAME_CHAR[d]) {
        const at = this.pos;
        const word = this.word();
        this.skipWs();
        if (s.charCodeAt(this.pos) === 0x3a) {
          const kt = word === "str" ? KEY_STR : word === "int" ? KEY_INT : -1;
          if (kt < 0) {
            this.pos = at;
            this.err(`map key type must be str or int, got '${word}'`);
          }
          this.pos++;
          this.skipWs();
          out = this.mapTail(kt);
        } else {
          const elem = scalarBinding(word);
          if (elem === null) {
            this.pos = at;
            this.err(`unknown type '${word}'`);
          }
          if (s.charCodeAt(this.pos) !== 0x5d) this.err(`expected ']' to close array type`);
          this.pos++;
          out = mkBinding(B_ARRAY, null, elem, 0);
        }
      } else {
        const elem = this.bindingExpr();
        this.skipWs();
        if (s.charCodeAt(this.pos) === 0x3a) this.err(`map key type must be str or int`);
        if (s.charCodeAt(this.pos) !== 0x5d) this.err(`expected ']' to close array type`);
        this.pos++;
        out = mkBinding(B_ARRAY, null, elem, 0);
      }
      this.depth--;
      return out;
    }
    if (c < 0x80 && NAME_CHAR[c]) {
      const at = this.pos;
      const word = this.word();
      const b = scalarBinding(word);
      if (b === null) {
        this.pos = at;
        this.err(`unknown type '${word}'`);
      }
      return b;
    }
    this.err(`expected a type after '@'`);
  }

  /** Rest of map-type after "[" [key-type] ":" ows. */
  mapTail(keyType: number): Binding {
    const s = this.src;
    let val = AUTO_BIND;
    if (s.charCodeAt(this.pos) !== 0x5d) {
      val = this.bindingExpr();
      this.skipWs();
    }
    if (s.charCodeAt(this.pos) !== 0x5d) this.err(`expected ']' to close map type`);
    this.pos++;
    return mkBinding(B_MAP, null, val, keyType);
  }

  // -------------------------------------------------------------------------
  // Data
  // -------------------------------------------------------------------------

  /** One element under `b`; `pos` is at its first character. */
  parseValue(b: Binding): unknown {
    switch (b.kind) {
      case B_AUTO:
        return this.parseAuto();
      case B_STR:
        return this.strValue();
      case B_INT:
        return this.intValue();
      case B_FLOAT:
        return this.floatValue();
      case B_BOOL:
        return this.boolValue();
      case B_STRUCT: {
        const c = this.src.charCodeAt(this.pos);
        if (c === 0x28) return this.parseTuple(b.fields!);
        if (c === 0x5f && this.nullToken()) return null;
        return this.badValue("an object", "(...)");
      }
      case B_ARRAY: {
        const c = this.src.charCodeAt(this.pos);
        if (c === 0x5b) return this.parseArray(b.elem!);
        if (c === 0x5f && this.nullToken()) return null;
        return this.badValue("an array", "[...]");
      }
      default: {
        const c = this.src.charCodeAt(this.pos);
        if (c === 0x5b) return this.parseMap(b);
        if (c === 0x5f && this.nullToken()) return null;
        return this.badValue("a map", "[k:v,...]");
      }
    }
  }

  /** tuple under a schema: exactly one element per field (S1). */
  parseTuple(fields: TextField[]): AsunObj {
    const s = this.src;
    this.enter();
    this.pos++; // (
    this.peek();
    const obj: AsunObj = {};
    const n = fields.length;
    for (let i = 0; i < n; i++) {
      if (i > 0) {
        const c = this.peek();
        if (c !== 0x2c) {
          if (c === 0x29) this.err(`too few elements: schema has ${n} fields, tuple has ${i}`);
          this.err(this.pos >= this.len ? `unterminated tuple` : `expected ',' or ')' in tuple`);
        }
        this.pos++;
        this.peek();
      }
      const f = fields[i]!;
      const v = this.parseValue(f.bind);
      if (f.safe) obj[f.name] = v;
      else setField(obj, f.name, v);
    }
    const c = this.peek();
    if (c !== 0x29) {
      if (c === 0x2c) this.err(`too many elements: schema has ${n} fields`);
      this.err(this.pos >= this.len ? `unterminated tuple` : `expected ')' to close tuple`);
    }
    this.pos++;
    this.depth--;
    return obj;
  }

  /** A tuple without schema (untyped context): its positional values. */
  autoTuple(): unknown[] {
    const s = this.src;
    this.enter();
    this.pos++; // (
    this.skipWs();
    const out: unknown[] = [];
    if (s.charCodeAt(this.pos) === 0x29) {
      this.pos++;
      this.depth--;
      return out;
    }
    for (;;) {
      out.push(this.parseAuto());
      this.skipWs();
      const c = s.charCodeAt(this.pos);
      if (c === 0x2c) {
        this.pos++;
        this.skipWs();
        continue;
      }
      if (c === 0x29) {
        this.pos++;
        this.depth--;
        return out;
      }
      this.err(this.pos >= this.len ? `unterminated tuple` : `expected ',' or ')' in tuple`);
    }
  }

  parseArray(elem: Binding): unknown[] {
    const s = this.src;
    this.enter();
    this.pos++; // [
    const out: unknown[] = [];
    if (this.peek() === 0x5d) {
      this.pos++;
      this.depth--;
      return out;
    }
    for (;;) {
      out.push(this.parseValue(elem));
      const c = this.peek();
      if (c === 0x2c) {
        this.pos++;
        this.peek();
        continue;
      }
      if (c === 0x5d) {
        this.pos++;
        this.depth--;
        return out;
      }
      this.err(this.pos >= this.len ? `unterminated array` : `expected ',' or ']' in array`);
    }
  }

  /** map = "[" entry *( "," entry ) "]" — only under a map-type (S11). */
  parseMap(b: Binding): Map<unknown, unknown> {
    const s = this.src;
    this.enter();
    this.pos++; // [
    this.skipWs();
    const out = new Map<unknown, unknown>();
    if (s.charCodeAt(this.pos) === 0x5d) {
      this.pos++;
      this.depth--;
      return out;
    }
    const val = b.elem!;
    for (;;) {
      const at = this.pos;
      const key = this.mapKey(b.key);
      this.skipWs();
      if (s.charCodeAt(this.pos) !== 0x3a) this.err(`expected ':' after map key`);
      this.pos++;
      this.skipWs();
      const v = this.parseValue(val);
      if (out.has(key)) {
        this.pos = at;
        this.err(`duplicate map key '${String(key)}'`);
      }
      out.set(key, v);
      this.skipWs();
      const c = s.charCodeAt(this.pos);
      if (c === 0x2c) {
        this.pos++;
        this.skipWs();
        continue;
      }
      if (c === 0x5d) {
        this.pos++;
        this.depth--;
        return out;
      }
      this.err(this.pos >= this.len ? `unterminated map` : `expected ',' or ']' in map`);
    }
  }

  /** map-key, resolved by the key type (S11). */
  mapKey(keyType: number): string | number | bigint {
    const s = this.src;
    const p = this.pos;
    if (s.charCodeAt(p) === 0x22) {
      if (keyType === KEY_INT) this.err(`@[int:...] map key must be an integer literal`);
      return this.parseQuoted();
    }
    const end = this.scanPlain(true);
    if (end === p) {
      this.pos = p;
      if (s.charCodeAt(p) === 0x3a) this.err(`empty map key`);
      this.noValue();
    }
    const n = end - p;
    if (keyType === KEY_STR) {
      if (n === 1 && s.charCodeAt(p) === 0x5f) {
        this.pos = p;
        this.err(`map key cannot be null`);
      }
      return s.slice(p, end);
    }
    const int = this.numberToken(p, end, true);
    if (int !== undefined) return int as number | bigint;
    if (keyType === KEY_INT) {
      this.pos = p;
      this.err(`@[int:...] map key must be an integer literal, got '${s.slice(p, end)}'`);
    }
    const v = this.resolve(p, end);
    if (typeof v !== "string") {
      this.pos = p;
      this.err(`map key must be a string or an integer, got '${s.slice(p, end)}'`);
    }
    return v;
  }

  /** An element with no binding: S2 resolution. */
  parseAuto(): unknown {
    const s = this.src;
    const p = this.pos;
    const c = s.charCodeAt(p);
    if (c === 0x22) return this.parseQuoted();
    if (c === 0x5b) return this.parseArray(AUTO_BIND);
    if (c === 0x28) return this.autoTuple();
    const end = this.scanPlain(false);
    if (end === p) this.noValue();
    return this.resolve(p, end);
  }

  /**
   * Scans a plain string from `pos`. Returns the end of its last word (the
   * token without trailing whitespace) and leaves `pos` at the first
   * character that cannot continue the string. In key mode ":" ends it.
   */
  scanPlain(keyMode: boolean): number {
    const s = this.src;
    const n = this.len;
    let i = this.pos;
    let end = i;
    while (i < n) {
      const c = s.charCodeAt(i);
      if (c < 0x80) {
        const t = PLAIN_CLASS[c];
        if (t === PC_OK) {
          end = ++i;
          continue;
        }
        if (t === PC_WS) {
          i++;
          continue;
        }
        if (t === PC_SLASH) {
          if (s.charCodeAt(i + 1) === 0x2a) break; // "/*" opens a comment
          end = ++i;
          continue;
        }
        if (t === PC_COLON && !keyMode) {
          end = ++i;
          continue;
        }
        break;
      }
      if (c >= 0xd800 && c <= 0xdfff) {
        const d = s.charCodeAt(i + 1);
        if (c > 0xdbff || !(d >= 0xdc00 && d <= 0xdfff)) {
          this.pos = i;
          this.err(`lone surrogate`);
        }
        i += 2;
        end = i;
        continue;
      }
      end = ++i;
    }
    this.pos = i;
    return end;
  }

  /** True if the character at `i` cannot continue a plain string. */
  tokenEndsAt(i: number): boolean {
    if (i >= this.len) return true;
    const c = this.src.charCodeAt(i);
    if (c >= 0x80) return false;
    const t = PLAIN_CLASS[c];
    if (t === PC_OK || t === PC_COLON) return false;
    if (t === PC_SLASH) return this.src.charCodeAt(i + 1) === 0x2a;
    return true;
  }

  /** At "_": consumes it if it is the whole token (null). */
  nullToken(): boolean {
    if (this.tokenEndsAt(this.pos + 1)) {
      this.pos++;
      return true;
    }
    return false;
  }

  /** S2: resolve the plain token s[p, end). */
  resolve(p: number, end: number): unknown {
    const s = this.src;
    const c = s.charCodeAt(p);
    const n = end - p;
    if (c <= 0x39) {
      if (c === 0x2d || c >= 0x30) {
        const num = this.numberToken(p, end, false);
        if (num !== undefined) return num;
      }
    } else if (c === 0x5f) {
      if (n === 1) return null;
    } else if (c === 0x74) {
      if (n === 4 && s.charCodeAt(p + 1) === 0x72 && s.charCodeAt(p + 2) === 0x75 && s.charCodeAt(p + 3) === 0x65)
        return true;
    } else if (c === 0x66) {
      if (n === 5 && s.startsWith("false", p)) return false;
    }
    return s.slice(p, end);
  }

  /**
   * If s[p, end) matches <number> (JSON number grammar), returns its value;
   * otherwise undefined. With `intOnly`, only integer literals match.
   */
  numberToken(p: number, end: number, intOnly: boolean): number | bigint | undefined {
    const s = this.src;
    let i = p;
    let c = s.charCodeAt(i);
    let neg = false;
    if (c === 0x2d) {
      neg = true;
      if (++i >= end) return undefined;
      c = s.charCodeAt(i);
    }
    const digits = i;
    let v = 0;
    if (c === 0x30) {
      i++;
    } else if (c >= 0x31 && c <= 0x39) {
      do {
        v = v * 10 + (c - 0x30);
        if (++i >= end) break;
        c = s.charCodeAt(i);
      } while (c >= 0x30 && c <= 0x39);
    } else {
      return undefined;
    }
    if (i === end) {
      if (i - digits <= 15) return neg ? (v === 0 ? 0 : -v) : v;
      return bigOrNumber(s.slice(p, end));
    }
    if (intOnly) return undefined;
    let nd = i - digits; // significant digits accumulated in v
    if (v === 0) nd = 0;
    let scale = 0;
    c = s.charCodeAt(i);
    if (c === 0x2e) {
      const f = ++i;
      while (i < end && (c = s.charCodeAt(i)) >= 0x30 && c <= 0x39) {
        if (nd < 16) {
          v = v * 10 + (c - 0x30);
          if (v !== 0) nd++;
          scale++;
        } else nd++;
        i++;
      }
      if (i === f) return undefined;
    }
    if (i < end && ((c = s.charCodeAt(i)) === 0x65 || c === 0x45)) {
      i++;
      let eneg = false;
      if (i < end && ((c = s.charCodeAt(i)) === 0x2b || c === 0x2d)) {
        eneg = c === 0x2d;
        i++;
      }
      const e = i;
      let ev = 0;
      while (i < end && (c = s.charCodeAt(i)) >= 0x30 && c <= 0x39) {
        if (ev < 1e6) ev = ev * 10 + (c - 0x30);
        i++;
      }
      if (i === e) return undefined;
      scale += eneg ? ev : -ev;
    }
    if (i !== end) return undefined;
    const fast = fastDecimal(v, nd, scale);
    if (fast === fast) return neg ? -fast : fast;
    const f = +s.slice(p, end);
    if (f === Infinity || f === -Infinity) {
      this.pos = p;
      this.err(`float literal overflows to infinity`);
    }
    return f;
  }

  /** @str: quoted string, or the plain token text (S2/S3); "_" is null. */
  strValue(): string | null {
    const s = this.src;
    const p = this.pos;
    const c = s.charCodeAt(p);
    if (c === 0x22) return this.parseQuoted();
    const end = this.scanPlain(false);
    if (end === p) {
      this.pos = p;
      if (c === 0x28 || c === 0x5b) this.badHint("str");
      this.noValue();
    }
    if (end - p === 1 && c === 0x5f) return null;
    return s.slice(p, end);
  }

  /** @int: an integer literal or "_" (S3, S4). */
  intValue(): number | bigint | null {
    const s = this.src;
    const p = this.pos;
    let i = p;
    let c = s.charCodeAt(i);
    if (c === 0x5f) {
      if (this.nullToken()) return null;
      this.badHint("int");
    }
    let neg = false;
    if (c === 0x2d) {
      neg = true;
      c = s.charCodeAt(++i);
    }
    const digits = i;
    let v = 0;
    if (c === 0x30) {
      i++;
    } else if (c >= 0x31 && c <= 0x39) {
      do {
        v = v * 10 + (c - 0x30);
        c = s.charCodeAt(++i);
      } while (c >= 0x30 && c <= 0x39);
    } else {
      this.badHint("int");
    }
    if (!this.tokenEndsAt(i)) this.badHint("int");
    this.pos = i;
    if (i - digits > 15) return bigOrNumber(s.slice(p, i));
    return neg ? (v === 0 ? 0 : -v) : v;
  }

  /** @float: an integer or float literal or "_" (S3, S4). */
  floatValue(): number | null {
    const s = this.src;
    const p = this.pos;
    let i = p;
    let c = s.charCodeAt(i);
    if (c === 0x5f) {
      if (this.nullToken()) return null;
      this.badHint("float");
    }
    const neg = c === 0x2d;
    if (neg) c = s.charCodeAt(++i);
    let m = 0; // significand, exact while nd <= 15
    let nd = 0; // significant digits seen
    let scale = 0; // value = m * 10^-scale
    if (c === 0x30) {
      c = s.charCodeAt(++i);
    } else if (c >= 0x31 && c <= 0x39) {
      do {
        if (nd < 16) m = m * 10 + (c - 0x30);
        else scale--;
        nd++;
        c = s.charCodeAt(++i);
      } while (c >= 0x30 && c <= 0x39);
    } else {
      this.badHint("float");
    }
    if (c === 0x2e) {
      const f = ++i;
      while ((c = s.charCodeAt(i)) >= 0x30 && c <= 0x39) {
        if (nd < 16) {
          m = m * 10 + (c - 0x30);
          if (m !== 0) nd++;
          scale++;
        } else nd++;
        i++;
      }
      if (i === f) this.badHint("float");
    }
    if (c === 0x65 || c === 0x45) {
      c = s.charCodeAt(++i);
      let eneg = false;
      if (c === 0x2b || c === 0x2d) {
        eneg = c === 0x2d;
        c = s.charCodeAt(++i);
      }
      const e = i;
      let ev = 0;
      while ((c = s.charCodeAt(i)) >= 0x30 && c <= 0x39) {
        if (ev < 1e6) ev = ev * 10 + (c - 0x30);
        i++;
      }
      if (i === e) this.badHint("float");
      scale += eneg ? ev : -ev;
    }
    if (!this.tokenEndsAt(i)) this.badHint("float");
    let f = fastDecimal(m, nd, scale);
    if (f === f) {
      if (neg) f = -f;
    } else {
      f = +s.slice(p, i);
      if (f === Infinity || f === -Infinity) this.err(`float literal overflows to infinity`);
    }
    this.pos = i;
    return f;
  }

  /** @bool: true / false or "_" (S3). */
  boolValue(): boolean | null {
    const s = this.src;
    const p = this.pos;
    const c = s.charCodeAt(p);
    if (c === 0x74 && s.startsWith("true", p) && this.tokenEndsAt(p + 4)) {
      this.pos = p + 4;
      return true;
    }
    if (c === 0x66 && s.startsWith("false", p) && this.tokenEndsAt(p + 5)) {
      this.pos = p + 5;
      return false;
    }
    if (c === 0x5f && this.nullToken()) return null;
    this.badHint("bool");
  }

  /** Error at a position where an element should start but does not. */
  noValue(): never {
    const c = this.src.charCodeAt(this.pos);
    if (this.pos >= this.len) this.err(`unexpected end of input: expected a value`);
    if (c === 0x2c || c === 0x29 || c === 0x5d)
      this.err(`missing value (blank position); null is written _`);
    if (c === 0x5c) this.err(`'\\' outside a quoted string`);
    this.err(`unexpected character ${JSON.stringify(String.fromCharCode(c))}`);
  }

  describeToken(): string {
    const s = this.src;
    const p = this.pos;
    const c = s.charCodeAt(p);
    if (c === 0x22) return "a quoted string";
    if (c === 0x28) return "a tuple";
    if (c === 0x5b) return "an array";
    if (p >= this.len || c === 0x2c || c === 0x29 || c === 0x5d) this.noValue();
    const end = this.scanPlain(false);
    this.pos = p;
    if (end === p) this.noValue();
    return `'${s.slice(p, end)}'`;
  }

  badHint(hint: string): never {
    const what = this.describeToken();
    const need =
      hint === "int"
        ? "an integer literal"
        : hint === "float"
          ? "a number literal"
          : hint === "bool"
            ? "true or false"
            : "a string";
    this.err(`@${hint} value must be ${need} or _, got ${what}`);
  }

  badValue(what: string, form: string): never {
    const got = this.describeToken();
    this.err(`expected ${what} ${form} or _, got ${got}`);
  }

  /** quoted-string: exactly JSON strings (S5). */
  parseQuoted(): string {
    const s = this.src;
    const n = this.len;
    const start = this.pos + 1;
    let i = start;
    for (;;) {
      if (i >= n) this.err(`unterminated quoted string`);
      const c = s.charCodeAt(i);
      if (c === 0x22) {
        this.pos = i + 1;
        return s.slice(start, i);
      }
      if (c === 0x5c) break;
      if (c < 0x20) {
        this.pos = i;
        this.err(`raw control character in quoted string (must be escaped)`);
      }
      if (c >= 0xd800 && c <= 0xdfff) {
        const d = s.charCodeAt(i + 1);
        if (c > 0xdbff || !(d >= 0xdc00 && d <= 0xdfff)) {
          this.pos = i;
          this.err(`lone surrogate`);
        }
        i += 2;
        continue;
      }
      i++;
    }
    return this.quotedSlow(start, i);
  }

  quotedSlow(start: number, at: number): string {
    const s = this.src;
    const n = this.len;
    let out = s.slice(start, at);
    let i = at;
    let chunk = at;
    for (;;) {
      if (i >= n) this.err(`unterminated quoted string`);
      const c = s.charCodeAt(i);
      if (c === 0x22) {
        this.pos = i + 1;
        return out + s.slice(chunk, i);
      }
      if (c === 0x5c) {
        out += s.slice(chunk, i);
        const e = s.charCodeAt(i + 1);
        switch (e) {
          case 0x22:
            out += '"';
            break;
          case 0x5c:
            out += "\\";
            break;
          case 0x2f:
            out += "/";
            break;
          case 0x62:
            out += "\b";
            break;
          case 0x66:
            out += "\f";
            break;
          case 0x6e:
            out += "\n";
            break;
          case 0x72:
            out += "\r";
            break;
          case 0x74:
            out += "\t";
            break;
          case 0x75: {
            const cu = this.hex4(i + 2);
            if (cu >= 0xd800 && cu <= 0xdbff) {
              const lo =
                s.charCodeAt(i + 6) === 0x5c && s.charCodeAt(i + 7) === 0x75
                  ? this.hex4(i + 8)
                  : -1;
              if (lo < 0xdc00 || lo > 0xdfff) {
                this.pos = i;
                this.err(`lone surrogate escape (a high surrogate needs a following \\u low surrogate)`);
              }
              out += String.fromCharCode(cu, lo);
              i += 12;
            } else if (cu >= 0xdc00 && cu <= 0xdfff) {
              this.pos = i;
              this.err(`lone surrogate escape`);
            } else {
              out += String.fromCharCode(cu);
              i += 6;
            }
            chunk = i;
            continue;
          }
          default:
            this.pos = i;
            this.err(
              i + 1 >= n
                ? `unterminated quoted string`
                : `invalid escape '\\${String.fromCharCode(e)}' (only JSON escapes are allowed)`,
            );
        }
        i += 2;
        chunk = i;
        continue;
      }
      if (c < 0x20) {
        this.pos = i;
        this.err(`raw control character in quoted string (must be escaped)`);
      }
      if (c >= 0xd800 && c <= 0xdfff) {
        const d = s.charCodeAt(i + 1);
        if (c > 0xdbff || !(d >= 0xdc00 && d <= 0xdfff)) {
          this.pos = i;
          this.err(`lone surrogate`);
        }
        i += 2;
        continue;
      }
      i++;
    }
  }

  hex4(i: number): number {
    const s = this.src;
    let v = 0;
    for (let k = 0; k < 4; k++) {
      const h = hexVal(s.charCodeAt(i + k));
      if (h < 0) {
        this.pos = i - 2;
        this.err(`invalid \\u escape (needs 4 hex digits)`);
      }
      v = v * 16 + h;
    }
    return v;
  }
}

// ===========================================================================
// Text encoder
// ===========================================================================
//
// JS values carry no static types, so the schema is inferred from the
// values: every row of an object array (and every element of a nested array)
// is observed and the shapes are unified, so the schema fits all of them.
// Fields whose values contain objects or maps always get a structural
// binding (S8); `encodeTyped` adds scalar hints where a field is uniform.

const S_NULL = 0; // only null / undefined seen so far
const S_BOOL = 1;
const S_INT = 2;
const S_FLOAT = 3;
const S_STR = 4;
const S_ANY = 5; // mixed scalars (and arrays of scalars): no binding
const S_STRUCT = 6;
const S_ARRAY = 7;
const S_MAP = 8;

const MK_NONE = 0;
const MK_STR = 1;
const MK_INT = 2;
const MK_ANY = 3;

class Shape {
  kind: number = S_NULL;
  names: string[] | null = null; // S_STRUCT field order
  kids: Shape[] | null = null; // S_STRUCT field shapes
  index: Map<string, number> | null = null;
  guarded = false; // a field name is also an Object.prototype member
  written = false; // a tuple was already emitted with this (struct) shape
  elem: Shape | null = null; // S_ARRAY element / S_MAP value
  key: number = MK_NONE; // S_MAP key kind
}

const KIND_NAMES = ["null", "bool", "int", "float", "string", "scalar", "object", "array", "map"];

function kindOf(v: unknown): number {
  switch (typeof v) {
    case "string":
      return S_STR;
    case "number":
      if (Number.isInteger(v) && (v as number) < 1e21 && (v as number) > -1e21) return S_INT;
      if (!Number.isFinite(v)) throw new AsunError(`cannot encode non-finite number ${v}`);
      return S_FLOAT;
    case "boolean":
      return S_BOOL;
    case "bigint":
      return S_INT;
    case "undefined":
      return S_NULL;
    case "object":
      if (v === null) return S_NULL;
      if (Array.isArray(v)) return S_ARRAY;
      if (v instanceof Map) return S_MAP;
      return S_STRUCT;
  }
  return S_STR; // function / symbol: encoded as String(v)
}

function needsBinding(sh: Shape | null): boolean {
  while (sh !== null) {
    if (sh.kind === S_STRUCT || sh.kind === S_MAP) return true;
    if (sh.kind !== S_ARRAY) return false;
    sh = sh.elem;
  }
  return false;
}

function conflict(a: number, b: number): AsunError {
  return new AsunError(
    `cannot encode a field that mixes ${KIND_NAMES[a]} and ${KIND_NAMES[b]} values: ` +
      `objects and maps need one structural binding that fits every value`,
  );
}

function tooDeep(): AsunError {
  return new AsunError(`nesting deeper than ${MAX_DEPTH} levels (cyclic value?)`);
}

/** Checks that an array placed where no binding exists holds no objects/maps. */
function checkUnbound(arr: unknown[], depth: number): void {
  if (depth >= MAX_DEPTH) throw tooDeep();
  for (let i = 0; i < arr.length; i++) {
    const k = kindOf(arr[i]);
    if (k === S_ARRAY) checkUnbound(arr[i] as unknown[], depth + 1);
    else if (k === S_STRUCT || k === S_MAP) throw conflict(S_ANY, k);
  }
}

function mapKeyKind(k: unknown): number {
  if (typeof k === "string") return MK_STR;
  if (typeof k === "bigint") return MK_INT;
  if (typeof k === "number" && Number.isInteger(k) && k < 1e21 && k > -1e21) return MK_INT;
  throw new AsunError(
    `map keys must be strings or integers, got ${typeof k === "number" ? k : typeof k}`,
  );
}

/** Folds the value `v` into the shape `sh`. */
function observe(sh: Shape, v: unknown, depth: number): void {
  const k = kindOf(v);
  if (k === S_NULL) return;
  const cur = sh.kind;
  if (k <= S_STR) {
    if (cur === k || cur === S_ANY) return;
    if (cur === S_NULL) {
      sh.kind = k;
    } else if (cur <= S_STR) {
      sh.kind =
        (cur === S_INT && k === S_FLOAT) || (cur === S_FLOAT && k === S_INT) ? S_FLOAT : S_ANY;
    } else if (cur === S_ARRAY && !needsBinding(sh.elem)) {
      sh.kind = S_ANY;
      sh.elem = null;
    } else {
      throw conflict(cur, k);
    }
    return;
  }
  if (depth >= MAX_DEPTH) throw tooDeep();
  if (k === S_ARRAY) {
    const arr = v as unknown[];
    if (cur === S_NULL) {
      sh.kind = S_ARRAY;
      sh.elem = new Shape();
    } else if (cur !== S_ARRAY) {
      if (cur > S_ANY) throw conflict(cur, k);
      checkUnbound(arr, depth + 1); // scalar + plain array: no binding
      sh.kind = S_ANY;
      return;
    }
    const e = sh.elem!;
    for (let i = 0; i < arr.length; i++) observe(e, arr[i], depth + 1);
    return;
  }
  if (k === S_STRUCT) {
    if (cur === S_NULL) {
      sh.kind = S_STRUCT;
      sh.names = [];
      sh.kids = [];
      sh.index = new Map();
    } else if (cur !== S_STRUCT) {
      throw conflict(cur, k);
    }
    observeStruct(sh, v as AsunObj, depth + 1);
    return;
  }
  // S_MAP
  if (cur === S_NULL) {
    sh.kind = S_MAP;
    sh.elem = new Shape();
  } else if (cur !== S_MAP) {
    throw conflict(cur, k);
  }
  const e = sh.elem!;
  for (const [mk, mv] of v as Map<unknown, unknown>) {
    const kk = mapKeyKind(mk);
    if (sh.key !== kk) sh.key = sh.key === MK_NONE ? kk : MK_ANY;
    observe(e, mv, depth + 1);
  }
}

function observeStruct(sh: Shape, obj: AsunObj, depth: number): void {
  const keys = Object.keys(obj);
  const names = sh.names!;
  const kids = sh.kids!;
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    let idx: number;
    if (i < names.length && names[i] === key) {
      idx = i;
    } else {
      const found = sh.index!.get(key);
      if (found === undefined) {
        idx = names.length;
        names.push(key);
        kids.push(new Shape());
        sh.index!.set(key, idx);
        if (key in Object.prototype) sh.guarded = true;
      } else {
        idx = found;
      }
    }
    observe(kids[idx]!, obj[key], depth);
  }
}

const hasOwn = Object.prototype.hasOwnProperty;

function fieldOf(obj: AsunObj, name: string, guarded: boolean): unknown {
  return guarded && !hasOwn.call(obj, name) ? undefined : obj[name];
}

// --- strings --------------------------------------------------------------

// Characters that force quoting (S7 + plain-string grammar).
const QUOTE_CHAR = new Uint8Array(128);
for (let c = 0; c < 0x20; c++) QUOTE_CHAR[c] = 1;
for (const ch of ',()[]{}"\\') QUOTE_CHAR[ch.charCodeAt(0)] = 1;

function loneSurrogate(): AsunError {
  return new AsunError(`cannot encode a string containing a lone surrogate`);
}

/** True if s is a <number> (JSON number grammar). */
function isNumberText(s: string): boolean {
  const n = s.length;
  let i = 0;
  if (s.charCodeAt(0) === 0x2d) i = 1;
  let c = s.charCodeAt(i);
  if (c === 0x30) i++;
  else if (c >= 0x31 && c <= 0x39) {
    do c = s.charCodeAt(++i);
    while (c >= 0x30 && c <= 0x39);
  } else return false;
  if (i === n) return true;
  c = s.charCodeAt(i);
  if (c === 0x2e) {
    const f = ++i;
    while ((c = s.charCodeAt(i)) >= 0x30 && c <= 0x39) i++;
    if (i === f) return false;
  }
  if (c === 0x65 || c === 0x45) {
    c = s.charCodeAt(++i);
    if (c === 0x2b || c === 0x2d) c = s.charCodeAt(++i);
    const e = i;
    while ((c = s.charCodeAt(i)) >= 0x30 && c <= 0x39) i++;
    if (i === e) return false;
  }
  return i === n;
}

/** Whether a string value must be written as a quoted string. */
function needsQuote(s: string): boolean {
  const n = s.length;
  if (n === 0) return true;
  const c0 = s.charCodeAt(0);
  // Leading/trailing whitespace would be trimmed; a leading BOM at document
  // start would be skipped (S10).
  if (c0 === 0x20 || c0 === 0xfeff || s.charCodeAt(n - 1) === 0x20) return true;
  for (let i = 0; i < n; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) {
      if (QUOTE_CHAR[c] === 1) return true;
      if (c === 0x2f && s.charCodeAt(i + 1) === 0x2a) return true; // "/*"
    } else if (c >= 0xd800 && c <= 0xdfff) {
      const d = s.charCodeAt(i + 1);
      if (c > 0xdbff || !(d >= 0xdc00 && d <= 0xdfff)) throw loneSurrogate();
      i++;
    }
  }
  // S7: "_", "true", "false" and number-looking strings must be quoted.
  if (c0 === 0x5f) return n === 1;
  if (c0 === 0x74) return s === "true";
  if (c0 === 0x66) return s === "false";
  if (c0 === 0x2d || (c0 >= 0x30 && c0 <= 0x39)) return isNumberText(s);
  return false;
}

const ESCAPE_TEXT: string[] = [];
for (let c = 0; c < 0x20; c++) ESCAPE_TEXT[c] = "\\u" + c.toString(16).padStart(4, "0");
ESCAPE_TEXT[0x08] = "\\b";
ESCAPE_TEXT[0x09] = "\\t";
ESCAPE_TEXT[0x0a] = "\\n";
ESCAPE_TEXT[0x0c] = "\\f";
ESCAPE_TEXT[0x0d] = "\\r";
ESCAPE_TEXT[0x22] = '\\"';
ESCAPE_TEXT[0x5c] = "\\\\";

/** JSON-style quoted string. */
function quote(s: string): string {
  const n = s.length;
  let out = "";
  let chunk = 0;
  for (let i = 0; i < n; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x20 || c === 0x22 || c === 0x5c) {
      out += s.slice(chunk, i) + ESCAPE_TEXT[c]!;
      chunk = i + 1;
    } else if (c >= 0xd800 && c <= 0xdfff) {
      const d = s.charCodeAt(i + 1);
      if (c > 0xdbff || !(d >= 0xdc00 && d <= 0xdfff)) throw loneSurrogate();
      i++;
    }
  }
  if (chunk === 0) return '"' + s + '"';
  return '"' + out + s.slice(chunk) + '"';
}

function encodeStr(s: string): string {
  return needsQuote(s) ? quote(s) : s;
}

/** A plain map key additionally cannot contain ":" (S11). */
function encodeMapKey(k: unknown): string {
  if (typeof k !== "string") return String(k);
  return needsQuote(k) || k.indexOf(":") >= 0 ? quote(k) : k;
}

/** bare-name = 1*( ALPHA / DIGIT / "_" ); digit-only names are quoted too. */
function encodeFieldName(name: string): string {
  const n = name.length;
  let allDigits = true;
  for (let i = 0; i < n; i++) {
    const c = name.charCodeAt(i);
    if (c >= 0x80 || NAME_CHAR[c] !== 1) return quote(name);
    if (c < 0x30 || c > 0x39) allDigits = false;
  }
  return n === 0 || allDigits ? quote(name) : name;
}

function formatNumber(v: number): string {
  if (!Number.isFinite(v)) throw new AsunError(`cannot encode non-finite number ${v}`);
  // String() is the shortest round-trip form and always matches <number>:
  // "42", "-0.5", "1.5e-7", "1e+21". -0 is written 0.
  return v === 0 ? "0" : String(v);
}

// --- schema text -----------------------------------------------------------

/** Binding text for a shape ("" means: no binding). */
function bindingText(sh: Shape, typed: boolean): string {
  switch (sh.kind) {
    case S_STRUCT:
      return structText(sh, typed);
    case S_ARRAY:
      return `[${bindingText(sh.elem!, typed)}]`;
    case S_MAP: {
      const key = typed ? (sh.key === MK_STR ? "str" : sh.key === MK_INT ? "int" : "") : "";
      return `[${key}:${bindingText(sh.elem!, typed)}]`;
    }
    case S_INT:
      return typed ? "int" : "";
    case S_FLOAT:
      return typed ? "float" : "";
    case S_STR:
      return typed ? "str" : "";
    case S_BOOL:
      return typed ? "bool" : "";
  }
  return ""; // S_NULL / S_ANY: no hint
}

function structText(sh: Shape, typed: boolean): string {
  const names = sh.names!;
  const kids = sh.kids!;
  let out = "{";
  for (let i = 0; i < names.length; i++) {
    if (i > 0) out += ",";
    out += encodeFieldName(names[i]!);
    const b = bindingText(kids[i]!, typed);
    if (b !== "") out += "@" + b;
  }
  return out + "}";
}

// The last header built for a flat struct shape (no nested bindings); single
// objects of one shape are often encoded over and over.
let flatHeaderNames: string[] = [];
let flatHeaderKinds: number[] = [];
let flatHeaderTyped = false;
let flatHeaderText = "";

function topStructText(sh: Shape, typed: boolean): string {
  const names = sh.names!;
  const kids = sh.kids!;
  const n = names.length;
  let hit = typed === flatHeaderTyped && n === flatHeaderNames.length;
  for (let i = 0; i < n; i++) {
    const k = kids[i]!.kind;
    if (k > S_ANY) return structText(sh, typed);
    if (hit && (names[i] !== flatHeaderNames[i] || (typed && k !== flatHeaderKinds[i]))) hit = false;
  }
  if (hit) return flatHeaderText;
  const text = structText(sh, typed);
  flatHeaderNames = names.slice();
  flatHeaderKinds = kids.map((k) => k.kind);
  flatHeaderTyped = typed;
  flatHeaderText = text;
  return text;
}

// --- data text ---------------------------------------------------------------

class Emitter {
  out = "";

  value(v: unknown, sh: Shape): void {
    if (v === null || v === undefined) {
      this.out += "_";
      return;
    }
    const k = sh.kind;
    if (k === S_STRUCT) this.tuple(v as AsunObj, sh);
    else if (k === S_ARRAY) this.array(v as unknown[], sh.elem!);
    else if (k === S_MAP) this.map(v as Map<unknown, unknown>, sh.elem!);
    else this.scalar(v);
  }

  tuple(obj: AsunObj, sh: Shape): void {
    const names = sh.names!;
    const kids = sh.kids!;
    const g = sh.guarded;
    this.out += "(";
    for (let i = 0; i < names.length; i++) {
      if (i > 0) this.out += ",";
      this.value(fieldOf(obj, names[i]!, g), kids[i]!);
    }
    this.out += ")";
  }

  array(arr: unknown[], elem: Shape): void {
    this.out += "[";
    for (let i = 0; i < arr.length; i++) {
      if (i > 0) this.out += ",";
      this.value(arr[i], elem);
    }
    this.out += "]";
  }

  map(m: Map<unknown, unknown>, val: Shape): void {
    this.out += "[";
    let first = true;
    for (const [k, v] of m) {
      if (!first) this.out += ",";
      first = false;
      this.out += encodeMapKey(k) + ":";
      this.value(v, val);
    }
    this.out += "]";
  }

  /** Values without structural binding: scalars and arrays of scalars. */
  scalar(v: unknown): void {
    switch (typeof v) {
      case "string":
        this.out += encodeStr(v);
        return;
      case "number":
        this.out += formatNumber(v);
        return;
      case "boolean":
        this.out += v ? "true" : "false";
        return;
      case "bigint":
        this.out += v.toString();
        return;
      case "undefined":
        this.out += "_";
        return;
    }
    if (v === null) {
      this.out += "_";
    } else if (Array.isArray(v)) {
      this.out += "[";
      for (let i = 0; i < v.length; i++) {
        if (i > 0) this.out += ",";
        this.scalar(v[i]);
      }
      this.out += "]";
    } else {
      this.out += encodeStr(String(v));
    }
  }
}

/**
 * Single-pass encoder: observes each value (as `observe` does) and emits it
 * right away. Emission depends only on struct field lists, so the output
 * stays valid unless a struct shape gains a field after one of its tuples was
 * written; then `stale` is set and the caller redoes it in two passes.
 */
class FusedEmitter {
  out = "";
  stale = false;

  value(v: unknown, sh: Shape, depth: number): void {
    const k = kindOf(v);
    if (k === S_NULL) {
      this.out += "_";
      return;
    }
    const cur = sh.kind;
    if (k <= S_STR) {
      if (cur !== k && cur !== S_ANY) {
        if (cur === S_NULL) {
          sh.kind = k;
        } else if (cur <= S_STR) {
          sh.kind =
            (cur === S_INT && k === S_FLOAT) || (cur === S_FLOAT && k === S_INT) ? S_FLOAT : S_ANY;
        } else if (cur === S_ARRAY && !needsBinding(sh.elem)) {
          sh.kind = S_ANY;
          sh.elem = null;
        } else {
          throw conflict(cur, k);
        }
      }
      if (k === S_STR) this.out += encodeStr(v as string);
      else if (k === S_INT) this.out += typeof v === "bigint" ? v.toString() : v === 0 ? "0" : String(v);
      else if (k === S_FLOAT) this.out += String(v);
      else this.out += v ? "true" : "false";
      return;
    }
    if (depth >= MAX_DEPTH) throw tooDeep();
    if (k === S_ARRAY) {
      const arr = v as unknown[];
      if (cur === S_NULL) {
        sh.kind = S_ARRAY;
        sh.elem = new Shape();
      } else if (cur !== S_ARRAY) {
        if (cur > S_ANY) throw conflict(cur, k);
        checkUnbound(arr, depth + 1);
        sh.kind = S_ANY;
        sh.elem = null;
        const e = new Emitter();
        e.scalar(arr);
        this.out += e.out;
        return;
      }
      const elem = sh.elem!;
      this.out += "[";
      for (let i = 0; i < arr.length; i++) {
        if (i > 0) this.out += ",";
        this.value(arr[i], elem, depth + 1);
      }
      this.out += "]";
      return;
    }
    if (k === S_STRUCT) {
      if (cur === S_NULL) {
        sh.kind = S_STRUCT;
        sh.names = [];
        sh.kids = [];
        sh.index = new Map();
      } else if (cur !== S_STRUCT) {
        throw conflict(cur, k);
      }
      this.tuple(v as AsunObj, sh, depth + 1);
      return;
    }
    if (cur === S_NULL) {
      sh.kind = S_MAP;
      sh.elem = new Shape();
    } else if (cur !== S_MAP) {
      throw conflict(cur, k);
    }
    const val = sh.elem!;
    this.out += "[";
    let first = true;
    for (const [mk, mv] of v as Map<unknown, unknown>) {
      const kk = mapKeyKind(mk);
      if (sh.key !== kk) sh.key = sh.key === MK_NONE ? kk : MK_ANY;
      if (!first) this.out += ",";
      first = false;
      this.out += encodeMapKey(mk) + ":";
      this.value(mv, val, depth + 1);
    }
    this.out += "]";
  }

  tuple(obj: AsunObj, sh: Shape, depth: number): void {
    const names = sh.names!;
    // Fast check that the row's keys are exactly `names`, in order, without
    // allocating a key array. for-in also visits inherited enumerable keys;
    // those just take the slow path below.
    let same = true;
    let n = 0;
    for (const key in obj) {
      if (key !== names[n]) {
        same = false;
        break;
      }
      n++;
    }
    if (same && n !== names.length) same = false;
    if (!same) {
      const keys = Object.keys(obj);
      const before = names.length;
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i]!;
        if (sh.index!.get(key) === undefined) {
          sh.index!.set(key, names.length);
          names.push(key);
          sh.kids!.push(new Shape());
          if (key in Object.prototype) sh.guarded = true;
        }
      }
      if (sh.written && names.length !== before) this.stale = true;
    }
    sh.written = true;
    const kids = sh.kids!;
    const g = sh.guarded;
    this.out += "(";
    for (let i = 0; i < names.length; i++) {
      if (i > 0) this.out += ",";
      this.value(fieldOf(obj, names[i]!, g), kids[i]!, depth);
    }
    this.out += ")";
  }
}

const ANY_SHAPE = new Shape();
ANY_SHAPE.kind = S_ANY;

function compactText(v: unknown, sh: Shape): string {
  const e = new Emitter();
  e.value(v, sh);
  return e.out;
}

const PRETTY_MAX_WIDTH = 100;

/** Pretty form: containers wider than PRETTY_MAX_WIDTH go one element per line. */
function prettyText(v: unknown, sh: Shape, indent: string): string {
  const compact = compactText(v, sh);
  if (compact.length <= PRETTY_MAX_WIDTH + 1 || v === null || v === undefined) return compact;
  const inner = indent + "  ";
  const parts: string[] = [];
  let open: string;
  let close: string;
  if (sh.kind === S_STRUCT) {
    const names = sh.names!;
    const kids = sh.kids!;
    for (let i = 0; i < names.length; i++)
      parts.push(inner + prettyText(fieldOf(v as AsunObj, names[i]!, sh.guarded), kids[i]!, inner));
    open = "(";
    close = ")";
  } else if (sh.kind === S_MAP) {
    for (const [k, val] of v as Map<unknown, unknown>)
      parts.push(inner + encodeMapKey(k) + ":" + prettyText(val, sh.elem!, inner));
    open = "[";
    close = "]";
  } else if (Array.isArray(v)) {
    const elem = sh.kind === S_ARRAY ? sh.elem! : ANY_SHAPE;
    for (let i = 0; i < v.length; i++) parts.push(inner + prettyText(v[i], elem, inner));
    open = "[";
    close = "]";
  } else {
    return compact;
  }
  if (parts.length === 0) return compact;
  return `${open}\n${parts.join(",\n")}\n${indent}${close}`;
}

function isRow(v: unknown): boolean {
  return typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof Map);
}

function encodeText(value: unknown, typed: boolean, pretty: boolean): string {
  if (Array.isArray(value)) {
    const n = value.length;
    let rows = n > 0;
    for (let i = 0; rows && i < n; i++) rows = isRow(value[i]);
    if (rows) {
      // [{schema}]:(row),(row),...
      if (!pretty) {
        const sh = new Shape();
        const f = new FusedEmitter();
        const parts: string[] = new Array(n);
        for (let i = 0; i < n && !f.stale; i++) {
          f.out = "";
          f.value(value[i], sh, 0);
          parts[i] = f.out;
        }
        if (!f.stale) return `[${topStructText(sh, typed)}]:\n` + parts.join(",\n") + "\n";
      }
      const sh = new Shape();
      for (let i = 0; i < n; i++) observe(sh, value[i], 0);
      const header = `[${structText(sh, typed)}]:\n`;
      if (pretty) {
        const parts: string[] = [];
        for (let i = 0; i < n; i++) parts.push(prettyText(value[i], sh, ""));
        return header + parts.join(",\n") + "\n";
      }
      const e = new Emitter();
      e.out = header;
      for (let i = 0; i < n; i++) {
        if (i > 0) e.out += ",\n";
        e.tuple(value[i] as AsunObj, sh);
      }
      return e.out + "\n";
    }
    // Plain array: there is no binding at the top level, so it cannot hold
    // objects or maps (and rows are never null).
    const sh = new Shape();
    observe(sh, value, 0);
    if (needsBinding(sh)) {
      throw new AsunError(
        `cannot encode a top-level array that mixes objects or maps with other ` +
          `values: rows of '[{schema}]:' are never null, and a plain array has no schema`,
      );
    }
    return compactText(value, ANY_SHAPE);
  }
  if (value instanceof Map) {
    throw new AsunError(`a map is never a top-level ASUN value; wrap it in an object`);
  }
  if (isRow(value)) {
    // {schema}:(tuple)
    if (!pretty) {
      const sh = new Shape();
      const f = new FusedEmitter();
      f.value(value, sh, 0);
      if (!f.stale) return `${topStructText(sh, typed)}:\n` + f.out + "\n";
    }
    const sh = new Shape();
    observe(sh, value, 0);
    const header = `${structText(sh, typed)}:\n`;
    if (pretty) return header + prettyText(value, sh, "") + "\n";
    const e = new Emitter();
    e.out = header;
    e.tuple(value as AsunObj, sh);
    return e.out + "\n";
  }
  kindOf(value); // rejects NaN / Infinity
  return compactText(value, ANY_SHAPE);
}

/** Encodes a value with an inferred schema carrying structural bindings only. */
export function encode(value: unknown): string {
  return encodeText(value, false, false);
}

/** Like `encode`, plus scalar hints (`@int`, `@float`, `@str`, `@bool`). */
export function encodeTyped(value: unknown): string {
  return encodeText(value, true, false);
}

export function encodePretty(value: unknown): string {
  return encodeText(value, false, true);
}

export function encodePrettyTyped(value: unknown): string {
  return encodeText(value, true, true);
}

// ===========================================================================
// Binary codec (schema strings use the legacy `name@type` / `type?` notation)
// ===========================================================================

type BaseType = "int" | "float" | "bool" | "str" | "list" | "struct" | "auto";

interface Field {
  name: string;
  base: BaseType;
  optional: boolean;
  typeExpr: string;
}

interface ParsedSchema {
  fields: Field[];
  isSlice: boolean;
}

const _f64Buf = new ArrayBuffer(8);
const _f64View = new DataView(_f64Buf);
const _f64Bytes = new Uint8Array(_f64Buf);

const _schemaCache = new Map<string, ParsedSchema>();

function isPlainObject(value: unknown): value is AsunObj {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function inferBaseType(val: unknown): BaseType {
  if (typeof val === "boolean") return "bool";
  if (typeof val === "number") return Number.isInteger(val) ? "int" : "float";
  if (typeof val === "bigint") return "int";
  if (Array.isArray(val)) return "list";
  if (isPlainObject(val)) return "struct";
  return "str";
}

function baseTypeFromExpr(typeExpr: string): BaseType {
  if (typeExpr === "auto") return "auto";
  if (typeExpr.startsWith("[")) return "list";
  if (typeExpr.startsWith("{")) return "struct";
  if (
    typeExpr === "int" ||
    typeExpr === "float" ||
    typeExpr === "bool" ||
    typeExpr === "str"
  ) {
    return typeExpr;
  }
  throw new AsunError(`unknown type '${typeExpr}'`);
}

function stripOptional(typeExpr: string): { inner: string; optional: boolean } {
  return typeExpr.endsWith("?")
    ? { inner: typeExpr.slice(0, -1), optional: true }
    : { inner: typeExpr, optional: false };
}

function unifyTypeExpr(a: string, b: string): string {
  if (a === b) return a;
  if ((a === "int" && b === "float") || (a === "float" && b === "int"))
    return "float";
  return "str";
}

function inferStructTypeExpr(sample: AsunObj): string {
  const parts = Object.keys(sample).map((name) => {
    const value = sample[name];
    const optional = value === null || value === undefined;
    const typeExpr = optional ? "str" : inferValueTypeExpr(value);
    return `${encodeSchemaFieldName(name)}@${optional ? `${typeExpr}?` : typeExpr}`;
  });
  return `{${parts.join(",")}}`;
}

function inferValueTypeExpr(val: unknown): string {
  if (val === null || val === undefined) return "str";
  if (typeof val === "boolean") return "bool";
  if (typeof val === "number") return Number.isInteger(val) ? "int" : "float";
  if (typeof val === "bigint") return "int";
  if (typeof val === "string") return "str";
  if (Array.isArray(val)) {
    let elemExpr = "str";
    let hasNonNull = false;
    let optional = false;
    for (const item of val) {
      if (item === null || item === undefined) {
        optional = true;
        continue;
      }
      const cur = inferValueTypeExpr(item);
      elemExpr = hasNonNull ? unifyTypeExpr(elemExpr, cur) : cur;
      hasNonNull = true;
    }
    if (!hasNonNull) elemExpr = "str";
    if (optional && !elemExpr.endsWith("?")) elemExpr += "?";
    return `[${elemExpr}]`;
  }
  if (isPlainObject(val)) return inferStructTypeExpr(val);
  return "str";
}

function inferFields(sample: AsunObj): Field[] {
  return Object.keys(sample).map((name) => {
    const value = sample[name];
    const optional = value === null || value === undefined;
    const typeExpr = optional ? "str" : inferValueTypeExpr(value);
    return {
      name,
      base: baseTypeFromExpr(stripOptional(typeExpr).inner),
      optional,
      typeExpr,
    };
  });
}

const encodeSchemaFieldName = encodeFieldName;

function parseSchema(schema: string): ParsedSchema {
  const cached = _schemaCache.get(schema);
  if (cached) return cached;
  const parsed = parseSchemaInner(schema);
  _schemaCache.set(schema, parsed);
  return parsed;
}

function parseSchemaInner(schema: string): ParsedSchema {
  let pos = 0;
  const n = schema.length;

  const skip = () => {
    while (
      pos < n &&
      (schema[pos] === " " ||
        schema[pos] === "\t" ||
        schema[pos] === "\n" ||
        schema[pos] === "\r")
    )
      pos++;
  };

  skip();
  let isSlice = false;
  if (pos < n && schema[pos] === "[") {
    isSlice = true;
    pos++;
  }

  skip();
  if (pos >= n || schema[pos] !== "{")
    throw new AsunError(`expected '{' in schema`);
  const scannedStruct = scanStructSchema(schema, pos);
  pos = scannedStruct.end;

  if (isSlice) {
    skip();
    if (pos >= n || schema[pos] !== "]")
      throw new AsunError(`expected ']' after schema`);
    pos++;
  }

  skip();
  if (pos !== n) throw new AsunError(`unexpected trailing schema content`);
  return { fields: scannedStruct.fields, isSlice };
}

function scanStructSchema(
  src: string,
  start: number,
): { fields: Field[]; end: number } {
  let pos = start;
  const n = src.length;
  if (src[pos] !== "{") throw new AsunError(`expected '{' in schema`);
  pos++;

  const skip = () => {
    while (
      pos < n &&
      (src[pos] === " " ||
        src[pos] === "\t" ||
        src[pos] === "\n" ||
        src[pos] === "\r")
    )
      pos++;
  };

  const fields: Field[] = [];
  while (pos < n) {
    skip();
    if (src[pos] === "}") {
      pos++;
      break;
    }
    if (fields.length > 0) {
      if (src[pos] !== ",") throw new AsunError(`expected ',' in schema`);
      pos++;
      skip();
    }

    let name = "";
    if (src[pos] === '"') {
      const parsed = parseSchemaQuotedName(src, pos);
      name = parsed.name;
      pos = parsed.end;
    } else {
      const ns = pos;
      while (
        pos < n &&
        src[pos] !== "@" &&
        src[pos] !== "," &&
        src[pos] !== "}" &&
        src[pos] !== ":" &&
        src[pos] !== " " &&
        src[pos] !== "\t" &&
        src[pos] !== "\n" &&
        src[pos] !== "\r"
      ) {
        pos++;
      }
      name = src.slice(ns, pos);
      if (!name) throw new AsunError(`empty field name in schema`);
    }

    skip();
    let typeExpr = "auto";
    if (pos < n && src[pos] === "@") {
      pos++;
      skip();
      const scanned = scanTypeExpr(src, pos);
      typeExpr = scanned.typeExpr;
      pos = scanned.end;
    }

    const stripped = stripOptional(typeExpr);
    const base = baseTypeFromExpr(stripped.inner);
    fields.push({
      name,
      base,
      optional: stripped.optional,
      typeExpr: stripped.inner,
    });
  }

  return { fields, end: pos };
}

function parseSchemaQuotedName(
  src: string,
  start: number,
): { name: string; end: number } {
  let pos = start + 1;
  const parts: string[] = [];
  while (pos < src.length) {
    const c = src[pos]!;
    if (c === '"') {
      return { name: parts.join(""), end: pos + 1 };
    }
    if (c === "\\") {
      pos++;
      if (pos >= src.length)
        throw new AsunError(`unterminated quoted field name in schema`);
      const esc = src[pos]!;
      if (esc === '"') parts.push('"');
      else if (esc === "\\") parts.push("\\");
      else if (esc === "n") parts.push("\n");
      else if (esc === "r") parts.push("\r");
      else if (esc === "t") parts.push("\t");
      else if (esc === "b") parts.push("\b");
      else if (esc === "f") parts.push("\f");
      else parts.push(esc);
      pos++;
      continue;
    }
    parts.push(c);
    pos++;
  }
  throw new AsunError(`unterminated quoted field name in schema`);
}

function scanBalanced(
  src: string,
  start: number,
  open: string,
  close: string,
): number {
  let depth = 0;
  for (let pos = start; pos < src.length; pos++) {
    const c = src[pos]!;
    if (c === open) depth++;
    else if (c === close) {
      depth--;
      if (depth === 0) return pos + 1;
    }
  }
  throw new AsunError(`unterminated '${open}${close}' block in schema`);
}

function scanTypeExpr(
  src: string,
  start: number,
): { typeExpr: string; end: number } {
  if (start >= src.length) return { typeExpr: "str", end: start };
  const c = src[start]!;
  if (c === "<") throw new AsunError(`unsupported schema syntax`);
  if (c === "{") {
    let end = scanBalanced(src, start, "{", "}");
    if (src[end] === "?") end++;
    return { typeExpr: src.slice(start, end), end };
  }
  if (c === "[") {
    let end = scanBalanced(src, start, "[", "]");
    if (src[end] === "?") end++;
    return { typeExpr: src.slice(start, end), end };
  }

  let end = start;
  while (
    end < src.length &&
    src[end] !== "," &&
    src[end] !== "}" &&
    src[end] !== " " &&
    src[end] !== "\t" &&
    src[end] !== "\n" &&
    src[end] !== "\r"
  ) {
    if (src[end] === "<")
      throw new AsunError(`unsupported schema syntax`);
    end++;
  }
  return { typeExpr: src.slice(start, end), end };
}

// Compiled binary type expressions: the string form is resolved once instead
// of per value. A type error is kept in the plan and thrown where the
// string-driven code would have thrown it (when a value of that type is
// actually written or read).
const P_ERR = 0;
const P_AUTO = 1;
const P_BOOL = 2;
const P_INT = 3;
const P_FLOAT = 4;
const P_STR = 5;
const P_LIST = 6;
const P_STRUCT = 7;

interface BinPlan {
  kind: number;
  optional: boolean;
  item: BinPlan | null;
  fields: BinField[] | null;
  err: unknown;
}

interface BinField {
  name: string;
  safe: boolean;
  plan: BinPlan;
}

const PLAN_KIND: Record<BaseType, number> = {
  auto: P_AUTO,
  bool: P_BOOL,
  int: P_INT,
  float: P_FLOAT,
  str: P_STR,
  list: P_LIST,
  struct: P_STRUCT,
};

const _planCache = new Map<string, BinPlan>();

function planFor(typeExpr: string, optional: boolean): BinPlan {
  const key = optional ? `?${typeExpr}` : typeExpr;
  const cached = _planCache.get(key);
  if (cached) return cached;
  const stripped = stripOptional(typeExpr);
  const inner = stripped.inner;
  const plan: BinPlan = {
    kind: P_ERR,
    optional: optional || stripped.optional,
    item: null,
    fields: null,
    err: null,
  };
  if (_planCache.size > 4096) _planCache.clear();
  _planCache.set(key, plan); // before recursing (bounded anyway: inner is shorter)
  try {
    plan.kind = PLAN_KIND[baseTypeFromExpr(inner)];
    if (plan.kind === P_LIST) plan.item = planFor(inner.slice(1, -1).trim() || "str", false);
    else if (plan.kind === P_STRUCT) plan.fields = compileFields(parseSchema(inner).fields);
  } catch (e) {
    plan.kind = P_ERR;
    plan.err = e;
  }
  return plan;
}

function compileFields(fields: Field[]): BinField[] {
  return fields.map((f) => ({
    name: f.name,
    safe: isSafeKey(f.name),
    plan: planFor(f.typeExpr, f.optional),
  }));
}

function writeBin(writer: BinWriter, value: unknown, plan: BinPlan): void {
  if (plan.optional) {
    if (value === null || value === undefined) {
      writer.push(0);
      return;
    }
    writer.push(1);
  }
  switch (plan.kind) {
    case P_BOOL:
      writer.push(value ? 1 : 0);
      return;
    case P_INT:
      writer.pushIvarint(value as number | bigint);
      return;
    case P_FLOAT:
      writer.pushF64LE(Number(value));
      return;
    case P_STR:
      writer.pushStr(String(value ?? ""));
      return;
    case P_LIST: {
      const items = Array.isArray(value) ? value : [];
      writer.pushUvarint(items.length);
      const item = plan.item!;
      for (let i = 0; i < items.length; i++) writeBin(writer, items[i], item);
      return;
    }
    case P_STRUCT: {
      const obj = (value as AsunObj) ?? {};
      const fields = plan.fields!;
      for (let i = 0; i < fields.length; i++) {
        const f = fields[i]!;
        writeBin(writer, obj[f.name], f.plan);
      }
      return;
    }
    case P_AUTO:
      writeBinByTypeExpr(writer, value, inferBaseType(value), plan.optional);
      return;
  }
  throw plan.err;
}

class BinWriter {
  buf: Uint8Array;
  len = 0;

  constructor(cap: number) {
    this.buf = new Uint8Array(cap);
  }

  private grow(need: number): void {
    if (this.len + need <= this.buf.length) return;
    let next = Math.max(this.buf.length, 64);
    while (next < this.len + need) next *= 2;
    const out = new Uint8Array(next);
    out.set(this.buf.subarray(0, this.len));
    this.buf = out;
  }

  push(byte: number): void {
    this.grow(1);
    this.buf[this.len++] = byte;
  }

  // LEB128 unsigned varint.
  pushUvarint(value: number | bigint): void {
    if (typeof value === "number" && value >= 0 && value <= 0x1fffffffffffff) {
      // Fast path, same bytes as the BigInt path below.
      let v = Math.trunc(value);
      this.grow(8);
      const buf = this.buf;
      let len = this.len;
      while (v >= 0x80) {
        buf[len++] = (v % 0x80) | 0x80;
        v = Math.floor(v / 0x80);
      }
      buf[len++] = v;
      this.len = len;
      return;
    }
    let v = typeof value === "bigint" ? value : BigInt(Math.trunc(Number(value)));
    v &= 0xffffffffffffffffn; // treat as unsigned 64-bit
    while (v >= 0x80n) {
      this.push(Number(v & 0x7fn) | 0x80);
      v >>= 7n;
    }
    this.push(Number(v));
  }

  // zigzag + LEB128 signed varint.
  pushIvarint(value: number | bigint): void {
    if (typeof value === "number" && value > -0x8000000000000 && value < 0x8000000000000) {
      // |v| < 2^51: the zigzag value is an exact double below 2^52.
      const t = Math.trunc(value);
      this.pushUvarint(t >= 0 ? t * 2 : -t * 2 - 1);
      return;
    }
    const v =
      typeof value === "bigint" ? value : BigInt(Math.trunc(Number(value)));
    const zig = ((v << 1n) ^ (v >> 63n)) & 0xffffffffffffffffn;
    this.pushUvarint(zig);
  }

  // uvarint UTF-8 byte length + UTF-8 bytes (same bytes as TextEncoder.encode,
  // which writes U+FFFD for lone surrogates).
  pushStr(str: string): void {
    const n = str.length;
    const start = this.len;
    this.pushUvarint(n);
    this.grow(n);
    const buf = this.buf;
    let p = this.len;
    let i = 0;
    for (; i < n; i++) {
      const c = str.charCodeAt(i);
      if (c >= 0x80) break;
      buf[p++] = c;
    }
    if (i === n) {
      this.len = p;
      return;
    }
    // Non-ASCII: redo with the exact UTF-8 length.
    this.len = start;
    let bytes = i;
    for (; i < n; i++) {
      const c = str.charCodeAt(i);
      if (c < 0x80) bytes += 1;
      else if (c < 0x800) bytes += 2;
      else if (c >= 0xd800 && c <= 0xdbff && i + 1 < n) {
        const d = str.charCodeAt(i + 1);
        if (d >= 0xdc00 && d <= 0xdfff) {
          bytes += 4;
          i++;
        } else bytes += 3;
      } else bytes += 3;
    }
    this.pushUvarint(bytes);
    this.grow(bytes);
    const r = textEncoder.encodeInto(str, this.buf.subarray(this.len, this.len + bytes));
    this.len += r.written;
  }

  pushF64LE(value: number): void {
    this.grow(8);
    _f64View.setFloat64(0, value, true);
    this.buf.set(_f64Bytes, this.len);
    this.len += 8;
  }

  finish(): Uint8Array {
    return this.buf.slice(0, this.len);
  }
}

function writeBinByTypeExpr(
  writer: BinWriter,
  value: unknown,
  typeExpr: string,
  optional = false,
): void {
  const stripped = stripOptional(typeExpr);
  const inner = stripped.inner;
  const isOptional = optional || stripped.optional;
  if (isOptional) {
    if (value === null || value === undefined) {
      writer.push(0);
      return;
    }
    writer.push(1);
  }

  switch (baseTypeFromExpr(inner)) {
    case "auto": {
      const base = inferBaseType(value);
      writeBinByTypeExpr(writer, value, base, isOptional);
      break;
    }
    case "bool":
      writer.push(value ? 1 : 0);
      break;
    case "int":
      writer.pushIvarint(value as number | bigint);
      break;
    case "float":
      writer.pushF64LE(Number(value));
      break;
    case "str":
      writer.pushStr(String(value ?? ""));
      break;
    case "list": {
      const itemExpr = inner.slice(1, -1).trim() || "str";
      const items = Array.isArray(value) ? value : [];
      writer.pushUvarint(items.length);
      for (const item of items) writeBinByTypeExpr(writer, item, itemExpr);
      break;
    }
    case "struct": {
      const fields = parseSchema(inner).fields;
      const obj = (value as AsunObj) ?? {};
      for (const field of fields)
        writeBinByTypeExpr(
          writer,
          obj[field.name],
          field.typeExpr,
          field.optional,
        );
      break;
    }
  }
}

export function encodeBinary(obj: AsunResult): Uint8Array {
  if (Array.isArray(obj)) {
    const fields = compileFields(obj.length > 0 ? inferFields(obj[0]!) : []);
    const writer = new BinWriter(
      Math.max(64, obj.length * Math.max(fields.length, 1) * 16),
    );
    writer.pushUvarint(obj.length);
    for (const row of obj) {
      for (let i = 0; i < fields.length; i++) {
        const f = fields[i]!;
        writeBin(writer, row[f.name], f.plan);
      }
    }
    return writer.finish();
  }

  const fields = compileFields(inferFields(obj));
  const writer = new BinWriter(Math.max(64, fields.length * 16));
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i]!;
    writeBin(writer, obj[f.name], f.plan);
  }
  return writer.finish();
}

class BinDecoder {
  view: DataView;
  pos = 0;

  constructor(data: Uint8Array) {
    this.view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  }

  // Ensures `n` more bytes are available from the current position, throwing a
  // structured AsunError (rather than a native RangeError from the DataView)
  // on truncated or malformed input.
  private need(n: number): void {
    if (this.pos + n > this.view.byteLength) {
      throw new AsunError(
        `binary decode: unexpected EOF (need ${n} byte(s) at ${this.pos}, have ${this.view.byteLength})`,
      );
    }
  }

  private readU8(): number {
    this.need(1);
    return this.view.getUint8(this.pos++);
  }

  // Reads an LEB128 unsigned varint as a Number; values that need more than
  // 7 bytes (>= 2^49) go through the BigInt reader.
  readUvarintNum(): number {
    const view = this.view;
    const limit = view.byteLength;
    const start = this.pos;
    let result = 0;
    let mul = 1;
    for (let i = 0; i < 7; i++) {
      if (this.pos >= limit) {
        throw new AsunError("binary decode: unexpected EOF reading varint");
      }
      const b = view.getUint8(this.pos++);
      result += (b & 0x7f) * mul;
      if ((b & 0x80) === 0) return result;
      mul *= 0x80;
    }
    this.pos = start;
    return Number(this.readUvarint());
  }

  // Zigzag + LEB128 signed varint; a Number when it is a safe integer.
  readIvarintValue(): number | bigint {
    const start = this.pos;
    const u = this.readUvarintNum();
    if (u < 0x2000000000000) return u % 2 === 0 ? u / 2 : -(u + 1) / 2;
    this.pos = start;
    const value = this.readIvarint();
    const n = Number(value);
    return Number.isSafeInteger(n) ? n : value;
  }

  // Reads an LEB128 unsigned varint as a BigInt.
  readUvarint(): bigint {
    let result = 0n;
    let shift = 0n;
    const limit = this.view.byteLength;
    while (true) {
      if (this.pos >= limit) {
        throw new AsunError("binary decode: unexpected EOF reading varint");
      }
      const b = this.view.getUint8(this.pos++);
      if (shift >= 64n) {
        throw new AsunError("binary decode: varint overflow");
      }
      result |= BigInt(b & 0x7f) << shift;
      if ((b & 0x80) === 0) return result & 0xffffffffffffffffn;
      shift += 7n;
    }
  }

  // Reads a zigzag + LEB128 signed varint as a BigInt.
  readIvarint(): bigint {
    const v = this.readUvarint();
    return (v >> 1n) ^ -(v & 1n);
  }

  readStruct(fields: BinField[]): AsunObj {
    const out: AsunObj = {};
    for (let i = 0; i < fields.length; i++) {
      const f = fields[i]!;
      const v = this.readPlan(f.plan);
      if (f.safe) out[f.name] = v;
      else setField(out, f.name, v);
    }
    return out;
  }

  readPlan(plan: BinPlan): unknown {
    if (plan.optional) {
      const tag = this.readU8();
      if (tag === 0) return null;
    }
    switch (plan.kind) {
      case P_BOOL:
        return this.readU8() !== 0;
      case P_INT:
        return this.readIvarintValue();
      case P_FLOAT: {
        this.need(8);
        const value = this.view.getFloat64(this.pos, true);
        this.pos += 8;
        return value;
      }
      case P_STR:
        return this.readStr();
      case P_LIST: {
        const count = this.readUvarintNum();
        const item = plan.item!;
        const out: unknown[] = [];
        for (let i = 0; i < count; i++) out.push(this.readPlan(item));
        return out;
      }
      case P_STRUCT:
        return this.readStruct(plan.fields!);
      case P_AUTO:
        return this.readByTypeExpr("str", plan.optional);
    }
    throw plan.err;
  }

  readStr(): string {
    const len = this.readUvarintNum();
    this.need(len);
    const bytes = new Uint8Array(
      this.view.buffer,
      this.view.byteOffset + this.pos,
      len,
    );
    this.pos += len;
    if (len <= 64) {
      // Short ASCII strings: skip the TextDecoder call overhead.
      let ascii = true;
      for (let i = 0; i < len; i++) {
        if (bytes[i]! >= 0x80) {
          ascii = false;
          break;
        }
      }
      if (ascii) return String.fromCharCode.apply(null, bytes as unknown as number[]);
    }
    return textDecoder.decode(bytes);
  }

  readByTypeExpr(typeExpr: string, optional = false): unknown {
    const stripped = stripOptional(typeExpr);
    const inner = stripped.inner;
    const isOptional = optional || stripped.optional;
    if (isOptional) {
      const tag = this.readU8();
      if (tag === 0) return null;
    }

    switch (baseTypeFromExpr(inner)) {
      case "auto":
        return this.readByTypeExpr("str", isOptional);
      case "bool":
        return this.readU8() !== 0;
      case "int":
        // Preserves int64-range precision beyond the safe double range.
        return this.readIvarintValue();
      case "float": {
        this.need(8);
        const value = this.view.getFloat64(this.pos, true);
        this.pos += 8;
        return value;
      }
      case "str":
        return this.readStr();
      default:
        return this.readPlan(planFor(inner, false));
    }
  }
}

const _binSchemaCache = new Map<string, BinField[]>();

export function decodeBinary(data: Uint8Array, schema: string): AsunResult {
  const parsed = parseSchema(schema);
  const isSlice = parsed.isSlice;
  let fields = _binSchemaCache.get(schema);
  if (fields === undefined) {
    fields = compileFields(parsed.fields);
    if (_binSchemaCache.size > 256) _binSchemaCache.clear();
    _binSchemaCache.set(schema, fields);
  }
  const decoder = new BinDecoder(data);

  let result: AsunResult;
  if (isSlice) {
    const count = decoder.readUvarintNum();
    const rows: AsunObj[] = [];
    for (let i = 0; i < count; i++) rows.push(decoder.readStruct(fields));
    result = rows;
  } else {
    result = decoder.readStruct(fields);
  }

  if (decoder.pos !== data.length) {
    throw new AsunError(
      `binary decode: trailing bytes (read ${decoder.pos}, total ${data.length})`,
    );
  }
  return result;
}
