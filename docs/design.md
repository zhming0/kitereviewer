# KiteReviewer design

GitHub Pages serves the [static Svelte wizard](https://mingplusplus.com/kitereviewer/). Once setup finishes, GitHub delivers events directly to Buildkite. The wizard holds no permanent state and needs no application server.

## First review

The browser uses OAuth authorization code flow with S256 PKCE. Only the one-time state and verifier go into session storage during sign-in. The wizard keeps the access token in memory and opens GitHub App registration in a separate tab. The callback sends the one-time GitHub code to the wizard on a channel named by the random registration state. The wizard exchanges it directly with GitHub, then sends the credentials to Buildkite.

The installer creates a webhook pipeline and a review pipeline through the [Pipelines API](https://buildkite.com/docs/apis/rest-api/pipelines). It creates a disabled [GitHub pipeline trigger](https://buildkite.com/docs/apis/rest-api/pipeline-triggers) so the [GitHub App manifest](https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest) can include the destination URL. The user confirms registration and installs the App on selected repositories. The installer configures signature verification using GitHub’s generated secret before enabling the trigger.

The webhook pipeline decides whether to request a review. The review job fetches the PR ref from the base repository, verifies the head SHA and writes a merge-base diff to disk. Pi CLI runs in the same container with read, search and directory tools. The runtime supplies default-branch guidance explicitly and disables project configuration discovery. Pi uses the job token through Buildkite Model Providers.

The runtime checks for a successful diff read and a completed JSON verdict before publishing. It rechecks PR eligibility and both commit IDs. Start with comments. Approvals require explicit opt-in. A successful read does not prove that the model inspected every line.

## Editing from another machine

Tag both pipelines with a shared installation identifier and their roles. Discover them through Buildkite and read versioned, non-secret settings from the YAML Steps editor’s top-level `env`. Keep the model and policy repository on the review pipeline and event preferences on the webhook pipeline. GitHub owns repository selection.

Show the proposed changes before saving. Preserve unrelated edits and flag unfamiliar configurations. Store the GitHub App private key in [Buildkite Secrets](https://buildkite.com/docs/apis/rest-api/clusters/secrets), scoped to review jobs. Reviews use the job token to call Buildkite’s [Anthropic](https://buildkite.com/docs/apis/model-providers/anthropic) provider for `claude-` IDs and [OpenAI](https://buildkite.com/docs/apis/model-providers/openai) otherwise. The editor never needs a model API key.

## Customization without a fork

Built-in defaults should work without a configuration repository. Teams may share `policy.md` and `skills/<name>/SKILL.md` in a repository the App can read. Projects can add their own guidance in `AGENTS.md` and `.agents/skills/`. Read instructions from trusted default branches. Treat the proposed changes as review material, never as executable setup or authority to grant permissions.

## Verification

Verify registration, webhook delivery and review submission in a test environment where you have permission to create resources and post reviews.
