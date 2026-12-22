import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { modelId, provider } from "../shared/settings.ts";

const exec = promisify(execFile);

// Only these sanitized messages may appear on the GitHub Check.
export class ModelError extends Error {}

type Evidence = {
  repo: string;
  number: number;
  head: string;
  base: string;
  token: string;
  system: string;
  history: string;
  context: object;
};

async function checkout(
  dir: string,
  { repo, number, head, base, token }: Evidence,
  signal: AbortSignal,
) {
  if (![head, base].every((sha) => /^[a-f0-9]{40}$/.test(sha)))
    throw Error("Invalid PR revision");
  const auth = Buffer.from(`x-access-token:${token}`).toString("base64");
  const git = (...args: string[]) =>
    exec(
      "git",
      [
        "--config-env=http.extraHeader=GIT_AUTH",
        "-c",
        "core.hooksPath=/dev/null",
        ...args,
      ],
      {
        cwd: dir,
        signal,
        env: {
          ...process.env,
          GIT_AUTH: `Authorization: Basic ${auth}`,
          GIT_TERMINAL_PROMPT: "0",
          GIT_LFS_SKIP_SMUDGE: "1",
        },
      },
    );
  await git("init", "-q", "source");
  const run = (...args: string[]) => git("-C", "source", ...args);
  await run("remote", "add", "origin", `https://github.com/${repo}.git`);
  // Fetch both histories for the merge base, but only materialize blobs needed for the snapshot and diff.
  await run(
    "fetch",
    "--no-tags",
    "--filter=blob:none",
    "origin",
    `refs/pull/${number}/head`,
    base,
  );
  if ((await run("rev-parse", "FETCH_HEAD")).stdout.trim() !== head)
    throw Error("PR head moved before checkout");
  await run("checkout", "--detach", "--no-recurse-submodules", head);
  const diff = ["diff", "--no-ext-diff", "--no-textconv", "--no-color"];
  const range = `${base}...${head}`;
  const patch = join(dir, "full.diff");
  await run(...diff, "--output", patch, range, "--");
  if (!(await stat(patch)).size) throw Error("Empty diff");
  await run(
    ...diff,
    "--numstat",
    "--output",
    join(dir, "files.tsv"),
    range,
    "--",
  );
}

