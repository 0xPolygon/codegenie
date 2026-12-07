import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync, type Dirent } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { sha256Hex } from "../util/hashing.js";
import { stableJson } from "../util/json.js";
import { CodegenieError } from "../util/errors.js";
import { provisionCodegenieGitignore } from "../telemetry/run-artifacts.js";
import { stripCredentials } from "../telemetry/redaction.js";
import { hasUncacheableReplaySignature, redactStoredResponseForReplay } from "./assistant-replay.js";
import type { Logger, ReviewStage } from "../types.js";
import { isReviewStage } from "../review-stages.js";
import type { TelemetryRecorder } from "../telemetry/telemetry-recorder.js";
import type { ModelCallCache, PiAssistantMessage, StoredProviderResponse } from "./llm-runner.js";

export const MODEL_CALL_CACHE_SCHEMA_VERSION = 2;

type CreateModelCallCacheOptions = {
  dir: string;
  repoRoot: string;
  runFingerprint: string;
  logger: Logger;
  telemetry: TelemetryRecorder;
};

type CacheFileInfo = {
  path: string;
  size: number;
  mtimeMs: number;
};

type EvictionResult = {
  deletedCount: number;
  deletedBytes: number;
};

const MAX_CACHE_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const MAX_CACHE_BYTES = 500 * 1024 * 1024;

