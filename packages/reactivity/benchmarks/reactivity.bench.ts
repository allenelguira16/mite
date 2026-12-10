import { test } from "vitest";
import {
  $derived,
  $effect,
  $state,
  createReactiveCell,
  batch as miteBatch,
  createRoot as createMiteRoot,
  flush as flushMite
} from "../dist/reactivity/graph.js";
import { $store } from "../dist/reactivity/store.js";
import {
  createEffect as createSolidEffect,
  createMemo as createSolidMemo,
  createRoot as createSolidRoot,
  createSignal as createSolidSignal,
  createStore as createSolidStore,
  flush as flushSolid,
  resolve as resolveSolid
} from "@solidjs/signals";

// Cache the module-runner export getter once, outside the timed operations.
const flushMiteNow = flushMite;
const flushSolidNow = flushSolid;
const miteBatchNow = miteBatch;

type Fixture = {
  step: (value: number) => number;
  dispose: () => void;
};

type AsyncFixture = {
  ready: Promise<unknown>;
  step: (value: number) => Promise<number>;
  dispose: () => void;
};

function createMiteMemoFixture(chainLength = 1): Fixture {
  return createMiteRoot(dispose => {
    const source = $state(0);
    let current = $derived(() => source.value + 1);

    for (let index = 1; index < chainLength; index++) {
      const previous = current;
      current = $derived(() => previous.value + 1);
    }

    return {
      step(value: number) {
        source.value = value;
        flushMiteNow();
        return current.value;
      },
      dispose
    };
  });
}

function createSolidMemoFixture(chainLength = 1): Fixture {
  return createSolidRoot(dispose => {
    const [source, setSource] = createSolidSignal(0);
    let current = createSolidMemo(() => source() + 1);

    for (let index = 1; index < chainLength; index++) {
      const previous = current;
      current = createSolidMemo(() => previous() + 1);
    }

    return {
      step(value: number) {
        setSource(value);
        flushSolidNow();
        return current();
      },
      dispose
    };
  });
}

function createMiteFanoutFixture(dependentCount: number): Fixture {
  return createMiteRoot(dispose => {
    const source = $state(0);
    const sinks = new Float64Array(dependentCount);
    for (let index = 0; index < dependentCount; index++) {
      $effect(() => {
        sinks[index] = source.value + index;
      });
    }
    flushMiteNow();

    return {
      step(value: number) {
        source.value = value;
        flushMiteNow();
        return sinks[dependentCount - 1] ?? 0;
      },
      dispose
    };
  });
}

function createSolidFanoutFixture(dependentCount: number): Fixture {
  return createSolidRoot(dispose => {
    const [source, setSource] = createSolidSignal(0);
    const sinks = new Float64Array(dependentCount);

    for (let index = 0; index < dependentCount; index++) {
      const slot = index;
      createSolidEffect(
        () => source(),
        value => {
          sinks[slot] = value + slot;
        }
      );
    }
    flushSolidNow();

    return {
      step(value: number) {
        setSource(value);
        flushSolidNow();
        return sinks[dependentCount - 1] ?? 0;
      },
      dispose
    };
  });
}

function createMiteStoreFixture(): Fixture {
  return createMiteRoot(dispose => {
    const store = $store({ user: { visits: 0 } });
    let observed = 0;

    $effect(() => {
      observed = store.user.visits;
    });
    flushMiteNow();

    return {
      step(value: number) {
        store.user.visits = value;
        flushMiteNow();
        return observed;
      },
      dispose
    };
  });
}

function createSolidStoreFixture(): Fixture {
  return createSolidRoot(dispose => {
    const [store, setStore] = createSolidStore({ user: { visits: 0 } });
    let observed = 0;

    createSolidEffect(
      () => store.user.visits,
      value => {
        observed = value;
      }
    );
    flushSolidNow();

    return {
      step(value: number) {
        setStore(draft => {
          draft.user.visits = value;
        });
        flushSolidNow();
        return observed;
      },
      dispose
    };
  });
}
function createMiteBatchFixture(writeCount: number, equals: false | undefined = undefined): Fixture {
  return createMiteRoot(dispose => {
    const source = $state(0, equals === false ? { equals: false } : {});
    let observed = 0;
    $effect(() => {
      observed = source.value;
    });
    flushMiteNow();

    return {
      step(value: number) {
        miteBatchNow(() => {
          for (let index = 0; index < writeCount; index++) {
            source.value = value + index;
          }
        });
        flushMiteNow();
        return observed;
      },
      dispose
    };
  });
}

