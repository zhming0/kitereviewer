import type { Api } from "./pipelines.ts";

export function demoApi(): Api {
  const pipelines = new Map();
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
    if (method === "GET") return pipelines.get(path) ?? [...pipelines.values()];
    const key = method === "POST" ? `${path}/${data.slug}` : path;
    const pipeline = { id: data.slug, ...pipelines.get(key), ...data };
    pipelines.set(key, pipeline);
    return pipeline;
  };
}

export const diff = `diff --git a/cart.ts b/cart.ts
--- a/cart.ts
+++ b/cart.ts
@@ -3 +3 @@
-  return subtotal >= 50 ? 0 : 5;
+  return subtotal > 50 ? 0 : 5;`;
