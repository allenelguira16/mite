/**
 * Mite's push-pull reactive graph.
 *
 * Writes mark downstream computations as needing a check. Memos are pulled on
 * demand, compare their output, and only propagate when that output changes.
 * Effects are flushed in a microtask (or explicitly with `flush()`).
 */

export type Equality<T> = false | ((previous: T, next: T) => boolean);
export type Cleanup = () => void;
export type MaybeAsync<T> = T | PromiseLike<T> | AsyncIterable<T>;

export interface StateOptions<T> {
  equals?: Equality<T>;
  name?: string;
}

export interface DerivedOptions<T> {
  equals?: Equality<T>;
  name?: string;
}

export interface StateRef<T> {
  value: T;
  /** Set the whole value through a direct function call. */
  set(next: T): T;
  update(updater: (current: T) => T): T;
  peek(): T;
}

export type DerivedStatus = "unresolved" | "pending" | "ready" | "errored";

export interface DerivedRef<T> {
  /** Read the current value. During a refetch, untracked callers get the last settled value. */
  readonly value: T;
  /** Read the last settled value without suspending during a refetch. */
  readonly latest: T | undefined;
  /** Whether this derivation is waiting for async work. */
  readonly pending: boolean;
  /** The current error, if the latest computation failed. */
  readonly error: unknown;
  /** Reactive lifecycle state. */
  readonly status: DerivedStatus;
  /** Wait for the current computation to settle. */
  wait(): Promise<T>;
  /** Stop tracking dependencies and release resources owned by this memo. */
  dispose(): void;
}

interface Owner {
  parent: Owner | null;
  computations: Set<Computation<unknown>>;
  owners: Set<Owner>;
  cleanups: Cleanup[];
  disposed: boolean;
}

interface GraphNode {
  kind: "signal" | "memo" | "effect";
  observers: Set<Computation<unknown>>;
  version: number;
  pending: boolean;
}

interface SignalNode<T> extends GraphNode {
  kind: "signal";
  value: T;
  equals: Equality<T>;
  pendingPromise: Promise<unknown> | null;
  /** Whether this source has already been invalidated in the active batch. */
  batchDirty: boolean;
  /** Whether a tracked computation has pulled this source since invalidation. */
  batchRead: boolean;
}

type ComputationState = "clean" | "check" | "dirty" | "running" | "disposed";

interface Waiter<T> {
  resolve(value: T): void;
  reject(reason: unknown): void;
}

interface Tracker {
  computation: Computation<unknown>;
  sources: Set<GraphNode>;
}

interface Computation<T> extends GraphNode {
  kind: "memo" | "effect";
  state: ComputationState;
  compute(previous: T | undefined, signal: AbortSignal): unknown;
  value: T | undefined;
  hasValue: boolean;
  equals: Equality<T>;
  sources: Set<GraphNode>;
  nextSources: Set<GraphNode>;
  sourceVersions: Map<GraphNode, number> | null;
  /** Fast paths for the common one-source and memo + pending-gate shapes. */
  singleSource: GraphNode | null;
  singleSourceVersion: number;
  memoSource: Computation<unknown> | null;
  memoSourceVersion: number;
  memoHoldCellVersion: number;
  tracker: Tracker;
  pendingCell: SignalNode<boolean>;
  holdCell: SignalNode<boolean>;
  errorCell: SignalNode<unknown>;
  hasErrorCell: SignalNode<boolean>;
  error: unknown;
  hasError: boolean;
  /** Promise observed by consumers; it also wakes when the pending run is superseded. */
  pendingPromise: Promise<unknown> | null;
  /** Raw promise for the active async result or dependency aggregate. */
  pendingInput: Promise<unknown> | null;
  pendingWake: (() => void) | null;
  pendingDependencies: Map<GraphNode, Promise<unknown>>;
  abortController: AbortController | null;
  cancelAsync: Cleanup | null;
  runId: number;
  parentOwner: Owner | null;
  runOwner: Owner | null;
  waiters: Set<Waiter<T>>;
  queued: boolean;
  name?: string;
}

