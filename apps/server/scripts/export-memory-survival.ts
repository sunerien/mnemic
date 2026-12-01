import { buildMemorySurvivalDataset } from "./memory-survival-dataset.js";

process.stdout.write(JSON.stringify(buildMemorySurvivalDataset(), null, 2) + "\n");
