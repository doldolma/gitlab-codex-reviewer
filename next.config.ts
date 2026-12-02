import type { NextConfig } from "next";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = dirname(fileURLToPath(import.meta.url));

const nextConfig: NextConfig = {
  env: {
    PUBLIC_BASE_URL: process.env.PUBLIC_BASE_URL ?? ""
  },
  output: "standalone",
  // The Agent SDK launches a native Claude Code binary; keep it out of the server bundle
  // so it loads from node_modules as published (the settings page runs a verification query).
  serverExternalPackages: ["@anthropic-ai/claude-agent-sdk"],
  turbopack: {
    root: projectRoot
  }
};

export default nextConfig;
