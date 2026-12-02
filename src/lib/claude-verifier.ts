import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runClaudeAgent, type ClaudeRuntimeBaseOptions } from "./claude-agent";
import type { CodexReviewModelSettings } from "./codex-review-settings";

const VERIFY_TIMEOUT_MS = 120_000;
const VERIFY_FILE = "verification.txt";
const VERIFY_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: { code: { type: "string" } },
  required: ["code"]
};

export interface ClaudeVerifier {
  verify(settings: CodexReviewModelSettings): Promise<void>;
}

/**
 * Runs one short agent turn with the same restrictions a review uses: the model
 * must Read a file in a scratch workspace and answer through structured output.
 * Passing proves the token, the model, tool use and JSON output all work.
 * It spends a small amount of the subscription quota.
 */
export class ClaudeConnectionVerifier implements ClaudeVerifier {
  constructor(private readonly options: ClaudeRuntimeBaseOptions & { timeoutMs?: number } = {}) {}

  async verify(settings: CodexReviewModelSettings): Promise<void> {
    if (settings.provider !== "claude") {
      throw new Error("Claude settings are required");
    }
    const timeoutMs = this.options.timeoutMs ?? VERIFY_TIMEOUT_MS;
    const signal = AbortSignal.timeout(timeoutMs);
    const workspace = await mkdtemp(join(tmpdir(), "claude-verify-"));
    const code = randomBytes(6).toString("hex");

    try {
      await writeFile(join(workspace, VERIFY_FILE), `verification-code: ${code}\n`, "utf8");
      const { raw } = await runClaudeAgent({
        base: this.options,
        runtime: { model: settings.model, oauthToken: settings.oauthToken },
        system: "You check a tool-calling setup. Use the Read tool as instructed and answer only through the structured output.",
        user: `Read the file ${VERIFY_FILE} in the current directory and return the value after "verification-code:" in the code field.`,
        outputSchema: VERIFY_SCHEMA,
        workspace,
        effort: "low",
        maxTurns: 4,
        signal
      });
      const parsed = JSON.parse(raw) as { code?: unknown };
      if (typeof parsed.code !== "string" || !parsed.code.includes(code)) {
        throw new Error("Claude did not return the verification code from the workspace file");
      }
    } catch (error) {
      if (signal.aborted) {
        throw new Error(`Claude verification timed out after ${Math.round(timeoutMs / 1000)}s`);
      }
      throw error;
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  }
}