export class PendingError extends Error {
  readonly source: unknown;
  readonly promise: Promise<unknown>;

  constructor(source: unknown, promise: Promise<unknown>) {
    super("The reactive value is not ready yet.");
    this.name = "PendingError";
    this.source = source;
    this.promise = promise;
  }
}

const EMPTY_ABORT_SIGNAL = new AbortController().signal;

let activeTracker: Tracker | null = null;
let currentOwner: Owner | null = null;
let batchDepth = 0;
let scheduled = false;
let flushing = false;
const effectQueue: Computation<unknown>[] = [];
let effectQueueIndex = 0;
const invalidationStack: Computation<unknown>[] = [];
const batchedSources: SignalNode<unknown>[] = [];
let invalidating = false;

function makeOwner(parent: Owner | null): Owner {
  const owner: Owner = {
    parent,
    computations: new Set(),
    owners: new Set(),
    cleanups: [],
    disposed: false
  };
  parent?.owners.add(owner);
  return owner;
}

function reportError(error: unknown): void {
  queueMicrotask(() => {
    throw error;
  });
}

function isComputation(node: GraphNode): node is Computation<unknown> {
  return node.kind === "memo" || node.kind === "effect";
}

function isSignalNode(node: GraphNode): node is SignalNode<unknown> {
  return node.kind === "signal";
}

function track(source: GraphNode): void {
  const tracker = activeTracker;
  if (!tracker || tracker.computation === source) return;
  tracker.sources.add(source);
  if (batchDepth > 0 && isSignalNode(source)) source.batchRead = true;
}

function createSignalNode<T>(value: T, equals: Equality<T> = Object.is): SignalNode<T> {
  return {
    kind: "signal",
    value,
    equals,
    observers: new Set(),
    version: 0,
    pending: false,
    pendingPromise: null,
    batchDirty: false,
    batchRead: false
  };
}

function scheduleFlush(): void {
  if (scheduled || flushing || batchDepth > 0 || effectQueue.length === 0) return;
  scheduled = true;
  queueMicrotask(() => {
    scheduled = false;
    flush();
  });
}

function scheduleEffect(computation: Computation<unknown>): void {
  if (computation.state === "disposed" || computation.queued) return;
  computation.queued = true;
  effectQueue.push(computation);
  scheduleFlush();
}

function invalidatePendingRun<T>(computation: Computation<T>): void {
  if (!computation.pending) return;
  // A dependency changed while this node was waiting. Wake readers so they
  // pull the graph again, and make sure the previous async result cannot win
  // the race before the lazy recomputation starts.
  computation.pendingWake?.();
  computation.pendingWake = null;
  computation.pendingInput = null;
  computation.pendingPromise = null;
  computation.pendingDependencies.clear();
  computation.holdCell.pendingPromise = null;
  computation.abortController?.abort();
  computation.abortController = null;
  computation.cancelAsync?.();
  computation.cancelAsync = null;
  computation.runId++;
}

function markCheck(source: GraphNode): void {
  if (source.observers.size === 0) return;

  // A computation that has already pulled this exact source version is
  // current. This matters when a memo is read partway through a batch.
  for (const observer of source.observers) {
    if (observer.state !== "clean") continue;
    if (observer.memoSource === source) {
      if (observer.memoSourceVersion === source.version) continue;
    } else if (observer.memoSource?.holdCell === source) {
      if (observer.memoHoldCellVersion === source.version) continue;
    } else if (observer.singleSource === source) {
      if (observer.singleSourceVersion === source.version) continue;
    } else if (observer.sourceVersions?.get(source) === source.version) {
      continue;
    }
    invalidationStack.push(observer);
  }
  if (invalidating || invalidationStack.length === 0) return;

  invalidating = true;
  try {
    while (invalidationStack.length > 0) {
      const computation = invalidationStack.pop()!;
      if (computation.state === "disposed" || computation.state === "running") continue;
      if (computation.state !== "clean") continue;
      computation.state = "check";
      invalidatePendingRun(computation);
      if (computation.kind === "effect") scheduleEffect(computation);
      // Once this node is marked, its downstream graph must be checked even
      // though this memo has not been pulled and its output version is stable.
      for (const observer of computation.observers) {
        if (observer.state === "clean") invalidationStack.push(observer);
      }
    }
  } finally {
    invalidationStack.length = 0;
    invalidating = false;
  }
}

