import test from "node:test";
import assert from "node:assert/strict";
import { parse } from "yaml";
import { defaults } from "../shared/settings.ts";
import {
  begin,
  buildkite,
  changeRuntime,
  discover,
  type Api,
} from "../web/pipelines.ts";

const org = "northstar";
const latest = "2026.12.17-1061222";

test("GitHub App setup requests Contents write access only for approvals", async () => {
  const api: Api = async () => ({
    slug: "scout",
    endpoint_url: "https://example.invalid/hook",
  });
  const settings = { ...defaults, name: "Scout", cluster: "dev" };
  const callback = "https://example.invalid/";
  const comments = await begin(
    api,
    org,
    settings,
    callback,
    "2026.12.18-1012417",
  );
  assert.equal(comments.manifest.default_permissions.issues, "write");
  assert.equal(comments.manifest.public, false);
  const approvals = await begin(
    api,
    org,
    { ...settings, approve: true },
    callback,
    latest,
  );
  assert.equal(comments.manifest.default_permissions.contents, "read");
  assert.equal(approvals.manifest.default_permissions.contents, "write");
});

async function fixture(
  queue = "",
  version = "2026.12.17-1061221",
  accounts = defaults.accounts,
) {
  const pipelines = new Map();
  const triggers = new Map();
  const api: Api = async (path, method = "GET", data: any) => {
    if (path.endsWith("/triggers")) {
      const key = `${path}/trigger`;
      if (method === "GET") return { items: [triggers.get(key)] };
      const trigger = { id: "trigger", ...data };
      triggers.set(key, trigger);
      return { ...trigger, endpoint_url: "https://example.invalid/hook" };
    }
    if (path.includes("/triggers/")) {
      const trigger = { ...triggers.get(path), ...data };
      triggers.set(path, trigger);
      return trigger;
    }
    if (path.endsWith("/secrets")) return {};
    if (method === "GET") return pipelines.get(path) ?? [...pipelines.values()];
    const key = method === "POST" ? `${path}/${data.slug}` : path;
    const pipeline = { id: data.slug, ...pipelines.get(key), ...data };
    pipelines.set(key, pipeline);
    return pipeline;
  };
  const setup = await begin(
    api,
    org,
    { ...defaults, name: "Scout", cluster: "dev", queue, accounts },
    "https://example.invalid/",
    version,
  );
  await setup.finish({
    id: 2,
    slug: "scout",
    pem: "private material",
    webhook_secret: "signature",
  });
  const get = async () => (await discover(api, org))!.reviewers[0];
  const original = await get();
  const hook = `/${org}/pipelines/kr-${original.id}-webhook`;
  const trigger = `${hook}/triggers/trigger`;
  return { api, get, original, hook, trigger, manifest: setup.manifest };
}

const accounts = [
  { login: "northstar", id: 123456789 },
  { login: "oss", id: 987654321 },
];
const sharedVersion = "2026.12.28-1000000";
test("shared setup and removal keep the account filter in sync with saved settings", async () => {
  const { api, get, original, trigger, manifest } = await fixture(
    "",
    sharedVersion,
    accounts,
  );
  assert.equal(manifest.public, true);
  assert.deepEqual(original.accounts, accounts);
  const filter = async () => (await api(trigger)).filter.expression;
  assert.ok(Buffer.byteLength(await filter()) <= 256);
  assert.match(await filter(), /repository\.owner\.id.*123456789,987654321/);
  await assert.rejects(
    discover(api, org, { ...original, accounts: [] }),
    /at least one/,
  );
  await assert.rejects(
    discover(api, org, { ...original, policy: "other/policy" }),
    /policy owner/,
  );
  await discover(api, org, { ...original, accounts: accounts.slice(1) });
  assert.doesNotMatch(await filter(), /123456789/);
  assert.deepEqual((await get()).accounts, accounts.slice(1));
});

test("conversion requires a managed trigger and prevents rollback to an unguarded runtime", async () => {
  const { api, get, original, trigger } = await fixture(
    "",
    "2026.12.23-1101528",
  );
  await changeRuntime(api, org, original, "upgrade", sharedVersion);
  const edit = { ...(await get()), accounts };
  const filter = (await api(trigger)).filter;
  await api(trigger, "PATCH", { filter: { expression: "true" } });
  await assert.rejects(discover(api, org, edit), /trigger/);
  assert.deepEqual((await get()).accounts, []);
  await api(trigger, "PATCH", { filter });
  await discover(api, org, edit);
  assert.match((await api(trigger)).filter.expression, /123456789,987654321/);
  await assert.rejects(
    changeRuntime(api, org, await get(), "rollback", sharedVersion),
    /newer runtime/,
  );
});

test("new reviewers run both jobs directly in the pinned step image", async () => {
  const version = "2026.12.18-1100000";
  const { api, original } = await fixture("", version);
  assert.equal(original.version, version);
  for (const role of ["review", "webhook"]) {
    const p = await api(`/${org}/pipelines/kr-${original.id}-${role}`);
    const step = parse(p.configuration).steps[0];
    assert.equal(step.image, `ghcr.io/zhming0/kitereviewer:${version}`);
    assert.ok(step.command.includes(`node /app/runtime/index.ts ${role}`));
    assert.doesNotMatch(step.command, /docker/);
  }
});

