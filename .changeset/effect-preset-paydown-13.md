---
"@thomasfosterau/effect-orm-planetscale": minor
---

`PlanetScaleError.status` and `PlanetScaleError.code` are now `Option`s: `none` when the failure happened before a response (a transport or decode error) or the body carried no code. `Option.getOrUndefined(error.status)` gives the old value. `ApiClient.request`'s `query` takes only strings; leave a key out rather than passing `undefined`.