function commitSignal<T>(node: SignalNode<T>, next: T): T {
  const previous = node.value;
  const equals = node.equals;
  if (equals !== false) {
    const equal = equals === Object.is ? Object.is(previous, next) : equals(previous, next);
    if (equal) return previous;
  }

  node.value = next;
  if (batchDepth > 0) {
    // Once observers have been invalidated, further writes only need another
    // version bump if a derived computation pulled this source in the batch.
    if (!node.batchDirty) {
      node.batchDirty = true;
      node.version++;
      batchedSources.push(node as SignalNode<unknown>);
      markCheck(node);
    } else if (node.batchRead) {
      node.batchRead = false;
      node.version++;
      markCheck(node);
    }
  } else {
    node.version++;
    markCheck(node);
  }
  return next;
}

function writeSignal<T>(node: SignalNode<T>, next: T): T {
  if (activeTracker?.computation.kind === "memo") {
  throw new Error("Mite: a $derived computation cannot write to reactive state.");
  }
  return commitSignal(node, next);
}

function readSignal<T>(node: SignalNode<T>): T {
  track(node);
  return node.value;
}

/** Internal cell used by the store proxy so each property is its own source. */
export function createReactiveCell<T>(initial: T, equals: Equality<T> = Object.is) {
  const node = createSignalNode(initial, equals);
  return {
    read: () => readSignal(node),
    peek: () => node.value,
    write: (next: T) => writeSignal(node, next)
  };
}

function setPending<T>(computation: Computation<T>, pending: boolean, promise: Promise<unknown> | null = null): void {
  if (!pending) {
    if (!computation.pending) return;
    computation.pendingInput = null;
    computation.pendingPromise = null;
    computation.pendingWake?.();
    computation.pendingWake = null;
    computation.holdCell.pending = false;
    computation.holdCell.pendingPromise = null;
    if (!computation.pending) return;
    computation.pending = false;
    // `holdCell` is an async dependency gate for ordinary value reads. The
    // public pending flag is a separate source so observing it never suspends.
    commitSignal(computation.holdCell, false);
    commitSignal(computation.pendingCell, false);
    return;
  }

  const nextInput = promise ?? new Promise<never>(() => {});
  const inputChanged = computation.pendingInput !== nextInput;
  if (inputChanged) {
    // Wake any waiters attached to a superseded request. A stale network
    // promise may never settle (for example, if it ignores AbortSignal).
    computation.pendingWake?.();
    let wake!: () => void;
    const superseded = new Promise<void>(resolve => { wake = resolve; });
    const settled = Promise.resolve(nextInput).then(() => undefined, () => undefined);
    computation.pendingWake = wake;
    computation.pendingInput = nextInput;
    computation.pendingPromise = Promise.race([settled, superseded]);
  }

  computation.holdCell.pending = true;
  computation.holdCell.pendingPromise = computation.pendingPromise;
  if (computation.pending) {
    if (inputChanged) {
      // Pending remained true, but its generation changed. Invalidate readers
      // so dependency chains start waiting on the new generation as well.
      computation.holdCell.version++;
      markCheck(computation.holdCell);
    }
    return;
  }

  computation.pending = true;
  commitSignal(computation.holdCell, true);
  commitSignal(computation.pendingCell, true);
}

function setError<T>(computation: Computation<T>, error: unknown): void {
  computation.error = error;
  computation.hasError = true;
  commitSignal(computation.errorCell, error);
  commitSignal(computation.hasErrorCell, true);
}

