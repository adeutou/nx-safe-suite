import type { NextConfig } from "next";

const config: NextConfig = {
  // Loads its WebAssembly files by path, which bundling would break.
  serverExternalPackages: ["@electric-sql/pglite"],
  poweredByHeader: false,
  // `next dev` would otherwise write an AGENTS.md file here.
  agentRules: false,
  experimental: { agentUpgrade: false },
};

export default config;
