import { createHash, randomBytes } from "node:crypto";
import { parseDocument, stringify } from "yaml";
import { validate, type Settings, type Reviewer } from "../shared/settings.ts";

export type Api = (
  path: string,
  method?: string,
  data?: unknown,
) => Promise<any>;
export function buildkite(token: string): Api {
  return async (path, method = "GET", data) => {
    const result = [];
    for (let page = 1; ; page++) {
      const res = await fetch(
        `https://api.buildkite.com/v2/organizations${path}${method === "GET" ? `?page=${page}&per_page=100` : ""}`,
        {
          method,
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(data),
        },
      );
      if (!res.ok)
        throw Error(
          `Buildkite ${method} ${path}: ${res.status}. Check permissions and any partially created resources.`,
        );
      const value = await res.json();
      if (!Array.isArray(value)) return value;
      result.push(...value);
      if (!res.headers.get("link")?.includes('rel="next"')) return result;
    }
  };
}
const image = "kitereviewer:0.1.0";
const roles = ["review", "webhook"] as const;
type Role = (typeof roles)[number];
type Pipeline = {
  id: string;
  slug: string;
  cluster_id: string;
  tags: string[] | null;
  configuration: string;
};
function managed(s: Settings, role: Role) {
  return role === "review"
    ? { KR_MODEL: s.model, KR_POLICY: s.policy, KR_APPROVE: String(s.approve) }
    : { KR_UPDATES: String(s.updates) };
}
function pipeline(s: Settings, id: string, role: Role, app = "pending") {
  const review = role === "review";
  const env = {
    KR_VERSION: "1",
    KR_NAME: s.name,
    ...managed(s, role),
    ...(review ? { KR_APP: app } : { KR_TARGET: `kr-${id}-review` }),
  };
  const command = review
    ? `docker run --rm -e KR_APP -e KR_KEY -e KR_OPENAI -e KR_MODEL -e KR_POLICY -e KR_APPROVE -e KR_REQUEST ${image} review`
    : `set -eo pipefail\nbuildkite-agent meta-data get buildkite:webhook | docker run --rm -i -e KR_TARGET -e KR_UPDATES ${image} webhook | buildkite-agent pipeline upload --no-interpolation`;
  const secrets = review
    ? {
        KR_KEY: `KR_${id.toUpperCase()}_KEY`,
        KR_OPENAI: `KR_${id.toUpperCase()}_OPENAI`,
      }
    : undefined;
  return {
    name: `${s.name} ${role} ${id}`,
    slug: `kr-${id}-${role}`,
    cluster_id: s.cluster,
    repository: "https://example.invalid/kitereviewer.git",
    default_branch: "main",
    tags: [`kr-${id}`, `kr-${role}`],
    configuration: stringify(
      {
        env,
        checkout: { skip: true },
        steps: [
          {
            key: role,
            label: review ? "Review pull request" : "Route GitHub event",
            command,
            secrets,
          },
        ],
      },
      { lineWidth: 0 },
    ),
  };
}

export async function begin(
  api: Api,
  org: string,
  s: Settings,
  origin: string,
) {
  validate(s);
  const id = randomBytes(6).toString("hex");
  const root = `/${org}/pipelines`;
  const review = await api(root, "POST", pipeline(s, id, "review"));
  const hook = await api(root, "POST", pipeline(s, id, "webhook"));
  const triggers = `${root}/${hook.slug}/triggers`;
  const trigger = await api(triggers, "POST", {
    label: "GitHub pull requests",
    type: "github",
    enabled: false,
    build: { branch: "main", commit: "HEAD" },
    filter: {
      expression: 'webhook.headers["HTTP_X_GITHUB_EVENT"] == "pull_request"',
    },
  });
  if (!trigger.endpoint_url)
    throw Error("Missing webhook endpoint. Check the disabled trigger.");
  return {
    id,
    manifest: {
      name: s.name,
      url: "https://github.com/zhming0/kitereviewer",
      redirect_url: `${origin}/callback`,
      hook_attributes: { url: trigger.endpoint_url, active: true },
      public: false,
      default_permissions: { contents: "read", pull_requests: "write" },
      default_events: ["pull_request"],
    },
    async finish(
      app: { id: number; slug: string; pem: string; webhook_secret: string },
      key: string,
    ) {
      if (!app.pem || !app.webhook_secret || !app.id || !app.slug || !key)
        throw Error("Missing registration credentials. Trigger left disabled.");
      const policy = stringify([
        {
          pipeline_id: review.id,
          build_branch: "main",
          build_source: "trigger_job",
        },
      ]);
      for (const [suffix, value] of Object.entries({
        KEY: app.pem,
        OPENAI: key,
      }))
        await api(`/${org}/clusters/${s.cluster}/secrets`, "POST", {
          key: `KR_${id.toUpperCase()}_${suffix}`,
          value,
          policy,
        });
      await api(`${root}/${review.slug}`, "PATCH", {
        configuration: pipeline(s, id, "review", String(app.id)).configuration,
      });
      await api(`${triggers}/${trigger.id}`, "PATCH", {
        verification: { strategy: "hmac", secret: app.webhook_secret },
        enabled: true,
      });
      return `https://github.com/apps/${app.slug}/installations/new`;
    },
  };
}

