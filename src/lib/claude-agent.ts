import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  query as sdkQuery,
  type EffortLevel,
  type Options,
  type SDKAssistantMessageError,
  type SDKMessage,
  type SDKResultMessage
} from "@anthropic-ai/claude-agent-sdk";
import type { Usage } from "@openai/codex-sdk";
import type { CodexReviewReasoningEffort } from "./codex-review-settings";

/** Built-in Claude Code tools a run may use inside the repository checkout. */
const REPOSITORY_TOOLS = ["Read", "Grep", "Glob", "Bash"];
/** Built-in web tools, enabled by REVIEW_WEB_TOOLS like the direct-call engine's fetch/search tools. */
const WEB_TOOLS = ["WebSearch", "WebFetch"];
const DEFAULT_MAX_TURNS = 30;
const TOOL_INPUT_PREVIEW_CHARS = 500;
const TOOL_OUTPUT_PREVIEW_CHARS = 2_000;
const TOOL_OUTPUT_PREVIEW_LINES = 40;
const STDERR_TAIL_CHARS = 2_000;
const MIN_SECRET_LENGTH = 8;
const CLAUDE_SECRET_PATTERN = /sk-ant-[A-Za-z0-9_-]{6,}/g;

/**
 * Variables forwarded to the Claude Code process. `options.env` REPLACES the
 * subprocess environment, so server secrets from `.env` (GitLab OAuth secret,
 * encryption key, database URL) never reach the agent or the commands it runs.
 */
const PASSTHROUGH_ENV = [
  "PATH",
  "HOME",
  "USER",
  "SHELL",
  "LANG",
  "LC_ALL",
  "TZ",
  "TMPDIR",
  "GOCACHE",
  "GOMODCACHE",
  "GOLANGCI_LINT_CACHE",
  "GOPATH",
  "GOFLAGS",
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "NO_PROXY",
  "https_proxy",
  "http_proxy",
  "no_proxy",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR"
] as const;

const ASSISTANT_ERROR_HINTS: Partial<Record<SDKAssistantMessageError, string>> = {
  rate_limit: "Claude 구독 사용 한도에 도달했습니다",
  authentication_failed: "Claude 토큰 인증에 실패했습니다. 토큰이 만료되거나 폐기되지 않았는지 확인하세요",
  billing_error: "Claude 플랜 또는 결제 상태를 확인하세요",
  model_not_found: "현재 플랜에서 사용할 수 없는 모델입니다",
  overloaded: "Claude 서버가 일시적으로 과부하 상태입니다"
};

export type ClaudeQuery = typeof sdkQuery;

export type ClaudeRuntimeBaseOptions = {
  /** Native Claude Code binary; the SDK resolves its bundled binary when unset. */
  claudeBin?: string;
  /** Isolated config directory for the Claude Code process. */
  claudeConfigDir?: string;
  /** Test seam that replaces the SDK `query` function. */
  queryFn?: ClaudeQuery;
};

export type ClaudeAgentRuntime = { model: string; oauthToken: string };

export type ClaudeToolEvent = {
  tool: string;
  /** Command or target of the tool call, shown in the review timeline. */
  input: string;
  status: "completed" | "failed";
  outputPreview: string;
};

export type RunClaudeAgentOptions = {
  base: ClaudeRuntimeBaseOptions;
  runtime: ClaudeAgentRuntime;
  system: string;
  user: string;
  /** JSON schema enforced through structured output; null returns the final text. */
  outputSchema: Record<string, unknown> | null;
  /** Repository checkout the tools run in; null runs without repository tools. */
  workspace: string | null;
  effort: EffortLevel;
  maxTurns?: number;
  webTools?: boolean;
  onToolEvent?: (event: ClaudeToolEvent) => Promise<void> | void;
  signal?: AbortSignal;
};

export type ClaudeAgentResult = {
  raw: string;
  usage: Usage;
  /** The SDK's client-side cost estimate in USD; informational on a subscription. */
  costUsd: number | null;
  numTurns: number;
};

class ClaudeAgentError extends Error {}

type RunOutcome = {
  result: SDKResultMessage | null;
  assistantError: SDKAssistantMessageError | null;
};

