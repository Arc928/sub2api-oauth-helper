import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "vitest";
import { DEFAULT_CONFIG, type RunResult } from "../../src/shared/types";

export const config = { ...DEFAULT_CONFIG, base_url: "https://sub2api.example", api_key: "test-admin" };
export const secret = "JBSWY3DPEHPK3PXP";
export const email = "example@example.com";

export function useTempFiles() {
  const dirs: string[] = [];
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });
  return async () => {
    const dir = await mkdtemp(join(tmpdir(), "sub2api-main-"));
    dirs.push(dir);
    return dir;
  };
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((success, fail) => { resolve = success; reject = fail; });
  return { promise, resolve, reject };
}

export function result(overrides: Partial<RunResult> = {}): RunResult {
  return {
    status: "reconcile_required", stage: "write", message: "待核对", account_id: null, operation_id: "op",
    base_url: config.base_url, email, run_id: "", scheduling: "not_requested", ...overrides,
  };
}
