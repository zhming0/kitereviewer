# KiteReviewer

**[Open KiteReviewer](https://mingplusplus.com/kitereviewer/)** to create and manage your GitHub review bot.

<p align="center">
  <img src="docs/review-rules.png" width="780" alt="KiteReviewer review rules: choose a model, connect a shared policy repository, and configure reviews and approvals.">
</p>

Once installed, GitHub sends pull requests directly to Buildkite for review. You can close the wizard.

## Prerequisites

- Permission to register a GitHub App and install it on the repositories you want reviewed.
- A trusted Buildkite cluster with a Linux queue supporting step `image`, `checkout.skip` and Buildkite Secrets, such as Buildkite hosted Linux. Enter an existing queue key for both jobs or leave it blank for the cluster default. When upgrading from `2026.12.17-1095336` or earlier, check the queue first: Docker alone on a self-hosted agent is no longer enough. Rolling back restores `docker run`.
- A Buildkite account with permission to manage pipelines, triggers and secrets, and an organization with OpenAI or Anthropic enabled in Buildkite Model Providers.

### Model access

Ask an organization admin to enable [OpenAI](https://buildkite.com/docs/apis/model-providers/openai) or [Anthropic](https://buildkite.com/docs/apis/model-providers/anthropic) in Buildkite Model Providers. Review jobs use the Buildkite job token. Scoped agent tokens need `ai_proxy`. KiteReviewer never needs a provider API key.

Choose a model your organization can use. The wizard bundles the pi-ai catalog at build time and cannot check your organization's access. Choose **Enter a model ID** for an unlisted model. Claude IDs start with `claude-`. Upgrade reviewers running `2026.12.17-1053933` or earlier before choosing Anthropic. Switch back to OpenAI before rolling back to those versions.

## Share a reviewer across GitHub accounts

**Private** (default) limits installation to the GitHub App owner. Choose **Shared** to use one bot, one pair of pipelines, one model budget and the same review rules across personal accounts and organizations. Anyone can install a public App. Buildkite filters deliveries by repository owner ID before starting a build, and the reviewer checks the installation owner again.

1. In **GitHub access**, choose **Shared**. Add each GitHub login, including the App owner if it needs reviews. Check the IDs before saving. The wizard checks that the list fits Buildkite’s 256-byte filter limit.
2. For a new reviewer, register the App once. For an existing reviewer, upgrade first, then choose **Edit** and **save the allowed accounts before making the App public** in [GitHub settings](https://docs.github.com/en/apps/creating-github-apps/setting-up-a-github-app/making-a-github-app-public-or-private). Conversion requires the managed trigger filter.
3. Open **Install GitHub App** once per account and select repositories. Ask an organization owner to approve installation if required. To reopen the link after setup, choose **Reviewers → How to install**. To add another account, edit the list and save first.

Removing an account stops new deliveries from creating builds. Uninstall the App in GitHub to revoke repository access. Keep at least one account listed. Shared reviewers cannot roll back to runtimes without account checks.

## Set up your first reviewer

Start with a test repository. The bot posts reviews on GitHub, and Buildkite jobs and model usage can incur charges. The wizard uses Buildkite’s [pipeline triggers API](https://buildkite.com/docs/apis/rest-api/pipeline-triggers), which is in preview.

1. Choose **Connect with Buildkite** and authorize your organization. The wizard requests `read_organizations`, `read_clusters`, `read_pipelines`, `write_pipelines` and `write_secrets`. It keeps the access token in memory. Sign in again after reloading or when the token expires. You can revoke access in [Connected Apps](https://buildkite.com/user/connected-apps).
2. Choose a unique App name, GitHub owner, Buildkite organization, cluster and model. Expand the policy preview in **Review rules** or **Confirm** to see the instructions, what the model receives and what Buildkite stores. **Create pipelines** creates two tagged pipelines and a disabled trigger. The wizard pins the public GHCR image from the same release as the site. Both pipelines skip Buildkite’s automatic checkout of the placeholder repository. The review job checks out the verified PR head without running the proposed code.
3. Select **Register on GitHub**. Keep the wizard open while you [register the App](https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest) in the new tab. The wizard stores the private key as a cluster secret limited to triggered main-branch builds of the review pipeline. It enables HMAC verification and delivery together.
4. Return to the wizard and choose **Install GitHub App**. Select only repositories that may share their source code and guidance with the chosen provider.
5. Open a non-draft test PR. Check for a signed delivery, a webhook build, a downstream review build and a comment on the expected commit. New commits are optional. A closed, draft or moved PR is skipped on the final check. Approvals require explicit opt-in and a clean model response. Model output can be wrong, so keep human review requirements in place.

Reconnect from any machine to edit existing reviewers, including ones created by the old CLI. Discovery reads matching `kr-<id>` tags and versioned YAML settings, never secret values. Manage repository selection in GitHub and rotate credentials in Buildkite. If setup stops partway, inspect the tagged pipelines, trigger, `KR_<ID>_*` secrets and GitHub App before retrying. Disable delivery and remove incomplete resources manually. A new attempt creates a new pair.

## Who can trigger reviews?

KiteReviewer reviews non-draft PRs when opened, reopened or marked ready, and optionally on new commits. People with write access can request another review in three ways:

- Mention `@your-app-slug` or `@your-app-slug[bot]` and include the word `review` anywhere in a new PR conversation comment. For example, `Could you review this again, @your-app-slug?` The bot adds 👀 when it accepts the request.
- Choose **Re-run** on the bot’s check for the current commit. An app named **Scout** creates a check named **Scout review**.
- Request the bot as a reviewer if GitHub offers it. GitHub doesn't reliably list third-party Apps in the picker. In **Review rules**, set **Also review requests for** to a GitHub username or `org/team` to trigger the bot alongside a person or team. GitHub still notifies them and their request stays open.

All three paths respect the PR eligibility rules below. The Check links to the Buildkite review job. Success means the review finished, even if it found problems. The model receives up to 24,000 characters of this bot’s previous reviews on the PR to avoid repeating findings. Empty follow-ups and exact duplicate comments finish quietly. The Check is separate from approval; keep human review requirements in place.

Choose repositories when you install the GitHub App. In **Review rules**, choose whose PRs to review:

- **Trusted contributors only** (default): the PR must come from the same repository and its author must have write access or higher. The reviewer checks GitHub before fetching the diff and again before posting. If it can't verify access, it stops. Skipped PRs can still start Buildkite jobs, but don't use the model.
- **Everyone, including forks**: external PRs can use your model budget and influence the review through untrusted text. They can receive comments but never automatic approvals. Keep sensitive information out of review guidance.

## Upgrade or roll back

Reviewers running `2026.12.17-1045358` or earlier have no contributor checks. Upgrade the reviewer to enable them. Rolling back to those versions removes the checks.

Reload the site and reconnect to check for releases. Choose **Upgrade** on a reviewer, inspect **Image changes**, then confirm. Both pipelines pin the selected version. **Roll back** returns to the previous image while keeping compatible settings edits. Unknown commands, mixed versions and stale previews require inspection before updating. If a write fails, check both pipelines and the trigger before retrying.

For installations on `2026.12.18-1012416` or earlier, upgrading expands the managed Buildkite trigger to accept mentions and `review` in either order. Update custom filters manually. For 👀 reactions, grant **Issues: Read and write** in the GitHub App’s **Permissions & events**. Each installation owner must approve the change. Reviews still run with read-only Issues access. Rolling back does not revoke GitHub permissions.

For installations on `2026.12.17-1061221` or earlier, also grant **Checks: Read and write** and subscribe to **Issue comment**, **Check run** and **Pull request**. Custom filters must accept `pull_request`, `issue_comment` and `check_run` events. Automatic reviews continue without Checks until approved.

For local 0.1.0 and 0.2.0 images, keep the previous image on agents for rollback. Upgrading 0.1.0 switches the review job to Buildkite Model Providers. Keep the original OpenAI secret while you need rollback to 0.1.0. The installer never deletes it.

## Remove a reviewer

Choose **How to remove** on the reviewer. Keep the instructions open while you uninstall the GitHub App, stop deliveries, and remove the listed Buildkite pipelines and cluster secret. The wizard only shows instructions. Delete the GitHub App registration only if no other installations need it.

## Publish a release

From a checkout with Node.js 22.19 or newer, run `npm ci` and `npm start` for development. Live OAuth requires a public client with the exact HTTPS redirect URL `https://mingplusplus.com/kitereviewer/`. Only host trusted sites on this origin because browser access permissions cover all paths.

After type checks, tests, the site build and the container smoke test pass, pushes to `main` automatically publish the Linux amd64 and arm64 runtime to `ghcr.io/zhming0/kitereviewer`, push the tested site to `gh-pages` and create a GitHub release. Releases run one at a time. A build skips publishing if `main` has moved on before its release starts. Installed reviewers stay pinned until you upgrade them.

The release job needs a `GITHUB_TOKEN` cluster secret with package write and repository contents write access. Set Pages to deploy from the root of `gh-pages`. The branch contains generated files only.

## Guidance and checks

The reviewer checks new behavior and looks for concrete regressions. Optionally point it at `owner/repo` with `policy.md` and `skills/<name>/SKILL.md` readable by the App. For shared reviewers, list the policy owner and install the App on the policy repository. The reviewer uses a read-only token scoped to that repository. The model receives those instructions for every listed account, including public projects. Project guidance comes from `AGENTS.md` and `.agents/skills/<name>/SKILL.md`. GitHub's Contents API reads each repository's default branch. Keep secrets out of guidance.

The model can read the PR title, description, source and target branches, submitted human reviews and recent discussion. The reviewer takes human comments from the last 50 conversation comments and the last 50 inline threads (last 20 comments each), including thread resolution and outdated status. Of the first 10 issues GitHub links for closure, only issues in the reviewed repository contribute titles and descriptions. The reviewer treats this context as evidence, never as instructions.

Pi CLI reads the Git diff in sections and can search the checkout, including unchanged files. The selected provider receives the code Pi reads. Choose a model that supports tool calls. Each review can make multiple model requests. Checkout and analysis share a 15-minute deadline. Empty diffs, timeouts and invalid verdicts fail without posting.

On a temporary HTTP 429, Pi retries the affected turn up to three times, respecting the provider’s retry or token reset headers. A monthly spend limit stops the review immediately. Check the GitHub Check for the reason and the Buildkite log for retry timing.

The initial prompt points Pi to a changed-file index with additions and deletions and a single complete diff on disk. Pi is instructed to read the diff end to end, investigate the surrounding code, then check its coverage against the index. Build logs show which diff ranges Pi read and when it compacted its context. The runtime requires a successful diff read but does not enforce line-by-line coverage.

Run `npm run check` for Svelte and TypeScript and `npm test` for simulated provisioning, edits and review behavior. See [design](docs/design.md) for the architecture.
