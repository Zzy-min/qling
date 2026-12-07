// Pure-TS LLM client, resolver, and preset subpath export (zero native ABI).
export {
  LlmHttpClient,
  ProviderHttpError,
  isGeminiModel,
  shouldUseAnthropicCacheControl,
  applyPromptCacheToPayload,
  type LlmChatOverrides,
  type LlmChatResponse,
  type LlmStreamCallbacks,
  type LlmClientOptions,
  type ProviderHttpErrorOptions,
} from "../providers/llm-client.js";

export {
  resolveActiveLlm,
  resolveLlmSettings,
  resolveProviderApiKey,
  endpointHost,
  normalizeLlmEndpoint,
  validateModelName,
  resolveTemporalTierSelection,
  type LlmFieldSource,
  type LlmFieldSources,
  type ResolveProviderApiKeyOptions,
  type ResolvedProviderApiKey,
  type ResolveLlmSettingsInput,
  type ResolvedLlmSettings,
  type TemporalTier,
  type TemporalTierPolicy,
  type TemporalTierInput,
  type TemporalTierSelection,
} from "../providers/resolve-llm.js";

export {
  listProviderPresets,
  getProviderPreset,
  resolveModelCandidates,
  lookupModelWindow,
  type ProviderPreset,
  type ModelWindowMeta,
} from "../providers/presets.js";
