import test from "node:test";
import assert from "node:assert/strict";
import { latestRelease } from "../cli/releases.ts";

test("discover the newest dated image across anonymous GHCR pages", async () => {
  const list = "/v2/zhming0/kitereviewer/tags/list";
  const latest = await latestRelease(async (url, options) => {
    const auth = new Headers(options?.headers).get("authorization");
    if (
      String(url) ===
      "https://ghcr.io/token?service=ghcr.io&scope=repository:zhming0/kitereviewer:pull"
    ) {
      assert.equal(auth, null);
      return Response.json({ token: "anonymous" });
    }
    assert.equal(auth, "Bearer anonymous");
    if (String(url) === `https://ghcr.io${list}`)
      return Response.json(
        { tags: ["2026.9.30-1235959"] },
        {
          headers: { Link: `<${list}?last=2026.9.30-1235959&n=1>; rel="next"` },
        },
      );
    assert.equal(
      String(url),
      `https://ghcr.io${list}?last=2026.9.30-1235959&n=1`,
    );
    return Response.json({
      tags: [
        "latest",
        "2026.10.1-1000001",
        "2026.10.1-1000000",
        "2027.1.1-1000000-dev",
      ],
    });
  });
  assert.equal(latest, "2026.10.1-1000001");
});
