import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { authorizationUrl, exchange } from "../web/oauth.ts";

const callback = "https://example.org/kitereviewer/";
function tab() {
  const entries = new Map<string, string>();
  return {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => entries.set(key, value),
    removeItem: (key: string) => entries.delete(key),
    get length() {
      return entries.size;
    },
    clear: () => entries.clear(),
    key: (index: number) => [...entries.keys()][index] ?? null,
  };
}

test("the callback exchanges a code once with its original PKCE verifier and no credentials", async () => {
  const storage = tab();
  const url = await authorizationUrl(callback, storage);
  const query = url.searchParams;
  assert.equal(query.get("redirect_uri"), callback);
  assert.equal(query.get("code_challenge_method"), "S256");
  const params = new URLSearchParams({
    state: query.get("state")!,
    code: "one-time",
  });
  const send: typeof fetch = async (url, options) => {
    assert.equal(url, "https://buildkite.com/oauth/token");
    assert.equal(options?.credentials, "omit");
    assert.equal(options.method, "POST");
    assert.equal(options.headers, undefined);
    const body = options.body;
    assert.ok(body instanceof URLSearchParams);
    assert.equal(body.get("redirect_uri"), callback);
    assert.equal(body.get("code"), "one-time");
    assert.equal(body.has("client_secret"), false);
    const verifier = body.get("code_verifier")!;
    assert.match(verifier, /^[\w-]{43,128}$/);
    assert.equal(
      createHash("sha256").update(verifier).digest("base64url"),
      query.get("code_challenge"),
    );
    return Response.json({ access_token: "session" });
  };
  assert.equal(await exchange(params, callback, storage, send), "session");
  assert.equal(storage.length, 0);
  await assert.rejects(exchange(params, callback, storage, send), /expired/);
});

test("wrong state and denied authorization never reach the token endpoint", async () => {
  const storage = tab();
  const send = async () => assert.fail("unexpected exchange");
  await authorizationUrl(callback, storage);
  await assert.rejects(
    exchange(
      new URLSearchParams("state=other&code=bad"),
      callback,
      storage,
      send,
    ),
    /invalid/,
  );
  const { searchParams } = await authorizationUrl(callback, storage);
  searchParams.set("error", "access_denied");
  await assert.rejects(
    exchange(searchParams, callback, storage, send),
    /not granted/,
  );
  assert.equal(storage.length, 0);
});
