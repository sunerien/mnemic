import { runEvaluation } from "./evaluation-cli.js";
import { salienceCurves, salienceCurvesCsv } from "./salience-curves.js";

await runEvaluation(salienceCurves, "INVALID_SALIENCE_CURVES", salienceCurvesCsv);
