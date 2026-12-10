import { describe, expect, it } from "vitest";
import {
  $derived,
  $effect,
  $state,
  batch,
  createRoot,
  flush,
  isPending,
  latest,
  onCleanup,
  resolve
} from "../src/reactivity/index.js";

const tick = () => new Promise<void>(resolve => queueMicrotask(resolve));

describe("$state and $derived", () => {
  it("supports an empty state that can be initialized later", () => {
    const state = $state<number | undefined>();
    expect(state.value).toBeUndefined();
    state.value = 7;
    expect(state.value).toBe(7);
  });

  it("supports the direct set method", () => {
    const value = $state(1);
    const seen: number[] = [];
    $effect(() => { seen.push(value.value); });
    flush();

    const set = value.set;
    expect(set(2)).toBe(2);
    flush();
    expect(value.value).toBe(2);
    expect(seen).toEqual([1, 2]);
  });

  it("tracks reads and updates derived values", () => {
    const count = $state(2);
    const doubled = $derived(() => count.value * 2);

    expect(doubled.value).toBe(4);
    count.value = 5;
    expect(doubled.value).toBe(10);
  });

  it("reuses dynamic dependencies without retaining stale subscriptions", () => {
    const useFirst = $state(true);
    const first = $state(1);
    const second = $state(2);
    const values: number[] = [];
    const selected = $derived(() => useFirst.value ? first.value : second.value);

    $effect(() => { values.push(selected.value); });
    flush();
    useFirst.value = false;
    flush();
    first.value = 10;
    flush();
    second.value = 20;
    flush();

    expect(values).toEqual([1, 2, 20]);
  });

  it("does not notify downstream computations when a memo result is equal", () => {
    const count = $state(2);
    const parity = $derived(() => count.value % 2);
    const seen: number[] = [];

    $effect(() => {
      seen.push(parity.value);
    });
    flush();
    expect(seen).toEqual([0]);

    count.value = 4;
    flush();
    expect(seen).toEqual([0]);

    count.value = 5;
    flush();
    expect(seen).toEqual([0, 1]);
  });

  it("replaces dependencies when a computation takes another branch", () => {
    const chooseFirst = $state(true);
    const first = $state("first");
    const second = $state("second");
    const selected = $derived(() => chooseFirst.value ? first.value : second.value);

    expect(selected.value).toBe("first");
    chooseFirst.value = false;
    expect(selected.value).toBe("second");

    first.value = "ignored";
    expect(selected.value).toBe("second");
    second.value = "selected";
    expect(selected.value).toBe("selected");
  });

  it("batches multiple writes into one effect run", () => {
    const first = $state(1);
    const second = $state(2);
    const values: string[] = [];

    $effect(() => { values.push(`${first.value}:${second.value}`); });
    flush();
    batch(() => {
      first.value = 3;
      second.value = 4;
    });
    flush();

    expect(values).toEqual(["1:2", "3:4"]);
  });
  it("uses custom equality when batching state writes", () => {
    const value = $state("one", { equals: (previous, next) => previous.toLowerCase() === next.toLowerCase() });
    const seen: string[] = [];
    $effect(() => { seen.push(value.value); });
    flush();

    batch(() => {
      value.value = "ONE";
      value.value = "Two";
    });
    flush();

    expect(seen).toEqual(["one", "Two"]);
  });

  it("coalesces nested batch writes into one notification", () => {
    const count = $state(0);
    const seen: number[] = [];

    $effect(() => { seen.push(count.value); });
    flush();

    batch(() => {
      count.value = 1;
      count.value = 2;
      batch(() => {
        count.value = 3;
        count.value = 4;
      });
      expect(seen).toEqual([0]);
      expect(count.value).toBe(4);
    });

    flush();
    expect(seen).toEqual([0, 4]);
  });

  it("keeps derived reads current inside a batch", () => {
    const count = $state(1);
    const doubled = $derived(() => count.value * 2);
    const seen: number[] = [];

    $effect(() => { seen.push(doubled.value); });
    flush();

    batch(() => {
      count.value = 2;
      expect(doubled.value).toBe(4);
      count.value = 3;
      expect(doubled.value).toBe(6);
      expect(seen).toEqual([2]);
    });

    flush();
    expect(seen).toEqual([2, 6]);
  });

  it("preserves an async memo's pending state when read in an unrelated batch", async () => {
    const unrelated = $state(0);
    let release!: (value: number) => void;
    const remote = $derived(() => new Promise<number>(resolvePromise => {
      release = resolvePromise;
    }));

    expect(remote.pending).toBe(true);
    batch(() => {
      unrelated.value++;
      expect(remote.pending).toBe(true);
    });
    expect(remote.pending).toBe(true);

    release(42);
    await expect(remote.wait()).resolves.toBe(42);
    expect(remote.pending).toBe(false);
  });

  it("flushes coalesced notifications when a batch callback throws", () => {
    const count = $state(0);
    const seen: number[] = [];
    const failure = new Error("batch failed");

    $effect(() => { seen.push(count.value); });
    flush();

    expect(() => batch(() => {
      count.value = 7;
      throw failure;
    })).toThrow(failure);

    flush();
    expect(seen).toEqual([0, 7]);
  });

  it("keeps memo chains current when read repeatedly inside a batch", () => {
    const count = $state(1);
    const first = $derived(() => count.value + 1);
    const second = $derived(() => first.value + 1);
    const seen: number[] = [];

    $effect(() => { seen.push(second.value); });
    flush();

    batch(() => {
      count.value = 2;
      expect(second.value).toBe(4);
      count.value = 3;
      expect(second.value).toBe(5);
      expect(seen).toEqual([3]);
    });

    flush();
    expect(second.value).toBe(5);
    expect(seen).toEqual([3, 5]);
  });

  it("reuses the batched-source queue across consecutive batches", () => {
    const count = $state(0);
    const seen: number[] = [];

    $effect(() => { seen.push(count.value); });
    flush();

    batch(() => {
      count.value = 1;
      count.value = 2;
    });
    flush();

    batch(() => {
      count.value = 3;
      count.value = 4;
    });
    flush();

    expect(seen).toEqual([0, 2, 4]);
  });

  it("preserves Object.is equality for NaN and signed zero", () => {
    const value = $state(Number.NaN);
    const seen: number[] = [];
    $effect(() => { seen.push(value.value); });
    flush();

    value.value = Number.NaN;
    flush();
    expect(seen).toHaveLength(1);

    value.value = 0;
    flush();
    value.value = -0;
    flush();

    expect(seen).toHaveLength(3);
    expect(Object.is(seen[1], 0)).toBe(true);
    expect(Object.is(seen[2], -0)).toBe(true);
  });

  it("supports state values that are objects but only tracks whole-value replacement", () => {
    const state = $state({ name: "Ada" });
    const names: string[] = [];
    $effect(() => { names.push(state.value.name); });
    flush();

    state.value.name = "Grace";
    flush();
    expect(names).toEqual(["Ada"]);

    state.value = { name: "Grace" };
    flush();
    expect(names).toEqual(["Ada", "Grace"]);
  });
});

