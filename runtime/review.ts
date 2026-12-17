import { sign } from "node:crypto";
import { builtInPolicy } from "../shared/policy.ts";
import { provider, repository } from "../shared/settings.ts";

const checkName = "KiteReviewer review";
type Request = {
  repo: string;
  number: number;
  sha?: string;
  installation: number;
  trigger?: "mention" | "request" | "rerun";
  actor?: string;
  slug?: string;
  appId?: number;
};
function check(r: Request) {
  if (
    !repository.test(r.repo) ||
    !Number.isSafeInteger(r.number) ||
    r.number < 1 ||
    !Number.isSafeInteger(r.installation) ||
    r.installation < 1 ||
    (r.trigger && !r.actor) ||
    (r.trigger !== "mention" && !/^[a-f0-9]{40}$/.test(r.sha ?? ""))
  )
    throw Error("Invalid pull request");
}
export function route(event: any, env: NodeJS.ProcessEnv) {
  const pr = event.pull_request;
  const skip = { steps: [] };
  const request: Request = {
    repo: event.repository?.full_name,
    number: event.number,
    sha: pr?.head?.sha,
    installation: event.installation?.id,
  };
  if (event.action === "created" && event.issue?.pull_request) {
    const match = /^\s*@([\w-]+)(?:\[bot\])?\s+review\b/i.exec(
      event.comment?.body,
    );
    if (
      !match ||
      event.issue.state !== "open" ||
      event.comment.user?.login !== event.sender?.login
    )
      return skip;
    request.trigger = "mention";
    request.slug = match[1].toLowerCase();
    request.number = event.issue.number;
  } else if (event.action === "rerequested" && event.check_run) {
    const run = event.check_run;
    // GitHub can omit pull_requests for forks and list several PRs for one SHA.
    const match = /^kitereviewer:([1-9]\d*)$/.exec(run.external_id);
    if (!match || run.name !== checkName || !run.app?.id) return skip;
    request.trigger = "rerun";
    request.appId = run.app.id;
    request.number = Number(match[1]);
    request.sha = run.head_sha;
  } else {
    if (!pr || pr.draft || pr.state !== "open") return skip;
    if (event.action === "review_requested") {
      const login = event.requested_reviewer?.login?.toLowerCase();
      const target =
        login ??
        `${event.repository.owner.login}/${event.requested_team?.slug}`.toLowerCase();
      if (login?.endsWith("[bot]")) request.slug = login.slice(0, -5);
      else if (!env.KR_REQUESTED || target !== env.KR_REQUESTED.toLowerCase())
        return skip;
      request.trigger = "request";
    } else if (
      !["opened", "reopened", "ready_for_review"].includes(event.action) &&
      !(event.action === "synchronize" && env.KR_UPDATES === "true")
    )
      return skip;
  }
  if (request.trigger) {
    if (event.sender?.type !== "User" || !event.sender.login) return skip;
    request.actor = event.sender.login;
  }
  check(request);
  return {
    steps: [
      {
        trigger: env.KR_TARGET,
        build: {
          branch: "main",
          commit: "HEAD",
          env: { KR_REQUEST: JSON.stringify(request) },
        },
      },
    ],
  };
}

function jwt(env: NodeJS.ProcessEnv) {
  const now = Math.floor(Date.now() / 1000);
  const data = [
    { alg: "RS256", typ: "JWT" },
    { iat: now - 60, exp: now + 540, iss: env.KR_APP },
  ]
    .map((x) => Buffer.from(JSON.stringify(x)).toString("base64url"))
    .join(".");
  return `${data}.${sign("RSA-SHA256", Buffer.from(data), env.KR_KEY!).toString("base64url")}`;
}

async function guidance(
  get: (path: string) => Promise<any>,
  repo: string,
  shared: boolean,
) {
  // GitHub's Contents API defaults to the repository's default branch, even for fork PRs.
  const root = `/repos/${repo}/contents/`;
  const skills = shared ? "skills" : ".agents/skills";
  const file = shared ? "policy.md" : "AGENTS.md";
  const entries = (await get(root + skills)) ?? [];
  const paths = [
    file,
    ...entries
      .filter((e: any) => e.type === "dir")
      .map((e: any) => `${skills}/${encodeURIComponent(e.name)}/SKILL.md`),
  ];
  const instructions = [];
  for (const path of paths) {
    const item = await get(root + path);
    if (!item && shared && path === file)
      throw Error("Shared policy.md unavailable");
    if (!item) continue;
    if (item.encoding !== "base64") throw Error("Unsupported guidance file");
    instructions.push(
      `${repo}/${path}:\n${Buffer.from(item.content, "base64").toString()}`,
    );
  }
  return instructions.join("\n");
}

