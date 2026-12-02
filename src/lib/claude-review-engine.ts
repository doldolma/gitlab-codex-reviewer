import {
  claudeToolEventRecord,
  claudeUsageMetadata,
  runClaudeAgent,
  toClaudeEffort,
  type ClaudeRuntimeBaseOptions
} from "./claude-agent";
import { defaultRuntimeSettings, type CodexReviewRuntimeSettings } from "./codex-review-settings";
import { splitPrompt } from "./openai-compatible-agent";
import {
  REVIEW_OUTPUT_SCHEMA,
  buildReviewPrompt,
  parseStructuredReview,
  renderReviewMarkdown,
  shouldTreatAsFindings,
  type ReviewPromptInput
} from "./prompts";
import type { ReviewEngineEvent, ReviewResult, Reviewer } from "./review-engine";

const MARKDOWN_PREVIEW_CHARS = 1500;
const REVIEW_MAX_TURNS = 40;

export type ClaudeEngineOptions = ClaudeRuntimeBaseOptions & {
  webTools?: boolean;
  maxTurns?: number;
};

/** Runs the review prompt through the Claude Agent SDK with read-only repository tools. */
export class ClaudeReviewEngine implements Reviewer {
  constructor(private readonly options: ClaudeEngineOptions = {}) {}

  async review(
    input: ReviewPromptInput,
    onEvent?: (event: ReviewEngineEvent) => Promise<void> | void,
    settings?: CodexReviewRuntimeSettings,
    options: { signal?: AbortSignal } = {}
  ): Promise<ReviewResult> {
    const runtime = settings ?? defaultRuntimeSettings();
    if (runtime.provider !== "claude") {
      throw new Error("ClaudeReviewEngine requires the claude provider");
    }

    const { system, user } = splitPrompt(buildReviewPrompt(input));
    const { raw, usage, costUsd } = await runClaudeAgent({
      base: this.options,
      runtime: { model: runtime.model, oauthToken: runtime.oauthToken },
      system,
      user,
      outputSchema: REVIEW_OUTPUT_SCHEMA,
      workspace: input.workingDirectory ?? null,
      effort: toClaudeEffort(runtime.reasoningEffort),
      maxTurns: this.options.maxTurns ?? REVIEW_MAX_TURNS,
      webTools: this.options.webTools,
      onToolEvent: (event) => emit(onEvent, claudeToolEventRecord(event)),
      signal: options.signal
    });

    const structured = parseStructuredReview(raw);
    const markdown = renderReviewMarkdown(structured);
    const hasFindings = shouldTreatAsFindings(structured);

    await emit(onEvent, {
      level: "info",
      step: "codex_message",
      message: "AI provider produced final review response.",
      metadata: {
        responseBytes: Buffer.byteLength(raw, "utf8"),
        markdownPreview: truncate(markdown, MARKDOWN_PREVIEW_CHARS),
        assessment: structured.assessment,
        issueCount: structured.criticalIssues.length + structured.potentialIssues.length,
        hasFindings,
        provider: runtime.provider,
        providerLabel: runtime.providerLabel
      }
    });
    await emit(onEvent, {
      level: "info",
      step: "codex_usage",
      message: "AI provider turn usage recorded.",
      metadata: {
        ...claudeUsageMetadata(usage, costUsd),
        provider: runtime.provider,
        providerLabel: runtime.providerLabel
      }
    });

    return { hasFindings, markdown, raw, structured, usage };
  }
}

async function emit(
  onEvent: ((event: ReviewEngineEvent) => Promise<void> | void) | undefined,
  event: ReviewEngineEvent
): Promise<void> {
  if (onEvent) await onEvent(event);
}

function truncate(value: string, maxChars: number): string {
  return value.length <= maxChars ? value : `${value.slice(0, maxChars)}\n…(truncated)`;
}
