# SeeCode source provenance

This reference records which files in `@chopin/diagrams` come from [Aryanutkarsh/SeeCode](https://github.com/Aryanutkarsh/SeeCode) (at commit `8c48bb8804a5e531ea718edecedd10200ddbcb31`, under the MIT license in [LICENSE](LICENSE)) and how Chopin adapts them. It is for contributors auditing licensing or updating the renderer. For usage and development commands, see [`@chopin/diagrams`](README.md).

The following table maps each copied module to its upstream source and local adaptations:

| Local source                             | Upstream source                                                         | Adaptation                                                                                                                                  |
| ---------------------------------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/core/render/**`                     | `skills/seecode/scripts/lib/render/**`                                  | Layout algorithms retained.                                                                                                                 |
| `src/core/{types,schema,svg,motion}.mjs` | Same paths under `skills/seecode/scripts/lib/`                          | Registry, validation, SVG construction, and motion retained.                                                                                |
| `src/core/text.mjs`                      | `skills/seecode/scripts/lib/text.mjs`                                   | Fixed 1.1 width allowance for Chopin Inter; removed mutable global width scale.                                                             |
| `src/core/tokens.mjs`                    | `skills/seecode/scripts/lib/tokens.mjs`                                 | Retained only renderer layout type ramp; browser styling owns colors and fonts.                                                             |
| `src/core/schemas/*.json`                | `skills/seecode/schemas/*.json`                                         | Static schema registry in `src/core/schemas.ts`; no file reads.                                                                             |
| `src/fixtures/specs/**`                  | `examples/specs/**`                                                     | Retained resolved JSON examples for tests and gallery.                                                                                      |
| `src/render.ts`                          | Rendering boundary adapted from `skills/seecode/scripts/lib/render.mjs` | Bounded JSON input, static schema lookup, alias normalization, and structured results; CLI, file data loading, and page generation omitted. |

Chopin applies repository formatting and safe lint fixes to the copied algorithms, and omits upstream fonts, brand assets, standalone pages, importers and exporters, and command-line files. The legacy `loop-terminal` alias retains its variant, but its `skin: "terminal"` hint isn't used: the embedded viewer applies Chopin's presentation tokens.

Local hardening in copied modules rejects inherited schema field names, assigns distinct graph and tree edge IDs, and validates kanban and other structure item IDs. The bar renderer's missing-data hint asks for resolved inline values. Adjacent `.d.mts` files type the copied module boundary for TypeScript consumers.