function clearError<T>(computation: Computation<T>): void {
  if (!computation.hasError) return;
  computation.error = undefined;
  computation.hasError = false;
  commitSignal(computation.errorCell, undefined);
  commitSignal(computation.hasErrorCell, false);
}

function replaceDependencies<T>(computation: Computation<T>, nextSources: Set<GraphNode>): void {
  const previousSources = computation.sources;
  const hasSingleSource = nextSources.size === 1;
  const hasMemoPair = nextSources.size === 2;
  let singleSource: GraphNode | null = null;
  let memoSource: Computation<unknown> | null = null;
  let memoHoldCell: GraphNode | null = null;

  for (const source of previousSources) {
    if (!nextSources.has(source)) source.observers.delete(computation as Computation<unknown>);
  }
  for (const source of nextSources) {
    if (hasSingleSource) {
      singleSource = source;
    } else if (hasMemoPair) {
      if (isComputation(source) && source.kind === "memo") memoSource = source;
      else if (isSignalNode(source)) memoHoldCell = source;
    }
    if (!previousSources.has(source)) source.observers.add(computation as Computation<unknown>);
  }

  // A normal memo read tracks both its output and pending gate. Treat that
  // pair as one direct dependency for the hot path.
  if (!memoSource || memoHoldCell !== memoSource.holdCell) {
    memoSource = null;
    memoHoldCell = null;
  }

  computation.singleSource = singleSource;
  computation.singleSourceVersion = singleSource?.version ?? 0;
  computation.memoSource = memoSource;
  computation.memoSourceVersion = memoSource?.version ?? 0;
  computation.memoHoldCellVersion = memoHoldCell?.version ?? 0;

  computation.sources = nextSources;
  computation.nextSources = previousSources;
  computation.nextSources.clear();
  computation.tracker.sources = computation.nextSources;

  // Direct dependency shapes use inline versions. Allocate the Map only for
  // computations that really have an arbitrary multi-source dependency set.
  const versions = computation.sourceVersions;
  if (singleSource || memoSource) {
    versions?.clear();
  } else {
    const nextVersions = versions ?? (computation.sourceVersions = new Map<GraphNode, number>());
    nextVersions.clear();
    for (const source of computation.sources) nextVersions.set(source, source.version);
  }
}

function cleanupOwnerContents(owner: Owner): void {
  for (const computation of owner.computations) disposeComputation(computation);
  for (const child of owner.owners) disposeOwner(child);
  for (let index = owner.cleanups.length - 1; index >= 0; index--) {
    try {
      owner.cleanups[index]!();
    } catch (error) {
      reportError(error);
    }
  }
  owner.cleanups.length = 0;
}

function disposeOwner(owner: Owner): void {
  if (owner.disposed) return;
  owner.disposed = true;
  cleanupOwnerContents(owner);
  owner.parent?.owners.delete(owner);
}

function disposeComputation(computation: Computation<unknown>): void {
  if (computation.state === "disposed") return;
  computation.state = "disposed";
  computation.queued = false;
  for (const source of computation.sources) source.observers.delete(computation);
  computation.sources.clear();
  computation.nextSources.clear();
  computation.sourceVersions?.clear();
  computation.abortController?.abort();
  computation.cancelAsync?.();
  computation.cancelAsync = null;
  if (computation.runOwner) disposeOwner(computation.runOwner);
  computation.runOwner = null;
  computation.parentOwner?.computations.delete(computation);
  for (const waiter of computation.waiters) waiter.reject(new Error("The reactive computation was disposed before it settled."));
  computation.waiters.clear();
}

function notifyMemoValue<T>(computation: Computation<T>): void {
  computation.version++;
  markCheck(computation);
}

function resolveWaiters<T>(computation: Computation<T>): void {
  if (computation.pending || computation.waiters.size === 0) return;
  if (computation.hasError) {
    for (const waiter of computation.waiters) waiter.reject(computation.error);
  } else if (computation.hasValue) {
    for (const waiter of computation.waiters) waiter.resolve(computation.value as T);
  }
  computation.waiters.clear();
}

