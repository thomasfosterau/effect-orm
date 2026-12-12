# @thomasfosterau/effect-orm-alchemy

[Alchemy](https://alchemy.run) resources and bindings for [`@thomasfosterau/effect-orm`](https://www.npmjs.com/package/@thomasfosterau/effect-orm), the counterpart of `@alchemy.run/drizzle`: a resource that turns a declared database into migration files on every deploy, and bindings that open a `Client` over Alchemy-managed databases.

```sh
npm install effect alchemy @thomasfosterau/effect-orm @thomasfosterau/effect-orm-alchemy
```

```ts
import * as EffectOrm from "@thomasfosterau/effect-orm-alchemy";

// In the stack: providers: Layer.mergeAll(EffectOrm.providers(), Neon.providers(), ...)
const schema = yield * EffectOrm.Schema("app-schema", { database: app }); // dialect: "postgres" by default
const branch = yield * Neon.Branch("app-branch", { project, migrations: schema });
```

`EffectOrm.Schema` writes drizzle-kit's v1 migration layout (`{out}/{timestamp}_{database}/migration.sql`), so any Alchemy database resource with a `migrations` prop (`Neon.Branch`, `Cloudflare.D1.Database`, `Fly.Postgres`, ...) applies it. `baseline: true` takes over a folder drizzle-kit has been migrating.

To keep the stack module free of the schema (Workers that import it for their bindings then never build it), pass the database as a module path or a thunk; it is loaded only at plan/deploy time:

```ts
EffectOrm.Schema("app-schema", { database: { module: "src/db.ts", export: "app" } });
EffectOrm.Schema("app-schema", { database: () => import("./src/db.ts").then((m) => m.app) });
```

At runtime, the bindings build a `Client` over Alchemy's deferred drivers. Import them from their subpaths, so their optional peer drivers stay out of other module graphs:

```ts
import { Postgres } from "@thomasfosterau/effect-orm-alchemy/Postgres"; // also /D1 and /LibSQL
const db = yield * Postgres(app, hyperdrive.connectionString, { client: { prepare: false } });
```

| Binding    | Driver (optional peer)                    |
| ---------- | ----------------------------------------- |
| `Postgres` | `@alchemy.run/sql` + `@effect/sql-pg`     |
| `D1`       | `@alchemy.run/cloudflare`                 |
| `LibSQL`   | `@alchemy.run/sql` + `@effect/sql-libsql` |

Full documentation: [the repository README](https://github.com/thomasfosterau/effect-orm#alchemy).

## License

MIT
