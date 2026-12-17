#!/usr/bin/env node
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import open from "open";
import { begin, buildkite, changeRuntime, discover } from "./pipelines.ts";
import { latestRelease } from "./releases.ts";
import { demoApi, simulate } from "./demo.ts";
import { authorize } from "./oauth.ts";

const args = process.argv.slice(2);
if (args.includes("--help")) {
  console.log(`KiteReviewer | GitHub pull request reviews on Buildkite
 kitereviewer                 Connect to Buildkite with OAuth
 kitereviewer --demo          Simulate all services locally
 Add --no-open to print the URL without opening a browser.`);
  process.exit();
}
const demo = args.includes("--demo");
if (
  args.some((a) => !["--live", "--demo", "--no-open"].includes(a)) ||
  (demo && args.includes("--live"))
)
  throw Error("Invalid arguments. See --help.");
let api = demo ? demoApi(".demo.json") : undefined;
let login: Awaited<ReturnType<typeof authorize>> | undefined;
// Bun mounts --asset=cli/dist beside the compiled entry point.
const root = join(import.meta.dirname, "dist");
const files = new Map<string, Buffer>();
for (const entry of readdirSync(root, {
  recursive: true,
  withFileTypes: true,
})) {
  if (!entry.isFile()) continue;
  const path = join(entry.parentPath, entry.name);
  files.set(
    "/" + relative(root, path).replaceAll("\\", "/"),
    readFileSync(path),
  );
}
let latest = demo ? "2026.12.18-1093000" : "";
let origin: string;
const pending = new Map<string, Awaited<ReturnType<typeof begin>>>();
async function action(path: string, { org, settings, code }: any) {
  if (!demo && path === "/connect") {
    login = await authorize();
    api = undefined;
    pending.clear();
    return { code: login.code, url: login.url };
  }
  if (!api) {
    if (path === "/init") return { demo, connected: false };
    if (path === "/poll" && login && login.code === code) {
      const attempt = login;
      const result = await attempt.poll();
      if (login !== attempt)
        throw Error("Buildkite sign-in was replaced. Reload to reconnect.");
      if (!result.token) return { delay: result.delay };
      login = undefined;
      api = buildkite(result.token);
      latest = await latestRelease().catch(() => "");
      return { connected: true };
    }
    throw Error("Buildkite sign-in required. Connect again.");
  }
  if (path === "/init")
    return {
      demo,
      connected: true,
      latest,
      orgs: (await api("")).map(({ name, slug }: any) => ({ name, slug })),
    };
  if (!/^[\w-]+$/.test(org) || !org) throw Error("Select an organization.");
  if (path === "/list")
    return {
      ...(await discover(api, org)),
      clusters: (await api(`/${org}/clusters`)).map(({ id, name }: any) => ({
        id,
        name,
      })),
    };
  if (path === "/upgrade" || path === "/rollback") {
    await changeRuntime(
      api,
      org,
      settings,
      path === "/upgrade" ? "upgrade" : "rollback",
      latest,
    );
    return {};
  }
  if (path === "/edit") {
    await discover(api, org, settings);
    return {};
  }
  if (path === "/sample" && demo) return simulate(api, org, settings.id);
  if (path === "/create") {
    if (!latest)
      throw Error("Check access to ghcr.io and restart KiteReviewer.");
    const setup = await begin(
      api,
      org,
      settings,
      origin,
      demo ? "2026.12.17-1153010" : latest,
    );
    if (demo) {
      await setup.finish({
        id: 1,
        slug: "demo",
        pem: "simulated",
        webhook_secret: "simulated",
      });
      return { id: setup.id };
    }
    const state = randomUUID();
    pending.set(state, setup);
    return { state, manifest: setup.manifest };
  }
  throw Error("Unknown operation");
}
const server = createServer(async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Frame-Options", "DENY");
  const { pathname, searchParams } = new URL(req.url!, origin);
  if (!demo && `http://${req.headers.host}` !== origin) {
    res.writeHead(403).end();
    return;
  }
  if (pathname === "/callback" && !demo) {
    const state = searchParams.get("state") ?? "";
    const setup = pending.get(state);
    const code = searchParams.get("code");
    if (!setup || !code) {
      res.writeHead(400).end("Invalid or expired registration.");
      return;
    }
    pending.delete(state);
    try {
      const result = await fetch(
        `https://api.github.com/app-manifests/${encodeURIComponent(code)}/conversions`,
        { method: "POST", headers: { Accept: "application/vnd.github+json" } },
      );
      if (!result.ok) throw Error();
      const install = await setup.finish(await result.json());
      res.writeHead(303, { Location: install }).end();
    } catch {
      res
        .writeHead(502)
        .end(
          "Setup interrupted. Inspect the GitHub App, pipeline trigger and secrets in Buildkite before retrying. See README.",
        );
    }
    return;
  }
  if (req.method === "GET") {
    const file = files.get(pathname === "/" ? "/index.html" : pathname);
    if (!file) {
      res.writeHead(404).end();
      return;
    }
    res.setHeader(
      "Content-Type",
      pathname.endsWith(".js")
        ? "text/javascript"
        : pathname.endsWith(".css")
          ? "text/css"
          : pathname.endsWith(".woff2")
            ? "font/woff2"
            : "text/html; charset=utf-8",
    );
    res.end(file);
    return;
  }
  if (
    req.method !== "POST" ||
    req.headers["content-type"] !== "application/json" ||
    (!demo && req.headers.origin !== origin)
  ) {
    res.writeHead(403).end();
    return;
  }
  res.setHeader("Content-Type", "application/json");
  try {
    let body = "";
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 10000) throw Error("Request too large");
    }
    res.end(JSON.stringify(await action(pathname, JSON.parse(body))));
  } catch (error) {
    const message = String(error);
    if (!demo && /^Error: Buildkite .*: 401\./.test(message)) {
      api = undefined;
      pending.clear();
      res
        .writeHead(401)
        .end(
          JSON.stringify({
            error: "Buildkite session expired. Connect again.",
          }),
        );
      return;
    }
    res.writeHead(400).end(
      JSON.stringify({
        error: /^Error: (Buildkite |Reviewer |Settings |Check |Select )/.test(
          message,
        )
          ? message.slice(7)
          : "Could not complete this operation. Check connectivity and inspect any partial setup before retrying.",
      }),
    );
  }
});
server.listen(
  demo ? Number(process.env.PORT || 0) : 0,
  "127.0.0.1",
  async () => {
    const address = server.address();
    if (!address || typeof address === "string") return;
    origin = `http://127.0.0.1:${address.port}`;
    console.log(
      `KiteReviewer · ${demo ? "DEMO (simulated services)" : "LIVE"} · ${origin}`,
    );
    if (!args.includes("--no-open"))
      await open(origin).catch(() =>
        console.log("Open the URL above in your browser."),
      );
  },
);
