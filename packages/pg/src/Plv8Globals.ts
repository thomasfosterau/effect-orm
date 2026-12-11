/**
 * Web globals PL/v8 does not have, for bundles that use them: `Plv8.file`
 * injects these where a bundle refers to the global and the global is
 * missing (Effect's modules create a `TextEncoder` as they load). They
 * defer to the real global when there is one.
 */

const encode = (input: string): Uint8Array => {
  const out: Array<number> = [];
  for (const char of input) {
    let c = char.codePointAt(0)!;
    // A lone surrogate encodes as U+FFFD, as TextEncoder does.
    if (c >= 0xd800 && c <= 0xdfff) c = 0xfffd;
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
    else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    else
      out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
  }
  return new Uint8Array(out);
};

const decode = (bytes: Uint8Array): string => {
  let out = "";
  let i = 0;
  while (i < bytes.length) {
    const b = bytes[i]!;
    const extra =
      b < 0x80 ? 0 : b >= 0xf8 ? -1 : b >= 0xf0 ? 3 : b >= 0xe0 ? 2 : b >= 0xc0 ? 1 : -1;
    let valid = extra >= 0 && i + extra < bytes.length;
    for (let k = 1; valid && k <= extra; k++) valid = (bytes[i + k]! & 0xc0) === 0x80;
    if (!valid) {
      out += "\ufffd";
      i++;
      continue;
    }
    let c = extra === 0 ? b : b & (0x3f >> extra);
    for (let k = 1; k <= extra; k++) c = (c << 6) | (bytes[i + k]! & 63);
    out += String.fromCodePoint(c);
    i += extra + 1;
  }
  return out;
};

class Utf8Encoder {
  readonly encoding = "utf-8";
  encode(input = ""): Uint8Array {
    return encode(input);
  }
  encodeInto(input: string, dest: Uint8Array): { read: number; written: number } {
    const bytes = encode(input);
    const written = Math.min(bytes.length, dest.length);
    dest.set(bytes.subarray(0, written));
    return { read: input.length, written };
  }
}

class Utf8Decoder {
  readonly encoding = "utf-8";
  readonly fatal = false;
  readonly ignoreBOM = false;
  decode(input?: ArrayBuffer | ArrayBufferView): string {
    if (input === undefined) return "";
    const bytes = ArrayBuffer.isView(input)
      ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
      : new Uint8Array(input);
    return decode(bytes);
  }
}

const pick = <T>(name: "TextEncoder" | "TextDecoder", fallback: unknown): T =>
  ((globalThis as Record<string, unknown>)[name] ?? fallback) as T;

export const TextEncoder: typeof globalThis.TextEncoder = /* @__PURE__ */ pick(
  "TextEncoder",
  Utf8Encoder,
);
export const TextDecoder: typeof globalThis.TextDecoder = /* @__PURE__ */ pick(
  "TextDecoder",
  Utf8Decoder,
);
