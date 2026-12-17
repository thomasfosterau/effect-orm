---
"@thomasfosterau/effect-orm": minor
---

Application-side defaults run when an insert runs, not when it is compiled.

- `Column.defaultEffect(effect)` is a default given as an effect: it runs per inserted row in the fiber that runs the insert, so it may be asynchronous and reads the caller's services (`Clock`, `Random`, ...).
- `Table.fromModel` passes a field's constructor default (`Model.DateTimeInsert`, `Model.UuidV4Insert`, ...) through as the column's `defaultEffect` instead of running it with `Effect.runSync`. Asynchronous constructor defaults no longer die, and a `TestClock` or custom `Clock` sets `createdAt`.
- `defaultFn` now runs when the statement runs (`yield*`, `toFragment`, `db.batch`), once per run, rather than while it is rendered. `toSQL()` previews and function bodies still run `defaultFn`s, and leave `defaultEffect` columns out.
- Breaking for code that reads the internal batch protocol: `[BatchStepId]()` returns an `Effect` of the step.
