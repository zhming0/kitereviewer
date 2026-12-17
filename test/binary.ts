import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { defaults } from "../shared/settings.ts";

test(
  "default launch requires OAuth even with an API token",
  { timeout: 10000 },
  async (t) => {
    const child = spawn(process.argv[2], ["--no-open"], {
      env: { PATH: "", BUILDKITE_API_TOKEN: "unused" },
      stdio: ["ignore", "pipe", "inherit"],
    });
    t.after(() => {
      child.kill();
    });
    const [line] = await once(createInterface(child.stdout), "line");
    const origin = line.match(/http:\/\/127\.0\.0\.1:\d+/)[0];
    const post = (path: string) =>
      fetch(origin + path, {
        method: "POST",
        headers: { Origin: origin, "Content-Type": "application/json" },
        body: JSON.stringify({ org: "example" }),
      });
    assert.deepEqual(await (await post("/init")).json(), {
      demo: false,
      connected: false,
    });
    assert.match(
      (await (await post("/list")).json()).error,
      /sign-in required/,
    );
  },
);

test(
  "standalone wizard serves assets and manages a demo reviewer",
  { timeout: 30000 },
  async (t) => {
    const cwd = mkdtempSync(join(tmpdir(), "kitereviewer-"));
    const binary = join(cwd, "kitereviewer");
    copyFileSync(process.argv[2], binary);
    const child = spawn(binary, ["--demo", "--no-open"], {
      cwd,
      env: { PATH: "" },
      stdio: ["ignore", "pipe", "inherit"],
    });
    t.after(() => {
      child.kill();
      rmSync(cwd, { recursive: true });
    });
    const [line] = await once(createInterface(child.stdout), "line");
    const origin = line.match(/http:\/\/127\.0\.0\.1:\d+/)[0];
    async function asset(path: string, type: string) {
      const res = await fetch(origin + path);
      assert.equal(res.status, 200);
      assert.ok(res.headers.get("content-type")?.startsWith(type));
      return res.text();
    }
    const html = await asset("/", "text/html");
    await asset(html.match(/src="([^"]+\.js)"/)![1], "text/javascript");
    const css = await asset(html.match(/href="([^"]+\.css)"/)![1], "text/css");
    await asset(css.match(/\/assets\/[\w.-]+\.woff2/)![0], "font/woff2");

    async function post(path: string, settings?: unknown) {
      const res = await fetch(origin + path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ org: "northstar", settings }),
      });
      const data = await res.json();
      assert.ok(res.ok, data.error);
      return data;
    }
    const { latest } = await post("/init");
    const { id } = await post("/create", {
      ...defaults,
      name: "Scout",
      cluster: "dev",
    });
    const reviewer = async () => (await post("/list")).reviewers[0];
    const original = await reviewer();
    assert.equal(original.id, id);
    assert.notEqual(original.version, latest);
    await post("/edit", { ...original, model: "gpt-4.1" });
    await post("/upgrade", await reviewer());
    const upgraded = await reviewer();
    assert.equal(upgraded.version, latest);
    assert.equal(upgraded.model, "gpt-4.1");
    assert.match((await post("/sample", upgraded)).post.body, /shipping/);
  },
);
