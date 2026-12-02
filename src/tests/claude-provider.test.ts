import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Options, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, describe, expect, it } from "vitest";
import { buildClaudeEnv, runClaudeAgent, toClaudeEffort, type ClaudeQuery, type ClaudeToolEvent } from "../lib/claude-agent";
import { ClaudeReviewEngine } from "../lib/claude-review-engine";
import { ClaudeConnectionVerifier } from "../lib/claude-verifier";
import type { AiReviewProvider, CodexReviewModelSettings, CodexReviewRuntimeSettings } from "../lib/codex-review-settings";
import { ProviderReplier, type Replier, type ReplyResult } from "../lib/comment-reply";
import type { ReviewPromptInput } from "../lib/prompts";
import { ProviderReviewer, selectByProvider } from "../lib/provider-reviewer";
import type { ReviewEngineEvent, ReviewResult, Reviewer } from "../lib/review-engine";

const TOKEN = "sk-ant-oat01-test-subscription-token";

const claudeSettings: CodexReviewRuntimeSettings = {
  provider: "claude",
  providerLabel: "Claude 구독",
  model: "claude-opus-5-5",
  oauthToken: TOKEN,
  reasoningEffort: "high"
};

const STRUCTURED_REVIEW = {
  reviewLanguage: "ko-KR",
  assessment: "safe",
  changeIntent: "테스트 변경",
  reviewEffort: { score: 1, reason: "간단함" },
  changedFilesSummary: [],
  riskAreas: [],
  summary: ["변경 요약"],
  criticalIssues: [],
  potentialIssues: [],
  suggestions: [],
  testSuggestions: [],
  notes: [],
  flowSummary: [],
  toolFindingsUsed: [],
  confidenceReason: "근거",
  shouldPostComment: false,
  commentReason: "없음"
};

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "claude-provider-test-"));
  tempDirs.push(dir);
  return dir;
}

function reviewInput(workingDirectory?: string): ReviewPromptInput {
  return {
    kind: "merge_request",
    repoName: "group/repo",
    sha: "abc123",
    diffText: "diff --git a/x b/x\n+console.log(1)",
    ...(workingDirectory ? { workingDirectory } : {})
  };
}

type Captured = { options?: Options; prompt?: string };

/** Fake SDK query: records the options and yields the scripted messages. */
function fakeQuery(script: (options: Options) => unknown[] | Promise<unknown[]>, captured: Captured = {}): ClaudeQuery {
  return ((params: { prompt: unknown; options?: Options }) => {
    captured.options = params.options;
    captured.prompt = typeof params.prompt === "string" ? params.prompt : undefined;
    async function* run(): AsyncGenerator<SDKMessage> {
      for (const message of await script(params.options ?? {})) yield message as SDKMessage;
    }
    return run();
  }) as unknown as ClaudeQuery;
}

function toolUse(id: string, name: string, input: Record<string, unknown>) {
  return { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "tool_use", id, name, input }] } };
}

function toolResult(id: string, content: string, isError = false) {
  return {
    type: "user",
    parent_tool_use_id: null,
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content, is_error: isError }] }
  };
}

function success(overrides: Record<string, unknown> = {}) {
  return {
    type: "result",
    subtype: "success",
    is_error: false,
    result: "",
    num_turns: 3,
    total_cost_usd: 0.42,
    usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200 },
    modelUsage: {
      "claude-opus-5-5": {
        inputTokens: 100,
        outputTokens: 50,
        thinkingTokens: 20,
        cacheReadInputTokens: 1000,
        cacheCreationInputTokens: 200,
        webSearchRequests: 0,
        costUSD: 0.42,
        contextWindow: 1_000_000,
        maxOutputTokens: 128_000
      }
    },
    ...overrides
  };
}

