# Changelog

## Unreleased

ASUN text grammar 1.7: new semantic rules (`conformance/GRAMMAR.abnf` S4,
S11–S13) and the matching canonical encoder rules (`CANONICAL.md` C7, C9).
The syntax is unchanged. Some documents and values that were accepted before
are now errors; output for values that are still valid is unchanged. The
binary format is unchanged.

### Decoding

- **Column types (S12).** Every unhinted field of a schema is a column: its
  non-null values, across every row, every element of `@[{...}]` and every
  value of `@[K:{...}]`, must keep the kind of the first one (number, string,
  boolean or array; integers and floats mix). `[{zip}]:(90210),(007)` now
  throws `column "zip" changes kind: number, then string`. Hinted fields
  (`@str`, ...) are unaffected, and so are array elements and map values
  (`[{t}]:([1,a]),([b])` is valid). Each field declaration is its own column
  (`{a@{v},b@{v}}`). The state lives in the decode call, not in the cached
  schema; a single object pays nothing for it.
- **Map keys (S11).** With the key type omitted (`@[:]`, `@[:V]`), all keys of
  one map must have the type of the first: `[1:x,"1":y]` and `[a:1,1:2]` now
  throw. `@[str:...]` still reads every key as text.
- **Tuples need a schema (S13).** A tuple where no schema gives it fields now
  throws: `[(1,a)]`, `{t}:((1,a))`, `{t@[]}:([(1)])`, `{m@[str:]}:([a:(1)])`.
  These used to decode to arrays of the positional values.
- **Integer range (S4).** Integers decode exactly in [-2^63, 2^64-1] (as before:
  `number` when safe, `bigint` otherwise); any integer outside that range,
  e.g. `18446744073709551616`, now throws instead of decoding to a `bigint`.
  This also applies under `@int` and to integer map keys. Under `@float` an
  integer literal is still read as a float.

### Encoding

- **`mixed-column` (C7).** An object field whose non-null values mix kinds
  (number — `number` and `bigint` —, string, boolean, object, array, `Map`)
  across rows, array elements or map values now throws `AsunError`:
  `[{zip: 90210}, {zip: "007"}]`, `[{v: 1}, {v: [1]}]`. Previously such a field
  was written without a hint. Array elements and map values may still mix
  (`{v: [1, "a", true]}`).
- **`mixed-keys` (C9).** A `Map` whose keys mix integers and strings now throws
  `AsunError`; it used to be written with the integer keys first. Maps at one
  position may still differ from each other (`@[:]`, typed without a key type).
- **Pretty, zero rows (C12).** `The pretty layout` of a rows document with no rows
  (`[{a}]:`, an empty array) no longer ends with a newline; it used to
  return `[{a}]:\n`. `encodePretty` never writes zero rows (an empty
  array is `[]`), so its output is unchanged.

### Performance

Fastest-of-7 A/B against the previous version, same machine: decoding rows
with unhinted fields is about 6% faster (the column check comes with a
specialized path for those fields); the other text encode and decode
benchmarks are within noise.
