#!/usr/bin/env node
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { build } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import open from "open";
import { begin, buildkite, changeRuntime, discover } from "./pipelines.ts";
import { calver } from "../shared/settings.ts";
import { demoApi, simulate } from "./demo.ts";

const args = process.argv.slice(2);
if (args.includes("--help")) {
  console.log(`KiteReviewer | GitHub pull request reviews on Buildkite
 npm run demo                 Simulate all services locally (default)
 npm start -- --live          Use KITEREVIEWER_BUILDKITE_TOKEN and Buildkite Model Providers
 Add --no-open to print the URL without opening a browser.`);
  process.exit();
}
const demo = !args.includes("--live");
if (
  args.some((a) => !["--live", "--demo", "--no-open"].includes(a)) ||
  (!demo && args.includes("--demo"))
)
  throw Error("Invalid arguments. See --help.");
if (!demo && !process.env.KITEREVIEWER_BUILDKITE_TOKEN)
  throw Error("Set KITEREVIEWER_BUILDKITE_TOKEN for live mode.");
const api = demo
  ? demoApi(".demo.json")
  : buildkite(process.env.KITEREVIEWER_BUILDKITE_TOKEN!);
const files = new Map<string, string | Uint8Array>();
const output = await build({
  root: "web",
  plugins: [svelte()],
  logLevel: "error",
  build: { write: false },
});
for (const bundle of [output].flat()) {
  if (!("output" in bundle)) continue;
  for (const asset of bundle.output)
    files.set(
      "/" + asset.fileName,
      asset.type === "chunk" ? asset.code : asset.source,
    );
}
async function latestRelease() {
  if (demo) return "2026.12.17-1093000";
  const { stdout } = await promisify(execFile)(
    "gh",
    ["api", "repos/zhming0/kitereviewer/releases/latest", "--jq", ".tag_name"],
    { timeout: 10000 },
  );
  return calver.test(stdout.trim()) ? stdout.trim() : "";
}
const latest = await latestRelease().catch(() => "");
let origin: string;
const pending = new Map<string, Awaited<ReturnType<typeof begin>>>();
async function action(path: string, { org, settings }: any) {
  if (path === "/init")
    return {
      demo,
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
      throw Error(
        "Check GitHub CLI access to KiteReviewer releases and restart.",
      );
    const setup = await begin(
      api,
      org,
      settings,
      origin,
      demo ? "2026.9.8-1153010" : latest,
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
