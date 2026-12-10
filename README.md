# @athanx/asun

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![npm](https://img.shields.io/badge/npm-%40athanx%2Fasun-blue)](https://www.npmjs.com/package/@athanx/asun)

## Why ASUN?

**json**

Standard JSON repeats every field name in every record. When you send structured data to an LLM, over an API, or across services, that repetition wastes tokens, bytes, and attention:

```json
[
  { "id": 1, "name": "Alice", "active": true },
  { "id": 2, "name": "Bob", "active": false },
  { "id": 3, "name": "Carol", "active": true }
]
```

**asun**

ASUN declares the schema **once** and streams data as compact tuples:

```asun
[{id, name, active}]:
  (1,Alice,true),
  (2,Bob,false),
  (3,Carol,true)
```

**Fewer tokens. Smaller payloads. Clearer structure, and faster parsing than repeated-object JSON.**

---

Zero-dependency JavaScript/TypeScript library for **ASUN** (Array-Schema Unified Notation) — a token-efficient, schema-driven data format for LLM interactions and large-scale data transfer.

The text codec implements the **ASUN text grammar v1.6** (`conformance/GRAMMAR.abnf`) and passes the full conformance suite (415 decode cases, 162 encode round-trip cases).

`@athanx/asun` is the official runtime for both JavaScript and TypeScript users. It ships ESM/CJS builds and bundled `.d.ts` type declarations in a single package, so there is no separate `asun-ts` package to install.

Works in **browsers**, **Node.js**, **Deno**, **Bun** and any JS framework: **Vue**, **React**, **Svelte**, **SolidJS**, etc.

[中文文档](README_CN.md)

---

## What is ASUN?

ASUN separates **schema** from **data**, eliminating repeated key names found in JSON. The schema is declared once; each data row carries only values:

```text
JSON (100 tokens):
{"users":[{"id":1,"name":"Alice","active":true},{"id":2,"name":"Bob","active":false}]}

ASUN (~35 tokens, 65% saved):
[{id@int, name@str, active@bool}]:(1,Alice,true),(2,Bob,false)
```

| Aspect           | JSON         | ASUN            |
| ---------------- | ------------ | --------------- |
| Token efficiency | 100%         | 30–70% ✓        |
| Key repetition   | Every object | Declared once ✓ |
| Human readable   | Yes          | Yes ✓           |
| Type annotations | None         | Built-in ✓      |
| Data size        | 100%         | **40–55%** ✓    |

---

## Install

```bash
npm install @athanx/asun
```

Or copy `dist/asun.min.js` directly into a web page (exposes a global `ASUN` object).

TypeScript users do not need a separate stub package. `npm run build` emits `dist/index.d.ts`, and the package exports it via the `types` field.

---

## Quick start

```ts
import {
  encode,
  encodeTyped,
  encodePretty,
  encodePrettyTyped,
  decode,
  encodeBinary,
  decodeBinary,
} from "@athanx/asun";

const users = [
  { id: 1, name: "Alice", score: 9.5 },
  { id: 2, name: "Bob", score: 7.2 },
];

// Schema is inferred automatically — no schema string needed
const text = encode(users); // schema without scalar hints
const textTyped = encodeTyped(users); // schema with scalar hints (use for typed round-trip)
const pretty = encodePretty(users); // pretty + untyped
const prettyTyped = encodePrettyTyped(users); // pretty + scalar hints
const blob = encodeBinary(users); // binary (schema inferred internally)

console.log(decode(textTyped)); // original array restored
console.log(decode(prettyTyped)); // same from pretty
console.log(decodeBinary(blob, "[{id@int, name@str, score@float}]")); // binary decode
```

> **Note on `encode` vs `encodeTyped`**
> `encode(obj)` emits a schema without scalar hints (`{id,name}`) so the output is shorter.
> Values without a hint are resolved from their text (`_` → null, `true`/`false`, JSON numbers, anything else is a string),
> and the encoder quotes strings that would otherwise read as something else (`"42"`, `"true"`, `"_"`), so both forms round-trip JS values.
> `encodeTyped(obj)` adds scalar hints (`@int`, `@float`, `@str`, `@bool`), which decoders treat as authoritative.

---

## API

### Type inference rules

| JS value                        | Inferred binding                           | Written as          |
| ------------------------------- | ------------------------------------------ | ------------------- |
| whole `number`, `bigint`        | `int`                                      | `42`                |
| fractional `number`             | `float`                                    | `3.5`, `1.5e-7`     |
| `true` / `false`                | `bool`                                     | `true`              |
| `string`                        | `str`                                      | `Alice`, `"a,b"`    |
| `null` / `undefined`            | no hint                                    | `_`                 |
| plain object                    | `@{...}` (always emitted)                  | `(...)`             |
| array                           | `@[...]` (always emitted)                  | `[...]`             |
| `Map`                           | `@[K:V]` (always emitted)                  | `[k:v,...]`         |

- The schema is inferred from **every** row of an object array (and every element of a nested array), so it fits all of them: a field that is `null` in row 1 and an object in row 2 still gets `@{...}`; a key missing from some rows is written as `_`.
- Scalar hints are only emitted by `encodeTyped`, and only for uniform fields: `int` mixed with `float` becomes `float`; other mixtures (or all-null fields) get no hint.
- Values ASUN cannot represent throw `AsunError`: `NaN`/`Infinity`, strings with lone surrogates, a field mixing objects/maps with other kinds, `Map` keys that are not strings or integers, a top-level `Map`, and top-level arrays mixing objects with other values (rows are never null).
- `-0` is written `0`.

### `encode(value) → string`

Serialize a value to ASUN text with an **inferred schema without scalar hints** (structural bindings are always kept):

```ts
encode({ id: 1, name: "Alice", note: null });
// → '{id,name,note}:\n(1,Alice,_)\n'

encode([{ id: 1 }, { id: 2 }]);
// → '[{id}]:\n(1),\n(2)\n'

encode({ zip: "02134", n: "42", flag: "true" });
// → '{zip,n,flag}:\n(02134,"42","true")\n'   ← number/keyword look-alikes are quoted

decode(encode({ id: 1, name: "Alice" }));
// → { id: 1, name: 'Alice' }
```

Scalars and plain arrays are encoded without a schema: `encode(42)` → `'42'`, `encode(null)` → `'_'`, `encode([1, "a", null])` → `'[1,a,_]'`.

### `encodeTyped(value) → string`

Same as `encode` but emits an **inferred schema with scalar hints**:

```ts
encodeTyped({ id: 1, name: "Alice", active: true });
// → '{id@int,name@str,active@bool}:\n(1,Alice,true)\n'
```

Nested object and array fields keep structural bindings even when scalar hints are omitted:

```ts
encode({
  profile: { host: "127.0.0.1", port: 8080 },
  tags: ["blue", "fast"],
});
// → '{profile@{host,port},tags@[]}:\n((127.0.0.1,8080),[blue,fast])\n'
```

Maps are written with a map binding:

```ts
encodeTyped({ attrs: new Map([["age", 30], ["score", 95]]) });
// → '{attrs@[str:int]}:\n([age:30,score:95])\n'
encode({ attrs: new Map([["age", 30]]) });
// → '{attrs@[:]}:\n([age:30])\n'
```

### `encodePretty(obj) → string`

Pretty-printed ASUN text with **inferred untyped** schema.

### `encodePrettyTyped(obj) → string`

Pretty-printed ASUN text with **inferred typed** schema.

### `decode(text) → value`

Deserialize ASUN text (grammar v1.6). The schema is embedded in the text itself:

```ts
const rec = decode("{id@int, name@str}:\n(1,Alice)\n");
const rows = decode("[{id@int, name@str}]:\n(1,Alice),\n(2,Bob)\n");
const attrs = decode("{m@[str:int]}:([age:30,score:95])").m; // Map { 'age' => 30, 'score' => 95 }
```

| ASUN                              | JS value                                                    |
| --------------------------------- | ----------------------------------------------------------- |
| `_`                               | `null` (the only null; unquoted `null` is the string `"null"`) |
| `true` / `false`                  | boolean                                                     |
| JSON integer (`42`, `-7`)         | `number`, or `bigint` outside the safe-integer range        |
| JSON float (`3.5`, `1e3`)         | `number`                                                    |
| other plain text / quoted string  | string (`007`, `12:30`, `alice@x.com` are strings)          |
| tuple under a schema              | plain object                                                |
| tuple without a schema (`@[]`)    | array of its positional values                              |
| `[...]`                           | array                                                       |
| `[k:v,...]` under `@[K:V]`        | `Map` (string keys; `number`/`bigint` keys for `int` keys)  |

Scalar hints are authoritative (`{a@int}:(1.5)` and `{a@int}:("1")` are errors; under `@str` unquoted `42` is the string `"42"`).
Malformed input throws `AsunError`, including blank slots (`(1,,3)`, `[1,]`), element-count mismatches, invalid escapes, raw control
characters or lone surrogates in strings, a `\` outside quotes, duplicate field names or map keys, float overflow (`1e309`), and
unterminated or nested comments. Nesting is limited to 128 levels.

### `encodeBinary(obj) → Uint8Array`

Serialize to binary format. **Schema is inferred internally** — no schema string needed:

```ts
const data = encodeBinary(rows);
```

### `decodeBinary(data, schema) → object | object[]`

Deserialize from binary format. **Schema is required** because the binary wire format carries no embedded type information:

```ts
const rows = decodeBinary(data, "[{id@int, name@str}]");
```

---

## Supported types

| Schema binding  | JS value                 | Example data             |
| --------------- | ------------------------ | ------------------------ |
| `int`           | number / bigint          | `42`, `-100`             |
| `float`         | number                   | `3.14`, `-0.5`, `1e10`   |
| `bool`          | `true` / `false`         | `true`, `false`          |
| `str`           | string                   | `Alice`, `"Carol Smith"` |
| `{a,b}`         | object                   | `(1,x)`                  |
| `[T]`, `[]`     | array                    | `[1,2]`                  |
| `[K:V]`, `[:]`  | `Map` (`K` is `str`/`int`) | `[a:1,b:2]`            |

Every value may be null, written `_`. There is no `?` suffix in the v1.6 text grammar (`{a@str?}` is rejected); the
`?` notation survives only in the schema strings passed to `decodeBinary`, where it marks the binary option tag.

---

## Browser (CDN) usage

```html
<script src="dist/asun.min.js"></script>
<script>
  const text = ASUN.encodeTyped([{ id: 1, name: "Alice" }]);
  console.log(ASUN.decode(text));
</script>
```

## ESM in browser

```html
<script type="module">
  import { encodeTyped, decode } from "./dist/index.js";
  const text = encodeTyped([{ id: 1, name: "Alice" }]);
  console.log(decode(text));
</script>
```

## Vue / React / Svelte / SolidJS

Works as a regular npm package — just import and use:

```ts
// Vue composable example
import { encodeTyped, decode } from "@athanx/asun";

export function useAsun() {
  const serialize = (data: object[]) => encodeTyped(data);
  const deserialize = (text: string) => decode(text);
  return { serialize, deserialize };
}
```

---

## Binary format

Varint-based layout (see SPEC §11):

| Type     | Bytes                                         |
| -------- | --------------------------------------------- |
| `int`    | zigzag + LEB128 varint                        |
| `float`  | 8 (f64 LE)                                    |
| `bool`   | 1                                             |
| `str`    | uvarint byte length + UTF-8 bytes             |
| optional | 1-byte tag (0=null, 1=present) + value        |
| slice    | uvarint count + elements                      |

Binary schemas (`decodeBinary(data, schema)`) use `name@type` with an optional `?` suffix for option-tagged fields
(`encodeBinary` infers the layout from the first row; a `null` there becomes `str?`). Maps are not supported in binary.

---

## Build from source

```bash
npm install
npm run build    # generates dist/index.js, dist/index.cjs, dist/index.d.ts, dist/asun.min.js
npm test         # vitest
```

---

## Run examples

```bash
node examples/basic.js     # 9 scenarios, basic usage
node examples/complex.js   # complex nested scenarios and legacy-syntax rejection
node examples/bench.js     # performance vs JSON.parse / JSON.stringify
```

---

## Performance

ASUN JS produces **50–55% smaller** output than JSON. Because `JSON.parse` / `JSON.stringify` are implemented in C, raw speed is slower — but:

- **Network bandwidth** is typically the bottleneck — 50% smaller payload saves more time than parse overhead costs
- **LLM token cost** — 30–70% fewer tokens = lower API cost and faster responses
- **Binary format** — `encodeBinary` / `decodeBinary` is fastest for machine-to-machine transfer

For latency-sensitive hot paths, use the [Rust](../asun-rs/) or [Go](../asun-go/) implementations if your stack supports them.

---

## License

MIT

## Contributors

- [Athan](https://github.com/athxx)

## Latest Benchmarks

`node examples/bench.js` on an Apple M4 with Node `26.13.1` (`encodeTyped` / `decode`):

- Flat 1,000-record dataset: ASUN text `57,534 B` vs JSON `121,453 B` (`52.6%` smaller); binary `45,718 B`
- Flat 1,000 records × 100: ASUN serialize `28.5ms` vs JSON `8.4ms`, deserialize `25.4ms` vs JSON `20.4ms`
- Large 10,000 records × 10: ASUN serialize `32.9ms` vs JSON `16.1ms`, deserialize `26.2ms` vs JSON `21.3ms`
- Throughput (1,000 rows): text serialize `3.6 M` rec/s, deserialize `4.1 M` rec/s; binary serialize `7.0 M` rec/s (JSON `6.5 M`)
