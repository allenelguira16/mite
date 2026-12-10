import { createReactiveCell } from "./graph.js";

const RAW = Symbol("mite.store.raw");
type Wrappable = Record<PropertyKey, unknown> | unknown[];

export type Store<T> = T extends (...args: never[]) => unknown
  ? T
  : T extends readonly (infer Item)[]
    ? { -readonly [Index in keyof T]: Store<T[Index]> }
    : T extends object
      ? { -readonly [Key in keyof T]: Store<T[Key]> }
      : T;

interface StoreRecord {
  target: Wrappable;
  proxy: Wrappable;
  properties: Map<PropertyKey, ReturnType<typeof createReactiveCell<unknown>>>;
  presence: Map<PropertyKey, ReturnType<typeof createReactiveCell<boolean>>>;
  iteration: ReturnType<typeof createReactiveCell<number>>;
}

const records = new WeakMap<object, StoreRecord>();
const proxyToRaw = new WeakMap<object, object>();

function isWrappable(value: unknown): value is Wrappable {
  if (value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) return true;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function unwrap<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    return (proxyToRaw.get(value) ?? value) as T;
  }
  return value;
}

function getRecord(target: Wrappable): StoreRecord {
  const existing = records.get(target);
  if (existing) return existing;

  const record: StoreRecord = {
    target,
    proxy: target,
    properties: new Map(),
    presence: new Map(),
    iteration: createReactiveCell(0)
  };

  const getPropertyCell = (key: PropertyKey) => {
    let cell = record.properties.get(key);
    if (!cell) {
      cell = createReactiveCell(Reflect.get(target, key));
      record.properties.set(key, cell);
    }
    return cell;
  };

  const getPresenceCell = (key: PropertyKey) => {
    let cell = record.presence.get(key);
    if (!cell) {
      cell = createReactiveCell(Reflect.has(target, key));
      record.presence.set(key, cell);
    }
    return cell;
  };

  const notifyIteration = () => {
    record.iteration.write(record.iteration.peek() + 1);
  };

  const proxy = new Proxy(target, {
    get(current, key, receiver) {
      if (key === RAW) return current;
      if (key === Symbol.toStringTag) return Reflect.get(current, key, receiver);
      getPropertyCell(key).read();
      const value = Reflect.get(current, key, receiver);
      if (!isWrappable(value)) return value;

      // Proxy invariants forbid returning a wrapped object for a frozen,
      // non-configurable data property. Such a nested value stays raw.
      const descriptor = Reflect.getOwnPropertyDescriptor(current, key);
      if (descriptor && descriptor.configurable === false && "value" in descriptor && descriptor.writable === false) {
        return value;
      }
      return getRecord(value).proxy;
    },

    set(current, key, incoming) {
      const value = unwrap(incoming);
      const existed = Object.prototype.hasOwnProperty.call(current, key);
      const previousLength = Array.isArray(current) ? current.length : -1;
      const previous = Reflect.get(current, key);
      const didSet = Reflect.set(current, key, value, current);
      if (!didSet) return false;

      const next = Reflect.get(current, key);
      if (!Object.is(previous, next)) getPropertyCell(key).write(next);
      if (!existed) getPresenceCell(key).write(Reflect.has(current, key));

      const lengthChanged = Array.isArray(current) && current.length !== previousLength;
      if (lengthChanged) {
        getPropertyCell("length").write(current.length);
        if (key === "length" && current.length < previousLength) {
          for (let index = current.length; index < previousLength; index++) {
            getPropertyCell(String(index)).write(undefined);
            getPresenceCell(String(index)).write(Reflect.has(current, String(index)));
          }
        }
      }
      if (!existed || lengthChanged) notifyIteration();
      return true;
    },

    deleteProperty(current, key) {
      const existed = Object.prototype.hasOwnProperty.call(current, key);
      if (!Reflect.deleteProperty(current, key)) return false;
      if (existed) {
        getPropertyCell(key).write(undefined);
        getPresenceCell(key).write(Reflect.has(current, key));
        notifyIteration();
      }
      return true;
    },

    has(current, key) {
      getPresenceCell(key).read();
      return Reflect.has(current, key);
    },

    ownKeys(current) {
      record.iteration.read();
      return Reflect.ownKeys(current);
    },

    defineProperty(current, key, descriptor) {
      const previousDescriptor = Reflect.getOwnPropertyDescriptor(current, key);
      const existed = previousDescriptor !== undefined;
      const previous = Reflect.get(current, key);
      const previousLength = Array.isArray(current) ? current.length : -1;
      const nextDescriptor = "value" in descriptor
        ? { ...descriptor, value: unwrap(descriptor.value) }
        : descriptor;
      const didDefine = Reflect.defineProperty(current, key, nextDescriptor);
      if (!didDefine) return false;

      const next = Reflect.get(current, key);
      const currentDescriptor = Reflect.getOwnPropertyDescriptor(current, key);
      if (!Object.is(previous, next)) getPropertyCell(key).write(next);
      if (!existed) getPresenceCell(key).write(Reflect.has(current, key));

      const enumerabilityChanged = previousDescriptor?.enumerable !== currentDescriptor?.enumerable;
      const lengthChanged = Array.isArray(current) && current.length !== previousLength;
      if (lengthChanged) {
        getPropertyCell("length").write(current.length);
        if (key === "length" && current.length < previousLength) {
          for (let index = current.length; index < previousLength; index++) {
            getPropertyCell(String(index)).write(undefined);
            getPresenceCell(String(index)).write(Reflect.has(current, String(index)));
          }
        }
      }
      if (!existed || enumerabilityChanged || lengthChanged) notifyIteration();
      return true;
    }
  });

  record.proxy = proxy;
  records.set(target, record);
  proxyToRaw.set(proxy, target);
  return record;
}

/**
 * Create a deeply reactive object/array. Reads subscribe per property, so a
 * consumer of `store.user.name` is not notified by an unrelated `store.theme`
 * update. Mutations are made directly through the returned proxy.
 */
export function $store<T extends Wrappable = Record<string, unknown>>(initial: T = {} as T): Store<T> {
  if (!isWrappable(initial)) {
    throw new TypeError("Mite: $store() expects a plain object or array.");
  }
  return getRecord(initial).proxy as Store<T>;
}

export function unwrapStore<T>(value: T): T {
  return unwrap(value);
}
