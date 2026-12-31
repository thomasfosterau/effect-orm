/**
 * A number written into SQL text. `Number` runs at run time as well, so a caller
 * that passes a string despite the types gets `NaN` in the statement, not SQL.
 */
export const numericLiteral = (count: number): string => String(Number(count));