export async function createModelCallCache(opts: CreateModelCallCacheOptions): Promise<ModelCallCache> {
  const repoRoot = resolveCachePath(path.resolve(opts.repoRoot));
  const dir = resolveCachePath(path.resolve(opts.repoRoot, opts.dir));
  refuseTrackedCacheDirectory(repoRoot, dir, opts.telemetry);
  if (path.relative(path.resolve(repoRoot, ".codegenie"), dir).split(path.sep)[0] !== "..") {
    provisionCodegenieGitignore(opts.repoRoot);
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const eviction = evictCacheEntries(dir);
  opts.telemetry.event({
    stage: 0,
    level: "debug",
    message: "model_call_cache_evicted",
    data: {
      dir,
      deletedCount: eviction.deletedCount,
      deletedBytes: eviction.deletedBytes,
      maxAgeDays: 14,
      maxBytes: MAX_CACHE_BYTES
    }
  });

  return {
    runFingerprint: opts.runFingerprint,
    get: async (key, stage) => {
      const filePath = cacheEntryPath(dir, key);
      if (!existsSync(filePath)) {
        opts.telemetry.event({ stage: stage ?? 0, level: "debug", message: "model_call_cache_miss", cacheStatus: "miss" });
        return { status: "miss", reason: "not_found" };
      }
      try {
        const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
        if (!isRecord(parsed) || parsed.cacheSchemaVersion !== MODEL_CALL_CACHE_SCHEMA_VERSION) {
          unlinkBestEffort(filePath);
          opts.telemetry.event({
            stage: stageForTelemetry(stage, parsed),
            level: "debug",
            message: "model_call_cache_schema_miss",
            cacheStatus: "miss"
          });
          return { status: "miss", reason: "schema_mismatch" };
        }
        if (!isStoredProviderResponse(parsed) || hasUncacheableReplaySignature(parsed.message)) {
          unlinkBestEffort(filePath);
          opts.telemetry.event({
            stage: stageForTelemetry(stage, parsed),
            level: "debug",
            message: "model_call_cache_invalid_miss",
            cacheStatus: "miss"
          });
          return { status: "miss", reason: "invalid_entry" };
        }
        opts.telemetry.event({ stage: parsed.stage, level: "debug", message: "model_call_cache_hit", cacheStatus: "hit" });
        return { status: "hit", response: parsed };
      } catch {
        unlinkBestEffort(filePath);
        opts.telemetry.event({ stage: stage ?? 0, level: "debug", message: "model_call_cache_unreadable", cacheStatus: "miss" });
        return { status: "miss", reason: "unreadable" };
      }
    },
    put: async (key, entry) => {
      const filePath = cacheEntryPath(dir, key);
      const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
      try {
        const replay = redactStoredResponseForReplay(entry);
        if (hasUncacheableReplaySignature(replay.message)) {
          return { status: "miss", reason: "write_failed" };
        }
        mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
        writeFileSync(tmpPath, `${JSON.stringify(replay, null, 2)}\n`, { mode: 0o600 });
        renameSync(tmpPath, filePath);
        opts.telemetry.event({ stage: entry.stage, level: "debug", message: "model_call_cache_write", cacheStatus: "write" });
        return { status: "write" };
      } catch (cause) {
        unlinkBestEffort(tmpPath);
        const error = cause instanceof Error ? stripCredentials(cause.message) : stripCredentials(String(cause));
        opts.logger.warn({
          runId: opts.telemetry.runId,
          stage: entry.stage,
          event: "model_call_cache_write_failed",
          message: "failed to write model-call cache entry",
          data: { error }
        });
        opts.telemetry.event({
          stage: entry.stage,
          level: "warn",
          message: "model_call_cache_write_failed",
          cacheStatus: "miss",
          data: { error }
        });
        return { status: "miss", reason: "write_failed" };
      }
    }
  };
}

export function buildModelCallCacheKey(input: Record<string, unknown>): string {
  return sha256Hex(stableJson(input));
}

export function modelCallCacheEntryPath(dir: string, key: string): string {
  return cacheEntryPath(dir, key);
}

function cacheEntryPath(dir: string, key: string): string {
  return path.join(dir, `v${MODEL_CALL_CACHE_SCHEMA_VERSION}`, key.slice(0, 3), `${key}.json`);
}

function resolveCachePath(target: string): string {
  let ancestor = target;
  const missing: string[] = [];
  for (;;) {
    try {
      return path.join(realpathSync(ancestor), ...missing);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new CodegenieError("config_error", "failed to resolve model-call cache path", { cause });
      }
      try {
        lstatSync(ancestor);
        // A dangling symlink exists, but its target cannot be resolved.
        throw new CodegenieError("config_error", "failed to resolve model-call cache path", { cause });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      const parent = path.dirname(ancestor);
      if (parent === ancestor) throw new CodegenieError("config_error", "failed to resolve model-call cache path", { cause });
      missing.unshift(path.basename(ancestor));
      ancestor = parent;
    }
  }
}

function refuseTrackedCacheDirectory(repoRoot: string, dir: string, telemetry: TelemetryRecorder): void {
  for (const flag of ["--git-dir", "--git-common-dir"]) {
    const metadata = spawnSync("git", ["-C", repoRoot, "rev-parse", "--path-format=absolute", flag], { encoding: "utf8" });
    if (metadata.status !== 0 || !metadata.stdout.endsWith("\n")) {
      throw new CodegenieError("config_error", "failed to inspect model-call cache directory tracking status", {
        context: { dir, status: metadata.status, stderr: metadata.stderr?.trim() }, cause: metadata.error
      });
    }
    const metadataPath = metadata.stdout.slice(0, -1);
    let gitDir: string;
    try {
      if (!path.isAbsolute(metadataPath)) throw new Error("Git returned a non-absolute metadata path");
      gitDir = realpathSync(metadataPath);
    } catch (cause) {
      throw new CodegenieError("config_error", "failed to resolve git metadata path", { cause });
    }
    const relativeToGit = path.relative(gitDir, dir);
    if (relativeToGit === "" || (relativeToGit !== ".." && !relativeToGit.startsWith(`..${path.sep}`) && !path.isAbsolute(relativeToGit))) {
      throw new CodegenieError("config_error", "model-call cache directory is inside git metadata", { context: { dir } });
    }
  }
  const relative = path.relative(repoRoot, dir);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return;
  }
  if (relative === "") {
    throw new CodegenieError("config_error", "model-call cache directory cannot be the repository root", {
      context: { dir }
    });
  }

  let current = repoRoot;
  for (const component of relative.split(path.sep)) {
    current = path.join(current, component);
    try {
      lstatSync(path.join(current, ".git"));
      telemetry.event({ stage: 0, level: "warn", message: "model-call cache refused inside nested git repository" });
      throw new CodegenieError("config_error", "model-call cache directory is inside a nested git repository");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
    }
  }

  const result = spawnSync("git", ["-C", repoRoot, "--literal-pathspecs", "ls-files", "-z", "--", relative], {
    encoding: "utf8"
  });
  if (result.status !== 0) {
    throw new CodegenieError("config_error", "failed to inspect model-call cache directory tracking status", {
      context: { dir, status: result.status, stderr: result.stderr?.trim() },
      cause: result.error
    });
  }
  if (result.stdout.length > 0) {
    throw new CodegenieError("config_error", "model-call cache directory contains git-tracked files", {
      context: { dir, tracked: result.stdout.split("\0").filter(Boolean).slice(0, 5) }
    });
  }
}

function evictCacheEntries(dir: string): EvictionResult {
  const result: EvictionResult = { deletedCount: 0, deletedBytes: 0 };
  const now = Date.now();
  for (const file of listCacheFiles(dir)) {
    if (now - file.mtimeMs > MAX_CACHE_AGE_MS) {
      if (unlinkBestEffort(file.path)) {
        result.deletedCount += 1;
        result.deletedBytes += file.size;
      }
    }
  }

  const files = listCacheFiles(dir).sort((a, b) => a.mtimeMs - b.mtimeMs);
  let totalBytes = files.reduce((sum, file) => sum + file.size, 0);
  for (const file of files) {
    if (totalBytes <= MAX_CACHE_BYTES) {
      break;
    }
    if (unlinkBestEffort(file.path)) {
      result.deletedCount += 1;
      result.deletedBytes += file.size;
    }
    totalBytes -= file.size;
  }
  return result;
}

