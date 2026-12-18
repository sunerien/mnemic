import { MAX_INPUT_BYTES } from "./evaluation-cli.js";
import { compareMemoryBenchmarkMatrix } from "./memory-benchmark-ablation.js";

// Bound each record before decoding, even if stdin never sends a newline.
async function* submissions(): AsyncGenerator<unknown> {
  const line = Buffer.alloc(MAX_INPUT_BYTES);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  for await (const chunk of process.stdin) {
    const bytes = Buffer.from(chunk);
    let start = 0;
    while (start < bytes.length) {
      const newline = bytes.indexOf(10, start);
      const end = newline < 0 ? bytes.length : newline;
      if (size + end - start > line.length) throw Error("RECORD_TOO_LARGE");
      size += bytes.copy(line, size, start, end);
      if (newline < 0) break;
      yield JSON.parse(decoder.decode(line.subarray(0, size)));
      size = 0;
      start = end + 1;
    }
  }
  if (size) yield JSON.parse(decoder.decode(line.subarray(0, size)));
}

try {
  if (process.argv.length !== 2) throw Error("STDIN_ONLY");
  const report = await compareMemoryBenchmarkMatrix(submissions());
  process.stdout.write(JSON.stringify(report) + "\n");
} catch {
  process.stderr.write("INVALID_MEMORY_BENCHMARK_MATRIX\n");
  process.exitCode = 1;
}
