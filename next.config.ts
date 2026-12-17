// @ts-check
import "dotenv/config";
import { type NextConfig } from "next";

// Omit engines.node so Vercel honors Node 24 until its Node 26 runtime includes the fix for CVE-2026-143945.
const [major, minor = 0, patch = 0] = process.versions.node.split(".").map(Number);
if (major === 26 && (minor < 15 || (minor === 15 && patch < 1))) {
  throw new Error("Node.js 26 requires 26.15.1 or later.");
}

const nextConfig = {
  transpilePackages: ["@mui/icons-material", "@mui/material"],
  poweredByHeader: false,
  experimental: {
    largePageDataBytes: 100000000,
    optimizeServerReact: true,
    useTypeScriptCli: true,
  },
} satisfies NextConfig;

export default nextConfig;
