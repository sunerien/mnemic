import { createHash } from "node:crypto";
import { Tokenizer } from "@huggingface/tokenizers";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readJsonObject(path: string, maxBytes: number) {
  // Nonblocking open lets us reject FIFOs and other non-regular files without hanging startup.
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size < 1 || stat.size > maxBytes) throw Error();
    // Allow one extra byte to detect growth since fstat without an unbounded read.
    const data = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < data.length) {
      const n = readSync(fd, data, offset, data.length - offset, offset);
      if (n === 0) break;
      offset += n;
    }
    if (offset !== stat.size) throw Error();
    const json: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(0, offset)),
    );
    if (!isJsonObject(json)) throw Error();
    return { json, bytes: data.subarray(0, offset) };
  } finally {
    closeSync(fd);
  }
}

// Tokenizers.js can warn and skip an unknown pattern instead of rejecting it.
function validatePatterns(data: Record<string, unknown>) {
  const pending = [data.normalizer, data.pre_tokenizer, data.decoder];
  while (pending.length) {
    const component = pending.pop();
    if (!isJsonObject(component)) continue;
    if (component.type === "Replace" || component.type === "Split") {
      const pattern = component.pattern;
      if (
        !isJsonObject(pattern) ||
        Object.keys(pattern).length !== 1 ||
        (typeof pattern.Regex !== "string" && typeof pattern.String !== "string")
      )
        throw Error();
    }
    if (component.type === "Sequence") {
      for (const key of ["normalizers", "pretokenizers", "decoders"]) {
        const children = component[key];
        if (Array.isArray(children)) for (const child of children) pending.push(child);
      }
    }
  }
}

function readTokenizer(tokenizerFile: string, tokenizerConfigFile: string) {
  const model = readJsonObject(tokenizerFile, 32 * 1024 * 1024);
  validatePatterns(model.json);
  const config = readJsonObject(tokenizerConfigFile, 1024 * 1024);
  const tokenizer = new Tokenizer(model.json, config.json);
  const count = (text: string): number =>
    tokenizer.tokenize(text, { add_special_tokens: false }).length;
  return { count, modelBytes: model.bytes, configBytes: config.bytes };
}

/** Loads trusted local assets once. The budget covers the memory block without sequence framing. */
export function loadLocalTokenizer(tokenizerFile: string, tokenizerConfigFile: string) {
  return readTokenizer(tokenizerFile, tokenizerConfigFile).count;
}

/** Only evaluations need digests. Hash the bytes actually parsed, without reopening either path. */
export function loadIdentifiedLocalTokenizer(tokenizerFile: string, tokenizerConfigFile: string) {
  const { count, modelBytes, configBytes } = readTokenizer(tokenizerFile, tokenizerConfigFile);
  return {
    count,
    tokenizerSha256: createHash("sha256").update(modelBytes).digest("hex"),
    tokenizerConfigSha256: createHash("sha256").update(configBytes).digest("hex"),
  };
}