function settleMemo<T>(computation: Computation<T>, runId: number, value: T): void {
  if (computation.state === "disposed" || computation.runId !== runId) return;
  const changed = !computation.hasValue || computation.equals === false || !computation.equals(computation.value as T, value);
  computation.value = value;
  computation.hasValue = true;
  clearError(computation);
  setPending(computation, false);
  if (changed) notifyMemoValue(computation);
  resolveWaiters(computation);
}

function failMemo<T>(computation: Computation<T>, runId: number, error: unknown): void {
  if (computation.state === "disposed" || computation.runId !== runId) return;
  setError(computation, error);
  setPending(computation, false);
  notifyMemoValue(computation);
  resolveWaiters(computation);
}

function cancelCurrentAsync<T>(computation: Computation<T>): void {
  computation.abortController?.abort();
  computation.abortController = null;
  computation.cancelAsync?.();
  computation.cancelAsync = null;
}

function isPromiseLike<T>(value: unknown): value is PromiseLike<T> {
  return (typeof value === "object" || typeof value === "function") && value !== null && typeof (value as { then?: unknown }).then === "function";
}

function isAsyncIterable<T>(value: unknown): value is AsyncIterable<T> {
  return typeof value === "object" && value !== null && Symbol.asyncIterator in value;
}

function runAsyncIterable<T>(computation: Computation<T>, runId: number, iterable: AsyncIterable<T>): void {
  const iterator = iterable[Symbol.asyncIterator]();
  let resolveFirst!: () => void;
  let rejectFirst!: (reason: unknown) => void;
  const firstValue = new Promise<void>((resolve, reject) => {
    resolveFirst = resolve;
    rejectFirst = reject;
  });
  computation.pendingPromise = firstValue;
  computation.cancelAsync = () => {
    const closing = iterator.return?.();
    if (closing && isPromiseLike(closing)) {
      void Promise.resolve(closing).catch(reportError);
    }
  };
  setPending(computation, true, firstValue);

  void (async () => {
    let yielded = false;
    try {
      while (true) {
        const step = await iterator.next();
        if (computation.state === "disposed" || computation.runId !== runId) return;
        if (step.done) {
          if (!yielded && !computation.hasValue) {
            const error = new Error("Mite: an async derived iterable completed without yielding a value.");
            rejectFirst(error);
            failMemo(computation, runId, error);
          } else {
            resolveFirst();
          }
          return;
        }
        yielded = true;
        resolveFirst();
        settleMemo(computation, runId, step.value);
      }
    } catch (error) {
      rejectFirst(error);
      failMemo(computation, runId, error);
    }
  })();
}

function runComputation<T>(computation: Computation<T>): void {
  cancelCurrentAsync(computation);
  computation.pendingDependencies.clear();

  const runId = ++computation.runId;
  const controller = computation.compute.length >= 2 ? new AbortController() : null;
  computation.abortController = controller;
  const nextSources = computation.nextSources;
  nextSources.clear();
  computation.tracker.sources = nextSources;
  const previousTracker = activeTracker;
  const previousOwner = currentOwner;
  const runOwner = computation.runOwner ?? (computation.runOwner = makeOwner(computation.parentOwner));
  if (runOwner.computations.size > 0 || runOwner.owners.size > 0 || runOwner.cleanups.length > 0) {
    cleanupOwnerContents(runOwner);
  }
  computation.state = "running";
  activeTracker = computation.tracker;
  currentOwner = runOwner;

  let result: unknown;
  let thrown: unknown;
  let didThrow = false;
  try {
    result = computation.compute(
      computation.hasValue ? computation.value : undefined,
      controller?.signal ?? EMPTY_ABORT_SIGNAL
    );
  } catch (error) {
    didThrow = true;
    thrown = error;
  } finally {
    activeTracker = previousTracker;
    currentOwner = previousOwner;
    replaceDependencies(computation, nextSources);
    computation.state = "clean";
  }

  if (computation.kind === "effect") {
    if (didThrow) {
      if (thrown instanceof PendingError) setPending(computation, true, thrown.promise);
      else reportError(thrown);
      return;
    }
    if (typeof result === "function") runOwner.cleanups.push(result as Cleanup);
    else if (isPromiseLike(result) || isAsyncIterable(result)) {
      reportError(new Error("Mite: $effect callbacks must be synchronous. Put async work in $derived instead."));
    }
    setPending(computation, false);
    return;
  }

  // A new memo run supersedes the previous error state, including when this
  // run suspends on another async dependency before producing a value.
  clearError(computation);

  if (didThrow) {
    if (thrown instanceof PendingError) {
      setPending(computation, true, thrown.promise);
    } else {
      setError(computation, thrown);
      setPending(computation, false);
      notifyMemoValue(computation);
      resolveWaiters(computation);
    }
    return;
  }

  if (isAsyncIterable<T>(result)) {
    runAsyncIterable(computation, runId, result);
    return;
  }
  if (isPromiseLike<T>(result)) {
    const promise = Promise.resolve(result);
    const settled = promise.then(
      value => settleMemo(computation, runId, value),
      error => failMemo(computation, runId, error)
    );
    setPending(computation, true, settled);
    return;
  }

  settleMemo(computation, runId, result as T);
}