/**
 * Runs one Claude Agent SDK query with the read-only review setup: only the
 * listed tools, no prompts (anything else is denied), no filesystem settings
 * from the checked-out branch, and a minimal environment that carries the
 * subscription token but no server secrets.
 */
export async function runClaudeAgent(opts: RunClaudeAgentOptions): Promise<ClaudeAgentResult> {
  opts.signal?.throwIfAborted();
  const secrets = [opts.runtime.oauthToken];
  if (opts.base.claudeConfigDir) await mkdir(opts.base.claudeConfigDir, { recursive: true });
  const scratchDir = opts.workspace === null ? await mkdtemp(join(tmpdir(), "claude-agent-")) : null;
  const cwd = opts.workspace ?? scratchDir ?? undefined;
  const tools = selectTools(opts.workspace !== null, opts.webTools ?? false);
  const abort = linkAbort(opts.signal);
  let stderrTail = "";

  const options: Options = {
    model: opts.runtime.model,
    cwd,
    systemPrompt: opts.system,
    tools,
    allowedTools: tools,
    // Deny anything not pre-approved above instead of prompting; nobody is there to answer.
    permissionMode: "dontAsk",
    // Never load .claude/ settings, hooks, CLAUDE.md or .mcp.json from the checked-out branch.
    settingSources: [],
    strictMcpConfig: true,
    persistSession: false,
    effort: opts.effort,
    maxTurns: opts.maxTurns ?? DEFAULT_MAX_TURNS,
    env: buildClaudeEnv(opts.base, opts.runtime.oauthToken),
    abortController: abort.controller,
    stderr: (data) => {
      stderrTail = (stderrTail + data).slice(-STDERR_TAIL_CHARS);
    },
    ...(opts.outputSchema ? { outputFormat: { type: "json_schema" as const, schema: opts.outputSchema } } : {}),
    ...(opts.base.claudeBin ? { pathToClaudeCodeExecutable: opts.base.claudeBin } : {})
  };

  try {
    const run = (opts.base.queryFn ?? sdkQuery)({ prompt: opts.user, options });
    const outcome = await consumeMessages(run, secrets, opts.onToolEvent);
    return finish(outcome, opts.outputSchema !== null, secrets);
  } catch (error) {
    if (opts.signal?.aborted || error instanceof ClaudeAgentError) throw error;
    throw new ClaudeAgentError(redactSecrets(describeFailure(error, stderrTail), secrets));
  } finally {
    abort.dispose();
    if (scratchDir) await rm(scratchDir, { recursive: true, force: true });
  }
}

/** Maps the app's reasoning effort onto Claude effort levels (Claude has no "minimal"). */
export function toClaudeEffort(effort: CodexReviewReasoningEffort): EffortLevel {
  return effort === "minimal" ? "low" : effort;
}

/** Builds the Claude Code process environment from an allowlist plus the subscription token. */
export function buildClaudeEnv(
  base: ClaudeRuntimeBaseOptions,
  oauthToken: string,
  source: Record<string, string | undefined> = process.env
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of PASSTHROUGH_ENV) {
    const value = source[key];
    if (value) env[key] = value;
  }
  env.CLAUDE_CODE_OAUTH_TOKEN = oauthToken;
  if (base.claudeConfigDir) env.CLAUDE_CONFIG_DIR = base.claudeConfigDir;
  // CLAUDE_CODE_SUBPROCESS_ENV_SCRUB is deliberately not set: on Linux it needs
  // bubblewrap, which the Docker image lacks (and Docker usually blocks the user
  // namespaces it needs), so Claude Code would refuse to start. The allowlist
  // above keeps server secrets out; published output masks the token instead.
  env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = "1";
  env.DISABLE_AUTOUPDATER = "1";
  return env;
}

/** Masks Anthropic credentials (and the exact secrets given) before text leaves the agent. */
export function redactSecrets(value: string, secrets: readonly string[] = []): string {
  let redacted = value;
  for (const secret of secrets) {
    if (secret.length >= MIN_SECRET_LENGTH) redacted = redacted.split(secret).join("<redacted>");
  }
  return redacted.replace(CLAUDE_SECRET_PATTERN, "sk-ant-<redacted>");
}

