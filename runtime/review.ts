import { sign } from "node:crypto";
import { posix } from "node:path";
import { builtInPolicy } from "../shared/policy.ts";
import { repository, type Account } from "../shared/settings.ts";
import { assess, ModelError } from "./agent.ts";

const checkName = (app: { name: string }) => `${app.name} review`;
type Request = {
  repo: string;
  number: number;
  sha?: string;
  installation: number;
  trigger?: "mention" | "request" | "rerun";
  actor?: string;
  slug?: string;
  mentions?: string[];
  commentId?: number;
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
    const mentions: string[] = [];
    const text = event.comment?.body?.replace(
      /(?<![\w@])@([\w-]+)(?:\[bot\])?/gi,
      (_: string, slug: string) => {
        mentions.push(slug.toLowerCase());
        return " ";
      },
    );
    if (
      !mentions.length ||
      !/(?:^|[^\p{L}\p{N}_])review(?:$|[^\p{L}\p{N}_])/iu.test(text) ||
      event.issue.state !== "open" ||
      event.comment.user?.login !== event.sender?.login
    )
      return skip;
    request.trigger = "mention";
    request.mentions = mentions;
    request.commentId = event.comment.id;
    request.number = event.issue.number;
  } else if (event.action === "rerequested" && event.check_run) {
    const run = event.check_run;
    // GitHub can omit pull_requests for forks and list several PRs for one SHA.
    const match = /^kitereviewer:([1-9]\d*)$/.exec(run.external_id);
    if (
      !match ||
      !run.app?.id ||
      (run.name !== checkName(run.app) && run.name !== "KiteReviewer review")
    )
      return skip;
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

// Only publish messages we control to the PR, never raw exceptions or logs.
class ReviewError extends Error {}

async function guidance(
  get: (path: string) => Promise<any>,
  repo: string,
  shared: boolean,
) {
  // GitHub's Contents API defaults to the repository's default branch, even for fork PRs.
  const root = `/repos/${repo}/contents/`;
  let skills = shared ? "skills" : ".agents/skills";
  const file = shared ? "policy.md" : "AGENTS.md";
  let entries = (await get(root + skills)) ?? [];
  // Contents returns a symlink object instead of listing the target directory.
  if (
    entries.type === "symlink" &&
    typeof entries.target === "string" &&
    !posix.isAbsolute(entries.target)
  ) {
    const target = posix.join(posix.dirname(skills), entries.target);
    if (target !== ".." && !target.startsWith("../")) {
      skills =
        target === "."
          ? ""
          : target.split("/").map(encodeURIComponent).join("/");
      entries = await get(root + skills);
    }
  }
  if (!Array.isArray(entries)) {
    console.warn(
      `Skipping optional skills: could not resolve ${repo}/${skills} to a directory.`,
    );
    entries = [];
  }
  const paths = [
    file,
    ...entries
      .filter((e: any) => e.type === "dir")
      .map((e: any) =>
        posix.join(skills, encodeURIComponent(e.name), "SKILL.md"),
      ),
  ];
  const instructions = [];
  for (const path of paths) {
    const item = await get(root + path);
    if (!item && shared && path === file)
      throw new ReviewError("Shared policy.md unavailable");
    if (!item) continue;
    if (item.encoding !== "base64")
      throw new ReviewError("Unsupported guidance file");
    instructions.push(
      `${repo}/${path}:\n${Buffer.from(item.content, "base64").toString()}`,
    );
  }
  return instructions.join("\n");
}

const discussionQuery = `query($id: ID!) {
  node(id: $id) {
    ... on PullRequest {
      repository { id }
      comments(last: 50) {
        totalCount
        nodes { author { ... on User { login } } body }
      }
      reviewThreads(last: 50) {
        totalCount
        nodes {
          path line originalLine isResolved isOutdated
          comments(last: 20) {
            totalCount
            nodes { author { ... on User { login } } body }
          }
        }
      }
      closingIssuesReferences(first: 10) {
        totalCount
        nodes { repository { id } number title body }
      }
    }
  }
}`;

function humanComments(connection: { nodes: any[] }) {
  return connection.nodes
    .filter((comment) => comment.author?.login)
    .map(({ author, body }) => ({ author: author.login, body }));
}

export async function review(
  env: NodeJS.ProcessEnv,
  send: typeof fetch = fetch,
  signal?: AbortSignal,
  runAgent = assess,
) {
  const r: Request = JSON.parse(env.KR_REQUEST!);
  check(r);
  if (!env.BUILDKITE_AGENT_ENDPOINT || !env.BUILDKITE_AGENT_ACCESS_TOKEN)
    throw Error("Review requires the Buildkite agent endpoint and job token");
  const appToken = jwt(env);
  let token = appToken;
  async function github(
    path: string,
    body?: unknown,
    mode?: "patch" | "reaction",
    auth = token,
  ) {
    const res = await send(`https://api.github.com${path}`, {
      method: mode === "patch" ? "PATCH" : body ? "POST" : "GET",
      signal: mode ? AbortSignal.timeout(5000) : signal,
      headers: {
        Authorization: `Bearer ${auth}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
    if (res.status === 404 && path.includes("/contents/")) return null;
    if (!res.ok) throw new ReviewError(`GitHub request failed: ${res.status}`);
    return res.json();
  }
  if (r.appId && String(r.appId) !== env.KR_APP)
    return "Skipped another app's check";
  const app = await github("/app");
  const slug = app.slug.toLowerCase();
  if ((r.slug && r.slug !== slug) || (r.mentions && !r.mentions.includes(slug)))
    return "Skipped another reviewer";
  const accounts: Account[] | undefined =
    env.KR_ACCOUNTS === undefined ? undefined : JSON.parse(env.KR_ACCOUNTS);
  if (accounts) {
    const { account } = await github(`/app/installations/${r.installation}`);
    if (
      !accounts.some((a) => a.id === account.id) ||
      account.login.toLowerCase() !== r.repo.split("/")[0].toLowerCase()
    )
      return "Skipped unlisted GitHub account";
  }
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
    return { trusted, base: pr.base.sha, pull: pr };
  }
  const pr = await current();
  if (!pr) return "Skipped outdated pull request";
  if (!everyone && !pr.trusted) return "Skipped untrusted pull request";
  if (r.commentId) {
    try {
      await github(
        `/repos/${r.repo}/issues/comments/${r.commentId}/reactions`,
        { content: "eyes" },
        "reaction",
      );
    } catch (error) {
      console.warn("Could not acknowledge review request:", error);
    }
  }
  const checks = `/repos/${r.repo}/check-runs`;
  const details = env.BUILDKITE_BUILD_URL;
  const run =
    installation.permissions?.checks === "write"
      ? await github(checks, {
          name: checkName(app),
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
            summary:
              conclusion === "failure"
                ? `${title}. Open Details for the Buildkite log for PR #${r.number}.`
                : `${title} for PR #${r.number}. Check success means the review completed, regardless of approval.`,
          },
        },
        "patch",
      );
  }
  let stage = "loading shared policy";
  let outcome;
  try {
    outcome = await submit(pr);
  } catch (error) {
    if (signal?.aborted) await finish("cancelled", "Review cancelled");
    else
      await finish(
        "failure",
        error instanceof ModelError
          ? error.message
          : `Review failed while ${stage}${error instanceof ReviewError ? `: ${error.message}` : ""}`,
      );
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

  async function submit({ trusted, base, pull }: NonNullable<typeof pr>) {
    const policy = env.KR_POLICY;
    if (policy && !repository.test(policy))
      throw new ReviewError("Invalid policy repository");
    let policyToken = token;
    if (policy && accounts) {
      const owner = accounts.find(
        (a) => a.login.toLowerCase() === policy.split("/")[0].toLowerCase(),
      );
      const source = await github(
        `/repos/${policy}/installation`,
        undefined,
        undefined,
        appToken,
      );
      if (!owner || owner.id !== source.account.id)
        throw new ReviewError("Shared policy owner is not allowed");
      const access = await github(
        `/app/installations/${source.id}/access_tokens`,
        {
          repositories: [policy.split("/")[1]],
          permissions: { contents: "read" },
        },
        undefined,
        appToken,
      );
      policyToken = access.token;
    }
    const shared = policy
      ? await guidance(
          (path) => github(path, undefined, undefined, policyToken),
          policy,
          true,
        )
      : "";
    stage = "loading project guidance";
    const project = await guidance(github, r.repo, false);
    stage = "reading the PR discussion";
    const { data, errors } = await github("/graphql", {
      query: discussionQuery,
      variables: { id: pull.node_id },
    });
    const discussion = data?.node;
    if (!discussion?.comments || !discussion.reviewThreads)
      throw new ReviewError("GitHub PR discussion unavailable");
    const {
      comments,
      reviewThreads,
      closingIssuesReferences: issues,
    } = discussion;
    const incomplete =
      !!errors?.length ||
      [
        comments,
        reviewThreads,
        issues,
        ...reviewThreads.nodes.map((thread: any) => thread.comments),
      ].some((page) => !page || page.totalCount > page.nodes.length);
    const reviewsByPeople = [];
    const previous: { body: string; state: string; commit_id: string }[] = [];
    for (let page = 1; ; page++) {
      const reviews = await github(`${path}/reviews?per_page=100&page=${page}`);
      for (const item of reviews) {
        if (item.user?.type === "User" && item.state !== "PENDING")
          reviewsByPeople.push({
            author: item.user.login,
            state: item.state,
            body: item.body,
            commit: item.commit_id,
          });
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
    const system = `${builtInPolicy}\n${shared}\n${project}`;
    stage = "running the review agent";
    const { body, clean } = await runAgent(
      env,
      {
        repo: r.repo,
        number: r.number,
        head: r.sha!,
        base,
        token,
        system,
        history,
        context: {
          title: pull.title,
          description: pull.body,
          source: pull.head.ref,
          target: pull.base.ref,
          issues: issues?.nodes
            .filter(
              (issue: any) => issue?.repository.id === discussion.repository.id,
            )
            .map(({ number, title, body }: any) => ({ number, title, body })),
          comments: humanComments(comments),
          reviews: reviewsByPeople,
          threads: reviewThreads.nodes
            .map(({ comments, ...thread }: any) => ({
              ...thread,
              comments: humanComments(comments),
            }))
            .filter((thread: any) => thread.comments.length),
          incomplete,
        },
      },
      signal,
    );
    signal?.throwIfAborted();
    stage = "rechecking the pull request";
    const latest = await current();
    if (!latest || latest.base !== base) return "Skipped outdated pull request";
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
    stage = "posting the review";
    await github(`${path}/reviews`, {
      body: body.trim() || "No outstanding findings.",
      event,
      commit_id: r.sha,
    });
    return event;
  }
}
