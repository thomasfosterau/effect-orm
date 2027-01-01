# @thomasfosterau/effect-orm-domain

The [effect-domain](https://github.com/thomasfosterau/effect-domain) adapter for [`@thomasfosterau/effect-orm`](https://www.npmjs.com/package/@thomasfosterau/effect-orm): it stores effect-domain's versioned content trees, and its aggregates over them, on Postgres.

```sh
npm install effect @thomasfosterau/effect-domain @thomasfosterau/effect-orm @thomasfosterau/effect-orm-pg @thomasfosterau/effect-orm-domain
```

| Module               | What it does                                                                                                                                                                                                                                                                      |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `VersionTree`        | `define` checks a tree with effect-domain's model (levels, markers, leaves, keyed and fact-scoped levels); `tables` and `views` derive its identity, version, keyed, fact and pointer tables and its fail-closed current-version views; `group` bundles them for `Database.make`. |
| `VersionChain`       | Per leaf `create`, `update`, `save` (a whole state, refining the node if need be), `delete`, `restore`, `restoreVersion`, `setPointer`, `head`, `load`, `stable`, `getVersion`, `versionAt`, `history` and `log`, each write in a savepoint.                                      |
| `OntologyTree`       | `make` derives the tree and tables of an effect-domain aggregate: a leaf per type, its columns inferred from the type's fields, and a `locale` level for a translated type; `views` derives their current-version views, typed from each type's fields.                           |
| `ModelTree`          | `make` turns a tree of fields annotated with [`effect-orm-model`](../model/README.md) into a `VersionTree`, so a models package can declare it without the ORM.                                                                                                                   |
| `InstanceRepository` | `layer` is an aggregate's `Repository` and `History` over such a tree, or one of your own: each accepted command a version, with its change.                                                                                                                                      |

See the [main README](../../README.md#versioned-content-trees-postgres) for an example.

Only this package depends on effect-domain; effect-orm's other packages never do.
