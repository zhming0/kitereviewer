import test from "node:test";
import assert from "node:assert/strict";
import { authorize } from "../cli/oauth.ts";

const device = {
  user_code: "DEMO-CODE",
  device_code: "private-device-code",
  verification_uri: "https://buildkite.com/oauth/device",
  interval: 3,
  expires_in: 60,
};

test("device login respects polling intervals and never uses the user code as a credential", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const errors = ["authorization_pending", "slow_down"];
  const url = device.verification_uri + "/DEMO-CODE";
  const login = await authorize(async (target, options) => {
    const body = options?.body as URLSearchParams;
    assert.ok(body.get("client_id"));
    assert.equal(body.has("client_secret"), false);
    if (target === "https://buildkite.com/oauth/device_authorization") {
      assert.equal(
        body.get("scope"),
        "read_organizations read_clusters read_pipelines write_pipelines write_secrets",
      );
      return Response.json({ ...device, verification_uri_complete: url });
    }
    assert.equal(target, "https://buildkite.com/oauth/token");
    assert.equal(body.get("device_code"), device.device_code);
    assert.equal(
      body.get("grant_type"),
      "urn:ietf:params:oauth:grant-type:device_code",
    );
    const error = errors.shift();
    return error
      ? Response.json({ error }, { status: 400 })
      : Response.json({ access_token: "session" });
  });
  assert.equal(login.url, url);
  assert.equal(login.code, device.user_code);
  assert.deepEqual(await login.poll(), { delay: 3000 });
  t.mock.timers.tick(3000);
  assert.deepEqual(await login.poll(), { delay: 3000 });
  t.mock.timers.tick(3000);
  assert.deepEqual(await login.poll(), { delay: 8000 });
  t.mock.timers.tick(7999);
  assert.deepEqual(await login.poll(), { delay: 1 });
  t.mock.timers.tick(1);
  assert.deepEqual(await login.poll(), { token: "session" });
});

test("manual device code entry, denial and local expiry", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const login = await authorize(async (target) =>
    String(target).endsWith("/token")
      ? Response.json({ error: "access_denied" }, { status: 400 })
      : Response.json(device),
  );
  assert.equal(login.url, device.verification_uri);
  t.mock.timers.tick(3000);
  await assert.rejects(login.poll(), /denied/);
  t.mock.timers.tick(57000);
  await assert.rejects(login.poll(), /expired/);
});
