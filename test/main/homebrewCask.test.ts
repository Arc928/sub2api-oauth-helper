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
  it("renders a valid Homebrew Cask stanza with normalized version and sha256", () => {
    const cask = runRenderer(["--version", "v0.1.1", "--sha256", VALID_SHA.toUpperCase()]);

    expect(cask).toContain('cask "sub2api-oauth-helper" do');
    expect(cask).toContain('version "0.1.1"');
    expect(cask).toContain(`sha256 "${VALID_SHA}"`);
    expect(cask).toContain(
      'url "https://github.com/Arc928/sub2api-oauth-helper/releases/download/v#{version}/Sub2API.OAuth.Helper-#{version}-arm64-mac.zip"',
    );
    expect(cask).toContain("depends_on arch: :arm64");
    expect(cask).toContain("depends_on macos: :ventura");
    expect(cask).toContain('app "Sub2API OAuth Helper.app"');
    expect(cask).toContain("postflight_steps do");
    expect(cask).toContain('"-dr", "com.apple.quarantine", "{{appdir}}/Sub2API OAuth Helper.app"');
  });

  it("writes the rendered cask to --out and rejects invalid version or sha256", () => {
    const dir = mkdtempSync(join(tmpdir(), "sub2api-cask-test-"));
    try {
      const outPath = join(dir, "Casks", "sub2api-oauth-helper.rb");
      runRenderer(["--version", "0.1.1", "--sha256", VALID_SHA, "--out", outPath]);
      expect(readFileSync(outPath, "utf8")).toContain('version "0.1.1"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    expect(() => runRenderer(["--version", "invalid", "--sha256", VALID_SHA])).toThrow();
    expect(() => runRenderer(["--version", "0.1.1", "--sha256", "abc123"])).toThrow();
  });

  it("matches the checked-in Casks/sub2api-oauth-helper.rb canonical format", () => {
    const checkedIn = readFileSync(resolve(process.cwd(), "Casks/sub2api-oauth-helper.rb"), "utf8").replace(/\r\n/g, "\n");
    const versionMatch = checkedIn.match(/^\s*version "([^"]+)"$/m);
    const shaMatch = checkedIn.match(/^\s*sha256 "([0-9a-f]{64})"$/m);

    expect(versionMatch).not.toBeNull();
    expect(shaMatch).not.toBeNull();
    expect(checkedIn).toBe(runRenderer(["--version", versionMatch![1], "--sha256", shaMatch![1]]));
  });
});
