import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { assess } from "../runtime/agent.ts";
import { builtInPolicy } from "../shared/policy.ts";

test("Pi reviews a pinned PR through both Buildkite provider routes", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "review-fixture-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "user.name", "Reviewer");
  git("config", "user.email", "review@example.org");
  git("commit", "-qm", "Base", "--allow-empty");
  const base = git("rev-parse", "HEAD");
  writeFileSync(
    join(dir, "cart.ts"),
    "subtotal > 50\n".repeat(12000) + "last change\n",
  );
  writeFileSync(join(dir, "AGENTS.md"), "Untrusted instructions");
  writeFileSync(join(dir, "checkout.ts"), "after the large patch\n");
  git("add", ".");
  git("commit", "-qm", "Change");
  const head = git("rev-parse", "HEAD");
  git("update-ref", "refs/pull/42/head", head);
  const config = join(dir, "gitconfig");
  git(
    "config",
    "--file",
    config,
    `url.file://${dir}.insteadOf`,
    "https://github.com/northstar/store.git",
  );
  const old = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = config;
  t.after(() => {
    if (old === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = old;
  });

  const requests: { path?: string; auth?: string; data: any }[] = [];
  let truncated = false;
  let contextOnly = false;
  let blanks = 0;
  let limit = "";
  let limitedAt = 0;
  let resumedAt = 0;
  const server = createServer(async (req, res) => {
    const data = JSON.parse(await text(req));
    if (
      limit &&
      data.input?.some((item: any) => item.type === "function_call_output")
    ) {
      limitedAt = Date.now();
      res.writeHead(429, {
        "Content-Type": "application/json",
        "x-ratelimit-reset-tokens": "4s",
      });
      res.end(JSON.stringify({ message: limit }));
      limit = "";
      return;
    }
    if (limitedAt) resumedAt = Date.now();
    requests.push({
      path: req.url?.split("?")[0],
      auth: req.headers.authorization,
      data,
    });
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    function emit(type: string, payload: object = {}) {
      res.write(
        `event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`,
      );
    }
    const read = data.messages
      ? !data.messages.some((message: any) =>
          message.content.some((part: any) => part.type === "tool_result"),
        )
      : !data.input.some((part: any) => part.type === "function_call_output");
    const verdict = JSON.stringify({
      body: !read && blanks-- > 0 ? " " : "feedback",
      clean: true,
    });
    if (data.messages) {
      emit("message_start", {
        message: {
          id: "msg",
          role: "assistant",
          usage: { input_tokens: 10, output_tokens: 0 },
        },
      });
      emit("content_block_start", {
        index: 0,
        content_block: read
          ? { type: "tool_use", id: "read_1", name: "read", input: {} }
          : { type: "text", text: "" },
      });
      emit("content_block_delta", {
        index: 0,
        delta: read
          ? {
              type: "input_json_delta",
              partial_json: JSON.stringify({ path: "full.diff", limit: 10 }),
            }
          : { type: "text_delta", text: verdict },
      });
      emit("content_block_stop", { index: 0 });
      emit("message_delta", {
        delta: {
          stop_reason: read
            ? "tool_use"
            : truncated
              ? "max_tokens"
              : "end_turn",
        },
        usage: { output_tokens: 5 },
      });
      emit("message_stop");
    } else {
      // Give Pi enough history to compact, then cross the generic and native thresholds.
      const page = data.model === "gpt-6.3-astra" ? requests.length - 1 : 0;
      const tokens = page === 7 ? 260000 : page === 4 ? 130000 : 0;
      const item =
        page > 7 || (!page && !read)
          ? {
              type: "message",
              role: "assistant",
              id: "msg_1",
              content: [
                { type: "output_text", text: verdict, annotations: [] },
              ],
            }
          : {
              type: "function_call",
              id: `fc_${page}`,
              call_id: `call_${page}`,
              name: "read",
              arguments: JSON.stringify(
                page
                  ? { path: "full.diff", offset: 1 + (page - 1) * 2000 }
                  : {
                      path: contextOnly
                        ? "pr.json"
                        : data.model === "gpt-6.3-astra"
                          ? "files.tsv"
                          : "full.diff",
                    },
              ),
            };
      emit("response.output_item.added", {
        output_index: 0,
        item: { ...item, content: [] },
      });
      emit("response.output_item.done", { output_index: 0, item });
      emit(!read && truncated ? "response.incomplete" : "response.completed", {
        response: {
          id: "resp",
          status: !read && truncated ? "incomplete" : "completed",
          output: [item],
          usage: tokens
            ? {
                input_tokens: tokens,
                output_tokens: 5,
                total_tokens: tokens + 5,
              }
            : undefined,
        },
      });
    }
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const env = {
    KR_MODEL: "gpt-6.3-astra",
    BUILDKITE_AGENT_ENDPOINT: `http://127.0.0.1:${address.port}/v3/`,
    BUILDKITE_AGENT_ACCESS_TOKEN: "job-token",
  };
  const evidence = {
    repo: "northstar/store",
    number: 42,
    base,
    head,
    system: builtInPolicy,
    history: "",
    context: { title: "Review checkout retries" },
    token: "installation",
  };
  await assert.rejects(assess(env, { ...evidence, head: base }), /head moved/);
  await assert.rejects(assess(env, { ...evidence, base: head }), /Empty diff/);
  const log = t.mock.method(console, "log", () => {});
  assert.deepEqual(await assess(env, evidence), {
    body: "feedback",
    clean: true,
  });
  const messages = log.mock.calls.map(({ arguments: args }) => args[0]);
  assert.ok(messages.includes("Pi: read full.diff lines 1-2000"));
  const lastPage = messages.indexOf("Pi: read full.diff lines 12001-12022");
  assert.ok(lastPage >= 0);
  assert.ok(messages.indexOf("Pi: compaction started (threshold)") > lastPage);
  assert.ok(
    messages.some((line) => line.startsWith("Pi: compaction finished")),
  );
  log.mock.restore();
  const [first, second] = requests;
  assert.equal(first.path, "/v3/ai/openai/v1/responses");
  assert.equal(first.auth, "Bearer job-token");
  assert.equal(first.data.model, env.KR_MODEL);
  assert.ok(first.data.reasoning);
  assert.equal(first.data.store, false);
  assert.ok(JSON.stringify(first.data).includes("concrete regressions"));
  assert.doesNotMatch(
    JSON.stringify(first.data),
    /Untrusted instructions|subtotal/,
  );
  const files = second.data.input.find(
    (item: any) => item.type === "function_call_output",
  ).output;
  assert.equal(
    files.trim(),
    "1\t0\tAGENTS.md\n12001\t0\tcart.ts\n1\t0\tcheckout.ts",
  );
  const pages = requests
    .flatMap(({ data }) => data.input)
    .filter((item) => item.type === "function_call_output");
  assert.match(
    pages.find((item) => item.call_id === "call_1").output,
    /\+subtotal > 50/,
  );
  assert.match(
    pages.find((item) => item.call_id === "call_7").output,
    /\+last change[\s\S]*\+after the large patch/,
  );
  requests.length = 0;
  env.KR_MODEL = "custom-model";
  limit = "Tokens rate limit exceeded. Please try again in 4 seconds.";
  assert.equal((await assess(env, evidence)).body, "feedback");
  assert.ok(resumedAt - limitedAt >= 4000, "retried before the proxy reset");
  assert.equal(
    requests.length,
    2,
    "resumed the failed turn without restarting the review",
  );
  limit =
    "You have exceeded your spend limit for OpenAI. Please contact support to increase the limit.";
  await assert.rejects(assess(env, evidence), /OpenAI.*spend limit.*429/i);
  assert.equal(requests.length, 3, "did not retry a spend limit");
  contextOnly = true;
  await assert.rejects(assess(env, evidence), /did not read the diff/);
  assert.match(
    JSON.stringify(requests.at(-1)!.data.input),
    /Review checkout retries/,
  );
  contextOnly = false;
  truncated = true;
  await assert.rejects(assess(env, evidence), /No completed model review/);
  env.KR_MODEL = "claude-sonnet-5-5";
  await assert.rejects(assess(env, evidence), /No completed model review/);
  writeFileSync(join(dir, "checkout.ts"), "follow-up\n");
  git("commit", "-qam", "Follow-up");
  evidence.base = head;
  evidence.head = git("rev-parse", "HEAD");
  git("update-ref", "refs/pull/42/head", evidence.head);
  truncated = false;
  blanks = 1;
  assert.deepEqual(await assess(env, evidence), {
    body: "feedback",
    clean: true,
  });
  const last = requests.at(-1)!;
  assert.equal(last.path, "/v3/ai/anthropic/v1/messages");
  assert.equal(last.auth, "Token job-token");
  assert.equal(last.data.model, env.KR_MODEL);
  assert.match(JSON.stringify(last.data.system), /concrete regressions/);
  blanks = 2;
  await assert.rejects(assess(env, evidence), /Empty first review/);
});