function listCacheFiles(dir: string): CacheFileInfo[] {
  const files: CacheFileInfo[] = [];
  for (const version of readCacheDirectory(dir)) {
    if (!version.isDirectory() || !/^v[1-9]\d*$/u.test(version.name)) {
      continue;
    }
    const versionDir = path.join(dir, version.name);
    if (!isRealDirectory(versionDir)) continue;
    for (const shard of readCacheDirectory(versionDir)) {
      if (!shard.isDirectory() || !/^[0-9a-f]{3}$/u.test(shard.name)) {
        continue;
      }
      const shardDir = path.join(versionDir, shard.name);
      if (!isRealDirectory(shardDir)) continue;
      for (const entry of readCacheDirectory(shardDir)) {
        if (!entry.isFile() || !/^[0-9a-f]{64}\.json$/u.test(entry.name) || !entry.name.startsWith(shard.name)) {
          continue;
        }
        const entryPath = path.join(shardDir, entry.name);
        const stat = lstatSync(entryPath, { throwIfNoEntry: false });
        if (stat?.isFile()) {
          files.push({ path: entryPath, size: stat.size, mtimeMs: stat.mtimeMs });
        }
      }
    }
  }
  return files;
}

function isRealDirectory(dir: string): boolean {
  try {
    return lstatSync(dir).isDirectory();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
}

function readCacheDirectory(dir: string): Dirent[] {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return [];
    }
    throw cause;
  }
}

function unlinkBestEffort(filePath: string): boolean {
  try {
    rmSync(filePath, { force: true });
    return true;
  } catch {
    // Best-effort cleanup only.
    return false;
  }
}

function isStoredProviderResponse(input: unknown): input is StoredProviderResponse {
  if (!isRecord(input)) {
    return false;
  }
  return (
    input.cacheSchemaVersion === MODEL_CALL_CACHE_SCHEMA_VERSION &&
    typeof input.createdAt === "string" &&
    isReviewStage(input.stage) &&
    isPiAssistantMessage(input.message) &&
    typeof input.finishReason === "string" &&
    isUsage(input.usage)
  );
}

function isPiAssistantMessage(input: unknown): input is PiAssistantMessage {
  return (
    isRecord(input) &&
    input.role === "assistant" &&
    Array.isArray(input.content) &&
    input.content.every(isMessageContentBlock) &&
    typeof input.provider === "string" &&
    typeof input.model === "string" &&
    isMessageUsage(input.usage) &&
    isOptionalString(input.stopReason) &&
    isOptionalNumber(input.timestamp)
  );
}

function isMessageContentBlock(input: unknown): input is PiAssistantMessage["content"][number] {
  if (!isRecord(input)) {
    return false;
  }
  if (input.type === "text") {
    return typeof input.text === "string";
  }
  if (input.type === "toolCall") {
    return typeof input.id === "string" && typeof input.name === "string" && isRecord(input.arguments);
  }
  // Pi may preserve provider-specific assistant blocks such as Anthropic
  // `thinking`. They are safe to cache as opaque JSON as long as they are
  // typed records; callers that understand them can pass them back unchanged.
  return typeof input.type === "string";
}

function isMessageUsage(input: unknown): input is PiAssistantMessage["usage"] {
  return (
    input === undefined ||
    (
      isRecord(input) &&
      isOptionalNumber(input.input) &&
      isOptionalNumber(input.output) &&
      isOptionalNumber(input.cacheRead) &&
      isOptionalNumber(input.cacheWrite) &&
      isOptionalNumber(input.totalTokens) &&
      isMessageCost(input.cost)
    )
  );
}

function isMessageCost(input: unknown): input is NonNullable<NonNullable<PiAssistantMessage["usage"]>["cost"]> {
  return input === undefined || (
    isRecord(input) &&
    isOptionalNumber(input.input) &&
    isOptionalNumber(input.output) &&
    isOptionalNumber(input.cacheRead) &&
    isOptionalNumber(input.cacheWrite) &&
    isOptionalNumber(input.total)
  );
}

function isUsage(input: unknown): input is StoredProviderResponse["usage"] {
  return (
    isRecord(input) &&
    isOptionalNumber(input.inputTokens) &&
    isOptionalNumber(input.uncachedInputTokens) &&
    isOptionalNumber(input.cacheReadTokens) &&
    isOptionalNumber(input.cacheWriteTokens) &&
    isOptionalNumber(input.billableInputTokens) &&
    isOptionalNumber(input.outputTokens) &&
    isOptionalNumber(input.totalTokens) &&
    isOptionalNumber(input.costUSD) &&
    isOptionalNumber(input.inputCostUSD) &&
    isOptionalNumber(input.outputCostUSD) &&
    isOptionalNumber(input.cacheReadCostUSD) &&
    isOptionalNumber(input.cacheWriteCostUSD)
  );
}

function isOptionalNumber(input: unknown): boolean {
  return input === undefined || typeof input === "number";
}

function isOptionalString(input: unknown): boolean {
  return input === undefined || typeof input === "string";
}

function stageForTelemetry(requestStage: ReviewStage | undefined, parsed: unknown): ReviewStage | 0 {
  if (requestStage !== undefined) {
    return requestStage;
  }
  return isRecord(parsed) && isReviewStage(parsed.stage) ? parsed.stage : 0;
}

function isRecord(input: unknown): input is Record<string, unknown> {
  return Boolean(input && typeof input === "object" && !Array.isArray(input));
}
