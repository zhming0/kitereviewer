# KiteReviewer

**[Open KiteReviewer](https://zhming0.github.io/kitereviewer/)** to create and manage your GitHub review bot. Try the two-minute demo in your browser.

<p align="center">
  <img src="docs/review-rules.png" width="780" alt="KiteReviewer review rules: choose a model, connect a shared policy repository, and configure reviews and approvals.">
</p>

Once installed, GitHub sends pull requests directly to Buildkite for review. You can close the wizard.

## Prerequisites

For the demo, you only need a modern browser. No accounts, downloads or API keys required.

For [live setup](#live-setup-is-experimental), you also need:

- Permission to register a GitHub App and install it on the repositories you want reviewed.
- A trusted Buildkite cluster with a default queue, recent agents supporting `checkout.skip`, Docker, Bash and Buildkite Secrets.
- A Buildkite account with permission to manage pipelines, triggers and secrets, and an organization with OpenAI or Anthropic enabled in Buildkite Model Providers.

## Try it

Choose **Try the demo** in the [wizard](https://zhming0.github.io/kitereviewer/). Name your reviewer, accept the defaults, confirm and click **Run sample PR**. The demo shows a simulated review without contacting Buildkite, GitHub APIs or a model provider. Choose **View reviewers** to edit your reviewer or try upgrading Scout, an example installation. Reload to reset the demo.

## Live setup is experimental

Live setup creates resources, can incur charges and will post reviews. Test in a consenting sandbox first. The public [pipeline triggers API](https://buildkite.com/docs/apis/rest-api/pipeline-triggers) is in preview. Live registration, delivery, secret access and submission still need validation.

Ask an organization admin to enable [OpenAI](https://buildkite.com/docs/apis/model-providers/openai) or [Anthropic](https://buildkite.com/docs/apis/model-providers/anthropic) in Buildkite Model Providers. Review jobs use the Buildkite job token. Scoped agent tokens need `ai_proxy`. KiteReviewer never needs a provider API key.

Choose a model your organization can use. The wizard bundles the pi-ai catalog at build time and cannot check your organization's access. Choose **Enter a model ID** for an unlisted model. Claude IDs start with `claude-`. Upgrade reviewers running `2026.12.17-1053933` or earlier before choosing Anthropic. Switch back to OpenAI before rolling back to those versions.

1. Choose **Connect with Buildkite** and authorize your organization. The wizard requests `read_organizations`, `read_clusters`, `read_pipelines`, `write_pipelines` and `write_secrets`. It keeps the access token in memory. Sign in again after reloading or when the token expires. You can revoke access in [Connected Apps](https://buildkite.com/user/connected-apps).
2. Choose a unique App name, GitHub owner, Buildkite organization, cluster and model. Expand the policy preview in **Review rules** or **Confirm** to see the exact instructions, what the model receives and what Buildkite stores. **Create pipelines** creates two tagged pipelines and a disabled trigger. The wizard pins the public GHCR image from the same release as the site. The pipelines use a placeholder Git URL because the API requires a repository. They skip checkout and never execute the proposed code.
3. Select **Register on GitHub**. Keep the wizard open while you [register the App](https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest) in the new tab. The wizard stores the private key as a cluster secret limited to triggered main-branch builds of the review pipeline. It enables HMAC verification and delivery together.
4. Return to the wizard and choose **Install GitHub App**. Select only repositories that may share their diffs and guidance with the chosen provider.
5. Open a non-draft test PR. Check for a signed delivery, a webhook build, a downstream review build and a comment on the expected commit. New commits are optional. A closed, draft or moved PR is skipped on the final check. Approvals require explicit opt-in and a clean model response. Model output can be wrong, so keep human review requirements in place.

Reconnect from any machine to edit existing reviewers, including ones created by the old CLI. Discovery reads matching `kr-<id>` tags and versioned YAML settings, never secret values. Manage repository selection in GitHub and rotate credentials in Buildkite. If setup stops partway, inspect the tagged pipelines, trigger, `KR_<ID>_*` secrets and GitHub App before retrying. Disable delivery and remove incomplete resources manually. A new attempt creates a new pair.

## Who can trigger reviews?

KiteReviewer reviews non-draft PRs when opened, reopened or marked ready, and optionally on new commits. People with write access can request another review in three ways:

- Start a PR conversation comment with `@your-app-slug review`. Use the slug from the GitHub App URL. `@your-app-slug[bot] review` also works.
- Choose **Re-run** on the **KiteReviewer review** Check for the current commit.
- Request the bot as a reviewer if GitHub offers it. GitHub doesn't reliably list third-party Apps in the picker. In **Review rules**, set **Also review requests for** to a GitHub username or `org/team` to trigger the bot alongside a person or team. GitHub still notifies them and their request stays open.

All three paths respect the PR eligibility rules below. The Check links to the Buildkite review job. Success means the review finished, even if it found problems. The model receives up to 24,000 characters of this bot’s previous reviews on the PR to avoid repeating findings. Empty follow-ups and exact duplicate comments finish quietly. The Check is separate from approval; keep human review requirements in place.

Choose repositories when you install the GitHub App. In **Review rules**, choose whose PRs to review:

- **Trusted contributors only** (default): the PR must come from the same repository and its author must have write access or higher. The reviewer checks GitHub before fetching the diff and again before posting. If it can't verify access, it stops. Skipped PRs can still start Buildkite jobs, but don't use the model.
- **Everyone, including forks**: external PRs can use your model budget and influence the review through untrusted text. They can receive comments but never automatic approvals. Keep sensitive information out of review guidance.

## Upgrade or roll back

Reviewers running `2026.12.17-1045358` or earlier have no contributor checks. Upgrade the reviewer to enable them. Rolling back to those versions removes the checks.

Reload the site and reconnect to check for releases. Choose **Upgrade** on a reviewer, inspect **Image changes**, then confirm. Both pipelines pin the selected version. **Roll back** returns to the previous image while keeping compatible settings edits. Unknown commands, mixed versions and stale previews require inspection before updating. If a write fails, check both pipelines and the trigger before retrying.

For installations on `2026.12.17-1061221` or earlier, the upgrade expands the managed Buildkite trigger. If you customized its filter, update it yourself to accept `pull_request`, `issue_comment` and `check_run` events. In the GitHub App’s **Permissions & events**, grant **Issues: Read-only** and **Checks: Read and write**. Subscribe to **Issue comment**, **Check run** and **Pull request**. Each installation owner must approve the new permissions. Automatic reviews continue without Checks until approved. Rolling back does not revoke GitHub permissions.

For local 0.1.0 and 0.2.0 images, keep the previous image on agents for rollback. Upgrading 0.1.0 switches the review job to Buildkite Model Providers. Keep the original OpenAI secret while you need rollback to 0.1.0. The installer never deletes it.

## Remove a reviewer

Choose **How to remove** on the reviewer. Keep the instructions open while you uninstall the GitHub App, stop deliveries, and remove the listed Buildkite pipelines and cluster secret. The wizard only shows instructions. Delete the GitHub App registration only if no other installations need it.

## Publish a release

From a checkout with Node.js 22.19 or newer, run `npm ci` and `npm start` for development. Use the demo locally. Live OAuth requires a public client with the exact HTTPS redirect URL `https://zhming0.github.io/kitereviewer/`. Only host trusted sites on this origin because browser access permissions cover all paths.

Buildkite checks types, runs tests, builds the static site in `dist/` and smoke-tests the container. On `main`, unblock **Release** to publish the Linux amd64 and arm64 runtime to `ghcr.io/zhming0/kitereviewer`, push the tested site to `gh-pages` and create a GitHub release. The release jobs need a `GITHUB_TOKEN` cluster secret with package write and repository contents write access. Set Pages to deploy from the root of `gh-pages`. The branch contains generated files only. Installed reviewers never follow `latest` automatically.

## Guidance and checks

The reviewer looks for concrete regressions by default. Optionally point it at `owner/repo` with `policy.md` and `skills/<name>/SKILL.md` readable by the same installation. Project guidance comes from `AGENTS.md` and `.agents/skills/<name>/SKILL.md`. GitHub's Contents API reads each repository's default branch. Keep secrets out of guidance. Empty diffs and diffs over 120,000 characters fail without posting.

Run `npm run check` for Svelte and TypeScript and `npm test` for simulated provisioning, edits and review behavior. See [design](docs/design.md) for the architecture.