test("both jobs use the chosen queue across setup, edits and upgrades", async () => {
  const { api, get, original, hook } = await fixture("hosted-amd64-small");
  const worker = hook.replace(/-webhook$/, "-review");
  const agents = async (path: string) =>
    parse((await api(path)).configuration).steps[0].agents;
  assert.equal(original.queue, "hosted-amd64-small");
  for (const path of [worker, hook])
    assert.equal((await agents(path)).queue, original.queue);
  await assert.rejects(
    discover(api, org, { ...original, queue: "not a key" }),
    /queue key/,
  );
  await discover(api, org, { ...original, queue: "linux:reviews.v2" });
  await changeRuntime(api, org, await get(), "upgrade", latest);
  for (const path of [worker, hook])
    assert.equal((await agents(path)).queue, "linux:reviews.v2");
  const pipeline = await api(worker);
  pipeline.configuration = pipeline.configuration.replace(
    "agents:",
    "agents:\n      os: linux",
  );
  await discover(api, org, { ...(await get()), queue: "" });
  assert.deepEqual(await agents(worker), { os: "linux" });
  assert.equal(await agents(hook), undefined);
  assert.equal((await get()).queue, "");
});

test("existing default queues survive a failed change to the second pipeline", async () => {
  const { api, get, original, hook } = await fixture();
  assert.equal(original.queue, "");
  const failHook: Api = async (path, method, data) => {
    if (path === hook && method === "PATCH") throw Error("offline");
    return api(path, method, data);
  };
  await assert.rejects(
    discover(failHook, org, { ...original, queue: "reviewers" }),
    /offline/,
  );
  assert.deepEqual(await get(), original);
  await discover(api, org, { ...original, queue: "reviewers" });
  assert.equal((await get()).queue, "reviewers");
});

test("upgrade accepts conversational mentions and rollback restores the command filter", async () => {
  const version = "2026.12.18-1012417";
  const { api, original, get, trigger } = await fixture(
    "",
    "2026.12.18-1012416",
  );
  const before = await api(trigger);
  await changeRuntime(api, org, original, "upgrade", version);
  const { expression } = (await api(trigger)).filter;
  assert.ok(Buffer.byteLength(expression) <= 256);
  const pattern = expression.match(/matches\(r"\(\?is\)([^"]+)"\)/)[1];
  const matches = new RegExp(pattern, "is");
  assert.match("@scout why not approve, review again", matches);
  assert.match("Please REVIEW this,\n@scout[bot]", matches);
  assert.doesNotMatch("Please review this", matches);
  await changeRuntime(api, org, await get(), "rollback", version);
  assert.deepEqual(await api(trigger), before);
});

test("upgrade and rollback migrate the managed trigger and gate requested reviewers", async () => {
  const { api, get, original, hook, trigger } = await fixture();
  const before = await api(trigger);
  assert.equal(
    before.filter.expression,
    'webhook.headers["HTTP_X_GITHUB_EVENT"] == "pull_request"',
  );
  const edit = async (requested: string) =>
    discover(api, org, { ...(await get()), requested });
  await assert.rejects(edit("alice"), /Upgrade/);
  await changeRuntime(api, org, original, "upgrade", latest);
  const after = await api(trigger);
  assert.match(after.filter.expression, /issue_comment/);
  assert.match(after.filter.expression, /check_run/);
  assert.deepEqual(after, { ...before, filter: after.filter });
  for (const invalid of ["@user", "org/", "org/a/b", "a b", "$(cmd)"])
    await assert.rejects(edit(invalid), /GitHub username/);
  for (const requested of ["alice", "northstar/platform-team"]) {
    await edit(requested);
    assert.equal((await get()).requested, requested);
    assert.equal(
      parse((await api(hook)).configuration).env.KR_REQUESTED,
      requested,
    );
  }
  await assert.rejects(
    changeRuntime(api, org, await get(), "rollback", latest),
    /clear it/,
  );
  await edit("");
  await changeRuntime(api, org, await get(), "rollback", latest);
  assert.deepEqual(await api(trigger), before);
  assert.deepEqual(await get(), original);
});

test("custom trigger filters survive both runtime changes", async () => {
  const { api, get, original, trigger } = await fixture();
  const filter = { expression: 'webhook.payload.action == "opened"' };
  await api(trigger, "PATCH", { filter });
  assert.match(
    (await changeRuntime(api, org, original, "upgrade", latest))!,
    /left unchanged/,
  );
  assert.deepEqual((await api(trigger)).filter, filter);
  await changeRuntime(api, org, await get(), "rollback", latest);
  assert.deepEqual((await api(trigger)).filter, filter);
});

test("failed filter write restores both pipelines; lost response does not undo success", async () => {
  const { api, get, original, trigger } = await fixture();
  let apply = false;
  const unreliable: Api = async (path, method, data) => {
    if (method === "PATCH" && path === trigger) {
      if (apply) await api(path, method, data);
      throw Error("offline");
    }
    return api(path, method, data);
  };
  await assert.rejects(
    changeRuntime(unreliable, org, original, "upgrade", latest),
    /offline/,
  );
  assert.deepEqual(await get(), original);
  apply = true;
  await changeRuntime(unreliable, org, original, "upgrade", latest);
  assert.equal((await get()).version, latest);
});

test("trigger pagination follows Buildkite cursors, not page numbers", async (t) => {
  const path = "/northstar/pipelines/hook/triggers";
  const next = `https://api.buildkite.com/v2/organizations${path}?after=cursor`;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url === next) return Response.json({ items: [2], links: {} });
    assert.ok(url.endsWith("?per_page=100"));
    return Response.json({ items: [1], links: { next } });
  });
  assert.deepEqual(await buildkite("test")(path), { items: [1, 2] });
});