export async function review(
  env: NodeJS.ProcessEnv,
  send: typeof fetch = fetch,
  signal?: AbortSignal,
) {
  const r: Request = JSON.parse(env.KR_REQUEST!);
  check(r);
  const endpoint = env.BUILDKITE_AGENT_ENDPOINT?.replace(/\/+$/, "") ?? "";
  if (!endpoint || !env.BUILDKITE_AGENT_ACCESS_TOKEN)
    throw Error("Review requires the Buildkite agent endpoint and job token");
  let token = jwt(env);
  async function github(path: string, body?: unknown, mode?: "diff" | "patch") {
    const res = await send(`https://api.github.com${path}`, {
      method: mode === "patch" ? "PATCH" : body ? "POST" : "GET",
      signal: mode === "patch" ? AbortSignal.timeout(5000) : signal,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept:
          mode === "diff"
            ? "application/vnd.github.diff"
            : "application/vnd.github+json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
    if (res.status === 404 && path.includes("/contents/")) return null;
    if (!res.ok) throw Error(`GitHub request failed: ${res.status}`);
    return mode === "diff" ? res.text() : res.json();
  }
  if (r.appId && String(r.appId) !== env.KR_APP)
    return "Skipped another app's check";
  const app = await github("/app");
  if (r.slug && r.slug !== app.slug.toLowerCase())
    return "Skipped another reviewer";
  const installation = await github(
    `/app/installations/${r.installation}/access_tokens`,
    {},
  );
  token = installation.token;
  const path = `/repos/${r.repo}/pulls/${r.number}`;
  const everyone = env.KR_EVERYONE === "true";
  const canApprove = env.KR_APPROVE === "true";
  async function canWrite(login: string) {
    const access = await github(
      `/repos/${r.repo}/collaborators/${encodeURIComponent(login)}/permission`,
    );
    return access.permission === "write" || access.permission === "admin";
  }
  if (r.actor && !(await canWrite(r.actor)))
    return "Skipped untrusted requester";
  async function current() {
    const pr = await github(path);
    // An issue_comment delivery does not include the PR head.
    r.sha ??= pr.head.sha;
    if (pr.state !== "open" || pr.draft || pr.head.sha !== r.sha) return null;
    let trusted = false;
    if (
      (!everyone || canApprove) &&
      pr.base?.repo?.id &&
      pr.head.repo?.id === pr.base.repo.id &&
      pr.user?.login
    ) {
      trusted = await canWrite(pr.user.login);
    }
    return { trusted };
  }
  const pr = await current();
  if (!pr) return "Skipped outdated pull request";
  if (!everyone && !pr.trusted) return "Skipped untrusted pull request";
  const checks = `/repos/${r.repo}/check-runs`;
  const details = env.BUILDKITE_BUILD_URL;
  const run =
    installation.permissions?.checks === "write"
      ? await github(checks, {
          name: checkName,
          head_sha: r.sha,
          external_id: `kitereviewer:${r.number}`,
          status: "in_progress",
          details_url:
            details && env.BUILDKITE_JOB_ID
              ? `${details}#${env.BUILDKITE_JOB_ID}`
              : details,
          output: {
            title: "Review in progress",
            summary: `Pull request #${r.number} (${r.trigger ?? "automatic"}).`,
          },
        })
      : null;
  if (!run)
    console.warn(
      "Enable Checks: read and write for this GitHub App installation to report review status.",
    );
  async function finish(conclusion: string, title: string) {
    if (run)
      await github(
        `${checks}/${run.id}`,
        {
          status: "completed",
          conclusion,
          output: {
            title,
            summary: `${title} for PR #${r.number}. Check success means the review completed, regardless of approval.`,
          },
        },
        "patch",
      );
  }
  let outcome;
  try {
    outcome = await submit(pr.trusted);
  } catch (error) {
    if (signal?.aborted) await finish("cancelled", "Review cancelled");
    else await finish("failure", "Review failed");
    throw error;
  }
  await finish(
    outcome.startsWith("Skipped") ? "skipped" : "success",
    outcome === "APPROVE"
      ? "Review submitted: approved"
      : outcome === "COMMENT"
        ? "Review submitted: commented"
        : outcome,
  );
  return outcome;

  async function submit(trusted: boolean) {
    const diff = await github(path, undefined, "diff");
    if (!diff.trim() || diff.length > 120000)
      throw Error("Empty or oversized diff");
    const policy = env.KR_POLICY;
    if (policy && !repository.test(policy))
      throw Error("Invalid policy repository");
    const shared = policy ? await guidance(github, policy, true) : "";
    const project = await guidance(github, r.repo, false);
    const previous: { body: string; state: string; commit_id: string }[] = [];
    for (let page = 1; ; page++) {
      const reviews = await github(`${path}/reviews?per_page=100&page=${page}`);
      for (const item of reviews) {
        if (
          item.user?.login === `${app.slug}[bot]` &&
          item.body &&
          ["COMMENTED", "APPROVED", "CHANGES_REQUESTED"].includes(item.state)
        ) {
          previous.push({
            body: item.body,
            state: item.state,
            commit_id: item.commit_id,
          });
        }
      }
      if (reviews.length < 100) break;
    }
    const history = previous
      .map((item) => item.body)
      .join("\n\n")
      .slice(-24000);
    const content = history
      ? `Previous reviews:\n${history}\n\nCurrent diff:\n${diff}`
      : diff;
    const system = `${builtInPolicy}\n${shared}\n${project}`;
    let assessment = await assess(env, send, endpoint, system, content, signal);
    if (!previous.length && !assessment.body.trim()) {
      console.warn("Empty first review. Retrying the model once.");
      assessment = await assess(
        env,
        send,
        endpoint,
        `${system}\nThis is the first review. Include a non-empty body. If you found no issues, say so.`,
        content,
        signal,
      );
      if (!assessment.body.trim())
        throw Error("Empty first review after retry");
    }
    const { body, clean } = assessment;
    const latest = await current();
    if (!latest) return "Skipped outdated pull request";
    if (!everyone && !latest.trusted) return "Skipped untrusted pull request";
    const event =
      canApprove && clean && trusted && latest.trusted ? "APPROVE" : "COMMENT";
    if (
      event === "APPROVE"
        ? previous.some(
            (item) => item.state === "APPROVED" && item.commit_id === r.sha,
          )
        : !body.trim() ||
          previous.some((item) => item.body.trim() === body.trim())
    )
      return "Nothing new to post";
    await github(`${path}/reviews`, {
      body: body.trim() || "No outstanding findings.",
      event,
      commit_id: r.sha,
    });
    return event;
  }
}

async function assess(
  env: NodeJS.ProcessEnv,
  send: typeof fetch,
  endpoint: string,
  system: string,
  input: string,
  signal?: AbortSignal,
) {
  const model = env.KR_MODEL!;
  const claude = provider(model) === "Anthropic";
  const pathToModel = claude ? "anthropic/v1/messages" : "openai/v1/responses";
  const user = { role: "user", content: input };
  const response = await send(`${endpoint}/ai/${pathToModel}`, {
    method: "POST",
    signal,
    headers: {
      Authorization: `${claude ? "Token" : "Bearer"} ${env.BUILDKITE_AGENT_ACCESS_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(
      claude
        ? {
            model,
            system,
            messages: [user],
            max_tokens: 4096,
            output_config: {
              format: {
                type: "json_schema",
                schema: {
                  type: "object",
                  properties: {
                    body: { type: "string" },
                    clean: { type: "boolean" },
                  },
                  required: ["body", "clean"],
                  additionalProperties: false,
                },
              },
            },
          }
        : {
            model,
            store: false,
            text: { format: { type: "json_object" } },
            input: [{ role: "system", content: system }, user],
          },
    ),
  });
  if (!response.ok)
    throw Error(
      `Buildkite ${provider(model)} request failed: ${response.status}. Check the model ID, Model Providers and ai_proxy access.`,
    );
  const result = await response.json();
  const message = claude
    ? result
    : result.output?.find((item: { type: string }) => item.type === "message");
  const content = message?.content;
  if (
    (claude
      ? result.stop_reason !== "end_turn"
      : result.status !== "completed") ||
    content?.length !== 1 ||
    content[0].type !== (claude ? "text" : "output_text")
  )
    throw Error("No completed model review");
  const { body, clean } = JSON.parse(content[0].text);
  if (typeof body !== "string" || typeof clean !== "boolean")
    throw Error("Invalid model response");
  return { body, clean };
}