function updateComputation(computation: Computation<unknown>): void {
  if (computation.state === "disposed") return;
  const wasClean = computation.state === "clean";
  if (wasClean && batchDepth === 0) return;
  if (computation.state === "running") throw new Error("Mite: circular reactive dependency detected.");

  const wasCheck = computation.state === "check";
  let pendingCount = 0;
  let singlePending: (GraphNode & { pendingPromise: Promise<unknown> | null }) | undefined;
  let pendingDependenciesMatch = true;

  const memoSource = computation.memoSource;
  const singleSource = computation.singleSource;
  if (memoSource) {
    updateComputation(memoSource);
    const holdCell = memoSource.holdCell;
    if (holdCell.pending) {
      pendingCount = 1;
      singlePending = holdCell;
      pendingDependenciesMatch = computation.pendingDependencies.get(holdCell) === holdCell.pendingPromise;
    }
  } else if (singleSource) {
    if (isComputation(singleSource)) updateComputation(singleSource);
    if (isSignalNode(singleSource) && singleSource.pending) {
      pendingCount = 1;
      singlePending = singleSource;
      pendingDependenciesMatch = computation.pendingDependencies.get(singleSource) === singleSource.pendingPromise;
    }
  } else {
    for (const source of computation.sources) {
      if (isComputation(source)) updateComputation(source);
      if (!isSignalNode(source) || !source.pending) continue;

      pendingCount++;
      singlePending = source;
      if (computation.pendingDependencies.get(source) !== source.pendingPromise) {
        pendingDependenciesMatch = false;
      }
    }
  }

  if (pendingCount > 0) {
    const samePendingDependencies = pendingDependenciesMatch &&
      pendingCount === computation.pendingDependencies.size;
    let pendingPromise: Promise<unknown>;

    if (samePendingDependencies && computation.pendingInput) {
      pendingPromise = computation.pendingInput;
    } else if (pendingCount === 1) {
      pendingPromise = singlePending!.pendingPromise ?? new Promise<never>(() => {});
      computation.pendingDependencies.clear();
      computation.pendingDependencies.set(singlePending!, pendingPromise);
    } else {
      const pendingPromises: Promise<unknown>[] = [];
      computation.pendingDependencies.clear();
      for (const source of computation.sources) {
        if (!isSignalNode(source) || !source.pending) continue;
        const promise = source.pendingPromise ?? new Promise<never>(() => {});
        computation.pendingDependencies.set(source, promise);
        pendingPromises.push(promise);
      }
      pendingPromise = Promise.all(pendingPromises);
    }

    computation.state = "clean";
    setPending(computation, true, pendingPromise);
    return;
  }

  computation.pendingDependencies.clear();
  let changed = false;
  if (memoSource) {
    changed =
      memoSource.version !== computation.memoSourceVersion ||
      memoSource.holdCell.version !== computation.memoHoldCellVersion;
  } else if (singleSource) {
    changed = singleSource.version !== computation.singleSourceVersion;
  } else {
    const versions = computation.sourceVersions!;
    for (const source of computation.sources) {
      if (versions.get(source) !== source.version) {
        changed = true;
        break;
      }
    }
  }
  if ((wasCheck || wasClean) && !changed) {
    computation.state = "clean";
    // A clean async memo may be pending on its own result. A batch read must
    // not clear that pending state merely because its dependencies are current.
    if (wasCheck && computation.pending) {
      setPending(computation, false);
      resolveWaiters(computation);
    }
    return;
  }

  runComputation(computation);
}

