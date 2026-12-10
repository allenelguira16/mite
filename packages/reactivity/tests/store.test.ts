import { describe, expect, it } from "vitest";
import { $effect, $store, flush } from "../src/reactivity/index.js";

describe("$store", () => {
  it("tracks nested properties independently", () => {
    const store = $store({ user: { name: "Ada" }, theme: "dark" });
    const names: string[] = [];
    const themes: string[] = [];

    $effect(() => { names.push(store.user.name); });
    $effect(() => { themes.push(store.theme); });
    flush();

    store.theme = "light";
    flush();
    expect(names).toEqual(["Ada"]);
    expect(themes).toEqual(["dark", "light"]);

    store.user.name = "Grace";
    flush();
    expect(names).toEqual(["Ada", "Grace"]);
  });

  it("tracks array indexes, length, and iteration", () => {
    const store = $store({ items: ["a", "b"] });
    const first: string[] = [];
    const lengths: number[] = [];
    const joined: string[] = [];

    $effect(() => { first.push(store.items[0]!); });
    $effect(() => { lengths.push(store.items.length); });
    $effect(() => { joined.push(store.items.join(",")); });
    flush();

    store.items[0] = "x";
    flush();
    expect(first).toEqual(["a", "x"]);
    expect(lengths).toEqual([2]);
    expect(joined).toEqual(["a,b", "x,b"]);

    store.items.push("c");
    flush();
    expect(lengths).toEqual([2, 3]);
    expect(joined).toEqual(["a,b", "x,b", "x,b,c"]);
  });

  it("tracks object key iteration and deletion", () => {
    const store = $store<{ a?: number; b?: number }>({ a: 1 });
    const keys: string[][] = [];
    $effect(() => { keys.push(Object.keys(store)); });
    flush();

    store.b = 2;
    flush();
    delete store.a;
    flush();

    expect(keys).toEqual([["a"], ["a", "b"], ["b"]]);
  });

  it("supports an empty store and tracks newly defined properties", () => {
    const store = $store();
    const names: string[][] = [];
    $effect(() => { names.push(Object.keys(store)); });
    flush();

    store.name = "Mite";
    flush();
    Object.defineProperty(store, "version", { value: 1, enumerable: true, configurable: true });
    flush();

    expect(names).toEqual([[], ["name"], ["name", "version"]]);
  });

  it("notifies iteration when an existing property changes enumerability", () => {
    const store = { name: "Mite" };
    const proxy = $store(store);
    const keys: string[][] = [];
    $effect(() => { keys.push(Object.keys(proxy)); });
    flush();

    Object.defineProperty(proxy, "name", { enumerable: false });
    flush();

    expect(keys).toEqual([["name"], []]);
  });

  it("rejects primitive roots", () => {
    expect(() => $store(1 as never)).toThrow(/plain object or array/);
  });
});
