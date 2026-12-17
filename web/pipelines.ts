import { parseDocument, stringify } from "yaml";
import {
  image,
  newer,
  supportsTrust,
  validate,
  type Settings,
  type Reviewer,
} from "../shared/settings.ts";

export type Api = (
  path: string,
  method?: string,
  data?: unknown,
) => Promise<any>;
export class SessionExpired extends Error {}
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
      if (res.status === 401)
        throw new SessionExpired("Buildkite session expired. Connect again.");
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
    ? {
        KR_MODEL: s.model,
        KR_POLICY: s.policy,
        KR_APPROVE: String(s.approve),
        KR_EVERYONE: String(s.everyone),
      }
    : { KR_UPDATES: String(s.updates) };
}
function pipeline(
  s: Settings,
  id: string,
  role: Role,
  version: string,
  app = "pending",
) {
  const review = role === "review";
  const env = {
    KR_VERSION: "1",
    KR_NAME: s.name,
    ...managed(s, role),
    ...(review ? { KR_APP: app } : { KR_TARGET: `kr-${id}-review` }),
  };
  const command = runtimeCommand(role, version);
  const secrets = review
    ? {
        KR_KEY: `KR_${id.toUpperCase()}_KEY`,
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

function runtimeCommand(role: Role, version: string) {
  const auth =
    version === "0.1.0"
      ? "-e KR_OPENAI"
      : "-e BUILDKITE_AGENT_ENDPOINT -e BUILDKITE_AGENT_ACCESS_TOKEN";
  return role === "review"
    ? `docker run --rm -e KR_APP -e KR_KEY ${auth} -e KR_MODEL -e KR_POLICY -e KR_APPROVE ${supportsTrust(version) ? "-e KR_EVERYONE " : ""}-e KR_REQUEST ${image(version)} review`
    : `set -eo pipefail\nbuildkite-agent meta-data get buildkite:webhook | docker run --rm -i -e KR_TARGET -e KR_UPDATES ${image(version)} webhook | buildkite-agent pipeline upload --no-interpolation`;
}

export async function begin(
  api: Api,
  org: string,
  s: Settings,
  callback: string,
  version: string,
) {
  validate(s, version);
  if (!supportsTrust(version))
    throw Error(
      "Reviewer setup requires an image with contributor checks. Restart after the next release.",
    );
  const id = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
  const root = `/${org}/pipelines`;
  const review = await api(root, "POST", pipeline(s, id, "review", version));
  const hook = await api(root, "POST", pipeline(s, id, "webhook", version));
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
      redirect_url: callback,
      hook_attributes: { url: trigger.endpoint_url, active: true },
      public: false,
      default_permissions: { contents: "read", pull_requests: "write" },
      default_events: ["pull_request"],
    },
    async finish(app: {
      id: number;
      slug: string;
      pem: string;
      webhook_secret: string;
    }) {
      if (!app.pem || !app.webhook_secret || !app.id || !app.slug)
        throw Error("Missing registration credentials. Trigger left disabled.");
      const policy = stringify([
        {
          pipeline_id: review.id,
          build_branch: "main",
          build_source: "trigger_job",
        },
      ]);
      await api(`/${org}/clusters/${s.cluster}/secrets`, "POST", {
        key: `KR_${id.toUpperCase()}_KEY`,
        value: app.pem,
        policy,
      });
      await api(`${root}/${review.slug}`, "PATCH", {
        configuration: pipeline(s, id, "review", version, String(app.id))
          .configuration,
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
    const index = steps.findIndex((step: { key: string }) => step.key === role);
    const step = steps[index];
    const version: string = step?.command?.match(
      /kitereviewer:([\d.-]+) /,
    )?.[1];
    if (
      doc.errors.length ||
      env.KR_VERSION !== "1" ||
      checkout?.skip !== true ||
      !version ||
      step.command !== runtimeCommand(role, version) ||
      (role === "review" &&
        version === "0.1.0" &&
        step.secrets?.KR_OPENAI !== `KR_${id.toUpperCase()}_OPENAI`)
    )
      throw Error("Unknown format");
    return { p, doc, env, role, version, index };
  });
  const [r, h] = docs.map((d) => d.env);
  if (
    !/^\d+$/.test(r.KR_APP) ||
    h.KR_TARGET !== docs[0].p.slug ||
    h.KR_NAME !== r.KR_NAME
  )
    throw Error("Incomplete setup");
  const version = docs[0].version;
  const previous: string | undefined = r.KR_PREVIOUS_RUNTIME;
  if (docs[1].version !== version || previous !== h.KR_PREVIOUS_RUNTIME)
    throw Error("Mismatched versions");
  if (previous !== undefined) image(previous);
  const settings = {
    name: r.KR_NAME,
    cluster: pair[0].cluster_id,
    model: r.KR_MODEL,
    policy: r.KR_POLICY,
    everyone: r.KR_EVERYONE === undefined ? false : bool(r.KR_EVERYONE),
    approve: bool(r.KR_APPROVE),
    updates: bool(h.KR_UPDATES),
  };
  validate(settings, version);
  const revision = JSON.stringify(docs.map((d) => d.p.configuration));
  return {
    docs,
    reviewer: {
      ...settings,
      id,
      appId: String(r.KR_APP),
      revision,
      version,
      previous,
    },
  };
}

export async function changeRuntime(
  api: Api,
  org: string,
  selected: Reviewer,
  action: "upgrade" | "rollback",
  latest: string,
) {
  if (!/^[a-f0-9]{12}$/.test(selected.id)) throw Error("Reviewer unavailable");
  const root = `/${org}/pipelines`;
  const pair = await Promise.all(
    roles.map((role) => api(`${root}/kr-${selected.id}-${role}`)),
  );
  const { docs, reviewer } = read(pair, selected.id);
  const target = action === "upgrade" ? latest : reviewer.previous;
  if (
    selected.revision !== reviewer.revision ||
    !target ||
    (action === "upgrade" && !newer(latest, reviewer.version))
  )
    throw Error("Settings changed. Reload before updating.");
  validate(reviewer, target);
  for (const { doc, role, index } of docs) {
    const path = ["steps", index];
    doc.setIn([...path, "command"], runtimeCommand(role, target));
    if (action === "upgrade")
      doc.setIn(["env", "KR_PREVIOUS_RUNTIME"], reviewer.version);
    else doc.deleteIn(["env", "KR_PREVIOUS_RUNTIME"]);
    if (role === "review") {
      if (supportsTrust(target))
        doc.setIn(["env", "KR_EVERYONE"], String(reviewer.everyone));
      const key = [...path, "secrets", "KR_OPENAI"];
      if (reviewer.version === "0.1.0") doc.deleteIn(key);
      if (target === "0.1.0")
        doc.setIn(key, `KR_${reviewer.id.toUpperCase()}_OPENAI`);
    }
  }
  const [worker, hook] = docs;
  const update = (slug: string, configuration: string) =>
    api(`${root}/${slug}`, "PATCH", { configuration });
  const before = worker.p.configuration;
  await update(worker.p.slug, worker.doc.toString({ lineWidth: 0 }));
  try {
    await update(hook.p.slug, hook.doc.toString({ lineWidth: 0 }));
  } catch (error) {
    // A lost response can mean the second write succeeded. Check both before undoing the first.
    const current = await api(`${root}/${hook.p.slug}`);
    if (current.configuration === hook.doc.toString({ lineWidth: 0 })) return;
    if (
      current.configuration === hook.p.configuration &&
      (await api(`${root}/${worker.p.slug}`)).configuration ===
        worker.doc.toString({ lineWidth: 0 })
    )
      await update(worker.p.slug, before);
    throw error;
  }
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
    if (!supportsTrust(reviewer.version))
      warnings.push(
        `${reviewer.name} reviews everyone, including forks. Upgrade to enable contributor checks.`,
      );
    reviewers.push(reviewer);
    if (edit?.id === id) {
      validate(edit, reviewer.version);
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
