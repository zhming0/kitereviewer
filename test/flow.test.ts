import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import { parse } from "yaml";
import { begin, changeRuntime, discover, type Api } from "../web/pipelines.ts";
import { defaults } from "../shared/settings.ts";
import { builtInPolicy } from "../shared/policy.ts";
import { route, review } from "../runtime/review.ts";

const diff = `diff --git a/cart.ts b/cart.ts
--- a/cart.ts
+++ b/cart.ts
@@ -3 +3 @@
-  return subtotal >= 50 ? 0 : 5;
+  return subtotal > 50 ? 0 : 5;`;

const sample = {
  action: "opened",
  repository: { full_name: "northstar/store" },
  installation: { id: 1 },
  number: 42,
  pull_request: {
    state: "open",
    draft: false,
    user: { login: "piper" },
    base: { repo: { id: 1 } },
    head: { repo: { id: 1 }, sha: "a".repeat(40) },
  },
};

test("register disabled, bind secrets to review builds, rediscover and edit without clobbering YAML", async () => {
  const pipelines = new Map<string, any>(),
    secrets: any[] = [],
    triggers: any[] = [];
  const api: Api = async (path, method, data: any) => {
    if (path.includes("/triggers")) {
      if (!method) return { items: [{ ...triggers[0], id: "trigger" }] };
      triggers.push(data);
      return { id: "trigger", endpoint_url: "https://example.invalid/hook" };
    }
    if (path.endsWith("/secrets")) {
      secrets.push(data);
      return {};
    }
    if (method === "POST") {
      const p = { ...data, id: `pipeline-${pipelines.size}` };
      pipelines.set(path + "/" + data.slug, p);
      return p;
    }
    if (method === "PATCH") return Object.assign(pipelines.get(path), data);
    return pipelines.get(path) ?? [...pipelines.values()].reverse();
  };
  const setup = await begin(
    api,
    "org",
    { ...defaults, name: "Scout", cluster: "blue" },
    "https://example.org/kitereviewer/",
    "2026.12.17-1095336",
  );
  assert.equal(triggers[0].enabled, false);
  assert.deepEqual(setup.manifest.default_events, [
    "pull_request",
    "issue_comment",
    "check_run",
  ]);
  assert.equal(setup.manifest.default_permissions.checks, "write");
  assert.equal(setup.manifest.default_permissions.issues, "read");
  assert.ok(Buffer.byteLength(triggers[0].filter.expression) <= 256);
  assert.match(triggers[0].filter.expression, /rerequested/);
  assert.match(triggers[0].filter.expression, /comment.body.matches/);
  for (const event of setup.manifest.default_events)
    assert.ok(triggers[0].filter.expression.includes(`"${event}"`));
  assert.equal(
    setup.manifest.redirect_url,
    "https://example.org/kitereviewer/",
  );
  assert.equal(
    setup.manifest.hook_attributes.url,
    "https://example.invalid/hook",
  );
  assert.equal((await discover(api, "org"))!.warnings.length, 1);
  await setup.finish({
    id: 19,
    slug: "scout-reviews",
    pem: "private material",
    webhook_secret: "signature",
  });
  assert.deepEqual(triggers[1], {
    enabled: true,
    verification: { strategy: "hmac", secret: "signature" },
  });
  const [worker, hook] = pipelines.values();
  assert.equal(secrets.length, 1);
  const [secret] = secrets;
  assert.equal(secret.value, "private material");
  assert.equal(parse(secret.policy)[0].pipeline_id, worker.id);
  const step = parse(worker.configuration).steps[0];
  assert.deepEqual(step.secrets, { KR_KEY: secret.key });
  assert.ok(!worker.configuration.includes(secret.value));
  assert.match(step.command, /-e BUILDKITE_AGENT_ENDPOINT /);
  assert.match(step.command, /-e BUILDKITE_AGENT_ACCESS_TOKEN /);
  assert.match(step.command, /-e BUILDKITE_BUILD_URL -e BUILDKITE_JOB_ID /);
  assert.match(parse(hook.configuration).steps[0].command, /-e KR_REQUESTED /);
  assert.doesNotMatch(hook.configuration, /BUILDKITE_AGENT_ACCESS_TOKEN/);
  assert.equal(parse(hook.configuration).steps[0].secrets, undefined);
  worker.configuration += "\n# maintained by the user\nnotify: []\n";
  const original = (await discover(api, "org"))!.reviewers[0];
  assert.equal(original.appId, "19");
  assert.equal(original.appSlug, "scout-reviews");
  assert.equal(original.everyone, false);
  assert.match(step.command, /-e KR_EVERYONE /);
  await discover(api, "org", {
    ...original,
    model: "gpt-4.1",
    updates: false,
    everyone: true,
  });
  assert.match(worker.configuration, /# maintained by the user/);
  assert.deepEqual(parse(worker.configuration).notify, []);
  assert.equal(parse(worker.configuration).env.KR_MODEL, "gpt-4.1");
  assert.equal(parse(hook.configuration).env.KR_UPDATES, "false");
  await assert.rejects(discover(api, "org", original), /Reload/);
  const latest = "2027.1.1-1000001";
  const get = async () => (await discover(api, "org"))!.reviewers[0];
  await assert.rejects(
    changeRuntime(api, "org", original, "upgrade", latest),
    /Reload/,
  );
  const edited = await get();
  const failHook: Api = async (path, method, data) => {
    if (method === "PATCH" && path.endsWith("-webhook")) throw Error("offline");
    return api(path, method, data);
  };
  await assert.rejects(
    changeRuntime(failHook, "org", edited, "upgrade", latest),
    /offline/,
  );
  assert.deepEqual(await get(), edited);
  await changeRuntime(api, "org", edited, "upgrade", latest);
  for (const p of [worker, hook]) {
    const step = parse(p.configuration).steps[0];
    assert.equal(step.image, `ghcr.io/zhming0/kitereviewer:${latest}`);
    assert.doesNotMatch(step.command, /docker/);
  }
  const upgraded = await get();
  assert.equal(upgraded.previous, edited.version);
  await assert.rejects(
    changeRuntime(api, "org", upgraded, "upgrade", edited.version),
    /Reload/,
  );
  await discover(api, "org", { ...upgraded, policy: "team/policies" });
  await changeRuntime(api, "org", await get(), "rollback", latest);
  const restored = await get();
  assert.equal(restored.appSlug, "scout-reviews");
  assert.equal(restored.version, edited.version);
  assert.equal(restored.previous, undefined);
  assert.equal(restored.policy, "team/policies");
  assert.equal(restored.model, "gpt-4.1");
  assert.equal(restored.everyone, true);
  for (const p of [worker, hook]) {
    const step = parse(p.configuration).steps[0];
    assert.equal(step.image, undefined);
    assert.match(step.command, /docker run/);
    p.configuration = p.configuration
      .replace(restored.version, "2026.12.17-1045358")
      .replace("-e BUILDKITE_BUILD_URL -e BUILDKITE_JOB_ID ", "")
      .replace("-e KR_REQUESTED ", "")
      .replace(/^  KR_REQUESTED: .*\n/m, "")
      .replace("-e KR_EVERYONE ", "")
      .replace(/^  KR_EVERYONE: .*\n/m, "");
  }
  const legacy = (await discover(api, "org"))!;
  assert.match(legacy.warnings[0], /including forks/);
  await assert.rejects(
    discover(api, "org", {
      ...legacy.reviewers[0],
      model: "claude-sonnet-5-5",
    }),
    /Upgrade/,
  );
  await changeRuntime(api, "org", legacy.reviewers[0], "upgrade", latest);
  await discover(api, "org", { ...(await get()), model: "claude-sonnet-5-5" });
  assert.equal((await get()).model, "claude-sonnet-5-5");
  await assert.rejects(
    changeRuntime(api, "org", await get(), "rollback", latest),
    /OpenAI/,
  );
  assert.equal((await get()).everyone, false);
  assert.equal(parse(worker.configuration).env.KR_EVERYONE, "false");
  assert.equal(parse(worker.configuration).steps[0].command, "node /app/runtime/index.ts review");
  assert.match(worker.configuration, /# maintained by the user/);
  worker.configuration = worker.configuration.replace(
    'KR_VERSION: "1"',
    'KR_VERSION: "2"',
  );
  assert.equal((await discover(api, "org"))!.reviewers.length, 0);
});

test("route only requested events and skip drafts", () => {
  const push = { ...sample, action: "synchronize" };
  assert.equal(route(push, { KR_UPDATES: "false" }).steps.length, 0);
  assert.equal(
    route(push, { KR_UPDATES: "true", KR_TARGET: "worker" }).steps[0].trigger,
    "worker",
  );
  assert.equal(
    route(
      { ...sample, pull_request: { ...sample.pull_request, draft: true } },
      {},
    ).steps.length,
    0,
  );
  assert.equal(route({ ...sample, action: "closed" }, {}).steps.length, 0);
});

const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
});
for (const [approve, clean, change, expected] of [
  [false, true, "", "COMMENT"],
  [true, true, "", "APPROVE"],
  [true, false, "", "COMMENT"],
  [true, true, "push", null],
  [true, true, "close", null],
  [true, true, "incomplete", null],
  [true, false, "blank once", "COMMENT"],
  [true, true, "always blank", null],
  [true, true, "claude", "APPROVE"],
  [true, true, "claude-truncated", null],
  [true, true, "fork", null],
  [false, true, "read", null],
  [true, true, "forbidden", null],
  [true, true, "revoked", null],
  [true, true, "everyone-fork", "COMMENT"],
  [true, true, "everyone-read", "COMMENT"],
  [true, true, "everyone-write", "APPROVE"],
] as const)
  test(`approval=${approve}, clean=${clean}, change=${change || "none"}`, async () => {
    const request = route(sample, { KR_TARGET: "worker" }).steps[0].build.env;
    let reads = 0,
      attempts = 0,
      post = null;
    const result = review(
      {
        ...request,
        KR_APP: "19",
        KR_KEY: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
        KR_APPROVE: String(approve),
        KR_EVERYONE: change.startsWith("everyone-") ? "true" : undefined,
        KR_POLICY: "team/standards",
        KR_MODEL: change.startsWith("claude") ? "claude-sonnet-5-5" : "gpt-4.1",
        BUILDKITE_AGENT_ENDPOINT: "https://agent.example.org/v3/",
        BUILDKITE_AGENT_ACCESS_TOKEN: "job-token",
      },
      async (url, init) => {
        const path = new URL(String(url)).pathname;
        const headers = new Headers(init?.headers);
        if (path === "/app") return Response.json({ slug: "scout" });
        if (path === "/app/installations/1/access_tokens") {
          const [header, payload, signature] = headers
            .get("Authorization")!
            .slice(7)
            .split(".");
          assert.ok(
            verify(
              "RSA-SHA256",
              Buffer.from(`${header}.${payload}`),
              publicKey,
              Buffer.from(signature, "base64url"),
            ),
          );
          return Response.json({ token: "installation" });
        }
        if (url === "https://agent.example.org/v3/ai/anthropic/v1/messages") {
          assert.equal(headers.get("Authorization"), "Token job-token");
          const payload = JSON.parse(String(init?.body));
          assert.equal(payload.model, "claude-sonnet-5-5");
          assert.ok(payload.system.startsWith(builtInPolicy + "\n"));
          assert.match(payload.system, /trusted policy.md/);
          assert.deepEqual(payload.messages, [{ role: "user", content: diff }]);
          return Response.json({
            stop_reason: change === "claude" ? "end_turn" : "max_tokens",
            content: [
              {
                type: "text",
                text: JSON.stringify({ clean, body: "feedback" }),
              },
            ],
          });
        }
        if (url === "https://agent.example.org/v3/ai/openai/v1/responses") {
          assert.equal(headers.get("Authorization"), "Bearer job-token");
          assert.equal(init?.method, "POST");
          const { model, input, text, store } = JSON.parse(String(init.body));
          assert.equal(text.format.type, "json_object");
          assert.equal(store, false);
          assert.equal(model, "gpt-4.1");
          assert.ok(input[0].content.startsWith(builtInPolicy + "\n"));
          for (const name of [
            "policy.md",
            "skills/money/SKILL.md",
            "AGENTS.md",
            ".agents/skills/money/SKILL.md",
          ])
            assert.ok(input[0].content.includes("trusted " + name));
          assert.equal(input[1].content, diff);
          assert.ok(!input[0].content.includes(diff));
          attempts++;
          const blank =
            change === "always blank" ||
            (change === "blank once" && attempts === 1);
          return Response.json({
            status: change === "incomplete" ? "incomplete" : "completed",
            output: [
              { type: "reasoning" },
              {
                type: "message",
                content: [
                  {
                    type: "output_text",
                    text: JSON.stringify(
                      blank
                        ? { clean: true, body: " " }
                        : { clean, body: "feedback" },
                    ),
                  },
                ],
              },
            ],
          });
        }
        assert.equal(headers.get("Authorization"), "Bearer installation");
        if (path === "/repos/northstar/store/collaborators/piper/permission") {
          if (change === "forbidden")
            return new Response(null, { status: 403 });
          return Response.json({
            permission:
              change.endsWith("read") || (change === "revoked" && reads === 2)
                ? "read"
                : "write",
          });
        }
        if (path.includes("/contents/")) {
          assert.equal(new URL(String(url)).search, "");
          const name = path.split("/contents/")[1];
          return Response.json(
            name.endsWith("skills")
              ? [{ type: "dir", name: "money" }]
              : {
                  encoding: "base64",
                  content: Buffer.from("trusted " + name).toString("base64"),
                },
          );
        }
        if (path === "/repos/northstar/store/pulls/42/reviews") {
          if (init?.method === "GET") return Response.json([]);
          assert.equal(init?.method, "POST");
          post = JSON.parse(String(init.body));
          return Response.json({});
        }
        assert.equal(path, "/repos/northstar/store/pulls/42");
        if (headers.get("Accept")?.endsWith(".diff")) {
          assert.ok(!["fork", "read", "forbidden"].includes(change));
          return new Response(diff);
        }
        reads++;
        return Response.json({
          ...sample.pull_request,
          state: reads === 2 && change === "close" ? "closed" : "open",
          head: {
            repo: { id: change.endsWith("fork") ? 2 : 1 },
            sha:
              reads === 2 && change === "push"
                ? "b".repeat(40)
                : sample.pull_request.head.sha,
          },
        });
      },
    );
    if (change === "forbidden") {
      await assert.rejects(result, /GitHub request failed: 403/);
      assert.equal(post, null);
      return;
    }
    if (change === "always blank") {
      await assert.rejects(result, /empty/i);
      assert.equal(attempts, 2);
      assert.equal(post, null);
      return;
    }
    if (change === "incomplete" || change === "claude-truncated") {
      await assert.rejects(result, /No completed model review/);
      assert.equal(post, null);
      return;
    }
    await result;
    assert.equal(reads, change === "fork" || change === "read" ? 1 : 2);
    assert.deepEqual(
      post,
      expected
        ? {
            event: expected,
            body: "feedback",
            commit_id: sample.pull_request.head.sha,
          }
        : null,
    );
  });
