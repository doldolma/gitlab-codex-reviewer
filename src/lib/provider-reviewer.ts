import type { AiReviewProvider, CodexReviewModelSettings, CodexReviewRuntimeSettings } from "./codex-review-settings";
import type { ReviewPromptInput } from "./prompts";
import type { ReviewEngineEvent, ReviewResult, Reviewer } from "./review-engine";
import type { ReviewTriageInput, ReviewTriageResult, ReviewTriageRunner } from "./review-triage";
import type { ReleaseNoteEngineEvent, ReleaseNoteResult, ReleaseNoteWriter } from "./release-note-engine";
import type { ReleaseNotePromptInput } from "./release-note-prompts";

/**
 * Picks the engine for a provider. A missing provider means the default Codex
 * account; an unknown value fails loudly instead of silently running on Codex.
 */
export function selectByProvider<T>(
  provider: AiReviewProvider | undefined,
  engines: { codex: T; openai_compatible: T; claude: T }
): T {
  const selected = provider ?? "codex";
  switch (selected) {
    case "codex":
      return engines.codex;
    case "openai_compatible":
      return engines.openai_compatible;
    case "claude":
      return engines.claude;
    default:
      throw new Error(`Unsupported AI provider: ${String(selected)}`);
  }
}

/**
 * Dispatches a review to the codex agent, the direct OpenAI-compatible agent or
 * the Claude agent based on the configured provider. The worker stays unaware
 * of the backend.
 */
export class ProviderReviewer implements Reviewer {
  constructor(
    private readonly codexReviewer: Reviewer,
    private readonly compatibleReviewer: Reviewer,
    private readonly claudeReviewer: Reviewer
  ) {}

  review(
    input: ReviewPromptInput,
    onEvent?: (event: ReviewEngineEvent) => Promise<void> | void,
    settings?: CodexReviewRuntimeSettings,
    options?: { signal?: AbortSignal }
  ): Promise<ReviewResult> {
    const reviewer = selectByProvider(settings?.provider, {
      codex: this.codexReviewer,
      openai_compatible: this.compatibleReviewer,
      claude: this.claudeReviewer
    });
    return reviewer.review(input, onEvent, settings, options);
  }
}

/** Dispatches triage to the codex, OpenAI-compatible or Claude engine by provider. */
export class ProviderTriageRunner implements ReviewTriageRunner {
  constructor(
    private readonly codexTriage: ReviewTriageRunner,
    private readonly compatibleTriage: ReviewTriageRunner,
    private readonly claudeTriage: ReviewTriageRunner
  ) {}

  triage(
    input: ReviewTriageInput,
    settings: CodexReviewModelSettings,
    options?: { signal?: AbortSignal }
  ): Promise<ReviewTriageResult> {
    const runner = selectByProvider(settings.provider, {
      codex: this.codexTriage,
      openai_compatible: this.compatibleTriage,
      claude: this.claudeTriage
    });
    return runner.triage(input, settings, options);
  }
}

/** Dispatches release-note generation to the codex, OpenAI-compatible or Claude engine by provider. */
export class ProviderReleaseNoteWriter implements ReleaseNoteWriter {
  constructor(
    private readonly codexWriter: ReleaseNoteWriter,
    private readonly compatibleWriter: ReleaseNoteWriter,
    private readonly claudeWriter: ReleaseNoteWriter
  ) {}

  write(
    input: ReleaseNotePromptInput,
    onEvent?: (event: ReleaseNoteEngineEvent) => Promise<void> | void,
    settings?: CodexReviewRuntimeSettings,
    options?: { signal?: AbortSignal }
  ): Promise<ReleaseNoteResult> {
    const writer = selectByProvider(settings?.provider, {
      codex: this.codexWriter,
      openai_compatible: this.compatibleWriter,
      claude: this.claudeWriter
    });
    return writer.write(input, onEvent, settings, options);
  }
}
