import { isMap, parseDocument, stringify } from "yaml";
import {
  image,
  newer,
  supportsConversationalReviews,
  supportsInteractions,
  supportsTrust,
  usesStepImage,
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
    const base = `https://api.buildkite.com/v2/organizations${path}`;
    const triggers = method === "GET" && path.endsWith("/triggers");
    let next = `${base}?per_page=100`;
    for (let page = 1; ; page++) {
      const res = await fetch(
        triggers
          ? next
          : `${base}${method === "GET" ? `?page=${page}&per_page=100` : ""}`,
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
      if (triggers) {
        result.push(...value.items);
        next = value.links?.next;
        if (!next) return { items: result };
        if (!next.startsWith(`${base}?`))
          throw Error("Unexpected trigger page");
        continue;
      }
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
function managed(s: Settings, role: Role, version: string) {
  return role === "review"
    ? {
        KR_MODEL: s.model,
        ...(s.accounts.length
          ? { KR_ACCOUNTS: JSON.stringify(s.accounts) }
          : {}),
        KR_POLICY: s.policy,
        KR_APPROVE: String(s.approve),
        KR_EVERYONE: String(s.everyone),
      }
    : {
        KR_UPDATES: String(s.updates),
        ...(supportsInteractions(version) ? { KR_REQUESTED: s.requested } : {}),
      };
}
function pipeline(
  s: Settings,
  id: string,
  role: Role,
  version: string,
  app?: { id: number; slug: string },
) {
  const review = role === "review";
  const env = {
    KR_VERSION: "1",
    KR_NAME: s.name,
    ...managed(s, role, version),
    ...(review
      ? { KR_APP: app ? String(app.id) : "pending", KR_APP_SLUG: app?.slug }
      : { KR_TARGET: `kr-${id}-review` }),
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
            agents: s.queue ? { queue: s.queue } : undefined,
            image: usesStepImage(version) ? image(version) : undefined,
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
  if (usesStepImage(version))
    return role === "review"
      ? "node /app/runtime/index.ts review"
      : "set -eo pipefail\nbuildkite-agent meta-data get buildkite:webhook | node /app/runtime/index.ts webhook | buildkite-agent pipeline upload --no-interpolation";
  const interactions = supportsInteractions(version);
  const auth =
    version === "0.1.0"
      ? "-e KR_OPENAI"
      : "-e BUILDKITE_AGENT_ENDPOINT -e BUILDKITE_AGENT_ACCESS_TOKEN";
  return role === "review"
    ? `docker run --rm -e KR_APP -e KR_KEY ${auth} -e KR_MODEL -e KR_POLICY -e KR_APPROVE ${supportsTrust(version) ? "-e KR_EVERYONE " : ""}${interactions ? "-e BUILDKITE_BUILD_URL -e BUILDKITE_JOB_ID " : ""}-e KR_REQUEST ${image(version)} review`
    : `set -eo pipefail\nbuildkite-agent meta-data get buildkite:webhook | docker run --rm -i -e KR_TARGET -e KR_UPDATES ${interactions ? "-e KR_REQUESTED " : ""}${image(version)} webhook | buildkite-agent pipeline upload --no-interpolation`;
}

const triggerLabel = "GitHub pull requests";
const events = ["pull_request", "issue_comment", "check_run"];
export function expression(version: string, accounts: Settings["accounts"]) {
  if (accounts.length) {
    // Only allow numeric IDs into CEL. The router checks exact actions and mentions.
    const filter =
      `int(webhook.payload.repository.owner.id) in [${accounts.map((a) => a.id)}]&&` +
      '(has(webhook.payload.pull_request)||webhook.payload.action=="rerequested"||' +
      'has(webhook.payload.comment)&&webhook.payload.comment.body.matches(r"(?is)@.*review|review.*@"))';
    if (filter.length > 256)
      throw Error(
        "Too many accounts for Buildkite’s 256-byte trigger filter. Remove an account.",
      );
    return filter;
  }
  if (!supportsInteractions(version))
    return 'webhook.headers["HTTP_X_GITHUB_EVENT"] == "pull_request"';
  // Buildkite caps CEL at 256 bytes. The router checks the PR and exact mention.
  const pattern = supportsConversationalReviews(version)
    ? "(?is)@.*review|review.*@"
    : String.raw`(?i)^\s*@\S+\s+review\b`;
  return (
    'webhook.headers.HTTP_X_GITHUB_EVENT in ["pull_request",' +
    'webhook.payload.action=="rerequested"?"check_run":"",' +
    'has(webhook.payload.issue)&&webhook.payload.action=="created"&&' +
    `webhook.payload.comment.body.matches(r"${pattern}")?"issue_comment":""]`
  );
}

export async function begin(
  api: Api,
  org: string,
  s: Settings,
  callback: string,
  version: string,
) {
  validate(s, version);
  const filter = { expression: expression(version, s.accounts) };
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
    label: triggerLabel,
    type: "github",
    enabled: false,
    build: { branch: "main", commit: "HEAD" },
    filter,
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
      public: s.accounts.length > 0,
      default_permissions: {
        contents: s.approve ? "write" : "read",
        pull_requests: "write",
        ...(supportsInteractions(version)
          ? {
              issues: supportsConversationalReviews(version) ? "write" : "read",
              checks: "write",
            }
          : {}),
      },
      default_events: supportsInteractions(version) ? events : ["pull_request"],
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
        configuration: pipeline(s, id, "review", version, app).configuration,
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
    const version: string = (step?.image ?? step?.command)?.match(
      /kitereviewer:([\d.-]+)(?: |$)/,
    )?.[1];
    if (
      doc.errors.length ||
      env.KR_VERSION !== "1" ||
      checkout?.skip !== true ||
      !version ||
      step.image !== (usesStepImage(version) ? image(version) : undefined) ||
      step.command !== runtimeCommand(role, version) ||
      (role === "review" &&
        version === "0.1.0" &&
        step.secrets?.KR_OPENAI !== `KR_${id.toUpperCase()}_OPENAI`)
    )
      throw Error("Unknown format");
    return {
      p,
      doc,
      env,
      role,
      version,
      index,
      queue: step.agents?.queue ?? "",
    };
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
  if (docs[0].queue !== docs[1].queue) throw Error("Mismatched queues");
  if (previous !== undefined) image(previous);
  const settings = {
    accounts: r.KR_ACCOUNTS === undefined ? [] : JSON.parse(r.KR_ACCOUNTS),
    name: r.KR_NAME,
    cluster: pair[0].cluster_id,
    queue: docs[0].queue,
    model: r.KR_MODEL,
    policy: r.KR_POLICY,
    requested: h.KR_REQUESTED ?? "",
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
      appSlug: r.KR_APP_SLUG,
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
    if (usesStepImage(target)) doc.setIn([...path, "image"], image(target));
    else doc.deleteIn([...path, "image"]);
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
    } else if (supportsInteractions(target))
      doc.setIn(["env", "KR_REQUESTED"], reviewer.requested);
    else doc.deleteIn(["env", "KR_REQUESTED"]);
  }
  const writes = pipelineWrites(api, root, docs);
  let warning: string | undefined;
  const before = expression(reviewer.version, reviewer.accounts);
  const after = expression(target, reviewer.accounts);
  if (before !== after) {
    const write = await triggerWrite(
      api,
      `${root}/${docs[1].p.slug}/triggers`,
      before,
      after,
    );
    if (write) writes.push(write);
    else
      warning =
        "No unique managed GitHub trigger matched. Check the webhook filter in Buildkite; it was left unchanged.";
  }
  // Expand the filter last on upgrade and narrow it first on rollback.
  if (action === "rollback") writes.reverse();
  return (await applyWrites(writes)) ?? warning;
}

async function triggerWrite(
  api: Api,
  triggers: string,
  before: string,
  after: string,
): Promise<ReturnType<typeof pipelineWrites>[number] | undefined> {
  const { items } = await api(triggers);
  const matches = items.filter(
    (t: { type: string; label: string }) =>
      t.type === "github" && t.label === triggerLabel,
  );
  const trigger = matches[0];
  if (matches.length === 1 && trigger.filter?.expression === before) {
    const path = `${triggers}/${trigger.id}`;
    const read = async () => {
      const current = await api(path);
      if (current.type === "github" && current.label === triggerLabel)
        return current.filter?.expression;
    };
    return {
      optionalTrigger: true,
      before,
      after,
      read,
      patch: (expression) => api(path, "PATCH", { filter: { expression } }),
    };
  }
}

function pipelineWrites(
  api: Api,
  root: string,
  docs: ReturnType<typeof read>["docs"],
) {
  return docs.map(({ p, doc }) => {
    const path = `${root}/${p.slug}`;
    return {
      optionalTrigger: false,
      before: p.configuration,
      after: doc.toString({ lineWidth: 0 }),
      read: async () => (await api(path)).configuration,
      patch: (configuration: string) => api(path, "PATCH", { configuration }),
    };
  });
}

async function applyWrites(writes: ReturnType<typeof pipelineWrites>) {
  let warning: string | undefined;
  const applied = [];
  for (const write of writes) {
    try {
      if (write.optionalTrigger && (await write.read()) !== write.before) {
        warning =
          "GitHub trigger changed during the update. Check the webhook filter in Buildkite; it was left unchanged.";
        continue;
      }
      await write.patch(write.after);
    } catch (error) {
      // A lost response can mean the write succeeded. Never undo a concurrent edit.
      const current = await write.read();
      if (current !== write.after) {
        if (current === write.before) {
          for (const previous of applied.reverse()) {
            if ((await previous.read()) !== previous.after) break;
            await previous.patch(previous.before);
          }
        }
        throw error;
      }
    }
    applied.push(write);
  }
  return warning;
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
      const changed = docs.filter(({ doc, role, env, index }) => {
        const changes = Object.entries(
          managed(edit, role, reviewer.version),
        ).filter(([k, v]) => env[k] !== v);
        for (const [k, v] of changes) doc.setIn(["env", k], v);
        if (edit.queue === reviewer.queue) return changes.length > 0;
        const agents = ["steps", index, "agents"];
        if (edit.queue) doc.setIn([...agents, "queue"], edit.queue);
        else {
          doc.deleteIn([...agents, "queue"]);
          const remaining = doc.getIn(agents);
          if (isMap(remaining) && !remaining.items.length) doc.deleteIn(agents);
        }
        return true;
      });
      const writes = pipelineWrites(api, root, changed);
      if (reviewer.accounts.length && !edit.accounts.length)
        throw Error("Keep at least one allowed account on a shared reviewer.");
      const before = expression(reviewer.version, reviewer.accounts);
      const after = expression(reviewer.version, edit.accounts);
      if (before !== after) {
        const write = await triggerWrite(
          api,
          `${root}/${docs[1].p.slug}/triggers`,
          before,
          after,
        );
        if (!write || (await write.read()) !== before)
          throw Error(
            "GitHub trigger changed or is not managed. Check its filter before sharing.",
          );
        // Restrict deliveries before enabling shared reviews. Do not skip a failed filter update.
        writes.unshift({ ...write, optionalTrigger: false });
      }
      await applyWrites(writes);
      return;
    }
  }
  if (edit)
    throw Error("Reviewer unavailable. Reload to check the installation.");
  return { reviewers, warnings };
}
