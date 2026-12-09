#!/usr/bin/env node
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

/**
 * Render the Homebrew Cask definition for Sub2API OAuth Helper.
 *
 * @param {{ version: string; sha256: string; owner?: string; repo?: string }} options
 * @returns {string}
 */
export function renderHomebrewCask(options) {
  const version = String(options?.version ?? "").trim().replace(/^v/, "");
  const sha256 = String(options?.sha256 ?? "").trim().toLowerCase();
  const owner = String(options?.owner ?? "Arc928").trim();
  const repo = String(options?.repo ?? "sub2api-oauth-helper").trim();

  if (!SEMVER_RE.test(version)) {
    throw new Error(`Invalid version: "${version}". Expected semver like 0.1.1`);
  }
  if (!SHA256_RE.test(sha256)) {
    throw new Error(`Invalid sha256: "${sha256}". Expected 64 lowercase hex characters`);
  }
  if (!owner || !repo || /[\s"'`\\]/.test(owner) || /[\s"'`\\]/.test(repo)) {
    throw new Error(`Invalid owner/repo: "${owner}/${repo}"`);
  }

  return [
    'cask "sub2api-oauth-helper" do',
    `  version "${version}"`,
    `  sha256 "${sha256}"`,
    "",
    `  url "https://github.com/${owner}/${repo}/releases/download/v#{version}/Sub2API.OAuth.Helper-#{version}-arm64-mac.zip"`,
    '  name "Sub2API OAuth Helper"',
    '  desc "Local desktop helper for semi-automated OpenAI OAuth login and Sub2API writeback"',
    `  homepage "https://github.com/${owner}/${repo}"`,
    "",
    "  livecheck do",
    "    url :url",
    "    strategy :github_latest",
    "  end",
    "",
    "  depends_on arch: :arm64",
    "  depends_on macos: :ventura",
    "",
    '  app "Sub2API OAuth Helper.app"',
    "",
    "  postflight_steps do",
    '    run "/usr/bin/xattr",',
    '        args:         ["-dr", "com.apple.quarantine", "{{appdir}}/Sub2API OAuth Helper.app"],',
    "        must_succeed: false",
    "  end",
    "",
    "  zap trash: [",
    '    "~/Library/Application Support/sub2api-oauth-helper",',
    '    "~/Library/Preferences/com.sub2api.oauthhelper.plist",',
    '    "~/Library/Saved Application State/com.sub2api.oauthhelper.savedState",',
    "  ]",
    "end",
    "",
  ].join("\n");
}

function parseArgs(argv) {
  const parsed = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--version" || token === "--sha256" || token === "--out" || token === "--owner" || token === "--repo") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) {
        throw new Error(`Missing value for ${token}`);
      }
      parsed[token.slice(2)] = value;
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${token}`);
    }
  }
  return parsed;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  const rendered = renderHomebrewCask({
    version: args.version,
    sha256: args.sha256,
    owner: args.owner,
    repo: args.repo,
  });

  if (args.out) {
    const outPath = resolve(args.out);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, rendered, "utf8");
  } else {
    process.stdout.write(rendered);
  }
}
