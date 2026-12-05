export { createEngine, Engine, ENGINE_VERSION, type EngineOptions, type ComposeOptions } from "./engine.js";
export { aiSdkGenerator, type ModelSetting, type ModelSettings } from "./ai-sdk.js";
export { DEFAULT_LIMITS, resolveLimits, type Limits } from "./limits.js";
export type * from "./types.js";

export type { LanguagePack } from "./language/types.js";
export { en } from "./language/en.js";
export { sv } from "./language/sv.js";

export { FileStore } from "./stores/file.js";
export { MemoryStore, MemoryPublisher } from "./stores/memory.js";
export { PostgresStore, postgresSchema, type SqlQuery, type PostgresStoreOptions } from "./stores/postgres.js";
export { MarkdownPublisher } from "./publishers/markdown.js";

export { PoliteFetcher, type PoliteFetcherOptions, type PoliteFetchResult, type DomainStore, type DomainRecord } from "./fetch/polite-fetch.js";
export { parseRobots, isPathAllowed, type RobotsRules } from "./fetch/robots.js";
export { extractMarkdown, DEFAULT_CONTENT_SELECTOR } from "./fetch/extract.js";
export { fileSource, urlSource } from "./sources/sources.js";

// The deterministic guards, for use on text from elsewhere
export {
  dedupeSentences,
  hasEmptyHeading,
  hasNumberedGap,
  lengthWithinSources,
  listsIntact,
  missingSourceLinks,
  tidyAfterRemoval,
} from "./guards/tidy.js";
export { applyCorrections, isSafeCorrection, type Correction } from "./guards/proofread-guard.js";