function createComputation<T>(
  kind: "memo" | "effect",
  compute: Computation<T>["compute"],
  equals: Equality<T>,
  name?: string
): Computation<T> {
  const computation: Computation<T> = {
    kind,
    state: "dirty",
    compute,
    value: undefined,
    hasValue: false,
    equals,
    sources: new Set(),
    nextSources: new Set(),
    sourceVersions: null,
    singleSource: null,
    singleSourceVersion: 0,
    memoSource: null,
    memoSourceVersion: 0,
    memoHoldCellVersion: 0,
    tracker: undefined as unknown as Tracker,
    observers: new Set(),
    version: 0,
    pending: false,
    pendingCell: createSignalNode(false),
    holdCell: createSignalNode(false),
    errorCell: createSignalNode<unknown>(undefined),
    hasErrorCell: createSignalNode(false),
    error: undefined,
    hasError: false,
    pendingPromise: null,
    pendingInput: null,
    pendingWake: null,
    pendingDependencies: new Map(),
    abortController: null,
    cancelAsync: null,
    runId: 0,
    parentOwner: currentOwner,
    runOwner: null,
    waiters: new Set(),
    queued: false,
    ...(name === undefined ? {} : { name })
  };
  computation.tracker = {
    computation: computation as Computation<unknown>,
    sources: computation.nextSources
  };
  currentOwner?.computations.add(computation as Computation<unknown>);
  return computation;
}

function readMemo<T>(computation: Computation<T>, latest: boolean): T | undefined {
  track(computation);
  // Pending is a separate graph edge: dependents must be held while an async
  // source is pending, even when its last settled value has not changed.
  // `latest` deliberately opts out so it can read the stale value in-flight.
  if (!latest) track(computation.holdCell);
  updateComputation(computation as Computation<unknown>);
  if (computation.hasError) throw computation.error;
  if (computation.pending && !latest && activeTracker !== null) {
    throw new PendingError(computation, computation.pendingPromise ?? Promise.resolve());
  }
  if (computation.pending && !computation.hasValue && !latest) {
    throw new PendingError(computation, computation.pendingPromise ?? Promise.resolve());
  }
  return computation.value;
}

async function waitFor<T>(computation: Computation<T>): Promise<T> {
  while (true) {
    updateComputation(computation as Computation<unknown>);
    if (computation.hasError) throw computation.error;
    if (!computation.pending && computation.hasValue) return computation.value as T;

    const pending = computation.pendingPromise;
    if (pending) {
      // A dependent memo can be held by another pending memo. Once that source
      // settles, pull this node again so its lazy computation can resume.
      try {
        await pending;
      } catch {
        // The next pull exposes the stored error through the normal read path.
      }
      continue;
    }

    return new Promise<T>((resolve, reject) => computation.waiters.add({ resolve, reject }));
  }
}

export function $state<T = undefined>(initial?: T, options: StateOptions<T> = {}): StateRef<T> {
  const node = createSignalNode(initial as T, options.equals ?? Object.is);
  const state: StateRef<T> = {
    get value() {
      return readSignal(node);
    },
    set value(next: T) {
      writeSignal(node, next);
    },
    set(next: T) {
      return writeSignal(node, next);
    },
    update(updater: (current: T) => T) {
      const next = updater(node.value);
      return writeSignal(node, next);
    },
    peek() {
      return node.value;
    }
  };
  return state;
}

