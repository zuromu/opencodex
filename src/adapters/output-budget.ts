import type { OcxProviderConfig } from "../types";
import { effectiveAzureOutputBudget } from "./azure";
import { openAiTranslatedOutputBudget } from "./openai-responses/translated-output-floor";

/** The output limit that this destination is sent, shared by the spend reservation before dispatch. */
export function effectiveOutputBudget(provider: OcxProviderConfig, budget: unknown, translatedInbound: boolean): unknown {
  return effectiveAzureOutputBudget(provider, translatedInbound ? openAiTranslatedOutputBudget(provider, budget) : budget);
}
