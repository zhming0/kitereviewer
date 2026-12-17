import { begin, type Api } from "./pipelines.ts";
import { defaults } from "../shared/settings.ts";

export function demoApi(): Api {
  const pipelines = new Map();
  const triggers = new Map();
  const api: Api = async (path, method = "GET", data: any) => {
    if (!path) return [{ slug: "northstar", name: "Northstar Labs" }];
    if (path.endsWith("/clusters"))
      return [
        { id: "dev", name: "Development" },
        { id: "prod", name: "Production" },
      ];
    if (path.endsWith("/triggers")) {
      const key = `${path}/demo`;
      if (method === "GET") return { items: [triggers.get(key)] };
      const trigger = { id: "demo", ...data };
      triggers.set(key, trigger);
      return { ...trigger, endpoint_url: "https://example.invalid/demo" };
    }
    if (path.includes("/triggers/")) {
      const trigger = { ...triggers.get(path), ...data };
      triggers.set(path, trigger);
      return trigger;
    }
    if (path.endsWith("/secrets")) return {};
    if (
      method === "GET" &&
      path === "/northstar/pipelines" &&
      !pipelines.size
    ) {
      const setup = await begin(
        api,
        "northstar",
        { ...defaults, name: "Scout", cluster: "dev" },
        "https://example.invalid/",
        "2026.12.17-1061221",
      );
      await setup.finish({
        id: 2,
        slug: "scout",
        pem: "demo",
        webhook_secret: "demo",
      });
    }
    if (method === "GET") return pipelines.get(path) ?? [...pipelines.values()];
    const key = method === "POST" ? `${path}/${data.slug}` : path;
    const pipeline = { id: data.slug, ...pipelines.get(key), ...data };
    pipelines.set(key, pipeline);
    return pipeline;
  };
  return api;
}

export const diff = `diff --git a/cart.ts b/cart.ts
--- a/cart.ts
+++ b/cart.ts
@@ -3 +3 @@
-  return subtotal >= 50 ? 0 : 5;
+  return subtotal > 50 ? 0 : 5;`;
