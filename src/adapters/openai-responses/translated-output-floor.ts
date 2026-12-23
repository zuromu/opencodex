import type { OcxProviderConfig } from "../../types";
import { isOfficialOpenAiResponsesDestination } from "../../providers/openai-tiers-destination";

/** The documented minimum of max_output_tokens on the OpenAI Responses API. */
export const OPENAI_MIN_OUTPUT_TOKENS = 16;

/**
 * Raise an output limit from a client whose wire is translated to Responses, but that is too small for the OpenAI
 * API: Claude Messages `max_tokens` (#10161) or Chat Completions `max_tokens`/`max_completion_tokens` (#10174).
 * Claude Desktop asks for that little when it checks a model. A Responses client names the field itself, so its
 * value is not changed.
 */
export function openAiTranslatedOutputBudget(provider: OcxProviderConfig, budget: unknown): unknown {
  return provider.adapter === "openai-responses" && isOfficialOpenAiResponsesDestination(provider)
    && typeof budget === "number" && Number.isInteger(budget) && budget > 0 && budget < OPENAI_MIN_OUTPUT_TOKENS
    ? OPENAI_MIN_OUTPUT_TOKENS : budget;
}
