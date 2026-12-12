# @thomasfosterau/effect-orm-domain

The [effect-domain](https://github.com/thomasfosterau/effect-domain) adapter for [`@thomasfosterau/effect-orm`](https://www.npmjs.com/package/@thomasfosterau/effect-orm): it stores effect-domain's versioned content trees on Postgres.

```sh
npm install effect @thomasfosterau/effect-domain @thomasfosterau/effect-orm @thomasfosterau/effect-orm-pg @thomasfosterau/effect-orm-domain
```

| Module         | What it does                                                                                                                                                                                                                                                                      |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `VersionTree`  | `define` checks a tree with effect-domain's model (levels, markers, leaves, keyed and fact-scoped levels); `tables` and `views` derive its identity, version, keyed, fact and pointer tables and its fail-closed current-version views; `group` bundles them for `Database.make`. |
| `VersionChain` | Per leaf `create`, `update`, `delete`, `restore`, `restoreVersion`, `setPointer`, `head`, `load`, `getVersion` and `history`, each write in a savepoint.                                                                                                                          |

See the [main README](../../README.md#versioned-content-trees-postgres) for an example.

Only this package depends on effect-domain; effect-orm's other packages never do.
