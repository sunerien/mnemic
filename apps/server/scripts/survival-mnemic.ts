import { runMnemicReplay, type ReplayDependencies } from "./mnemic-replay.js";
import { survivalMnemicOptions } from "./survival-pair-options.js";

export async function runSurvivalMnemic(input: unknown, dependencies: ReplayDependencies) {
  const options = survivalMnemicOptions.parse(input);
  return runMnemicReplay("SURVIVAL", options, dependencies);
}