function createSolidBatchFixture(writeCount: number, equals: false | undefined = undefined): Fixture {
  return createSolidRoot(dispose => {
    const [source, setSource] = createSolidSignal(0, equals === false ? { equals: false } : undefined);
    let observed = 0;
    createSolidEffect(
      () => source(),
      value => {
        observed = value;
      }
    );
    flushSolidNow();

    return {
      step(value: number) {
        // Solid signal writes are staged and committed together by flush().
        for (let index = 0; index < writeCount; index++) {
          setSource(value + index);
        }
        flushSolidNow();
        return observed;
      },
      dispose
    };
  });
}

function createMiteBatchWriteOnlyFixture(writeCount: number, equals: false | undefined = undefined): Fixture {
  return createMiteRoot(dispose => {
    const source = $state(0, equals === false ? { equals: false } : {});
    const peek = source.peek;
    return {
      step(value: number) {
        let checksum = 0;
        miteBatchNow(() => {
          for (let index = 0; index < writeCount; index++) {
            source.value = value + index;
            checksum = Math.imul(checksum ^ peek(), 16_777_619);
          }
        });
        return checksum;
      },
      dispose
    };
  });
}

function createSolidBatchWriteOnlyFixture(writeCount: number, equals: false | undefined = undefined): Fixture {
  return createSolidRoot(dispose => {
    const [source, setSource] = createSolidSignal(0, equals === false ? { equals: false } : undefined);
    return {
      step(value: number) {
        for (let index = 0; index < writeCount; index++) {
          setSource(value + index);
        }
        flushSolidNow();
        return source();
      },
      dispose
    };
  });
}

function createMiteStateSetBatchWriteOnlyFixture(
  writeCount: number,
  cacheSetter = false
): Fixture {
  return createMiteRoot(dispose => {
    const source = $state(0);
    const set = source.set;
    const peek = source.peek;
    return {
      step(value: number) {
        let checksum = 0;
        miteBatchNow(() => {
          if (cacheSetter) {
            for (let index = 0; index < writeCount; index++) {
              set(value + index);
              checksum = Math.imul(checksum ^ peek(), 16_777_619);
            }
          } else {
            for (let index = 0; index < writeCount; index++) {
              source.set(value + index);
              checksum = Math.imul(checksum ^ peek(), 16_777_619);
            }
          }
        });
        return checksum;
      },
      dispose
    };
  });
}

function createMiteCellBatchWriteOnlyFixture(writeCount: number): Fixture {
  return createMiteRoot(dispose => {
    const cell = createReactiveCell(0);
    const peek = cell.peek;
    return {
      step(value: number) {
        let checksum = 0;
        miteBatchNow(() => {
          for (let index = 0; index < writeCount; index++) {
            cell.write(value + index);
            checksum = Math.imul(checksum ^ peek(), 16_777_619);
          }
        });
        return checksum;
      },
      dispose
    };
  });
}

function createMiteDirectWriteOnlyFixture(writeCount: number): Fixture {
  return createMiteRoot(dispose => {
    const source = $state(0);
    return {
      step(value: number) {
        for (let index = 0; index < writeCount; index++) {
          source.value = value + index;
        }
        return source.peek();
      },
      dispose
    };
  });
}

type PlainWriteFixture = {
  step(value: number): number;
};

function createPlainAccessorFixture(writeCount: number): PlainWriteFixture {
  let current = 0;
  const state = {
    get value() {
      return current;
    },
    set value(next: number) {
      current = next;
    }
  };
  return {
    step(value: number) {
      let checksum = 0;
      for (let index = 0; index < writeCount; index++) {
        state.value = value + index;
        checksum = Math.imul(checksum ^ state.value, 16_777_619);
      }
      return checksum;
    }
  };
}

