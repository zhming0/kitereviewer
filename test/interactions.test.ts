import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { route, review } from "../runtime/review.ts";

const sha = "a".repeat(40);
const sender = { type: "User", login: "sam" };
const base = {
  repository: { full_name: "acme/shop", owner: { login: "acme" } },
  installation: { id: 3 },
  sender,
};
const mention = {
  ...base,
  action: "created",
  issue: { number: 12, state: "open", pull_request: {} },
  comment: { user: sender, body: "@Scout[bot] review please" },
};
const pr = {
  state: "open",
  head: { sha, repo: { id: 2 } },
  base: { repo: { id: 2 } },
  user: { login: "jo" },
};
const request = {
  ...base,
  action: "review_requested",
  number: 12,
  pull_request: pr,
};
const check = {
  app: { id: 19 },
  name: "KiteReviewer review",
  external_id: "kitereviewer:12",
  head_sha: sha,
  pull_requests: [],
};
const rerun = { ...base, action: "rerequested", check_run: check };

test("only PR commands, matching review requests and our review reruns trigger the worker", () => {
  const triggers = (event: unknown, requested = "") =>
    route(event, { KR_REQUESTED: requested }).steps.length;
  assert.equal(
    triggers({ ...mention, issue: { number: 12, state: "open" } }),
    0,
  );
  assert.equal(
    triggers({
      ...mention,
      comment: { user: sender, body: "@scout reviewer" },
    }),
    0,
  );
  assert.equal(triggers({ ...mention, sender: { ...sender, type: "Bot" } }), 0);
  assert.equal(triggers({ ...rerun, action: "completed" }), 0);
  assert.equal(
    triggers({ ...rerun, check_run: { ...check, name: "lint" } }),
    0,
  );
  const team = { ...request, requested_team: { slug: "tools" } };
  assert.equal(triggers(team, "Acme/tools"), 1);
  assert.equal(triggers(team, "other/tools"), 0);
  const person = { ...request, requested_reviewer: { login: "casey" } };
  assert.equal(triggers(person), 0);
  assert.equal(triggers(person, "Casey"), 1);
});

const key = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ format: "pem", type: "pkcs8" })
  .toString();
const build = "https://buildkite.com/acme/review/builds/7";
const other = {
  user: { login: "other[bot]" },
  state: "COMMENTED",
  body: "unrelated",
};
const previous = {
  ...other,
  user: { login: "scout[bot]" },
  body: "Earlier finding",
};

for (const [scenario, event, expected] of [
  ["mention", mention, "success"],
  [
    "wrong app",
    { ...mention, comment: { user: sender, body: "@other review" } },
    null,
  ],
  ["read-only requester", mention, null],
  [
    "direct request",
    { ...request, requested_reviewer: { login: "scout[bot]" } },
    "success",
  ],
  [
    "another check",
    { ...rerun, check_run: { ...check, app: { id: 20 } } },
    null,
  ],
  [
    "stale check",
    { ...rerun, check_run: { ...check, head_sha: "b".repeat(40) } },
    null,
  ],
  ["empty repeat", rerun, "success"],
  ["duplicate", rerun, "success"],
  ["moved", mention, "skipped"],
  ["model failure", mention, "failure"],
  ["cancelled", mention, "cancelled"],
] as const)
  test(scenario, async () => {
    const command = route(event, { KR_TARGET: "review" }).steps[0].build.env;
    const controller = new AbortController();
    let started = false,
      assessed = false,
      posted = false,
      conclusion = null;
    const result = review(
      {
        ...command,
        KR_KEY: key,
        KR_APP: "19",
        KR_MODEL: "gpt-4.1",
        KR_EVERYONE: "true",
        BUILDKITE_AGENT_ENDPOINT: "https://example.invalid",
        BUILDKITE_AGENT_ACCESS_TOKEN: "fixture",
        BUILDKITE_BUILD_URL: build,
        BUILDKITE_JOB_ID: "job",
      },
      async (url, init) => {
        const { pathname, search } = new URL(String(url));
        const body = init?.body && JSON.parse(String(init.body));
        switch (pathname) {
          case "/app":
            return Response.json({ slug: "scout" });
          case "/app/installations/3/access_tokens":
            return Response.json({
              token: "test",
              permissions: { checks: "write" },
            });
          case "/repos/acme/shop/collaborators/sam/permission":
            return Response.json({
              permission: scenario === "read-only requester" ? "read" : "write",
            });
          case "/repos/acme/shop/pulls/12":
            if (new Headers(init?.headers).get("Accept")?.endsWith(".diff"))
              return new Response("current change");
            return Response.json(
              assessed && scenario === "moved"
                ? { ...pr, head: { sha: "b".repeat(40) } }
                : pr,
            );
          case "/repos/acme/shop/check-runs":
            assert.equal(init?.method, "POST");
            assert.equal(body.status, "in_progress");
            assert.equal(body.head_sha, sha);
            assert.equal(body.external_id, check.external_id);
            assert.equal(body.name, check.name);
            assert.equal(body.details_url, build + "#job");
            started = true;
            return Response.json({ id: 343 });
          case "/repos/acme/shop/check-runs/343":
            assert.equal(init?.method, "PATCH");
            assert.equal(body.status, "completed");
            assert.ok(!init?.signal?.aborted);
            conclusion = body.conclusion;
            return Response.json({});
          case "/repos/acme/shop/contents/.agents/skills":
          case "/repos/acme/shop/contents/AGENTS.md":
            return new Response(null, { status: 404 });
          case "/repos/acme/shop/pulls/12/reviews":
            if (init?.method === "GET")
              return Response.json(
                search.endsWith("page=1") ? Array(100).fill(other) : [previous],
              );
            assert.deepEqual(body, {
              commit_id: sha,
              event: "COMMENT",
              body: "New finding",
            });
            posted = true;
            return Response.json({});
          case "/ai/openai/v1/responses": {
            assert.ok(started);
            assessed = true;
            assert.match(
              body.input[1].content,
              /Earlier finding[\s\S]*current change/,
            );
            assert.doesNotMatch(body.input[1].content, /unrelated|@Scout/);
            if (scenario === "model failure")
              return new Response(null, { status: 503 });
            if (scenario === "cancelled") {
              controller.abort();
              init?.signal?.throwIfAborted();
            }
            const text = JSON.stringify({
              clean: false,
              body:
                scenario === "duplicate"
                  ? previous.body
                  : scenario === "empty repeat"
                    ? ""
                    : "New finding",
            });
            return Response.json({
              status: "completed",
              output: [
                { type: "message", content: [{ type: "output_text", text }] },
              ],
            });
          }
          default:
            throw Error(pathname);
        }
      },
      controller.signal,
    );
    if (expected === "failure") await assert.rejects(result, /503/);
    else if (expected === "cancelled") await assert.rejects(result, /abort/i);
    else await result;
    assert.equal(started, expected !== null);
    assert.equal(assessed, expected !== null);
    assert.equal(conclusion, expected);
    assert.equal(
      posted,
      scenario === "mention" || scenario === "direct request",
    );
  });
