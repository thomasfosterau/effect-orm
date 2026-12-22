---
"@thomasfosterau/effect-orm-pg": minor
---

`Function.Declaration`, `Function.make`, `Aggregate.make`, `Aggregate.Options`, `Operator.make`, `Operator.Options` and `Operator.Operator` mark a missing return, result or left operand type with `never` instead of `undefined`. Leaving the type out works as before. If you named the parameter yourself, write `never` where you wrote `undefined` (for example `Function.Declaration<Args, never>` for a function that returns nothing, or `Operator.Operator<never, R, T>` for a prefix operator).