function createPlainMethodFixture(writeCount: number, cacheSetter: boolean): PlainWriteFixture {
  let state!: { value: number; set(next: number): void };
  state = {
    value: 0,
    set: (next: number) => {
      state.value = next;
    }
  };
  const set = state.set;
  return {
    step(value: number) {
      let checksum = 0;
      if (cacheSetter) {
        for (let index = 0; index < writeCount; index++) {
          set(value + index);
          checksum = Math.imul(checksum ^ state.value, 16_777_619);
        }
      } else {
        for (let index = 0; index < writeCount; index++) {
          state.set(value + index);
          checksum = Math.imul(checksum ^ state.value, 16_777_619);
        }
      }
      return checksum;
    }
  };
}

function createPlainDataPropertyFixture(writeCount: number): PlainWriteFixture {
  const state = { value: 0 };
  return {
    step(value: number) {
      let checksum = 0;
      for (let index = 0; index < writeCount; index++) {
        state.value = value + index;
        checksum = Math.imul(checksum ^ state.value, 16_777_619);
      }
      return checksum;
    }
  };
}


function createPlainMethodWithAccessorFixture(
  writeCount: number,
  cacheSetter: boolean
): PlainWriteFixture {
  let current = 0;
  const state = {
    get value() {
      return current;
    },
    set value(next: number) {
      current = next;
    },
    set: (next: number) => {
      current = next;
    },
    peek: () => current
  };
  const set = state.set;
  const peek = state.peek;
  return {
    step(value: number) {
      let checksum = 0;
      if (cacheSetter) {
        for (let index = 0; index < writeCount; index++) {
          set(value + index);
          checksum = Math.imul(checksum ^ peek(), 16_777_619);
        }
      } else {
        for (let index = 0; index < writeCount; index++) {
          state.set(value + index);
          checksum = Math.imul(checksum ^ peek(), 16_777_619);
        }
      }
      return checksum;
    }
  };
}

function createPlainClosureMethodFixture(
  writeCount: number,
  cacheSetter: boolean
): PlainWriteFixture {
  let current = 0;
  const state = {
    set: (next: number) => {
      current = next;
    },
    peek: () => current
  };
  const set = state.set;
  const peek = state.peek;
  return {
    step(value: number) {
      let checksum = 0;
      if (cacheSetter) {
        for (let index = 0; index < writeCount; index++) {
          set(value + index);
          checksum = Math.imul(checksum ^ peek(), 16_777_619);
        }
      } else {
        for (let index = 0; index < writeCount; index++) {
          state.set(value + index);
          checksum = Math.imul(checksum ^ peek(), 16_777_619);
        }
      }
      return checksum;
    }
  };
}

async function createMiteAsyncFixture(): Promise<AsyncFixture> {
  const fixture = createMiteRoot(dispose => {
    const source = $state(0);
    const doubled = $derived(async () => {
      const snapshot = source.value;
      await Promise.resolve();
      return snapshot * 2;
    });

    return {
      ready: doubled.wait(),
      async step(value: number) {
        source.value = value;
        flushMiteNow();
        return doubled.wait();
      },
      dispose
    };
  });
  await fixture.ready;
  return fixture;
}
async function createSolidAsyncFixture(): Promise<AsyncFixture> {
  const fixture = createSolidRoot(dispose => {
    const [source, setSource] = createSolidSignal(0);
    const doubled = createSolidMemo(async () => {
      const snapshot = source();
      await Promise.resolve();
      return snapshot * 2;
    });

    return {
      ready: resolveSolid(() => doubled()),
      async step(value: number) {
        setSource(value);
        flushSolidNow();
        return resolveSolid(() => doubled());
      },
      dispose
    };
  });
  await fixture.ready;
  return fixture;
}

// Benchmarks intentionally use the public reactive-core packages, not a DOM
// renderer. Solid's current Node export is a server entry with inert effects;
// @solidjs/signals is the actual reactive graph used by Solid 2.0 and therefore
// the correct Node-side comparison target.

test("source -> memo -> read (single dependent)", async ({ bench }) => {
  const mite = createMiteMemoFixture(1);
  const solid = createSolidMemoFixture(1);
  let miteValue = 0;
  let solidValue = 0;
  try {
    await bench.compare(
      bench("Mite", () => mite.step(++miteValue)),
      bench("Solid 2.0", () => solid.step(++solidValue))
    );
  } finally {
    mite.dispose();
    solid.dispose();
  }
});

