# @thomasfosterau/effect-orm-planetscale

[PlanetScale Postgres](https://planetscale.com/docs/postgres) for [`@thomasfosterau/effect-orm`](https://www.npmjs.com/package/@thomasfosterau/effect-orm): the roles you declare become the privileges of the credentials PlanetScale issues, branches are created and migrated from the declaration, reads reach replicas through the `Client`, and statements carry query tags for Insights. (Vitess/MySQL databases are not supported yet.)

```sh
npm install effect @effect/sql-pg @thomasfosterau/effect-orm @thomasfosterau/effect-orm-pg @thomasfosterau/effect-orm-planetscale
```

```ts
import { Role } from "@thomasfosterau/effect-orm-pg";
import { Branch, Connection, Credentials, QueryTags } from "@thomasfosterau/effect-orm-planetscale";

const writer = Role.make("app_writer");
const app = Database.make("app", {
  users,
  posts,
  writePosts: Role.grant(writer, ["SELECT", "INSERT", "UPDATE", "DELETE"], [posts]),
});

yield * Branch.migrate({ database: "app", branch: "main" }, app);
const creds =
  yield *
  Credentials.create({ database: "app", branch: "main" }, { roles: [writer], ttl: "30 days" });

const DbLive = Db.layer({ app: Connection.config(creds, { replicas: true, pooled: true }) });
const program = main.pipe(Effect.provide(QueryTags.layer({ app: "web" }))); // /*app='web'*/
// Api.layerConfig reads PLANETSCALE_ORGANIZATION and PLANETSCALE_SERVICE_TOKEN
```

| Module              | What it does                                                                         |
| ------------------- | ------------------------------------------------------------------------------------ |
| `Api`               | Service-token client for branches, roles and branch changes                          |
| `Credentials`       | Login roles granted your declared roles; short-lived admin credentials               |
| `Branch`            | Create, migrate and preview branches                                                 |
| `Connection`        | `Db.layer` entries for the primary (PgBouncer when `pooled`) and replicas            |
| `QueryTags`         | SQLCommenter tags on every statement, for PlanetScale Insights                       |
| `ClusterExtensions` | Enable the cluster-level extensions a database declares                              |
| `Connector`         | How connections are opened (`@effect/sql-pg` with verified TLS); replace it in tests |

Full documentation: [the repository README](https://github.com/thomasfosterau/effect-orm#planetscale).

## License

MIT
