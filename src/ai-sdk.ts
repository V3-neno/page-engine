import { gateway, generateText, jsonSchema, Output } from "ai";
import type { Generate, GenerateResult, Role } from "./types.js";

type GenerateTextOptions = Parameters<typeof generateText>[0];

/** A model for one role, with provider-specific settings (reasoning effort and so on). */
export interface ModelSetting {
  /** An AI SDK model: a provider instance (`openai("…")`) or a gateway string ("provider/model") */
  model: GenerateTextOptions["model"];
  providerOptions?: GenerateTextOptions["providerOptions"];
}

/**
 * `default` is used for every role that has no setting of its own. Using a different model
 * for `check` than for `write` is worth it: a model checking its own kind of output shares
 * its blind spots.
 *
 * Roles: outline, write (first draft), rewrite (after a failed fact-check; reasoning helps
 * here), check, coverage, proofread.
 */
export type ModelSettings = { default: ModelSetting } & Partial<Record<Role, ModelSetting>>;

export interface AiSdkGeneratorOptions {
  /**
   * Ask for structured output on the steps that answer in JSON (outline, check, coverage,
   * proofread). On by default. A model that rejects it fails that call; turn this off for
   * such models and the engine parses the JSON out of the text instead.
   */
  structuredOutput?: boolean;
}

/** A `Generate` backed by the AI SDK's generateText. Calls run one at a time; the engine never overlaps them. */
export function aiSdkGenerator(models: ModelSettings, options: AiSdkGeneratorOptions = {}): Generate {
  const structured = options.structuredOutput ?? true;
  return async ({ role, instructions, prompt, schema, abortSignal }): Promise<GenerateResult> => {
    const setting = models[role] ?? models.default;
    const base = { model: setting.model, providerOptions: setting.providerOptions, instructions, prompt, abortSignal };
    const result =
      structured && schema
        ? await generateText({ ...base, output: Output.object({ schema: jsonSchema(schema) }) })
        : await generateText(base);
    let object: unknown;
    if (structured && schema) {
      try {
        object = result.output;
      } catch {
        // no parseable object: the engine falls back to the text
      }
    }
    const generationId = result.providerMetadata?.gateway?.generationId;
    return {
      text: result.text,
      object,
      usage: { inputTokens: result.usage.inputTokens ?? 0, outputTokens: result.usage.outputTokens ?? 0 },
      generationId: typeof generationId === "string" ? generationId : undefined,
    };
  };
}

/**
 * The exact cost in USD of calls made through the Vercel AI Gateway, by their generation ids
 * (`ComposeResult.generationIds`, `PublishedArticle.generationIds`). One lookup per id, a few
 * at a time; ids that can't be looked up (yet) are counted in `unknown`.
 */
export async function gatewayCost(ids: string[], concurrency = 4): Promise<{ usd: number; known: number; unknown: number }> {
  let usd = 0;
  let known = 0;
  let unknown = 0;
  const queue = [...ids];
  await Promise.all(
    Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
      for (let id = queue.shift(); id; id = queue.shift()) {
        try {
          const info = await gateway.getGenerationInfo({ id });
          usd += info.totalCost;
          known++;
        } catch {
          unknown++;
        }
      }
    }),
  );
  return { usd, known, unknown };
}
