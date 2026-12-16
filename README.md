# KiteReviewer

Create and edit GitHub pull request reviewers from a local browser wizard. After installation GitHub sends events directly to Buildkite. The wizard can stop.

## Try it without accounts

Use Node.js 22.18 or newer. From this checkout, run:

```sh
npm ci && npm run demo
```

Name your reviewer, accept the defaults, confirm and click **Run sample PR**. Stop with Ctrl+C. Run `npm run demo` again, click **Edit**, change the model, check the before/after preview and save. Run the sample again to see the shipping threshold comment. Add `-- --no-open` to use the printed URL instead of launching a browser.

Demo mode simulates Buildkite, GitHub and OpenAI locally. It saves only simulated pipelines in `.demo.json` in this directory. Delete that file while stopped to reset. The sample routes a fixture through the saved configuration and real review code with a generated in-memory signing key and a fixed model reply. It never submits a GitHub review. `npm start` also defaults to demo mode.

## Live setup is experimental

Live setup creates resources, can incur charges and will post reviews. Test in a consenting sandbox first. The public [pipeline triggers API](https://buildkite.com/docs/apis/rest-api/pipeline-triggers) is in preview. Live registration, delivery, secret access and submission still need validation.

1. Use a trusted Buildkite cluster with a default queue, recent agents supporting `checkout.skip`, Buildkite Secrets, Bash and Docker. Build `docker build -t kitereviewer:0.1.0 .` on **each** eligible agent or load the same image there. No image is published. The pipelines use a placeholder Git URL because the API requires a repository. They skip checkout and never execute the proposed code.
2. Supply `KITEREVIEWER_BUILDKITE_TOKEN` in the local process environment with `read_organizations`, `read_clusters`, `read_pipelines`, `write_pipelines` and, for creation, `write_secrets`. You need pipeline creation and full trigger management access. For creation also supply `KITEREVIEWER_OPENAI_KEY`. Keep both out of the repository. The CLI does not load dotenv files.
3. Run `npm start -- --live` on the browser's machine. Choose a unique App name, GitHub owner, Buildkite organization, cluster and model. Confirmation creates two tagged pipelines and a disabled trigger. Keep the CLI running through [GitHub App registration](https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest). The callback stores the private key and provider key as cluster secrets limited to triggered main-branch builds of the review pipeline. It enables HMAC verification and delivery together, then redirects to GitHub to install the App. Select only repositories that may share their diffs and guidance with OpenAI.
4. Open a non-draft test PR. Check for a signed delivery, a webhook build, a downstream review build and a comment on the expected commit. New commits are optional. A closed, draft or moved PR is skipped on the final check. Approvals require explicit opt-in and a clean model response. Model output can be wrong, so keep human review requirements in place.

Run the same live command from any machine to edit. Discovery reads matching `kr-<id>` tags and versioned YAML settings, never secret values. Manage repository selection in GitHub and rotate credentials in Buildkite. If setup stops partway, inspect the tagged pipelines, trigger, `KR_<ID>_*` secrets and GitHub App before retrying. Creation is not transactional: disable delivery and remove incomplete resources manually. A new attempt creates a new pair. If an edit fails, reload to see which changes landed.

## Guidance and checks

The reviewer looks for concrete regressions by default. Optionally point it at `owner/repo` with `policy.md` and `skills/<name>/SKILL.md` readable by the same installation. Project guidance comes from `AGENTS.md` and `.agents/skills/<name>/SKILL.md`. GitHub's Contents API reads each repository's default branch. Keep secrets out of guidance. Empty diffs and diffs over 120,000 characters fail without posting.

Run `npm run check` for Svelte and TypeScript and `npm test` for simulated provisioning, edits and review behavior. See [design](docs/design.md) for the architecture.
