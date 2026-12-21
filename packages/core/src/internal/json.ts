import * as Schema from "effect/Schema";

const JsonText = Schema.fromJsonString(Schema.Unknown);
const encode = Schema.encodeSync(JsonText);
const encodePretty = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown, { space: 2 }));
const decode = Schema.decodeSync(JsonText);

/** A value as JSON text, for SQL literals, stored state and messages. */
export const jsonText = (value: unknown): string => encode(value);

/** A value as indented JSON text, as files store it. */
export const prettyJsonText = (value: unknown): string => encodePretty(value);

/** JSON text as a value; throws on text that isn't JSON. */
export const parseJson = (text: string): unknown => decode(text);