describe("async derived graph", () => {
  it("keeps the last settled value during a refetch", async () => {
    const source = $state(1);
    let release!: (value: number) => void;
    const result = $derived(() => {
      const value = source.value;
      return new Promise<number>(resolvePromise => {
        release = resolvePromise;
        void value;
      });
    });

    const first = result.wait();
    release(10);
    expect(await first).toBe(10);
    expect(result.value).toBe(10);

    source.value = 2;
    expect(result.pending).toBe(true);
    expect(result.latest).toBe(10);
    const second = result.wait();
    release(20);
    expect(await second).toBe(20);
    expect(result.value).toBe(20);
    expect(result.pending).toBe(false);
  });

  it("aborts the previous async generation when its source changes", async () => {
    const source = $state(0);
    const signals: AbortSignal[] = [];
    const releases = new Map<number, (value: number) => void>();
    const value = $derived((_previous, signal) => {
      const current = source.value;
      signals.push(signal);
      return new Promise<number>(resolvePromise => releases.set(current, resolvePromise));
    });

    const first = value.wait();
    expect(signals[0]?.aborted).toBe(false);

    source.value = 1;
    const second = value.wait();
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);

    releases.get(0)?.(0);
    releases.get(1)?.(1);
    await expect(second).resolves.toBe(1);
    await expect(first).resolves.toBe(1);
  });

  it("wakes existing downstream waiters when a pending request is superseded", async () => {
    const id = $state(1);
    const releases = new Map<number, (value: string) => void>();
    const remote = $derived(() => {
      const currentId = id.value;
      return new Promise<string>(resolvePromise => releases.set(currentId, resolvePromise));
    });
    const label = $derived(() => `value:${remote.value}`);
    const first = resolve(() => label.value);

    // The first request is deliberately never settled. Changing the source
    // must wake the waiting chain so it can subscribe to the replacement run.
    id.value = 2;
    await tick();
    releases.get(2)!("fresh");

    expect(await first).toBe("value:fresh");
    expect(label.value).toBe("value:fresh");
  });

  it("ignores stale promises when a newer source value starts another run", async () => {
    const source = $state(1);
    const releases = new Map<number, (value: string) => void>();
    const result = $derived(() => {
      const id = source.value;
      return new Promise<string>(resolvePromise => releases.set(id, resolvePromise));
    });

    const oldWait = result.wait();
    source.value = 2;
    const newWait = result.wait();
    releases.get(1)!("stale");
    await tick();
    expect(result.latest).toBeUndefined();

    releases.get(2)!("fresh");
    expect(await newWait).toBe("fresh");
    expect(await oldWait).toBe("fresh");
  });
  it("holds downstream derived work while an async dependency is pending", async () => {
    const id = $state(1);
    let release!: (value: string) => void;
    const remote = $derived(() => {
      const currentId = id.value;
      return new Promise<string>(resolvePromise => {
        release = resolvePromise;
        void currentId;
      });
    });
    const label = $derived(() => `result:${remote.value}`);

    const initial = resolve(() => label.value);
    release("one");
    expect(await initial).toBe("result:one");

    id.value = 2;
    expect(label.pending).toBe(true);
    const next = label.wait();
    release("two");
    expect(await next).toBe("result:two");
  });

  it("allows `.latest` readers to recompute without being held by a pending source", async () => {
    const id = $state(1);
    const revision = $state(0);
    const releases = new Map<number, (value: string) => void>();
    const remote = $derived(() => {
      const currentId = id.value;
      return new Promise<string>(resolvePromise => releases.set(currentId, resolvePromise));
    });
    const summary = $derived(() => `${revision.value}:${latest(remote) ?? "none"}`);

    expect(summary.value).toBe("0:none");
    releases.get(1)!("first");
    await remote.wait();
    expect(summary.value).toBe("0:first");

    id.value = 2;
    expect(remote.pending).toBe(true);
    revision.value = 1;
    expect(summary.value).toBe("1:first");
    expect(summary.pending).toBe(false);

    releases.get(2)!("second");
    await remote.wait();
    expect(summary.value).toBe("1:second");
  });

  it("streams async iterable yields after the first value", async () => {
    const value = $derived(async function* () {
      yield 1;
      yield 2;
    });

    expect(await value.wait()).toBe(1);
    await new Promise(resolvePromise => setTimeout(resolvePromise, 0));
    expect(value.value).toBe(2);
  });
  it("clears an old error when a later async run starts", async () => {
    const source = $state(1);
    const failure = new Error("temporary failure");
    let release!: (value: string) => void;
    const result = $derived(() => {
      const value = source.value;
      if (value === 1) return "ready";
      if (value === 2) throw failure;
      return new Promise<string>(resolvePromise => { release = resolvePromise; });
    });

    expect(result.value).toBe("ready");
    source.value = 2;
    expect(() => result.value).toThrow(failure);
    expect(result.status).toBe("errored");

    source.value = 3;
    expect(result.pending).toBe(true);
    expect(result.status).toBe("pending");
    const waiting = result.wait();
    release("recovered");
    expect(await waiting).toBe("recovered");
    expect(result.status).toBe("ready");
  });

  it("rejects waiters when an async derived value fails", async () => {
    const failure = new Error("request failed");
    const value = $derived(() => Promise.reject<number>(failure));
    await expect(value.wait()).rejects.toBe(failure);
    expect(() => value.value).toThrow(failure);
    expect(value.status).toBe("errored");
  });

  it("exposes pending state reactively", async () => {
    let release!: (value: number) => void;
    const value = $derived(() => new Promise<number>(resolvePromise => { release = resolvePromise; }));
    const pendingStates: boolean[] = [];
    $effect(() => { pendingStates.push(isPending(value)); });
    flush();
    expect(value.pending).toBe(true);

    release(42);
    await tick();
    flush();
    expect(pendingStates).toContain(true);
    expect(pendingStates.at(-1)).toBe(false);
  });
});

describe("ownership and cleanup", () => {
  it("runs effect cleanup before rerun and when the root is disposed", () => {
    const count = $state(0);
    let cleanups = 0;
    let dispose!: () => void;

    createRoot(disposeRoot => {
      dispose = disposeRoot;
      $effect(() => {
        count.value;
        onCleanup(() => cleanups++);
      });
    });

    flush();
    count.value++;
    flush();
    expect(cleanups).toBe(1);
    dispose();
    expect(cleanups).toBe(2);
  });
});