export function $derived<T>(
  compute: (previous: T | undefined, signal: AbortSignal) => MaybeAsync<T>,
  options: DerivedOptions<T> = {}
): DerivedRef<T> {
  const computation = createComputation<T>("memo", compute, options.equals ?? Object.is, options.name);
  updateComputation(computation as Computation<unknown>);

  const derived: DerivedRef<T> = {
    get value() {
      return readMemo(computation, false) as T;
    },
    get latest() {
      return readMemo(computation, true);
    },
    get pending() {
      updateComputation(computation as Computation<unknown>);
      return readSignal(computation.pendingCell);
    },
    get error() {
      updateComputation(computation as Computation<unknown>);
      return readSignal(computation.errorCell);
    },
    get status() {
      updateComputation(computation as Computation<unknown>);
      const pending = readSignal(computation.pendingCell);
      const hasError = readSignal(computation.hasErrorCell);
      if (pending) return "pending";
      if (hasError) return "errored";
      return computation.hasValue ? "ready" : "unresolved";
    },
    wait() {
      return waitFor(computation);
    },
    dispose() {
      disposeComputation(computation as Computation<unknown>);
    }
  };
  return derived;
}

export function $effect(effect: () => void | Cleanup, options: { name?: string } = {}): Cleanup {
  const computation = createComputation<void>("effect", () => effect(), false, options.name);
  scheduleEffect(computation as Computation<unknown>);
  return () => disposeComputation(computation as Computation<unknown>);
}

export function batch<T>(fn: () => T): T {
  batchDepth++;
  try {
    return fn();
  } finally {
    batchDepth--;
    if (batchDepth === 0) {
      for (let index = 0; index < batchedSources.length; index++) {
        const source = batchedSources[index]!;
        source.batchDirty = false;
        source.batchRead = false;
      }
      batchedSources.length = 0;
      scheduleFlush();
    }
  }
}

export function flush(): void {
  if (flushing || batchDepth > 0) return;
  flushing = true;
  let passes = 0;
  try {
    while (effectQueueIndex < effectQueue.length) {
      if (++passes > 10_000) throw new Error("Mite: reactive update loop exceeded 10,000 flush passes.");
      const passEnd = effectQueue.length;
      while (effectQueueIndex < passEnd) {
        const computation = effectQueue[effectQueueIndex++]!;
        computation.queued = false;
        updateComputation(computation);
      }
    }
  } finally {
    const remaining = effectQueue.length - effectQueueIndex;
    if (remaining > 0) {
      for (let index = 0; index < remaining; index++) {
        effectQueue[index] = effectQueue[effectQueueIndex + index]!;
      }
    }
    effectQueue.length = remaining;
    effectQueueIndex = 0;
    flushing = false;
    if (effectQueue.length > 0) scheduleFlush();
  }
}

export function untrack<T>(fn: () => T): T {
  const previous = activeTracker;
  activeTracker = null;
  try {
    return fn();
  } finally {
    activeTracker = previous;
  }
}

export function onCleanup(cleanup: Cleanup): void {
  if (currentOwner && !currentOwner.disposed) currentOwner.cleanups.push(cleanup);
}

export function createRoot<T>(fn: (dispose: Cleanup) => T): T {
  const parent = currentOwner;
  const root = makeOwner(parent);
  currentOwner = root;
  try {
    return fn(() => disposeOwner(root));
  } finally {
    currentOwner = parent;
  }
}

export function isPending<T>(derived: DerivedRef<T>): boolean {
  return derived.pending;
}

export function latest<T>(derived: DerivedRef<T>): T | undefined {
  return derived.latest;
}

export async function resolve<T>(read: () => T): Promise<T> {
  while (true) {
    try {
      return untrack(read);
    } catch (error) {
      if (!(error instanceof PendingError)) throw error;
      await error.promise;
    }
  }
}

