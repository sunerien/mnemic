export const MAX_INPUT_BYTES = 8 * 1024 * 1024;

export async function readEvaluationInput(): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > MAX_INPUT_BYTES) throw new Error("Evaluation exceeds the input limit");
    chunks.push(bytes);
  }
  const input = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size));
  return JSON.parse(input);
}

export async function runEvaluation<T extends object>(
  score: (input: unknown) => T | Promise<T>,
  errorCode: string,
  csv?: (report: T) => string,
) {
  try {
    const args = process.argv.slice(2);
    if (csv && args.length && (args.length !== 1 || args[0] !== "--csv")) {
      throw new Error("Invalid evaluation format");
    }
    const report = await score(await readEvaluationInput());
    process.stdout.write(csv && args.length ? csv(report) : JSON.stringify(report) + "\n");
  } catch {
    process.stderr.write(errorCode + "\n");
    process.exitCode = 1;
  }
}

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

export async function runEvaluationMatrix(
  compare: (inputs: AsyncIterable<unknown>) => Promise<object>,
  errorCode: string,
) {
  try {
    if (process.argv.length !== 2) throw Error("STDIN_ONLY");
    const report = await compare(submissions());
    process.stdout.write(JSON.stringify(report) + "\n");
  } catch {
    process.stderr.write(errorCode + "\n");
    process.exitCode = 1;
  }
}
