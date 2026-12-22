import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const SCRIPT_PATH = resolve(process.cwd(), "scripts/render-homebrew-cask.mjs");
const VALID_SHA = "6b5d25d51b7550802429564eda7b471831a271cd06efa005e17feb575ead970b";

function runRenderer(args: string[]): string {
  return execFileSync(process.execPath, [SCRIPT_PATH, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

describe("render-homebrew-cask script", () => {
  it("writes an installable release target to --out with a normalized tag and checksum", () => {
    const dir = mkdtempSync(join(tmpdir(), "sub2api-cask-test-"));
    try {
      const outPath = join(dir, "Casks", "sub2api-oauth-helper.rb");
      runRenderer(["--version", "v1.2.3", "--sha256", VALID_SHA.toUpperCase(), "--out", outPath]);
      const cask = readFileSync(outPath, "utf8");
      expect(cask).toContain('version "1.2.3"');
      expect(cask).toContain(`sha256 "${VALID_SHA}"`);
      expect(cask).toContain(
        'url "https://github.com/Arc928/sub2api-oauth-helper/releases/download/v#{version}/Sub2API.OAuth.Helper-#{version}-arm64-mac.zip"',
      );
      expect(cask).toContain("depends_on arch: :arm64");
      expect(cask).toContain('app "Sub2API OAuth Helper.app"');
      expect(cask).toContain('"-dr", "com.apple.quarantine", "{{appdir}}/Sub2API OAuth Helper.app"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects invalid release metadata", () => {
    expect(() => runRenderer(["--version", "invalid", "--sha256", VALID_SHA])).toThrow(/Invalid version/);
    expect(() => runRenderer(["--version", "0.1.1", "--sha256", "abc123"])).toThrow(/Invalid sha256/);
  });
});
