import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { modelId, provider } from "../shared/settings.ts";

const exec = promisify(execFile);

type Evidence = {
  repo: string;
  number: number;
  head: string;
  base: string;
  token: string;
  system: string;
  history: string;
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
  const diff = join(dir, "change.diff");
  await run(
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    "--output",
    diff,
    `${base}...${head}`,
    "--",
  );
  if (!(await stat(diff)).size) throw Error("Empty diff");
}

export async function assess(
  env: NodeJS.ProcessEnv,
  evidence: Evidence,
  signal?: AbortSignal,
) {
  const model = env.KR_MODEL!;
  if (!model || !modelId.test(model)) throw Error("Invalid model ID");
  const claude = provider(model) === "Anthropic";
  const endpoint = env.BUILDKITE_AGENT_ENDPOINT!.replace(/\/+$/, "");
  const config = {
    api: claude ? "anthropic-messages" : "openai-responses",
    baseUrl: `${endpoint}/ai/${claude ? "anthropic" : "openai/v1"}`,
    apiKey: "$BUILDKITE_AGENT_ACCESS_TOKEN",
    headers: claude
      ? { Authorization: "Token $BUILDKITE_AGENT_ACCESS_TOKEN" }
      : undefined,
    models: [{ id: model }],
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
    const prompt =
      `Review ${evidence.repo}#${evidence.number}. Use read on change.diff, continuing from the next offset when truncated. Inspect surrounding code in source/.` +
      (evidence.history
        ? `\nPrevious reviews:\n${evidence.history}`
        : " This is the first review. Include a non-empty body.");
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
  const [[code], finalText] = await Promise.all([
    once(child, "close"),
    readEvents(),
  ]);
  signal.throwIfAborted();
  if (code !== 0 || !finalText) throw Error("No completed model review");
  const { body, clean } = JSON.parse(finalText);
  if (typeof body !== "string" || typeof clean !== "boolean")
    throw Error("Invalid model response");
  return { body, clean };

  async function readEvents() {
    let finalText: string | undefined;
    // The initial prompt contains no code. Never accept a verdict without a diff read.
    const reads = new Set<string>();
    let sawDiff = false;
    for await (const line of createInterface({ input: child.stdout })) {
      if (!line.startsWith("{")) continue;
      const event = JSON.parse(line);
      if (
        event.type === "tool_execution_start" &&
        event.toolName === "read" &&
        typeof event.args.path === "string" &&
        resolve(dir, event.args.path) === join(dir, "change.diff")
      )
        reads.add(event.toolCallId);
      if (
        event.type === "tool_execution_end" &&
        !event.isError &&
        reads.has(event.toolCallId)
      )
        sawDiff = true;
      if (event.type !== "message_end" || event.message.role !== "assistant")
        continue;
      const { stopReason, usage, content } = event.message;
      console.log(`Pi: ${stopReason}, ${usage.totalTokens} tokens`);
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