export async function assess(
  env: NodeJS.ProcessEnv,
  evidence: Evidence,
  signal?: AbortSignal,
) {
  const model = env.KR_MODEL!;
  if (!model || !modelId.test(model)) throw Error("Invalid model ID");
  const claude = provider(model) === "Anthropic";
  const catalog = claude ? anthropicProvider() : openaiProvider();
  const native = catalog.getModels().find((entry) => entry.id === model);
  // Model-level transport settings would override the Buildkite proxy.
  const { baseUrl, api, headers, ...definition } = native ?? { id: model };
  const endpoint = env.BUILDKITE_AGENT_ENDPOINT!.replace(/\/+$/, "");
  const config = {
    api: claude ? "anthropic-messages" : "openai-responses",
    baseUrl: `${endpoint}/ai/${claude ? "anthropic" : "openai/v1"}`,
    apiKey: "$BUILDKITE_AGENT_ACCESS_TOKEN",
    headers: claude
      ? { Authorization: "Token $BUILDKITE_AGENT_ACCESS_TOKEN" }
      : undefined,
    models: [definition],
  };
  const timeout = AbortSignal.timeout(15 * 60_000);
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const dir = await mkdtemp(join(tmpdir(), "kitereviewer-"));
  try {
    await checkout(dir, evidence, deadline);
    await writeFile(
      join(dir, "models.json"),
      JSON.stringify({ providers: { buildkite: config } }),
    );
    await writeFile(join(dir, "policy.md"), evidence.system);
    await writeFile(
      join(dir, "pr.json"),
      JSON.stringify(evidence.context, null, 2),
    );
    const prompt =
      `Review ${evidence.repo}#${evidence.number} in this order:
1. Read pr.json for intent and discussion, then files.tsv for the list of changed files (additions, deletions, path).
2. Read full.diff end to end before investigating individual changes. Follow each continuation offset until you reach the end.
3. Inspect surrounding code in source/ to check behavior, callers and tests. Recheck previous findings against this revision.
4. Before returning your verdict, compare your review with files.tsv and revisit any changes you missed.\n` +
      (evidence.history
        ? `\nYour previous reviews:\n${evidence.history}`
        : "This is the first review. Include a non-empty body.");
    let result = await runPi(dir, env, prompt, deadline);
    if (!evidence.history && !result.body.trim()) {
      console.warn("Empty first review. Retrying the model once.");
      result = await runPi(
        dir,
        env,
        `${prompt} If you found no issues, say so.`,
        deadline,
      );
      if (!result.body.trim()) throw Error("Empty first review after retry");
    }
    return result;
  } catch (error) {
    if (timeout.aborted)
      throw new ModelError(
        "Review timed out after 15 minutes. Check the build log for rate limits or split the change.",
      );
    throw error;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function runPi(
  dir: string,
  env: NodeJS.ProcessEnv,
  prompt: string,
  signal: AbortSignal,
) {
  const child = spawn(
    join(import.meta.dirname, "../node_modules/.bin/pi"),
    [
      "--mode",
      "json",
      "--offline",
      "--no-session",
      "--agent-dir",
      dir,
      "--no-approve",
      "--no-context-files",
      "--no-skills",
      "--no-extensions",
      "--extension",
      join(import.meta.dirname, "rate-limit.ts"),
      "--no-mcp",
      "--tools",
      "read,grep,find,ls",
      "--model",
      `buildkite/${env.KR_MODEL}`,
      "--system-prompt",
      join(dir, "policy.md"),
      "--print",
      prompt,
    ],
    {
      cwd: dir,
      signal,
      stdio: ["ignore", "pipe", "inherit"],
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        BUILDKITE_AGENT_ACCESS_TOKEN: env.BUILDKITE_AGENT_ACCESS_TOKEN,
      },
    },
  );
  let failure: string | undefined;
  const name = provider(env.KR_MODEL!);
  const [[code], finalText] = await Promise.all([
    once(child, "close"),
    readEvents(),
  ]);
  signal.throwIfAborted();
  if (failure) throw new ModelError(failure);
  if (code !== 0 || !finalText)
    throw new ModelError(
      `No completed model review from ${name} (Pi exit ${code})`,
    );
  const { body, clean } = JSON.parse(finalText);
  if (typeof body !== "string" || typeof clean !== "boolean")
    throw Error("Invalid model response");
  return { body, clean };

  async function readEvents() {
    let finalText: string | undefined;
    // The initial prompt contains no code. Never accept a verdict without a diff read.
    const reads = new Map<string, { start: number; limit: number }>();
    let sawDiff = false;
    for await (const line of createInterface({ input: child.stdout })) {
      if (!line.startsWith("{")) continue;
      const event = JSON.parse(line);
      if (event.type === "auto_retry_start") {
        console.warn(
          `Pi retry ${event.attempt}/${event.maxAttempts} in ${event.delayMs / 1000}s or after the rate limit resets, whichever is later.`,
        );
      }
      if (event.type === "compaction_start")
        console.log(`Pi: compaction started (${event.reason})`);
      if (event.type === "compaction_end") {
        const { result, aborted } = event;
        console.log(
          result
            ? `Pi: compaction finished, ${result.tokensBefore} tokens to ~${result.estimatedTokensAfter}`
            : `Pi: compaction ${aborted ? "aborted" : "failed"}`,
        );
      }
      if (
        event.type === "tool_execution_start" &&
        event.toolName === "read" &&
        typeof event.args.path === "string" &&
        resolve(dir, event.args.path) === join(dir, "full.diff")
      ) {
        reads.set(event.toolCallId, {
          start: Math.max(1, event.args.offset ?? 1),
          limit: event.args.limit ?? Infinity,
        });
      }
      if (event.type === "tool_execution_end") {
        const read = reads.get(event.toolCallId);
        reads.delete(event.toolCallId);
        if (!read || event.isError) continue;
        const { start, limit } = read;
        // Pi appends a continuation notice when a requested limit cuts the read short.
        const count =
          event.result.details?.truncation?.outputLines ??
          Math.min(
            limit,
            event.result.content[0].text.match(/[^\n]+/g)?.length ?? 0,
          );
        if (count > 0) {
          console.log(`Pi: read full.diff lines ${start}-${start + count - 1}`);
          sawDiff = true;
        }
      }
      if (event.type !== "message_end" || event.message.role !== "assistant")
        continue;
      const { stopReason, usage, content, errorMessage = "" } = event.message;
      console.log(`Pi: ${stopReason}, ${usage.totalTokens} tokens`);
      failure = undefined;
      if (stopReason === "error") {
        const status = errorMessage.match(/\b[45]\d\d\b/)?.[0];
        if (status === "429" && /spend limit/i.test(errorMessage)) {
          failure = `${name} monthly spend limit exceeded (HTTP 429). Check your Buildkite spending limit before rerunning.`;
          child.kill();
          break;
        }
        if (status === "429") {
          const kind = /tokens rate limit/i.test(errorMessage)
            ? "token rate"
            : "rate";
          failure = `${name} ${kind} limit exceeded (HTTP 429). Check Model Providers quotas or reduce concurrent jobs.`;
        } else if (status === "401" || status === "403") {
          failure = `${name} access denied (HTTP ${status}). Check Model Providers and the agent's ai_proxy permission.`;
        } else {
          failure = `No completed model review: ${name} request failed${status ? ` (HTTP ${status})` : ""}. Check the model ID and provider availability.`;
        }
        console.warn(failure);
      } else if (stopReason === "length") {
        failure = `No completed model review: ${name} reached its output token limit.`;
      }
      finalText =
        stopReason === "stop"
          ? content
              .filter((part: { type: string }) => part.type === "text")
              .map((part: { text: string }) => part.text)
              .join("")
          : undefined;
    }
    if (finalText && !sawDiff) throw Error("Pi did not read the diff");
    return finalText;
  }
}