test("source -> memo chain (10 derived nodes)", async ({ bench }) => {
  const mite = createMiteMemoFixture(10);
  const solid = createSolidMemoFixture(10);
  let miteValue = 0;
  let solidValue = 0;
  try {
    await bench.compare(
      bench("Mite", () => mite.step(++miteValue)),
      bench("Solid 2.0", () => solid.step(++solidValue))
    );
  } finally {
    mite.dispose();
    solid.dispose();
  }
});
for (const dependentCount of [100, 1_000]) {
  test(`one source -> ${dependentCount} effects`, async ({ bench }) => {
    const mite = createMiteFanoutFixture(dependentCount);
    const solid = createSolidFanoutFixture(dependentCount);
    let miteValue = 0;
    let solidValue = 0;
    try {
      await bench.compare(
        bench("Mite", () => mite.step(++miteValue)),
        bench("Solid 2.0", () => solid.step(++solidValue))
      );
    } finally {
      mite.dispose();
      solid.dispose();
    }
  });
}

test("deep store nested-property write + dependent effect", async ({ bench }) => {
  const mite = createMiteStoreFixture();
  const solid = createSolidStoreFixture();
  let miteValue = 0;
  let solidValue = 0;
  try {
    await bench.compare(
      bench("Mite", () => mite.step(++miteValue)),
      bench("Solid 2.0", () => solid.step(++solidValue))
    );
  } finally {
    mite.dispose();
    solid.dispose();
  }
});

for (const writeCount of [1, 10, 100, 1_000]) {
  test(`${writeCount} writes + one dependent effect (batched commit)`, async ({ bench }) => {
    const mite = createMiteBatchFixture(writeCount);
    const solid = createSolidBatchFixture(writeCount);
    let miteValue = 0;
    let solidValue = 0;
    try {
      await bench.compare(
        bench("Mite", () => mite.step(miteValue += writeCount)),
        bench("Solid 2.0", () => solid.step(solidValue += writeCount))
      );
    } finally {
      mite.dispose();
      solid.dispose();
    }
  });
}

test("1,000 batched writes without observers (Object.is)", async ({ bench }) => {
  const mite = createMiteBatchWriteOnlyFixture(1_000);
  const solid = createSolidBatchWriteOnlyFixture(1_000);
  let miteValue = 0;
  let solidValue = 0;
  try {
    await bench.compare(
      bench("Mite", () => mite.step(miteValue += 1_000)),
      bench("Solid 2.0", () => solid.step(solidValue += 1_000))
    );
  } finally {
    mite.dispose();
    solid.dispose();
  }
});

test("1,000 batched writes without observers (equals: false)", async ({ bench }) => {
  const mite = createMiteBatchWriteOnlyFixture(1_000, false);
  const solid = createSolidBatchWriteOnlyFixture(1_000, false);
  let miteValue = 0;
  let solidValue = 0;
  try {
    await bench.compare(
      bench("Mite", () => mite.step(miteValue += 1_000)),
      bench("Solid 2.0", () => solid.step(solidValue += 1_000))
    );
  } finally {
    mite.dispose();
    solid.dispose();
  }
});

test("1,000 batched writes + one effect (equals: false)", async ({ bench }) => {
  const mite = createMiteBatchFixture(1_000, false);
  const solid = createSolidBatchFixture(1_000, false);
  let miteValue = 0;
  let solidValue = 0;
  try {
    await bench.compare(
      bench("Mite", () => mite.step(miteValue += 1_000)),
      bench("Solid 2.0", () => solid.step(solidValue += 1_000))
    );
  } finally {
    mite.dispose();
    solid.dispose();
  }
});

test("1,000 batched writes: StateRef.value vs StateRef.set", async ({ bench }) => {
  const accessor = createMiteBatchWriteOnlyFixture(1_000);
  const setter = createMiteStateSetBatchWriteOnlyFixture(1_000);
  let accessorValue = 0;
  let setterValue = 0;
  try {
    await bench.compare(
      bench("StateRef.value", () => accessor.step(accessorValue += 1_000)),
      bench("StateRef.set", () => setter.step(setterValue += 1_000))
    );
  } finally {
    accessor.dispose();
    setter.dispose();
  }
});

