# @athanx/asun

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![npm](https://img.shields.io/badge/npm-%40athanx%2Fasun-blue)](https://www.npmjs.com/package/@athanx/asun)

零依赖 JavaScript/TypeScript 库，用于 **ASUN**（Array-Schema Unified Notation）—— 一种面向 LLM 交互和大规模数据传输的 token 高效数据格式。

`@athanx/asun` 是官方的 JS/TS 运行时包，同时适用于 JavaScript 和 TypeScript 用户。它在一个包内同时提供 ESM/CJS 构建产物和 `.d.ts` 类型声明，因此不需要再单独安装 `asun-ts`。

支持**浏览器**、**Node.js**、**Deno**、**Bun** 以及任何 JS 框架：**Vue**、**React**、**Svelte**、**SolidJS** 等。

文本编解码实现 **ASUN 文本语法 v1.7**（`conformance/GRAMMAR.abnf`），通过完整一致性测试（468 个解码用例、162 个编码往返用例）。编码器输出**规范文本编码**（`conformance/canonical/CANONICAL.md`，规则 C1–C13）：
每个值只有一种逐字节确定的写法，所有 ASUN 编码器共用。


[English Documentation](README.md)

---

## 什么是 ASUN？

ASUN 将**模式**与**数据**分离，消除 JSON 中重复的键名。模式只声明一次，数据行只携带值：

```text
JSON（100 tokens）：
{"users":[{"id":1,"name":"Alice","active":true},{"id":2,"name":"Bob","active":false}]}

ASUN（约 35 tokens，节省 65%）：
[{id@int, name@str, active@bool}]:(1,Alice,true),(2,Bob,false)
```

| 方面       | JSON     | ASUN          |
| ---------- | -------- | ------------- |
| Token 效率 | 100%     | 30–70% ✓      |
| 键名重复   | 每个对象 | 只声明一次 ✓  |
| 可读性     | 是       | 是 ✓          |
| 字段绑定   | 无       | 内建 `@...` ✓ |
| 数据体积   | 100%     | **40–55%** ✓  |

---

## 为什么选择 ASUN

**json**

标准 JSON 会在每条记录里重复所有字段名。无论是发给 LLM、通过 API 传输，还是服务之间交换数据，这种重复都会浪费 Token、带宽和阅读成本：

```json
[
  { "id": 1, "name": "Alice", "active": true },
  { "id": 2, "name": "Bob", "active": false },
  { "id": 3, "name": "Carol", "active": true }
]
```

**asun**

ASUN 只声明 **一次** Schema，后续每一行只保留值：

```asun
[{id, name, active}]:
  (1,Alice,true),
  (2,Bob,false),
  (3,Carol,true)
```

**这通常意味着更少的 token、更小的体积，更清晰的结构, 以及比重复键名 JSON 更快的解析。**

---

## 安装

```bash
npm install @athanx/asun
```

或直接将 `dist/asun.min.js` 复制到网页中使用（暴露全局 `ASUN` 对象）。

TypeScript 用户不需要单独安装 stub 包。`npm run build` 会生成 `dist/index.d.ts`，并通过包的 `types` 字段对外导出。

---

## 快速开始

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

// schema 自动推断——不需要手动传 schema 字符串
const text = encode(users); // 不带基本类型提示的 schema（更短）
const textTyped = encodeTyped(users); // 带基本类型提示的 schema（推荐用于 round-trip）
const pretty = encodePretty(users); // pretty + 不带基本类型提示
const prettyTyped = encodePrettyTyped(users); // pretty + 基本类型提示
const blob = encodeBinary(users); // 二进制（schema 内部推断）

console.log(decode(textTyped)); // 还原原始数组（类型完整）
console.log(decode(prettyTyped)); // 从美化文本还原
console.log(decodeBinary(blob, "[{id@int, name@str, score@float}]")); // 从二进制还原
```

> **`encode` 与 `encodeTyped` 的区别**
> `encode(obj)` 输出不带基本类型提示的 schema（`{id,name}`），文本更短。没有提示的值按文本解析（`_` → null、`true`/`false`、JSON 数字，其余为字符串），
> 编码器会给可能被误读的字符串加引号（`"42"`、`"true"`、`"_"`），因此两种形式都能保真 round-trip JS 值。
> `encodeTyped(obj)` 额外输出基本类型提示（`@int`、`@float`、`@str`、`@bool`），解码器以提示为准。
> `decodeBinary` 仍需传入 schema 字符串，因为二进制格式不嵌入类型信息。

---

## API

### 类型推断规则

| JS 值                     | 推断绑定                  | 写法               |
| ------------------------- | ------------------------- | ------------------ |
| 安全整数 `number`、`bigint` | `int`                   | `42`               |
| 其他 `number`（小数、`-0`、超出 ±(2^53−1)） | `float` | `3.5`、`-0.0`、`1e16` |
| `true` / `false`          | `bool`                    | `true`             |
| `string`                  | `str`                     | `Alice`、`"a,b"`   |
| `null` / `undefined`      | 无提示                    | `_`                |
| 普通对象                  | `@{...}`（总是输出）      | `(...)`            |
| 数组                      | `@[...]`（总是输出）      | `[...]`            |
| `Map`                     | `@[K:V]`（总是输出）      | `[k:v,...]`        |

- Schema 由对象数组的**每一行**（以及嵌套数组的每个元素）共同推断，保证适用于所有行：某字段第 1 行为 `null`、第 2 行为对象时仍输出 `@{...}`；某些行缺少的键写作 `_`。
- 对象的每个字段是一**列**（语法 v1.7 S12）：该字段在所有行、对象数组或 Map 的所有元素中的非 null 值必须属于同一种类——
  数字（`number` 与 `bigint`，整数或非整数）、字符串、布尔、对象、数组或 `Map`。`[{zip: 90210}, {zip: "007"}]`、
  `[{v: 1}, {v: [1]}]` 会抛出 `AsunError`（`mixed-column`）。数组元素与 Map 的值不是列，可以混合：`{v: [1, "a", true]}` 合法。
- 只有 `encodeTyped` 输出基本类型提示，且仅针对类型一致的字段：`int` 与 `float` 混合时为 `float`；种类混合的数组元素或
  Map 值（以及全为 null 的字段）不输出提示。
- ASUN 无法表示的值会抛出 `AsunError`：`NaN`/`Infinity`、含孤立代理项的字符串、种类混合的列（见上）、键不是字符串或整数的 `Map`（整数键须为安全整数 `number` 或 `bigint`）、整数键与字符串键混合的 `Map`（`mixed-keys`）、写出相同文本的两个键（`1` 与 `1n`）、顶层 `Map`、以及任何位置含有对象或 `Map`、但元素又不全是对象的顶层数组（如 `[{a:1}, null]`、`[[{a:1}]]`；行永远不能为 null，普通数组也没有放绑定的位置）。
- 数字：整数写成十进制。浮点数使用最短的可往返数字；`1e-5 <= |x| < 1e16` 时写成普通小数（`0.1`、`123.25`、
  `9007199254740992.0`），否则写成指数形式且不带 `+`（`1e16`、`1e21`、`1.5e-7`、`1e-6`）。`-0` 是浮点数 `-0.0`。
  安全整数永远不加 `.0`，即使在 `@float` 字段中（`[1,2.5]` 推断为 `@[float]`）。
- `Map` 条目按键排序输出，与插入顺序无关：整数键按数值排序，字符串键按 Unicode 码点排序（即 UTF-8 字节序，
  而不是 JS 字符串默认的 UTF-16 顺序）。Map 的对象值也按这个顺序合并字段。同一个 Map 的键要么全是整数，要么全是字符串；
  不同行的 Map 可以不同。
- 匹配 `[A-Za-z0-9_]+` 的字段名不加引号（`65`、`007`、`true`），其他字段名加引号。字段按 JS 属性顺序排列，
  因此 `"65"` 这类整数形式的键排在最前。
- `encode` / `encodeTyped` 的输出在字符串之外没有空白或换行，结尾也没有换行。

### `encode(value) → string` — 无类型 schema，自动推断

将值序列化为 ASUN 文本，输出**不带基本类型提示**（更短）的 schema；结构绑定总是保留：

```ts
encode({ id: 1, name: "Alice", note: null });
// → '{id,name,note}:(1,Alice,_)'

encode([{ id: 1 }, { id: 2 }]);
// → '[{id}]:(1),(2)'

encode({ zip: "02134", n: "42", flag: "true" });
// → '{zip,n,flag}:(02134,"42","true")'   ← 形似数字/关键字的字符串会加引号

decode(encode({ id: 1, name: "Alice" }));
// → { id: 1, name: 'Alice' }
```

标量和普通数组不带 schema：`encode(42)` → `'42'`，`encode(null)` → `'_'`，`encode([1, "a", null])` → `'[1,a,_]'`。

### `encodeTyped(value) → string` — 带基本类型提示的 schema，自动推断

同上但输出**带基本类型提示**的 schema：

```ts
encodeTyped({ id: 1, name: "Alice", active: true });
// → '{id@int,name@str,active@bool}:(1,Alice,true)'
```

即使在无类型模式下，嵌套对象和数组也会保留结构支架：

```ts
encode({
  profile: { host: "127.0.0.1", port: 8080 },
  tags: ["blue", "fast"],
});
// → '{profile@{host,port},tags@[]}:((127.0.0.1,8080),[blue,fast])'
```

Map 使用 map 绑定输出：

```ts
encodeTyped({ attrs: new Map([["age", 30], ["score", 95]]) });
// → '{attrs@[str:int]}:([age:30,score:95])'
encode({ attrs: new Map([["age", 30]]) });
// → '{attrs@[:]}:([age:30])'
encode({ m: new Map([["b", 1], ["a", 2]]) });
// → '{m@[:]}:([a:2,b:1])'   ← 键已排序
encode({ m: new Map([[10, 1], [2, 2]]) });
// → '{m@[:]}:([2:2,10:1])'
encode({ m: new Map([["b", 1], [10, 2]]) });
// 抛出 AsunError（mixed-keys）：同一个 Map 不能混合整数键与字符串键
```

### `encodePretty(obj) → string` — pretty + 无类型

即 `encode` 的输出按规范美化布局排版：宽度不超过 100 个 UTF-8 字节（按紧凑文本计算）的分组（`{...}`、`(...)`、`[...]`）
保持在一行内，元素之间用 `, ` 分隔；更宽的分组每个元素占一行，缩进两个空格。对象数组的每一行数据各占一行。
结尾没有换行；顶层普通数组和标量与 `encode` 的输出完全相同。

```ts
encodePretty({ name: "Ann", addr: { city: "NYC", zip: 10001 }, tags: ["a", "b"] });
// → '{name, addr@{city, zip}, tags@[]}:(Ann, (NYC, 10001), [a, b])'
```

### `encodePrettyTyped(obj) → string` — pretty + 基本类型提示

即 `encodeTyped` 的输出，布局同上：

```ts
encodePrettyTyped([{ id: 1, name: "Alice" }, { id: 2, name: "Bob" }]);
// → '[{id@int, name@str}]:\n  (1, Alice),\n  (2, Bob)'
```

### `decode(text) → value`

将 ASUN 文本（语法 v1.7）反序列化为 JS 值（schema 嵌入在文本中）：

```ts
const rec = decode("{id@int, name@str}:\n(1,Alice)\n");
const rows = decode("[{id@int, name@str}]:\n(1,Alice),\n(2,Bob)\n");
const attrs = decode("{m@[str:int]}:([age:30,score:95])").m; // Map { 'age' => 30, 'score' => 95 }
```

| ASUN                            | JS 值                                                  |
| ------------------------------- | ------------------------------------------------------ |
| `_`                             | `null`（唯一的 null；未加引号的 `null` 是字符串 `"null"`） |
| `true` / `false`                | boolean                                                |
| JSON 整数（`42`、`-7`）         | `number`，超出安全整数范围时为 `bigint`；只接受 [-2^63, 2^64-1] |
| JSON 浮点数（`3.5`、`1e3`）     | `number`                                               |
| 其他未加引号文本 / 引号字符串   | 字符串（`007`、`12:30`、`alice@x.com` 都是字符串）     |
| 有 schema 的元组                | 普通对象（没有 schema 的元组是错误）                   |
| `[...]`                         | 数组                                                   |
| `@[K:V]` 绑定下的 `[k:v,...]`   | `Map`（字符串键；`int` 键为 `number`/`bigint`）        |

基本类型提示具有权威性（`{a@int}:(1.5)`、`{a@int}:("1")` 均报错；`@str` 下未加引号的 `42` 是字符串 `"42"`）。
非法输入抛出 `AsunError`，包括空位（`(1,,3)`、`[1,]`）、元素个数不匹配、非法转义、字符串中的原始控制字符或孤立代理项、
引号外的 `\`、重复的字段名或 map 键、浮点溢出（`1e309`）、未闭合或嵌套的注释。嵌套深度上限为 128 层。

语法 v1.7 新增以下语义检查：

- **列类型（S12）。** 未加提示的字段在每一行、`@[{...}]` 的每个元素、`@[K:{...}]` 的每个值中，都必须保持其第一个非 null
  值的种类：`[{zip}]:(90210),(007)` 报错（先是数字，后是字符串 `"007"`），而 `[{zip@str}]:(90210),(007)`、
  `[{t}]:([1,a]),([b])` 合法。整数与浮点数可以混合。
- **Map 键（S11）。** 省略键类型时（`@[:]`、`@[:V]`），同一个 Map 的所有键必须与第一个键同类型：`[1:x,"1":y]`、
  `[a:1,1:2]` 报错。`@[str:...]` 把每个键都读作文本。
- **元组需要 schema（S13）。** 只有 schema 给出字段的位置才能出现元组：`[(1,a)]`、`{t}:((1,a))`、`{t@[]}:([(1)])` 报错；
  `{t@{x,y}}:((1,a))` 解码为 `{ t: { x: 1, y: "a" } }`。
- **整数范围（S4）。** [-2^63, 2^64-1] 内的整数精确解码（超出安全整数范围时为 `bigint`），范围外的整数报错。
  `@float` 下的整数字面量按浮点数读取。

### `encodeBinary(obj) → Uint8Array` — schema 内部推断

将对象序列化为二进制格式，**不需要传 schema 字符串**：

```ts
const data = encodeBinary(rows);
```

### `decodeBinary(data, schema) → object | object[]`

从二进制格式反序列化。**必须传 schema**，因为二进制 wire format 不嵌入类型信息：

```ts
const rows = decodeBinary(data, "[{id@int, name@str}]");
```

---

## 支持的类型

| Schema 绑定     | JS 值                      | 数据示例                 |
| --------------- | -------------------------- | ------------------------ |
| `int`           | number / bigint            | `42`、`-100`             |
| `float`         | number                     | `3.14`、`-0.5`、`1e10`   |
| `bool`          | `true` / `false`           | `true`、`false`          |
| `str`           | 字符串                     | `Alice`、`"Carol Smith"` |
| `{a,b}`         | 对象                       | `(1,x)`                  |
| `[T]`、`[]`     | 数组                       | `[1,2]`                  |
| `[K:V]`、`[:]`  | `Map`（`K` 为 `str`/`int`）| `[a:1,b:2]`              |

任何值都可以为 null，写作 `_`。文本语法没有 `?` 后缀（`{a@str?}` 会被拒绝）；`?` 只保留在传给
`decodeBinary` 的 schema 字符串中，用于标记二进制的可选标记字节。

---

## 浏览器（CDN）用法

```html
<script src="dist/asun.min.js"></script>
<script>
  const text = ASUN.encodeTyped([{ id: 1, name: "Alice" }]);
  console.log(ASUN.decode(text));
</script>
```

## 浏览器 ESM

```html
<script type="module">
  import { encodeTyped, decode } from "./dist/index.js";
  const text = encodeTyped([{ id: 1, name: "Alice" }]);
  console.log(decode(text));
</script>
```

## Vue / React / Svelte / SolidJS

作为普通 npm 包使用，直接导入即可：

```ts
// Vue composable 示例
import { encodeTyped, decode } from "@athanx/asun";

export function useAsun() {
  const serialize = (data: object[]) => encodeTyped(data);
  const deserialize = (text: string) => decode(text);
  return { serialize, deserialize };
}

// React hook 示例
import { useMemo } from "react";
import { encodeTyped, decode } from "@athanx/asun";

export function useAsunCodec() {
  return useMemo(
    () => ({
      encode: (data: object[]) => encodeTyped(data),
      decode: (text: string) => decode(text),
    }),
    [],
  );
}
```

---

## 二进制格式

基于 varint 的布局（见 SPEC §11）：

| 类型    | 字节数                           |
| ------- | -------------------------------- |
| `int`   | zigzag + LEB128 varint           |
| `float` | 8（f64 LE）                      |
| `bool`  | 1                                |
| `str`   | uvarint 字节长度 + UTF-8 字节    |
| 可选值  | 1 字节标记（0=null，1=有值）+ 值 |
| 切片    | uvarint 元素数量 + 各元素        |

二进制 schema（`decodeBinary(data, schema)`）使用 `name@type`，可选字段加 `?` 后缀（`encodeBinary` 从第一行推断布局，
该行中的 `null` 推断为 `str?`）。二进制不支持 Map。

---

## 从源码构建

```bash
npm install
npm run build    # 生成 dist/index.js、dist/index.cjs、dist/index.d.ts、dist/asun.min.js
npm test         # vitest
```

---

## 运行示例

```bash
node examples/basic.js     # 基本用法
node examples/complex.js   # 复杂嵌套与旧语法拒绝场景
node examples/bench.js     # 与 JSON.parse / JSON.stringify 对比基准测试
```

---

## 性能

ASUN JS 产生的输出比 JSON **小 50–55%**。由于 `JSON.parse` / `JSON.stringify` 使用 C 实现，原始解析速度会更快——但：

- **网络带宽**通常是瓶颈——50% 更小的载荷节省的传输时间远超解析开销
- **LLM token 成本**——减少 30–70% 的 token = 更低 API 成本和更快响应
- **二进制格式**——`encodeBinary` / `decodeBinary` 最适合机器间高速传输

对于延迟敏感的热路径，如果你的栈支持，建议使用 [Rust](../asun-rs/) 或 [Go](../asun-go/) 实现。

---

## 许可证

MIT

## Contributors

- [Athan](https://github.com/athxx)

## Latest Benchmarks

Apple M4、Node `26.13.1` 上运行 `node examples/bench.js`（`encodeTyped` / `decode`）：

- 扁平 1,000 条记录：ASUN 文本 `57,534 B`，JSON `121,453 B`（缩小 `52.6%`）；二进制 `45,718 B`
- 扁平 1,000 条 × 100 次：ASUN 序列化 `28.5ms`（JSON `8.4ms`），反序列化 `25.4ms`（JSON `20.4ms`）
- 大载荷 10,000 条 × 10 次：ASUN 序列化 `32.9ms`（JSON `16.1ms`），反序列化 `26.2ms`（JSON `21.3ms`）
- 吞吐（1,000 行）：文本序列化 `3.6 M` 条/秒，反序列化 `4.1 M` 条/秒；二进制序列化 `7.0 M` 条/秒（JSON `6.5 M`）
