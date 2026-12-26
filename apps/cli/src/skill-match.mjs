import { parentPort, workerData } from "node:worker_threads";

// Run only the declared patterns. No workspace modules, hooks or dynamic code.
const { rules, text } = workerData;
const lower = text.toLowerCase();
parentPort.postMessage(
  rules.findIndex(
    ({ keywords, regex }) =>
      keywords.some((word) => lower.includes(word.toLowerCase())) ||
      regex.some((pattern) => new RegExp(pattern, "iu").test(text)),
  ),
);
