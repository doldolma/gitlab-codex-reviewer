import { CodexAppServerClient } from "./codex-app-server-client";
import { CodexAuthService } from "./codex-auth";
import { loadConfig } from "./config";
import { GitLabOAuthService } from "./gitlab-oauth";
import { prisma } from "./prisma";
import { SecretStore } from "./secret-store";
import { ReviewStateStore } from "./review-state";
import { ReviewWorker } from "../worker/review-worker";
import { UserAdminService } from "./user-admin";
import { ReviewerBotService } from "./reviewer-bot";
import { CodexReviewEngine } from "./review-engine";
import { CodexReviewSettingsService } from "./codex-review-settings";
import { GitLabWebhookService } from "./gitlab-webhooks";
import { ClaudeTriageEngine, CodexReviewTriageEngine, OpenAICompatibleTriageEngine } from "./review-triage";
import { ClaudeReleaseNoteEngine, CodexReleaseNoteEngine, OpenAICompatibleReleaseNoteEngine } from "./release-note-engine";
import { OpenAICompatibleConnectionVerifier } from "./openai-compatible-verifier";
import { OpenAICompatibleReviewEngine } from "./openai-compatible-review-engine";
import { ClaudeConnectionVerifier } from "./claude-verifier";
import { ClaudeReviewEngine } from "./claude-review-engine";
import { ProviderReleaseNoteWriter, ProviderReviewer, ProviderTriageRunner } from "./provider-reviewer";
import { ClaudeReplier, CodexReplier, OpenAICompatibleReplier, ProviderReplier } from "./comment-reply";

export const config = loadConfig();
process.env.CODEX_HOME = config.codexHome;

const claudeRuntimeOptions = {
  claudeBin: config.claudeBin,
  claudeConfigDir: config.claudeConfigDir
};

export const secrets = new SecretStore(config);
export const gitlabOAuth = new GitLabOAuthService(prisma, config, secrets);
export const codexAppServer = new CodexAppServerClient(config);
export const codexAuth = new CodexAuthService(codexAppServer);
export const reviewState = new ReviewStateStore(prisma);
export const userAdmin = new UserAdminService(prisma);
export const reviewerBot = new ReviewerBotService(prisma, config, secrets);
export const gitlabWebhooks = new GitLabWebhookService(config, reviewState, reviewerBot, secrets);
export const compatibleProviderVerifier = new OpenAICompatibleConnectionVerifier();
export const claudeProviderVerifier = new ClaudeConnectionVerifier(claudeRuntimeOptions);
export const codexReviewSettings = new CodexReviewSettingsService(
  prisma,
  secrets,
  compatibleProviderVerifier,
  claudeProviderVerifier
);
export const codexReviewEngine = new CodexReviewEngine({
  codexBin: config.codexBin,
  codexHome: config.codexHome,
  sandboxMode: config.codexSandboxMode
});
const webToolsConfig = {
  webTools: process.env.REVIEW_WEB_TOOLS !== "0" && process.env.REVIEW_WEB_TOOLS !== "false",
  searchUrl: process.env.REVIEW_SEARCH_URL || null
};
const claudeEngineOptions = { ...claudeRuntimeOptions, webTools: webToolsConfig.webTools };
export const compatibleReviewEngine = new OpenAICompatibleReviewEngine(webToolsConfig);
export const claudeReviewEngine = new ClaudeReviewEngine(claudeEngineOptions);
export const reviewEngine = new ProviderReviewer(codexReviewEngine, compatibleReviewEngine, claudeReviewEngine);
export const codexReviewTriageEngine = new CodexReviewTriageEngine({
  codexBin: config.codexBin,
  codexHome: config.codexHome,
  sandboxMode: config.codexSandboxMode
});
export const reviewTriageEngine = new ProviderTriageRunner(
  codexReviewTriageEngine,
  new OpenAICompatibleTriageEngine(),
  new ClaudeTriageEngine(claudeRuntimeOptions)
);
export const codexReleaseNoteEngine = new CodexReleaseNoteEngine({
  codexBin: config.codexBin,
  codexHome: config.codexHome,
  sandboxMode: config.codexSandboxMode
});
export const releaseNoteEngine = new ProviderReleaseNoteWriter(
  codexReleaseNoteEngine,
  new OpenAICompatibleReleaseNoteEngine(webToolsConfig),
  new ClaudeReleaseNoteEngine(claudeEngineOptions)
);
export const commentReplier = new ProviderReplier(
  new CodexReplier({ codexBin: config.codexBin, codexHome: config.codexHome, sandboxMode: config.codexSandboxMode }),
  new OpenAICompatibleReplier(webToolsConfig),
  new ClaudeReplier(claudeEngineOptions)
);
export const reviewWorker = new ReviewWorker(
  config,
  gitlabOAuth,
  reviewState,
  reviewerBot,
  reviewEngine,
  reviewTriageEngine,
  codexReviewSettings,
  undefined,
  releaseNoteEngine,
  commentReplier
);
