# KiteReviewer

**Create & manage your GitHub review bot in 2 minutes with the local demo.**

<p align="center">
  <img src="docs/review-rules.png" width="780" alt="KiteReviewer review rules: choose a model, connect a shared policy repository, and configure reviews and approvals.">
</p>

Use the same browser wizard to install a live bot. Once installed, GitHub sends pull requests directly to Buildkite for review. You can close the wizard.

## Prerequisites

For the demo, you only need a Mac or Linux machine with a browser. No accounts or API keys required.

For [live setup](#live-setup-is-experimental), you also need:

- Permission to register a GitHub App and install it on the repositories you want reviewed.
- A Buildkite cluster with a default queue, Docker, Bash and Buildkite Secrets.
- A Buildkite API token with access to manage pipelines, triggers and secrets, and an organization with OpenAI enabled in Buildkite Model Providers.

## Try it

Download the standalone wizard for your machine. It includes the browser interface and runs without npm, Node.js, Bun or a source checkout.

| Platform | ARM64 | x64 |
| --- | --- | --- |
| macOS | [Apple silicon](https://github.com/zhming0/kitereviewer/releases/latest/download/kitereviewer-darwin-arm64) | [Intel](https://github.com/zhming0/kitereviewer/releases/latest/download/kitereviewer-darwin-x64) |
| Linux (glibc) | [ARM64](https://github.com/zhming0/kitereviewer/releases/latest/download/kitereviewer-linux-arm64) | [Intel or AMD](https://github.com/zhming0/kitereviewer/releases/latest/download/kitereviewer-linux-x64) |

Rename the downloaded file to `kitereviewer` and run it in a writable directory:

```sh
chmod +x kitereviewer
./kitereviewer --demo
```

The macOS builds are not notarized and Gatekeeper may block them. See [GitHub Releases](https://github.com/zhming0/kitereviewer/releases) for version-specific downloads.

Name your reviewer, accept the defaults, confirm and click **Run sample PR**. Stop with Ctrl+C. Run `./kitereviewer` again, click **Edit**, change the model, check the before/after preview and save. Run the sample again to see the shipping threshold comment. Add `--no-open` to use the printed URL instead of launching a browser.

Demo mode simulates Buildkite, GitHub and OpenAI locally. It saves only simulated pipelines in `.demo.json` in this directory. Delete that file while stopped to reset. The sample routes a fixture through the saved configuration and real review code with a generated in-memory signing key and a fixed model reply. It never submits a GitHub review. `npm start` also defaults to demo mode.

## Live setup is experimental

Live setup creates resources, can incur charges and will post reviews. Test in a consenting sandbox first. The public [pipeline triggers API](https://buildkite.com/docs/apis/rest-api/pipeline-triggers) is in preview. Live registration, delivery, secret access and submission still need validation.

Ask an organization admin to enable [OpenAI in Buildkite Model Providers](https://buildkite.com/docs/apis/model-providers/openai). Choose **Buildkite Hosted Token** for Buildkite billing or connect an existing account there. Review jobs use the Buildkite job token for the Responses API. Scoped agent tokens need `ai_proxy`. KiteReviewer never needs your OpenAI key.

1. Use a trusted Buildkite cluster with a default queue, recent agents supporting `checkout.skip`, Buildkite Secrets, Bash and Docker. The wizard checks [public GHCR tags](https://github.com/users/zhming0/packages/container/kitereviewer/versions) anonymously and pins the newest dated image. Neither discovery nor image pulls require the GitHub CLI, a registry login or access to the source repository. The pipelines use a placeholder Git URL because the API requires a repository. They skip checkout and never execute the proposed code.
2. Set `BUILDKITE_API_TOKEN` in your shell. You can reuse the token you export for `bk` or [create a token](https://buildkite.com/user/api-access-tokens) with `read_organizations`, `read_clusters`, `read_pipelines`, `write_pipelines` and, for creation, `write_secrets`. You need pipeline creation and full trigger management access. Keep the token out of the repository. The CLI does not load dotenv files.
3. Run `./kitereviewer --live` on the browser's machine. Choose a unique App name, GitHub owner, Buildkite organization, cluster and model. Confirmation creates two tagged pipelines and a disabled trigger. Keep the CLI running through [GitHub App registration](https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest). The callback stores only the GitHub App private key as a cluster secret limited to triggered main-branch builds of the review pipeline. It enables HMAC verification and delivery together, then redirects to GitHub to install the App. Select only repositories that may share their diffs and guidance with OpenAI.
4. Open a non-draft test PR. Check for a signed delivery, a webhook build, a downstream review build and a comment on the expected commit. New commits are optional. A closed, draft or moved PR is skipped on the final check. Approvals require explicit opt-in and a clean model response. Model output can be wrong, so keep human review requirements in place.

Run the same live command from any machine to edit. Discovery reads matching `kr-<id>` tags and versioned YAML settings, never secret values. Manage repository selection in GitHub and rotate credentials in Buildkite. If setup stops partway, inspect the tagged pipelines, trigger, `KR_<ID>_*` secrets and GitHub App before retrying. Creation is not transactional: disable delivery and remove incomplete resources manually. A new attempt creates a new pair. If an edit fails, reload to see which changes landed.

## Who can trigger reviews?

Choose repositories when you install the GitHub App. In **Review rules**, choose whose PRs to review:

- **Trusted contributors only** (default): the PR must come from the same repository and its author must have write access or higher. The reviewer checks GitHub before fetching the diff and again before posting. If it can't verify access, it stops. Skipped PRs can still start Buildkite jobs, but don't use the model.
- **Everyone, including forks**: external PRs can use your model budget and influence the review through untrusted text. They can receive comments but never automatic approvals. Keep sensitive information out of review guidance.

## Upgrade or roll back

Reviewers running `2026.12.17-1045358` or earlier have no contributor checks. Upgrade the reviewer to enable them. Rolling back to those versions removes the checks.

Restart the wizard to check for releases. Choose **Upgrade** on a reviewer, inspect **Image changes**, then confirm. Both pipelines pin the selected version. **Roll back** returns to the previous image while keeping subsequent settings edits. Unknown commands, mixed versions and stale previews require inspection before updating. If a write fails, check both pipelines before retrying. Demo reviewers start on an older simulated release so you can try both actions from **View reviewers**.

For local 0.1.0 and 0.2.0 images, keep the previous image on agents for rollback. Upgrading 0.1.0 switches the review job to Buildkite Model Providers. Keep the original OpenAI secret while you need rollback to 0.1.0. The installer never deletes it.

## Publish a release

From a checkout with Node.js 22.18 or newer, run `npm ci` and `npm run demo` for development. `npm run build` uses the pinned Bun compiler to embed the Vite output in four executables under `dist/`. Run `node test/binary.ts dist/kitereviewer-linux-x64` with the filename for your platform to test a standalone copy.

Hosted Buildkite jobs check types, run tests, build the binaries and smoke-test the Linux x64 wizard and container. On `main`, unblock **Release** to build Linux amd64 and arm64 images. The release jobs need a `GITHUB_TOKEN` cluster secret with package write and repository contents write access. They push `ghcr.io/zhming0/kitereviewer` with `latest` and a UTC `YYYY.M.D-1HHMMSS` tag, then attach the four binaries from that build to a matching draft GitHub release at the built commit. The release becomes visible to repository readers after all uploads succeed. Installed reviewers never follow `latest` automatically.

## Guidance and checks

The reviewer looks for concrete regressions by default. Optionally point it at `owner/repo` with `policy.md` and `skills/<name>/SKILL.md` readable by the same installation. Project guidance comes from `AGENTS.md` and `.agents/skills/<name>/SKILL.md`. GitHub's Contents API reads each repository's default branch. Keep secrets out of guidance. Empty diffs and diffs over 120,000 characters fail without posting.

Run `npm run check` for Svelte and TypeScript and `npm test` for simulated provisioning, edits and review behavior. See [design](docs/design.md) for the architecture.
