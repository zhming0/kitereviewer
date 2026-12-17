import test from "node:test";
import assert from "node:assert/strict";
import { parse } from "yaml";
import { demoApi } from "../web/demo.ts";
import {
  buildkite,
  changeRuntime,
  discover,
  type Api,
} from "../web/pipelines.ts";

const org = "northstar";
const latest = "2026.12.17-1061222";

async function fixture() {
  const api = demoApi();
  const get = async () => (await discover(api, org))!.reviewers[0];
  const original = await get();
  const hook = `/${org}/pipelines/kr-${original.id}-webhook`;
  const trigger = `${hook}/triggers/demo`;
  return { api, get, original, hook, trigger };
}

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
  assert.deepEqual(await buildkite("demo")(path), { items: [1, 2] });
});
