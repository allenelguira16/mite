# Mite Reactivity

**Mite be small. Might react big.**

The first package in the Mite framework is a framework-agnostic, fine-grained reactive graph. It has no DOM assumptions and can be used by the renderer, compiler, router, server runtime, or in tests.

```ts
import { $derived, $effect, $state, $store, batch } from "@mite/reactivity";

const count = $state(1);
const doubled = $derived(() => count.value * 2);

$effect(() => {
  console.log(doubled.value);
});

count.value = 2;

const user = $store({
  profile: { name: "Ada" },
  todos: [{ title: "Build Mite", done: false }]
});

user.profile.name = "Grace";          // tracks and updates only this path
user.todos[0]!.done = true;            // nested array/object reactivity

batch(() => {
  count.value = 3;
  user.profile.name = "Katherine";
});
```

## Package layout

The implementation lives in `packages/reactivity` and is published as `@mite/reactivity`. An npm package name cannot literally be `mite/reactivity` when unscoped; npm requires a scope for names containing `/`. The workspace path is `packages/reactivity`, and the consumer import is `@mite/reactivity`. The `@mite` scope must be owned or available to the account that publishes the package.

## Primitives

### `$state(initial?)`

A single reactive cell. Calling `$state()` creates an initially `undefined` cell; pass a type argument when you intend to initialize it later. It accepts primitives, arrays, and objects, but observes only replacement of the whole value:

```ts
const state = $state({ page: 1, filter: "all" });
state.value = { page: 2, filter: "active" };

// This nested mutation is intentionally not reactive:
state.value.page = 3;
```

Use `$state` when the value should be treated atomically. Assign with `state.value = next` or call `state.set(next)`; the function form is useful in hot write loops. `state.update(current => next)` is available for a whole-value update. It does not proxy nested objects.

### `$store(initial = {})`

Calling `$store()` creates an empty object store. With an initial value, it returns a deeply reactive proxy for plain objects and arrays. Property reads subscribe independently; nested writes, array indexes, array length, and key iteration are tracked:

```ts
const store = $store({ account: { name: "Ada" }, items: ["a", "b"] });

store.account.name = "Grace";
store.items[0] = "x";
store.items.push("c");
delete store.account.name;
```

`$store` intentionally targets plain objects and arrays. Class instances, dates, maps, sets, and other host objects are not proxied. Use `$state` for atomic references to those values.

### `$derived(compute)`

A cached, read-only computation. Reactive reads made while `compute` runs become its dependencies. The computation is lazy after invalidation, uses `Object.is` by default, and only propagates when its output changes:

```ts
const first = $state("Ada");
const last = $state("Lovelace");
const fullName = $derived(() => `${first.value} ${last.value}`);

console.log(fullName.value);
```

Writes from inside a `$derived` computation throw. Put side effects in `$effect` instead.

### `$effect(compute)`

Runs an effect after the current synchronous turn, tracks the values it reads, and reruns after those sources change. It returns a disposer. An effect may return a cleanup function or register one with `onCleanup`:

```ts
const stop = $effect(() => {
  const id = selectedId.value;
  const connection = connect(id);
  return () => connection.close();
});

stop();
```

Effects created inside `createRoot` are owned by that root and are disposed with it.

## Scheduling and graph behavior

- Writes update their source immediately. Outside a batch, downstream computations are invalidated immediately. Inside `batch(fn)`, the first write invalidates downstream computations; repeated writes avoid redundant graph walks unless a derived computation reads the source again. Effects remain deferred until the outermost batch exits.
- Derived reads inside a batch validate their dependencies on demand, so they still return the latest value. Effects flush in a microtask; `flush()` drains queued effects synchronously.
- Derived nodes are pulled when read. Their dependencies are updated first, which prevents a downstream effect from observing a half-updated chain.
- A derived node compares its previous and next values. Equal results stop propagation through that branch.
- Dependency edges are replaced on every recomputation, so conditional reads do not leave stale subscriptions.
- The graph is framework agnostic. The renderer can bind individual DOM updates to effects without rerunning component functions.

This deliberately differs from current Solid 2.0 scheduling in one visible way: Mite commits writes synchronously and defers effect flushing, while current Solid 2.0 stages signal writes until its update flush (so an immediate read after a setter can still see the previous value). Mite keeps immediate `.value` ergonomics for the first runtime.

Unlike a simple subscriber-list implementation, this uses a push-pull graph: writes push invalidation/check state downstream; reads pull dirty memos in dependency order; effects are the scheduled sinks.

## Async derived values

`$derived` can return a `Promise` or an `AsyncIterable`. Async work participates in the same dependency graph:

