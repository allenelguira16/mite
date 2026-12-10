# Mite vs Solid 2.0 reactive-core benchmarks

Run from the workspace root:

```sh
pnpm bench
```

The benchmark script builds the package first and imports the generated `dist` files, then runs `vitest bench --run` so the command exits after the report instead of entering watch mode.

Or from this package:

```sh
pnpm bench
```

The benchmark compares Mite's public reactive primitives with `@solidjs/signals@2.0.5`, the standalone reactive core that powers Solid 2.0.

We intentionally import `@solidjs/signals` instead of `solid-js` in the Node benchmark. The `solid-js` Node export resolves to its server entry, whose effects are intentionally inert. Comparing Mite to that entry would be misleading. `@solidjs/signals` runs the actual reactive graph used by Solid 2.0.

## Cases

| Case | What it measures |
|---|---|
| Source → memo → read | A source update, one derived node, and a read of the new value |
| 10-node memo chain | Dependency invalidation and recomputation through a derived chain |
| 100 / 1,000 effects | One source update fanning out to many dependent effects |
| Deep store update | Nested property write and notification of one dependent effect |
| 1 / 10 / 100 / 1,000 writes + flush | Batch overhead and write-count scaling with one dependent effect |
| 1,000 writes without observers | State-write overhead without graph fan-out |
| 1,000 writes with `equals: false` | Comparator overhead versus write/notification overhead |
| StateRef.value vs StateRef.set | Cost of accessor assignment versus function-based assignment |
| Cached vs direct StateRef.set call | Cost of repeated `source.set(next)` member calls versus a cached setter reference |
| Plain JavaScript write controls | Accessor, method, and data-property costs without Mite's reactive graph |
| Accessor-shaped object controls | Whether placing a method beside an accessor changes method-call performance |
| StateRef.set vs reactive-cell writer | Checks whether the public function setter matches the internal cell writer |
| Batched vs unbatched writes | Cost added by Mite's batch bookkeeping when no observers exist |
| Async memo | Source invalidation, Promise settlement, and reading the settled result |

Fixtures are created before timed iterations and disposed after each comparison. `bench.compare()` interleaves implementations to reduce order bias. The work is DOM-free and excludes compiler, renderer, and hydration costs. Mite is benchmarked from its generated package output rather than Vitest-transformed TypeScript source.

## Interpreting results

- Compare throughput and latency across repeated runs, not only one run.
- Run with the same Node version and machine state.
- Do not compare browser and Node measurements.
- The Mite/Solid store APIs have different write shapes (direct proxy mutation vs draft callback); the benchmark includes those public API costs.
- Batch semantics also differ: Mite exposes each write immediately and may need to re-invalidate after an in-batch derived read; Solid stages signal writes for its update flush. The batch scaling cases are therefore an end-to-end API comparison, not an isolated measurement of queue-drain cost.
- The 1,000-write diagnostic cases separate writes with no observers from writes that notify one effect, and compare default equality with `equals: false` to help locate per-write costs.
- The Mite-only diagnostics compare `StateRef.value`, the function-based `StateRef.set()` with direct `source.set(next)` calls and with a cached setter reference, and the internal reactive-cell writer, then compare writes inside and outside `batch()`. They help isolate accessor-dispatch overhead from batch bookkeeping. Plain JavaScript control cases determine whether any accessor/member-lookup penalty also appears without Mite. An additional control checks whether an accessor on the same object changes the cost of calling an unrelated setter method.
- Async numbers include Promise and scheduler costs. They are a separate workload and should not be compared directly with synchronous cases.

The Solid 2.0.5 reactive-core package declares Node.js `>=22.12.0`; use Node 22.12 or newer to run the comparison. The published Mite runtime itself remains compatible with Node 18 or newer.
