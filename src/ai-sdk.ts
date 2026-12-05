import { generateText } from "ai";
import type { Generate, Role } from "./types.js";

type GenerateTextOptions = Parameters<typeof generateText>[0];

/** A model for one role, with provider-specific settings (reasoning effort and so on). */
export interface ModelSetting {
  /** An AI SDK model: a provider instance (`openai("…")`) or a gateway string ("provider/model") */
  model: GenerateTextOptions["model"];
  providerOptions?: GenerateTextOptions["providerOptions"];
}

/**
 * `default` is used for every role that has no setting of its own. Using a different model
 * for `check` than for `write` is worth it: a model grading its own kind of output shares
 * its blind spots.
 *
 * Roles: outline, write (first draft), rewrite (after a failed fact-check; reasoning helps
 * here), check, proofread.
 */
export type ModelSettings = { default: ModelSetting } & Partial<Record<Role, ModelSetting>>;

/** A `Generate` backed by the AI SDK's generateText. Calls run one at a time; the engine never overlaps them. */
export function aiSdkGenerator(models: ModelSettings): Generate {
  return async ({ role, instructions, prompt, abortSignal }) => {
    const setting = models[role] ?? models.default;
    const { text } = await generateText({
      model: setting.model,
      providerOptions: setting.providerOptions,
      instructions,
      prompt,
      abortSignal,
    });
    return text;
  };
}