/** Review-timeline event for one Claude tool call, shaped like the other engines' tool events. */
export function claudeToolEventRecord(event: ClaudeToolEvent) {
  return {
    level: event.status === "failed" ? ("warn" as const) : ("info" as const),
    step: "codex_tool_used" as const,
    message: "AI provider used a repository tool.",
    metadata: {
      tool: event.tool,
      command: event.input,
      status: event.status,
      outputPreview: event.outputPreview
    }
  };
}

/** Usage metadata in the field names the review meta summary already reads. */
export function claudeUsageMetadata(usage: Usage, costUsd: number | null): Record<string, unknown> {
  return {
    inputTokens: usage.input_tokens,
    cachedInputTokens: usage.cached_input_tokens,
    outputTokens: usage.output_tokens,
    reasoningOutputTokens: usage.reasoning_output_tokens,
    totalTokens: usage.input_tokens + usage.output_tokens,
    estimatedCostUsd: costUsd
  };
}

async function consumeMessages(
  run: AsyncIterable<SDKMessage>,
  secrets: readonly string[],
  onToolEvent: RunClaudeAgentOptions["onToolEvent"]
): Promise<RunOutcome> {
  const pendingTools = new Map<string, { tool: string; input: string }>();
  let result: SDKResultMessage | null = null;
  let assistantError: SDKAssistantMessageError | null = null;

  for await (const message of run) {
    if (message.type === "assistant") {
      if (message.error) assistantError = message.error;
      for (const block of message.message.content) {
        if (block.type === "tool_use") {
          pendingTools.set(block.id, { tool: block.name, input: summarizeToolInput(block.name, block.input, secrets) });
        }
      }
    } else if (message.type === "user") {
      const content = message.message.content;
      if (!Array.isArray(content)) continue;
      for (const block of content) {
        if (block.type !== "tool_result") continue;
        const call = pendingTools.get(block.tool_use_id);
        if (!call) continue;
        pendingTools.delete(block.tool_use_id);
        await onToolEvent?.({
          ...call,
          status: block.is_error ? "failed" : "completed",
          outputPreview: previewOutput(toolResultText(block.content), secrets)
        });
      }
    } else if (message.type === "result") {
      result = message;
    }
  }

  return { result, assistantError };
}

function finish(outcome: RunOutcome, structured: boolean, secrets: readonly string[]): ClaudeAgentResult {
  const { result, assistantError } = outcome;
  if (!result) {
    throw new ClaudeAgentError(redactSecrets(failureMessage("Claude agent finished without a result", assistantError), secrets));
  }
  if (result.subtype !== "success") {
    const detail = result.errors.length > 0 ? `: ${result.errors.join("; ")}` : "";
    throw new ClaudeAgentError(
      redactSecrets(failureMessage(`Claude agent stopped (${result.subtype})${detail}`, assistantError), secrets)
    );
  }
  if (result.is_error) {
    throw new ClaudeAgentError(redactSecrets(failureMessage(`Claude request failed: ${result.result}`, assistantError), secrets));
  }

  const raw = redactSecrets(structured ? structuredText(result.structured_output) : result.result, secrets).trim();
  if (!raw) throw new ClaudeAgentError("Claude agent returned an empty response");
  return {
    raw,
    usage: toCodexUsage(result),
    costUsd: Number.isFinite(result.total_cost_usd) ? result.total_cost_usd : null,
    numTurns: result.num_turns
  };
}

function structuredText(value: unknown): string {
  if (value === undefined || value === null) throw new ClaudeAgentError("Claude agent returned no structured output");
  return typeof value === "string" ? value : JSON.stringify(value);
}

function failureMessage(message: string, assistantError: SDKAssistantMessageError | null): string {
  if (!assistantError) return message;
  const hint = ASSISTANT_ERROR_HINTS[assistantError];
  return hint ? `${hint} (${assistantError}). ${message}` : `${message} (${assistantError})`;
}

