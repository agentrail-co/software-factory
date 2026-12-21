import type { Provider, Usage } from "./types.ts";

export const ZERO_USAGE: Usage = { inputTokens: 0, outputTokens: 0, cacheTokens: 0 };

export function totalTokens(u: Usage): number {
  return u.inputTokens + u.outputTokens + u.cacheTokens;
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0;
}

/**
 * Reads a `usage` object from a response body or an SSE event. Returns undefined when the
 * value carries none. Field names follow the vendors' docs:
 * - Anthropic: `usage.{input_tokens, output_tokens, cache_creation_input_tokens, cache_read_input_tokens}`,
 *   in `message_start.message.usage` and `message_delta.usage` (cumulative) when streaming.
 * - OpenAI chat completions: `usage.{prompt_tokens, completion_tokens}`.
 * - OpenAI responses: `usage.{input_tokens, output_tokens}` inside `response.completed`.
 * - Gemini: `usageMetadata.{promptTokenCount, cachedContentTokenCount, candidatesTokenCount,
 *   toolUsePromptTokenCount, thoughtsTokenCount}`. See `geminiUsage`.
 */
export function extractUsage(provider: Provider, value: unknown): Usage | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const obj = value as Record<string, unknown>;
  if (provider === "gemini") return geminiUsage(pickObject(obj.usageMetadata));
  const candidate =
    pickObject(obj.usage) ??
    pickObject((obj.message as Record<string, unknown> | undefined)?.usage) ??
    pickObject((obj.response as Record<string, unknown> | undefined)?.usage);
  if (!candidate) return undefined;
  const cacheReadTokens = num(candidate.cache_read_input_tokens);
  const cacheWriteTokens = num(candidate.cache_creation_input_tokens);
  return {
    inputTokens: num(candidate.input_tokens) || num(candidate.prompt_tokens),
    outputTokens: num(candidate.output_tokens) || num(candidate.completion_tokens),
    cacheTokens: cacheWriteTokens + cacheReadTokens,
    ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
  };
}

function pickObject(v: unknown): Record<string, unknown> | undefined {
  return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : undefined;
}

/**
 * Gemini's `usageMetadata`, mapped onto `Usage` without charging a token twice.
 *
 * The vendor documents `promptTokenCount` as "the total effective prompt size meaning this
 * includes the number of tokens in the cached content", so the cached part is subtracted out of
 * the input and reported as cache-read instead: `totalTokens` adds `cacheTokens` back, and
 * `usageCostUsd` bills it at the cache-read rate. `totalTokenCount` is documented as
 * "prompt + tool-use prompt + thoughts + response candidates", which is why the tool-use prompt
 * counts as input and a thinking model's thoughts count as output. There is no cache-write
 * figure here: a Gemini context cache is created by a separate request.
 */
function geminiUsage(meta: Record<string, unknown> | undefined): Usage | undefined {
  if (!meta) return undefined;
  const prompt = num(meta.promptTokenCount);
  // Never more than the prompt it is part of, so the subtraction below cannot go negative.
  const cacheReadTokens = Math.min(num(meta.cachedContentTokenCount), prompt);
  return {
    inputTokens: prompt - cacheReadTokens + num(meta.toolUsePromptTokenCount),
    outputTokens: num(meta.candidatesTokenCount) + num(meta.thoughtsTokenCount),
    cacheTokens: cacheReadTokens,
    ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
  };
}

/**
 * Whether a streamed Gemini chunk is the one that stops the response. A candidate's
 * `finishReason` is documented as empty until "the model stopped generating tokens", except for
 * `CONTINUATION`, which means it stopped at a per-request token limit with the response "not yet
 * complete". Anything else is treated as the end.
 */
function geminiFinished(event: unknown): boolean {
  const candidates = (event as { candidates?: unknown }).candidates;
  if (!Array.isArray(candidates)) return false;
  return candidates.some((c) => {
    const reason = pickObject(c)?.finishReason;
    return typeof reason === "string" && reason !== "" && reason !== "CONTINUATION";
  });
}

/** Vendors report cumulative counts, so the largest value seen for each field is the total. */
export function mergeUsage(a: Usage, b: Usage): Usage {
  const cacheReadTokens = Math.max(a.cacheReadTokens ?? 0, b.cacheReadTokens ?? 0);
  const cacheWriteTokens = Math.max(a.cacheWriteTokens ?? 0, b.cacheWriteTokens ?? 0);
  return {
    inputTokens: Math.max(a.inputTokens, b.inputTokens),
    outputTokens: Math.max(a.outputTokens, b.outputTokens),
    cacheTokens: Math.max(a.cacheTokens, b.cacheTokens),
    ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
  };
}

/** Watches SSE bytes as they pass and keeps the running usage. It never changes the bytes. */
export class SseUsageTracker {
  usage: Usage = ZERO_USAGE;
  /**
   * True once the provider's closing usage report has passed: Anthropic's `message_delta`
   * (`message_start` only carries the input count and a placeholder for output), or any usage
   * object from OpenAI, which reports once at the end. Until then `usage` is a lower bound.
   *
   * Gemini publishes no guarantee about which streamed chunks carry `usageMetadata`, so a chunk
   * counts as closing only when it also carries a finish reason. Where it never does, the figure
   * stays a lower bound and the caller charges the request's reservation instead, which can
   * overcharge but never undercharges.
   */
  final = false;
  #provider: Provider;
  #decoder = new TextDecoder();
  #buffer = "";
  #dataLines: string[] = [];
  #skipLf = false;

  constructor(provider: Provider) {
    this.#provider = provider;
  }

  push(chunk: Uint8Array): void {
    let text = this.#decoder.decode(chunk, { stream: true });
    if (text === "") return;
    // CR already ended the line in the previous chunk. A following LF is
    // part of the same CRLF ending, not an empty line that dispatches an event.
    if (this.#skipLf && text.startsWith("\n")) text = text.slice(1);
    this.#skipLf = text.endsWith("\r");

    let start = 0;
    for (const ending of text.matchAll(/\r\n|\r|\n/g)) {
      this.#line(this.#buffer + text.slice(start, ending.index));
      this.#buffer = "";
      start = ending.index + ending[0].length;
    }
    this.#buffer += text.slice(start);
  }

  #line(line: string): void {
    // SSE data fields belong to one event until a blank line. Join them
    // with LF before parsing JSON (HTML standard, parsing an event stream).
    if (line === "") {
      const data = this.#dataLines.join("\n");
      this.#dataLines = [];
      this.#event(data);
    } else if (line === "data") {
      this.#dataLines.push("");
    } else if (line.startsWith("data:")) {
      const value = line.slice(5);
      this.#dataLines.push(value.startsWith(" ") ? value.slice(1) : value);
    }
  }

  #event(data: string): void {
    if (data.trim() === "" || data.trim() === "[DONE]") return;
    try {
      const event: unknown = JSON.parse(data);
      const u = extractUsage(this.#provider, event);
      if (!u) return;
      this.usage = mergeUsage(this.usage, u);
      const type = (event as { type?: unknown }).type;
      if (this.#provider === "gemini") {
        if (geminiFinished(event)) this.final = true;
      } else if (this.#provider !== "anthropic" || type === "message_delta") {
        this.final = true;
      }
    } catch {
      // Not JSON: ignore. The bytes still reach the client unchanged.
    }
  }
}