```ts
const userId = $state("ada");
const user = $derived(async (_previous, signal) => {
  const id = userId.value; // read dependencies before the async boundary
  const response = await fetch(`/api/users/${id}`, { signal });
  return response.json() as Promise<{ name: string }>;
});

user.pending; // reactive pending flag
user.latest;  // last settled value; does not suspend during a refetch
await user.wait();
```

The first unresolved read inside a computation suspends by throwing `PendingError`; the renderer can later use this to implement a `<Loading>` boundary. After the first value has settled, untracked reads of `.value` keep returning the last settled value while a refetch is pending. Reads from another computation hold that computation until the async dependency settles, preventing a downstream derivation from committing a mixture of old async data and new synchronous inputs.

Stale async runs are ignored. Each run receives an `AbortSignal`, which is aborted when dependencies change or the owning computation is disposed. Async iterables are consumed as streams; every yield commits a new value, and the iterator is closed when its run becomes stale.

**Tracking boundary:** dependencies are collected during the synchronous execution of `compute`, up to the point where it returns its promise/async iterable. Reads performed later inside an `await` continuation are not tracked. Capture reactive inputs before the first `await`, as in the example.

The initial package implements promise/async-iterable memo nodes, stale-value reads, pending/error state, and async dependency holding. It does not yet implement Solid 2.0's full coordinated transition/optimistic-action system, `<Loading>`/`<Errored>` boundaries, server serialization/hydration policy, or async-context propagation. Those belong in later layers and should be added only with explicit Mite semantics and tests.

## Additional utilities

- `batch(fn)`: group writes into one scheduled flush.
- `flush()`: run queued effects synchronously.
- `untrack(fn)`: run a callback without adding dependencies to the currently running computation.
- `createRoot(fn)`: create an ownership scope and receive its disposer.
- `onCleanup(fn)`: register cleanup with the current owner/computation run.
- `isPending(derived)`: read a derived node's pending state reactively.
- `latest(derived)`: read its last settled value.
- `resolve(() => derived.value)`: await the first readable/settled value, including an initial pending read.
- `unwrapStore(store)`: retrieve the underlying raw object from a store proxy.

## Development

```sh
pnpm install
pnpm test
pnpm typecheck
pnpm build
```

## Design references

Mite's graph is an independent implementation informed by the published Solid 2.0 reactivity model:

- [Solid reactivity concepts](https://docs.solidjs.com/concepts/reactivity/): automatic dependency tracking, memo equality, ownership, and microtask batching.
- [Solid async reactivity](https://docs.solidjs.com/concepts/async-reactivity/): async values participating in the reactive graph and coordinated pending reads.
- [Solid `createMemo`](https://docs.solidjs.com/reference/solid-js/reactivity/create-memo/): cached read-only computation, equality, and promise/async-iterable return values.
- [Solid stores](https://docs.solidjs.com/concepts/stores/): proxy-based deep reactivity and property-level tracking.
- [Solid 2.0 repository](https://github.com/solidjs/solid): the current implementation reference.

This package is not a drop-in clone of `solid-js`; its public API is intentionally Mite-shaped (`$state`, `$store`, `$derived`).

## Correctness tests and Solid 2.0 benchmarks

Vitest is used for correctness tests and benchmarks. They are separate commands so benchmark runs are not mixed with test-runner overhead:

```sh
pnpm install
pnpm test
pnpm bench
```

The comparison target is **`@solidjs/signals@2.0.5`**, the standalone reactive core that powers Solid 2.0. The benchmark deliberately does not import `solid-js` from Node: its Node export is the server entry, where effects are inert, so it would not be a valid client-reactivity comparison. Using the same Solid reactive core avoids accidentally benchmarking the server shim instead of Solid's graph.

The Vitest benchmark suite compares equivalent, DOM-free workloads:

- source write → derived value → read;
- a chain of 10 derived nodes;
- one source with 100 and 1,000 dependent effects;
- nested store-property update with a dependent effect;
- 100 writes followed by one commit/flush;
- asynchronous memo invalidation, settlement, and read.

Each pair is run with Vitest's interleaved `bench.compare()` API to reduce order and CPU-load bias. The fixtures are created outside the timed operation, and disposed after the comparison. Mite uses `.value` and direct store writes; Solid uses accessors/setters and its draft-based store setter. Those API costs are intentionally part of the end-to-end primitive comparison, but the benchmark does not include DOM creation, rendering, compilation, or hydration.

Run benchmarks on an otherwise idle machine, use the same Node version, and compare repeated runs. Results are machine-specific; do not treat one local run as a universal framework ranking. The benchmark dependency is pinned to Solid's current 2.0 reactive core (`@solidjs/signals@2.0.5`).

The comparison target (`@solidjs/signals@2.0.5`) requires Node.js `>=22.12.0`, so use Node 22.12 or newer to run the benchmarks. The Mite runtime package itself still declares Node.js `>=18`.