/**
 * Converts Claude usage to the Codex `Usage` shape the rest of the app stores.
 * Claude reports cache reads and writes apart from `input_tokens`; Codex counts
 * cached tokens inside its input total, so they are added back in and also
 * reported on their own as cache reads and cache writes.
 */
function toCodexUsage(result: SDKResultMessage): Usage {
  const models = Object.values(result.modelUsage ?? {});
  if (models.length > 0) {
    const totals = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, thinking: 0 };
    for (const model of models) {
      totals.input += model.inputTokens + model.cacheReadInputTokens + model.cacheCreationInputTokens;
      totals.cacheRead += model.cacheReadInputTokens;
      totals.cacheWrite += model.cacheCreationInputTokens;
      totals.output += model.outputTokens;
      totals.thinking += model.thinkingTokens ?? 0;
    }
    return {
      input_tokens: totals.input,
      cached_input_tokens: totals.cacheRead,
      cache_write_input_tokens: totals.cacheWrite,
      output_tokens: totals.output,
      reasoning_output_tokens: totals.thinking
    };
  }
  const usage = result.usage;
  return {
    input_tokens: usage.input_tokens + usage.cache_read_input_tokens + usage.cache_creation_input_tokens,
    cached_input_tokens: usage.cache_read_input_tokens,
    cache_write_input_tokens: usage.cache_creation_input_tokens,
    output_tokens: usage.output_tokens,
    reasoning_output_tokens: 0
  };
}

function selectTools(hasWorkspace: boolean, webTools: boolean): string[] {
  return [...(hasWorkspace ? REPOSITORY_TOOLS : []), ...(webTools ? WEB_TOOLS : [])];
}

function linkAbort(signal?: AbortSignal): { controller: AbortController; dispose: () => void } {
  const controller = new AbortController();
  if (!signal) return { controller, dispose: () => {} };
  if (signal.aborted) {
    controller.abort(signal.reason);
    return { controller, dispose: () => {} };
  }
  const onAbort = () => controller.abort(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  return { controller, dispose: () => signal.removeEventListener("abort", onAbort) };
}

function summarizeToolInput(name: string, input: unknown, secrets: readonly string[]): string {
  const record = isRecord(input) ? input : {};
  const text = (key: string): string => (typeof record[key] === "string" ? (record[key] as string) : "");
  const where = text("path") ? ` in ${text("path")}` : "";
  let summary: string;
  switch (name) {
    case "Bash":
      summary = text("command");
      break;
    case "Read":
      summary = `Read ${text("file_path")}`;
      break;
    case "Grep":
      summary = `Grep ${JSON.stringify(text("pattern"))}${where}`;
      break;
    case "Glob":
      summary = `Glob ${text("pattern")}${where}`;
      break;
    case "WebFetch":
      summary = `WebFetch ${text("url")}`;
      break;
    case "WebSearch":
      summary = `WebSearch ${text("query")}`;
      break;
    default:
      summary = `${name} ${safeJson(input)}`;
  }
  return truncate(redactSecrets(summary, secrets), TOOL_INPUT_PREVIEW_CHARS);
}

function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (isRecord(part) && typeof part.text === "string" ? part.text : ""))
    .filter(Boolean)
    .join("\n");
}

function previewOutput(output: string, secrets: readonly string[]): string {
  const lines = redactSecrets(output, secrets).split(/\r?\n/);
  const limited = lines.slice(0, TOOL_OUTPUT_PREVIEW_LINES).join("\n");
  const truncated = lines.length > TOOL_OUTPUT_PREVIEW_LINES || limited.length > TOOL_OUTPUT_PREVIEW_CHARS;
  const text = limited.slice(0, TOOL_OUTPUT_PREVIEW_CHARS);
  return truncated ? `${text}\n…(truncated)` : text;
}

function describeFailure(error: unknown, stderrTail: string): string {
  const message = error instanceof Error ? error.message : String(error);
  const tail = stderrTail.trim();
  return tail ? `${message}\n${tail.slice(-500)}` : message;
}

function truncate(value: string, maxChars: number): string {
  return value.length <= maxChars ? value : `${value.slice(0, maxChars)}…`;
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