describe("runClaudeAgent", () => {
  it("runs with read-only tools, no filesystem settings and an allowlisted environment", async () => {
    const workspace = tempWorkspace();
    const captured: Captured = {};
    const events: ClaudeToolEvent[] = [];
    process.env.GITLAB_OAUTH_CLIENT_SECRET = "server-secret";
    try {
      const result = await runClaudeAgent({
        base: { queryFn: fakeQuery(() => [success({ structured_output: { ok: true } })], captured), claudeConfigDir: join(workspace, ".claude-config") },
        runtime: { model: "claude-opus-5-5", oauthToken: TOKEN },
        system: "system prompt",
        user: "user prompt",
        outputSchema: { type: "object" },
        workspace,
        effort: "high",
        onToolEvent: (event) => {
          events.push(event);
        }
      });

      expect(result.raw).toBe('{"ok":true}');
      expect(captured.prompt).toBe("user prompt");
      expect(captured.options).toMatchObject({
        model: "claude-opus-5-5",
        cwd: workspace,
        systemPrompt: "system prompt",
        tools: ["Read", "Grep", "Glob", "Bash"],
        allowedTools: ["Read", "Grep", "Glob", "Bash"],
        permissionMode: "dontAsk",
        settingSources: [],
        strictMcpConfig: true,
        persistSession: false,
        effort: "high",
        outputFormat: { type: "json_schema", schema: { type: "object" } }
      });
      const env = captured.options?.env ?? {};
      expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe(TOKEN);
      // Needs bubblewrap on Linux; setting it stops Claude Code from starting in the Docker image.
      expect(env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB).toBeUndefined();
      expect(env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe("1");
      expect(env.CLAUDE_CONFIG_DIR).toBe(join(workspace, ".claude-config"));
      expect(env.PATH).toBe(process.env.PATH);
      expect(env.GITLAB_OAUTH_CLIENT_SECRET).toBeUndefined();
      expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    } finally {
      delete process.env.GITLAB_OAUTH_CLIENT_SECRET;
    }
  });

  it("reports tool calls and converts usage to the Codex shape", async () => {
    const events: ClaudeToolEvent[] = [];
    const result = await runClaudeAgent({
      base: {
        queryFn: fakeQuery(() => [
          toolUse("t1", "Bash", { command: "git log -1" }),
          toolResult("t1", "commit abc123"),
          toolUse("t2", "Read", { file_path: "src/missing.ts" }),
          toolResult("t2", "File does not exist.", true),
          success({ structured_output: STRUCTURED_REVIEW })
        ])
      },
      runtime: { model: "claude-opus-5-5", oauthToken: TOKEN },
      system: "s",
      user: "u",
      outputSchema: { type: "object" },
      workspace: tempWorkspace(),
      effort: "medium",
      onToolEvent: (event) => {
        events.push(event);
      }
    });

    expect(events).toEqual([
      { tool: "Bash", input: "git log -1", status: "completed", outputPreview: "commit abc123" },
      { tool: "Read", input: "Read src/missing.ts", status: "failed", outputPreview: "File does not exist." }
    ]);
    expect(result.usage).toEqual({
      input_tokens: 1300,
      cached_input_tokens: 1000,
      cache_write_input_tokens: 200,
      output_tokens: 50,
      reasoning_output_tokens: 20
    });
    expect(result.costUsd).toBe(0.42);
    expect(result.numTurns).toBe(3);
  });

  it("masks Anthropic credentials in tool previews and the final output", async () => {
    const events: ClaudeToolEvent[] = [];
    const leaked = "sk-ant-api03-LEAKED-CREDENTIAL";
    const result = await runClaudeAgent({
      base: {
        queryFn: fakeQuery(() => [
          toolUse("t1", "Bash", { command: `echo ${TOKEN}` }),
          toolResult("t1", `token=${leaked}`),
          success({ structured_output: { note: `found ${leaked} and ${TOKEN}` } })
        ])
      },
      runtime: { model: "claude-opus-5-5", oauthToken: TOKEN },
      system: "s",
      user: "u",
      outputSchema: { type: "object" },
      workspace: tempWorkspace(),
      effort: "high",
      onToolEvent: (event) => {
        events.push(event);
      }
    });

    const everything = JSON.stringify({ events, raw: result.raw });
    expect(everything).not.toContain(TOKEN);
    expect(everything).not.toContain(leaked);
    expect(events[0].input).toBe("echo <redacted>");
    expect(events[0].outputPreview).toBe("token=sk-ant-<redacted>");
  });

  it("runs without repository tools in a temporary directory and returns plain text", async () => {
    const captured: Captured = {};
    let cwdDuringRun: string | undefined;
    const result = await runClaudeAgent({
      base: {
        queryFn: fakeQuery((options) => {
          cwdDuringRun = options.cwd;
          expect(options.cwd && existsSync(options.cwd)).toBe(true);
          return [success({ result: "  답변입니다  " })];
        }, captured)
      },
      runtime: { model: "claude-opus-5-5", oauthToken: TOKEN },
      system: "s",
      user: "u",
      outputSchema: null,
      workspace: null,
      effort: "low"
    });

    expect(result.raw).toBe("답변입니다");
    expect(captured.options?.tools).toEqual([]);
    expect(captured.options?.outputFormat).toBeUndefined();
    expect(cwdDuringRun && existsSync(cwdDuringRun)).toBe(false);
  });

  it("adds the web tools only when enabled", async () => {
    const captured: Captured = {};
    await runClaudeAgent({
      base: { queryFn: fakeQuery(() => [success({ result: "ok" })], captured) },
      runtime: { model: "claude-opus-5-5", oauthToken: TOKEN },
      system: "s",
      user: "u",
      outputSchema: null,
      workspace: tempWorkspace(),
      effort: "low",
      webTools: true
    });
    expect(captured.options?.tools).toEqual(["Read", "Grep", "Glob", "Bash", "WebSearch", "WebFetch"]);
  });

  it("explains subscription limits, stopped runs and launch failures without leaking the token", async () => {
    const base = { runtime: { model: "claude-opus-5-5", oauthToken: TOKEN }, system: "s", user: "u", workspace: null, effort: "low" as const, outputSchema: null };

    await expect(
      runClaudeAgent({
        ...base,
        base: {
          queryFn: fakeQuery(() => [
            { type: "assistant", parent_tool_use_id: null, error: "rate_limit", message: { content: [] } },
            success({ is_error: true, result: "Usage limit reached" })
          ])
        }
      })
    ).rejects.toThrow("Claude 구독 사용 한도에 도달했습니다 (rate_limit)");

    await expect(
      runClaudeAgent({
        ...base,
        base: { queryFn: fakeQuery(() => [success({ subtype: "error_max_turns", errors: ["turn limit"] })]) }
      })
    ).rejects.toThrow("Claude agent stopped (error_max_turns): turn limit");

    await expect(
      runClaudeAgent({ ...base, base: { queryFn: fakeQuery(() => []) } })
    ).rejects.toThrow("Claude agent finished without a result");

    const failing = (() => {
      throw new Error(`spawn failed with ${TOKEN}`);
    }) as unknown as ClaudeQuery;
    const failure = await runClaudeAgent({ ...base, base: { queryFn: failing } }).catch((error: Error) => error);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain("spawn failed with <redacted>");
    expect((failure as Error).message).not.toContain(TOKEN);
  });

  it("requires structured output when a schema is given", async () => {
    await expect(
      runClaudeAgent({
        base: { queryFn: fakeQuery(() => [success({ result: "no json" })]) },
        runtime: { model: "claude-opus-5-5", oauthToken: TOKEN },
        system: "s",
        user: "u",
        outputSchema: { type: "object" },
        workspace: tempWorkspace(),
        effort: "high"
      })
    ).rejects.toThrow("Claude agent returned no structured output");
  });
});

describe("Claude helpers", () => {
  it("maps the app's reasoning effort to Claude effort levels", () => {
    expect(toClaudeEffort("minimal")).toBe("low");
    expect(toClaudeEffort("medium")).toBe("medium");
    expect(toClaudeEffort("xhigh")).toBe("xhigh");
  });

  it("builds the environment from the allowlist only", () => {
    const env = buildClaudeEnv({ claudeConfigDir: "/data/claude" }, TOKEN, {
      PATH: "/usr/bin",
      HOME: "/home/node",
      DATABASE_URL: "file:secret.sqlite",
      APP_ENCRYPTION_KEY: "key",
      ANTHROPIC_API_KEY: "sk-ant-api03-should-not-pass"
    });
    expect(env).toEqual({
      PATH: "/usr/bin",
      HOME: "/home/node",
      CLAUDE_CODE_OAUTH_TOKEN: TOKEN,
      CLAUDE_CONFIG_DIR: "/data/claude",
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
      DISABLE_AUTOUPDATER: "1"
    });
  });
});

describe("ClaudeReviewEngine", () => {
  it("parses the structured review and records tool, message and usage events", async () => {
    const events: ReviewEngineEvent[] = [];
    const engine = new ClaudeReviewEngine({
      queryFn: fakeQuery(() => [
        toolUse("t1", "Grep", { pattern: "console.log", path: "src" }),
        toolResult("t1", "src/x.ts:1:console.log(1)"),
        success({ structured_output: STRUCTURED_REVIEW })
      ])
    });

    const result = await engine.review(reviewInput(tempWorkspace()), (event) => {
      events.push(event);
    }, claudeSettings);

    expect(result.structured.assessment).toBe("safe");
    expect(result.usage).toMatchObject({ input_tokens: 1300, output_tokens: 50 });
    expect(events.map((event) => event.step)).toEqual(["codex_tool_used", "codex_message", "codex_usage"]);
    expect(events[0].metadata).toMatchObject({ tool: "Grep", command: 'Grep "console.log" in src', status: "completed" });
    expect(events[2].metadata).toMatchObject({
      inputTokens: 1300,
      cachedInputTokens: 1000,
      outputTokens: 50,
      reasoningOutputTokens: 20,
      estimatedCostUsd: 0.42,
      provider: "claude",
      providerLabel: "Claude 구독"
    });
  });

  it("rejects settings for another provider", async () => {
    const engine = new ClaudeReviewEngine({ queryFn: fakeQuery(() => []) });
    await expect(engine.review(reviewInput(), undefined, undefined)).rejects.toThrow("requires the claude provider");
  });
});

describe("provider dispatch", () => {
  const named = (name: string): Reviewer => ({
    review: async () => ({ name }) as unknown as ReviewResult
  });

  it("routes each provider to its own engine", async () => {
    const reviewer = new ProviderReviewer(named("codex"), named("compatible"), named("claude"));
    await expect(reviewer.review(reviewInput(), undefined, claudeSettings)).resolves.toMatchObject({ name: "claude" });
    await expect(reviewer.review(reviewInput(), undefined, undefined)).resolves.toMatchObject({ name: "codex" });
  });

  it("fails on an unknown provider instead of falling back to Codex", () => {
    expect(() =>
      selectByProvider("bogus" as AiReviewProvider, { codex: "codex", openai_compatible: "compatible", claude: "claude" })
    ).toThrow("Unsupported AI provider: bogus");
  });

  it("reports a missing Claude replier", async () => {
    const replier: Replier = { reply: async () => ({ text: "codex", usage: null }) as ReplyResult };
    const provider = new ProviderReplier(replier, replier);
    await expect(
      provider.reply({ mrTitle: "t", question: "q", threadText: "", diffText: "" }, claudeSettings)
    ).rejects.toThrow("Claude replier is not configured");
  });
});

describe("ClaudeConnectionVerifier", () => {
  const settings: CodexReviewModelSettings = {
    provider: "claude",
    providerLabel: "Claude 구독",
    model: "claude-opus-5-5",
    oauthToken: TOKEN
  };

  it("passes when Claude reads the verification code from the workspace", async () => {
    const captured: Captured = {};
    const verifier = new ClaudeConnectionVerifier({
      queryFn: fakeQuery(async (options) => {
        const text = await readFile(join(options.cwd ?? "", "verification.txt"), "utf8");
        return [success({ structured_output: { code: text.split(":")[1].trim() } })];
      }, captured)
    });

    await expect(verifier.verify(settings)).resolves.toBeUndefined();
    expect(captured.options).toMatchObject({ tools: ["Read", "Grep", "Glob", "Bash"], permissionMode: "dontAsk", settingSources: [] });
    expect(captured.options?.cwd && existsSync(captured.options.cwd)).toBe(false);
  });

  it("fails when the answer does not contain the code", async () => {
    const verifier = new ClaudeConnectionVerifier({
      queryFn: fakeQuery(() => [success({ structured_output: { code: "wrong" } })])
    });
    await expect(verifier.verify(settings)).rejects.toThrow("did not return the verification code");
  });
});
