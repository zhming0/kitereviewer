import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { generateKeyPairSync } from "node:crypto";
import { review, route } from "../runtime/review.ts";
import { parse } from "yaml";
import type { Api } from "./pipelines.ts";

export function demoApi(file: string): Api {
  const db = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  return async (path, method = "GET", data: any) => {
    if (!path) return [{ slug: "northstar", name: "Northstar Labs" }];
    if (path.endsWith("/clusters"))
      return [
        { id: "dev", name: "Development" },
        { id: "prod", name: "Production" },
      ];
    if (path.includes("/triggers"))
      return { id: "demo", endpoint_url: "https://example.invalid/demo" };
    if (path.endsWith("/secrets")) return {};
    if (method === "GET")
      return (
        db[path] ??
        Object.entries(db)
          .filter(([k]) => k.startsWith(path + "/"))
          .map(([, v]) => v)
      );
    const key = method === "POST" ? `${path}/${data.slug}` : path;
    db[key] = { id: data.slug, ...db[key], ...data };
    writeFileSync(file, JSON.stringify(db));
    return db[key];
  };
}

export const sample = {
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
export const diff = `diff --git a/cart.ts b/cart.ts
--- a/cart.ts
+++ b/cart.ts
@@ -3 +3 @@
-  return subtotal >= 50 ? 0 : 5;
+  return subtotal > 50 ? 0 : 5;`;
export async function simulate(api: Api, org: string, id: string) {
  const root = `/${org}/pipelines`;
  const webhook = await api(`${root}/kr-${id}-webhook`);
  const job = route(sample, parse(webhook.configuration).env).steps[0];
  const worker = await api(`${root}/${job.trigger}`);
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  let post;
  await review(
    {
      ...job.build.env,
      ...parse(worker.configuration).env,
      KR_KEY: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
      BUILDKITE_AGENT_ENDPOINT: "https://agent.example.invalid/v3",
      BUILDKITE_AGENT_ACCESS_TOKEN: "demo-job",
    },
    async (url, options) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith("/access_tokens"))
        return Response.json({ token: "demo" });
      if (path.endsWith("/collaborators/piper/permission"))
        return Response.json({ permission: "write" });
      if (path.endsWith("/pulls/42"))
        return new Headers(options?.headers).get("accept")?.endsWith(".diff")
          ? new Response(diff)
          : Response.json(sample.pull_request);
      if (path.endsWith("/policy.md"))
        return Response.json({
          encoding: "base64",
          content: Buffer.from("Check price boundaries.").toString("base64"),
        });
      if (path.includes("/contents/"))
        return new Response(null, { status: 404 });
      const text = JSON.stringify({
        clean: false,
        body: "cart.ts:3 · A $50 cart now pays $5 shipping. Keep >= so orders at the free shipping threshold still qualify.",
      });
      if (path === "/v3/ai/anthropic/v1/messages")
        return Response.json({
          stop_reason: "end_turn",
          content: [{ type: "text", text }],
        });
      if (path === "/v3/ai/openai/v1/responses")
        return Response.json({
          status: "completed",
          output: [
            {
              type: "message",
              content: [
                {
                  type: "output_text",
                  text,
                },
              ],
            },
          ],
        });
      if (path.endsWith("/reviews")) {
        post = JSON.parse(String(options?.body));
        return Response.json({});
      }
      throw Error("Unknown demo request");
    },
  );
  return { diff, post };
}