function bool(v: unknown) {
  if (v !== "true" && v !== "false") throw Error("Invalid toggle");
  return v === "true";
}
function read(pair: Pipeline[], id: string) {
  if (pair.length !== 2) throw Error("Incomplete pair");
  const docs = roles.map((role) => {
    const p = pair.find((p) => p.tags?.includes(`kr-${role}`));
    if (
      !p ||
      p.slug !== `kr-${id}-${role}` ||
      p.cluster_id !== pair[0].cluster_id
    )
      throw Error("Unexpected pipeline");
    const doc = parseDocument(p.configuration);
    const { env, steps, checkout } = doc.toJS();
    const step = steps.find((step: { key: string }) => step.key === role);
    if (
      doc.errors.length ||
      env.KR_VERSION !== "1" ||
      checkout?.skip !== true ||
      !step?.command?.includes(`${image} ${role}`)
    )
      throw Error("Unknown format");
    return { p, doc, env, role };
  });
  const [r, h] = docs.map((d) => d.env);
  if (
    !/^\d+$/.test(r.KR_APP) ||
    h.KR_TARGET !== docs[0].p.slug ||
    h.KR_NAME !== r.KR_NAME
  )
    throw Error("Incomplete setup");
  const settings = {
    name: r.KR_NAME,
    cluster: pair[0].cluster_id,
    model: r.KR_MODEL,
    policy: r.KR_POLICY,
    approve: bool(r.KR_APPROVE),
    updates: bool(h.KR_UPDATES),
  };
  validate(settings);
  const revision = createHash("sha256")
    .update(JSON.stringify(docs.map((d) => d.p.configuration)))
    .digest("hex");
  return { docs, reviewer: { ...settings, id, revision } };
}
export async function discover(api: Api, org: string, edit?: Reviewer) {
  const root = `/${org}/pipelines`;
  const pipelines: Pipeline[] = await api(root);
  const groups = new Map<string, Pipeline[]>();
  for (const p of pipelines) {
    if (!p.slug.startsWith("kr-") && !p.tags?.some((t) => t.startsWith("kr-")))
      continue;
    const full: Pipeline = await api(`${root}/${p.slug}`);
    const id = full.tags?.find((t) => /^kr-[a-f0-9]{12}$/.test(t))?.slice(3);
    if (id) groups.set(id, [...(groups.get(id) ?? []), full]);
  }
  const reviewers: Reviewer[] = [],
    warnings: string[] = [];
  for (const [id, pair] of groups) {
    let current;
    try {
      current = read(pair, id);
    } catch {
      warnings.push(
        `Installation ${id} is incomplete or unfamiliar. Check both pipelines in Buildkite.`,
      );
      continue;
    }
    const { docs, reviewer } = current;
    reviewers.push(reviewer);
    if (edit?.id === id) {
      validate(edit);
      if (
        edit.revision !== reviewer.revision ||
        edit.name !== reviewer.name ||
        edit.cluster !== reviewer.cluster
      )
        throw Error("Settings changed. Reload before editing.");
      for (const { doc, p, role, env } of docs) {
        const changes = Object.entries(managed(edit, role)).filter(
          ([k, v]) => env[k] !== v,
        );
        if (!changes.length) continue;
        for (const [k, v] of changes) doc.setIn(["env", k], v);
        await api(`${root}/${p.slug}`, "PATCH", {
          configuration: doc.toString({ lineWidth: 0 }),
        });
      }
      return;
    }
  }
  if (edit)
    throw Error("Reviewer unavailable. Reload to check the installation.");
  return { reviewers, warnings };
}