test("1,000 batched writes: cached vs direct StateRef.set call", async ({ bench }) => {
  const cached = createMiteStateSetBatchWriteOnlyFixture(1_000, true);
  const lookedUp = createMiteStateSetBatchWriteOnlyFixture(1_000, false);
  let cachedValue = 0;
  let lookedUpValue = 0;
  try {
    await bench.compare(
      bench("Cached StateRef.set", () => cached.step(cachedValue += 1_000)),
      bench("source.set(next)", () => lookedUp.step(lookedUpValue += 1_000))
    );
  } finally {
    cached.dispose();
    lookedUp.dispose();
  }
});

test("1,000 batched writes: StateRef.set vs reactive-cell writer", async ({ bench }) => {
  const state = createMiteStateSetBatchWriteOnlyFixture(1_000);
  const cell = createMiteCellBatchWriteOnlyFixture(1_000);
  let stateValue = 0;
  let cellValue = 0;
  try {
    await bench.compare(
      bench("StateRef.set", () => state.step(stateValue += 1_000)),
      bench("ReactiveCell.write", () => cell.step(cellValue += 1_000))
    );
  } finally {
    state.dispose();
    cell.dispose();
  }
});

test("1,000 writes without observers: batched vs unbatched", async ({ bench }) => {
  const batched = createMiteBatchWriteOnlyFixture(1_000);
  const direct = createMiteDirectWriteOnlyFixture(1_000);
  let batchedValue = 0;
  let directValue = 0;
  try {
    await bench.compare(
      bench("Mite batch()", () => batched.step(batchedValue += 1_000)),
      bench("Mite direct writes", () => direct.step(directValue += 1_000))
    );
  } finally {
    batched.dispose();
    direct.dispose();
  }
});

test("1,000 observable plain JavaScript writes: accessor vs method vs data property", async ({ bench }) => {
  const accessor = createPlainAccessorFixture(1_000);
  const method = createPlainMethodFixture(1_000, false);
  const data = createPlainDataPropertyFixture(1_000);
  let accessorValue = 0;
  let methodValue = 0;
  let dataValue = 0;
  await bench.compare(
    bench("Plain accessor", () => accessor.step(accessorValue += 1_000)),
    bench("Plain method lookup", () => method.step(methodValue += 1_000)),
    bench("Plain data property", () => data.step(dataValue += 1_000))
  );
});

test("1,000 observable plain JavaScript writes: cached vs looked-up method", async ({ bench }) => {
  const cached = createPlainMethodFixture(1_000, true);
  const lookedUp = createPlainMethodFixture(1_000, false);
  let cachedValue = 0;
  let lookedUpValue = 0;
  await bench.compare(
    bench("Cached plain method", () => cached.step(cachedValue += 1_000)),
    bench("Plain method lookup", () => lookedUp.step(lookedUpValue += 1_000))
  );
});


test("1,000 writes: method lookup with vs without accessor-shaped object", async ({ bench }) => {
  const withAccessor = createPlainMethodWithAccessorFixture(1_000, false);
  const methodOnly = createPlainClosureMethodFixture(1_000, false);
  let accessorValue = 0;
  let methodValue = 0;
  await bench.compare(
    bench("Method on accessor-shaped object", () => withAccessor.step(accessorValue += 1_000)),
    bench("Method-only object", () => methodOnly.step(methodValue += 1_000))
  );
});

test("1,000 writes: cached method with vs without accessor-shaped object", async ({ bench }) => {
  const withAccessor = createPlainMethodWithAccessorFixture(1_000, true);
  const methodOnly = createPlainClosureMethodFixture(1_000, true);
  let accessorValue = 0;
  let methodValue = 0;
  await bench.compare(
    bench("Cached method on accessor-shaped object", () => withAccessor.step(accessorValue += 1_000)),
    bench("Cached method-only object", () => methodOnly.step(methodValue += 1_000))
  );
});

test("async memo: invalidate -> settle -> read", async ({ bench }) => {
  const mite = await createMiteAsyncFixture();
  const solid = await createSolidAsyncFixture();
  let miteValue = 0;
  let solidValue = 0;
  try {
    await bench.compare(
      bench("Mite", async () => mite.step(++miteValue)),
      bench("Solid 2.0", async () => solid.step(++solidValue))
    );
  } finally {
    mite.dispose();
    solid.dispose();
  }
});
