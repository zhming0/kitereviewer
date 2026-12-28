<script lang="ts">
  import { onMount } from "svelte";
  import { builtInPolicy } from "../shared/policy.ts";
  import { authorizationUrl, exchange } from "./oauth.ts";
  import {
    begin,
    buildkite,
    changeRuntime,
    discover,
    expression,
    SessionExpired,
    type Api,
  } from "./pipelines.ts";
  import { register, returnToWizard } from "./registration.ts";
  import {
    ArrowRight,
    ArrowLeft,
    Check,
    Plus,
    Settings2,
    Building2,
    ChevronsUpDown,
    ShieldCheck,
    Box,
  } from "@lucide/svelte";
  import {
    defaults,
    loginPattern,
    supportsSharing,
    validate,
    type Account,
    calver,
    modelId,
    provider,
    queueKey,
    supportsClaude,
    image,
    newer,
    requestedReviewer,
    supportsConversationalReviews,
    supportsInteractions,
    supportsTrust,
    usesStepImage,
    repository,
    type Reviewer,
    type Settings,
  } from "../shared/settings.ts";
  let orgs: { name: string; slug: string }[] = [],
    org = "",
    clusters: { name: string; id: string }[] = [],
    reviewers: Reviewer[] = [],
    warnings: string[] = [];
  let settings: Settings & { id?: string } = { ...defaults },
    original: Reviewer | undefined;
  let latest = "",
    notice = "";
  let operation: "upgrade" | "rollback" | undefined;
  let custom = false;
  let selectedProvider: keyof typeof MODEL_IDS = provider(defaults.model);
  $: claudeAvailable = supportsClaude(original?.version ?? latest);
  $: interactions = supportsInteractions(original?.version ?? latest);
  $: target = operation === "rollback" ? original?.previous : latest;
  const callback = new URL("./", location.href).href;
  let api: Api;
  let pending: Awaited<ReturnType<typeof begin>> | undefined;
  let returning = false,
    install = "",
    step = 0,
    error = "",
    busy = true,
    owner = "";
  let shared = false,
    login = "";
  async function addAccount() {
    const name = login.trim();
    if (!loginPattern.test(name))
      throw Error("Enter a GitHub login without @.");
    const res = await fetch(`https://api.github.com/users/${name}`, {
      credentials: "omit",
    });
    if (!res.ok)
      throw Error(
        res.status === 404
          ? `GitHub account ${name} not found.`
          : "GitHub lookup failed. Try again later.",
      );
    const account = await res.json();
    if (settings.accounts.some((a) => a.id === account.id))
      throw Error("Account already added.");
    const accounts = [
      ...settings.accounts,
      { login: account.login, id: account.id },
    ];
    expression(original?.version ?? latest, accounts);
    settings.accounts = accounts;
    login = "";
  }
  function switchOrg(event: Event) {
    org = (event.target as HTMLSelectElement).value;
    void run(load);
  }
  const steps = ["Workspace", "Review rules", "Confirm"];
  const rows = {
    accounts: "GitHub access",
    queue: "Cluster queue",
    model: "Review model",
    policy: "Shared policy",
    requested: "Also review requests for",
    everyone: "Include external PRs",
    updates: "Review new commits",
    approve: "Allow approvals",
  };
  const display = (
    key: keyof typeof rows,
    value: string | boolean | Account[],
  ) =>
    Array.isArray(value)
      ? value.length
        ? `Shared: ${value.map((a) => `${a.login} (#${a.id})`).join(", ")}`
        : "Private"
      : typeof value === "boolean"
        ? value
          ? "Yes"
          : "No"
        : value || (key === "queue" ? "Cluster default" : "None");
  $: changes = (Object.keys(rows) as (keyof typeof rows)[]).filter(
    (k) =>
      !original || JSON.stringify(original[k]) !== JSON.stringify(settings[k]),
  );
  async function run(task: () => Promise<void>) {
    busy = true;
    error = "";
    try {
      await task();
    } catch (e) {
      if (e instanceof SessionExpired) {
        org = "";
        warnings = [];
        step = 0;
        pending = undefined;
      }
      error = (e as Error).message;
    } finally {
      busy = false;
    }
  }
  function start(existing?: Reviewer) {
    operation = undefined;
    selectedProvider = provider(existing?.model ?? defaults.model);
    custom =
      !!existing && !MODEL_IDS[selectedProvider].includes(existing.model);
    notice = "";
    original = existing;
    shared = !!existing?.accounts.length;
    login = owner = "";
    settings = existing
      ? { ...existing }
      : { ...defaults, cluster: clusters[0]?.id ?? "" };
    step = existing ? 2 : 1;
    install = "";
    error = "";
  }
  async function load() {
    operation = undefined;
    notice = "";
    step = 0;
    reviewers = [];
    clusters = [];
    warnings = [];
    ({ reviewers, warnings } = (await discover(api, org))!);
    clusters = await api(`/${org}/clusters`);
    if (!reviewers.length && !warnings.length && latest) start();
  }
  async function init() {
    const params = new URLSearchParams(location.search);
    if (!params.has("code") && !params.has("error")) return;
    history.replaceState(null, "", callback);
    const state = params.get("state");
    const code = params.get("code");
    if (state?.startsWith("github-") && code) {
      returning = true;
      returnToWizard(state, code);
      return;
    }
    api = buildkite(await exchange(params, callback));
    const tag =
      document.querySelector<HTMLMetaElement>(
        'meta[name="kitereviewer-runtime"]',
      )?.content ?? "";
    latest = calver.test(tag) ? tag : "";
    orgs = await api("");
    org = orgs[0]?.slug;
    if (!org)
      throw Error(
        "No accessible Buildkite organizations. Check your organization access, then reload.",
      );
    await load();
  }
  onMount(() => void run(init));
  async function connect() {
    location.assign(await authorizationUrl(callback));
  }
  function preview(r: Reviewer, action: "upgrade" | "rollback") {
    start(r);
    operation = action;
    step = 3;
  }
  async function save() {
    if (operation && original) {
      const message = `${original.name} ${operation === "upgrade" ? "upgraded" : "rolled back"} to ${target}.`;
      const warning = await changeRuntime(
        api,
        org,
        original,
        operation,
        latest,
      );
      await load();
      if (warning) warnings = [...warnings, warning];
      notice = message;
      return;
    }
    if (original) {
      await discover(api, org, { ...original, ...settings });
    } else {
      pending = await begin(api, org, settings, callback, latest);
    }
    step = 4;
  }
  async function registerApp() {
    install = await register(pending!, owner);
    settings.id = pending!.id;
    pending = undefined;
  }
  async function editFromGuide() {
    const reviewer =
      original ??
      (await discover(api, org))!.reviewers.find((r) => r.id === settings.id);
    if (!reviewer)
      throw Error("Reviewer unavailable. Reload the reviewer list.");
    start(reviewer);
  }
  $: appSlug = install
    ? new URL(install).pathname.split("/")[2]
    : original?.appSlug;
  async function publicAppSlug(reviewer: Reviewer) {
    // Older reviewers saved only the ID. A name match alone could install another App.
    const candidate = reviewer.name.toLowerCase().replace(/[ _]+/g, "-");
    const response = await fetch(`https://api.github.com/apps/${candidate}`, {
      credentials: "omit",
    });
    if (!response.ok) return;
    const app = await response.json();
    if (String(app.id) === reviewer.appId) return app.slug as string;
  }
</script>

{#snippet accessField()}
  {#if supportsSharing(original?.version ?? latest)}
    <label>
      GitHub access
      <select
        value={shared ? "shared" : "private"}
        disabled={!!original?.accounts.length}
        onchange={(e) => {
          shared = e.currentTarget.value === "shared";
          settings.accounts = [];
          login = error = "";
        }}
      >
        <option value="private">Private · App owner only</option>
        <option value="shared">Shared · Allowed accounts</option>
      </select>
    </label>
    {#if shared}
      <em>
        Anyone can install a public App. Only listed accounts can start builds.
        Include the App owner if it needs reviews.
      </em>
      {#each settings.accounts as account}
        <div class="row">
          <span><strong>{account.login}</strong> #{account.id}</span>
          <button
            type="button"
            class="plain remove"
            aria-label={`Remove ${account.login}`}
            onclick={() => {
              settings.accounts = settings.accounts.filter(
                (a) => a.id !== account.id,
              );
              error = "";
            }}
          >
            Remove
          </button>
        </div>
      {/each}
      <label for="account">Allowed GitHub accounts</label>
      <div class="account-entry">
        <input
          id="account"
          placeholder="Username or organization"
          bind:value={login}
          onkeydown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              run(addAccount);
            }
          }}
        />
        <button
          type="button"
          disabled={!login.trim()}
          onclick={() => run(addAccount)}
        >
          Add
        </button>
      </div>
      {#if original?.accounts.length}
        <em>
          Keep at least one account. Removing one stops new builds. Uninstall
          separately on GitHub to revoke access.
        </em>
        {@render installLink()}
      {:else if original}
        <em>Save these restrictions before making the App public on GitHub.</em>
      {/if}
    {/if}
  {:else}<em>Upgrade to share this reviewer across GitHub accounts.</em>{/if}
{/snippet}

{#snippet installLink()}
  {#await appSlug || (shared && original && publicAppSlug(original))}
    <p role="status">Checking the GitHub App…</p>
  {:then slug}
    {#if slug}
      <a
        href={`https://github.com/apps/${slug}/installations/new`}
        target="_blank"
        rel="noreferrer"
      >
        Install GitHub App ↗
      </a>
    {:else}{@render manualInstall()}{/if}
  {:catch}
    {@render manualInstall()}
  {/await}
{/snippet}

{#snippet manualInstall()}
  <p>
    Open the App owner’s <a
      href="https://github.com/settings/apps"
      target="_blank"
      rel="noreferrer"
    >
      GitHub Apps settings ↗
    </a>, select the App with ID {original?.appId} and choose
    <b>Install App</b>. For an organization, use its Developer settings.
  </p>
{/snippet}

{#snippet queueField()}
  <label>
    Cluster queue <i>Optional</i>
    <input
      placeholder="Cluster default"
      pattern={queueKey.source}
      maxlength="100"
      title="Enter a queue key starting with a letter or number. Use letters, numbers, periods, hyphens, underscores or colons."
      spellcheck="false"
      autocapitalize="none"
      bind:value={settings.queue}
    />
  </label>
  <em>
    Enter a queue key for both the webhook and review jobs. Leave blank to use
    the cluster’s default queue. New runtimes require a queue that supports step
    images, such as Buildkite hosted Linux.
  </em>
{/snippet}

{#snippet policyDetails()}
  <details class="policy">
    <summary>Built-in policy, skills and data access</summary>
    <h3>Built-in instructions</h3>
    {#if original && original.version !== latest}
      <p>
        This preview describes the current release. Your installed runtime ({original.version})
        may differ.
      </p>
    {/if}
    <blockquote>{builtInPolicy}</blockquote>
    <p>
      The image contains this policy and no bundled skills. The reviewer reads
      guidance as text. It does not run scripts from the repository.
    </p>
    <h3>What your model provider receives</h3>
    <p>
      Pi can send {selectedProvider} the diff and other files it reads from the repository,
      the PR title, description and branch names, human reviews, recent comments and
      inline discussions, and linked issues the PR closes in this repository.
    </p>
    <p>
      Buildkite also sends these instructions, up to 24,000 characters of the
      bot’s previous reviews on this PR and guidance from the default branches,
      in this order:
    </p>
    {#if settings.policy}
      <p>
        <b>{settings.policy}</b>: policy.md (required) and
        skills/&lt;name&gt;/SKILL.md.
      </p>
    {:else}
      <p>No shared policy repository selected.</p>
    {/if}
    <p>
      <b>Reviewed repository</b>: AGENTS.md and
      .agents/skills/&lt;name&gt;/SKILL.md, when present. Keep secrets out of
      these files.
    </p>
    <h3>What Buildkite stores</h3>
    <p>
      Pipeline settings include the model, review rules, app ID, image version
      and shared repository name. The reviewer fetches guidance at review time
      instead of copying it into the pipelines.
    </p>
    <p>
      Buildkite Secrets holds the app private key. The webhook trigger uses a
      separate signing secret. Builds receive webhook data, including comment
      text. GitHub stores reviews and Checks with links to Buildkite jobs.
    </p>
    {#if latest}<a
        href={`https://github.com/zhming0/kitereviewer/tree/${latest}/runtime`}
        target="_blank"
        rel="noreferrer"
      >
        Inspect runtime {latest} ↗
      </a>{/if}
  </details>
{/snippet}

{#snippet kite()}
  <svg
    width="32"
    height="36"
    viewBox="0 0 32 36"
    fill="none"
    aria-hidden="true"
  >
    <path d="M2 10 25 1 31 17 12 31Z" fill="#6546ed" /><path
      d="m2 10 18 4L25 1Z"
      fill="#9785ff"
    /><path d="m12 31 8-17 11 3Z" fill="#362283" /><path
      d="M12 30q-3 6-10 3"
      stroke="#6445ec"
      stroke-width="2"
    />
  </svg>
{/snippet}
<header>
  <div class="brand">{@render kite()}KiteReviewer</div>
  {#if org}<button
      class="plain"
      disabled={busy}
      onclick={() => location.reload()}
    >
      Sign out
    </button>{/if}
</header>
<main>
  {#if org && !pending}<div class="bar">
      <button class="plain" disabled={busy} onclick={() => run(load)}>
        <Box size={17} /> Reviewers
      </button>
      {#if org && step !== 1}<label class="org">
          <Building2 size={16} /><select
            aria-label="Buildkite organization"
            disabled={busy}
            value={org}
            onchange={switchOrg}
          >
            {#each orgs as o}<option value={o.slug}>{o.name}</option>{/each}
          </select><ChevronsUpDown size={14} />
        </label>{/if}
    </div>{/if}
  {#each warnings as w}<p role="alert">{w}</p>{/each}
  <section>
    <aside>
      <small>
        {!org
          ? "Get started"
          : step === 0
            ? "Workspace"
            : step === 7
              ? "Install reviewer"
              : step === 6
                ? "Customize reviewer"
                : step === 5
                  ? "Remove reviewer"
                  : operation
                    ? "Runtime"
                    : original
                      ? "Edit reviewer"
                      : "New reviewer"}
      </small>
      {#if !org}<h2>KiteReviewer</h2>
        <p>Create and manage your GitHub review bot with Buildkite.</p>
      {:else if step >= 5}<h2>{settings.name}</h2>
        <p>
          {orgs.find((o) => o.slug === org)?.name} · {clusters.find(
            (c) => c.id === settings.cluster,
          )?.name ?? settings.cluster}
        </p>
      {:else if operation}<h2>{original?.name}</h2>
        <p>
          {operation === "upgrade" ? "Upgrade" : "Roll back"} the runtime for both
          pipelines.
        </p>
      {:else if step === 0}<h2>Your reviewers</h2>
        <p>Manage the reviewers in this Buildkite organization.</p>
      {:else}
        <ol>
          {#each steps as name, i}<li
              class:active={step === i + 1}
              class:done={step > i + 1}
            >
              <span>
                {#if step > i + 1}<Check size={16} />{:else}{i + 1}{/if}
              </span>{name}
            </li>{/each}
        </ol>
      {/if}
      <svg class="sky" viewBox="0 0 320 290" aria-hidden="true">
        <defs>
          <linearGradient id="sky" x2="0" y2="1">
            <stop stop-color="#292355" /><stop
              offset="1"
              stop-color="#9178ff"
            />
          </linearGradient>
        </defs>
        <path fill="url(#sky)" d="M0 0H320V290H0Z" />
        <g fill="#fff" opacity=".65">
          <circle cx="61" cy="94" r="2" /><circle
            cx="253"
            cy="26"
            r="1.5"
          /><path
            d="m102 40 2 7 7 2-7 2-2 7-2-7-7-2 7-2zm163 70 2 6 6 2-6 2-2 6-2-6-6-2 6-2z"
          />
        </g>
        <path
          d="M-10 233Q20 165 62 201Q96 130 166 217Q232 149 269 183Q300 131 338 148V300H-10"
          fill="#ad9eff"
          opacity=".45"
        />
        <path
          d="M-12 283Q27 189 101 236Q156 174 218 241Q270 183 338 202V300H-12"
          fill="#cfc6ff"
          opacity=".54"
        />
        <path
          d="M-4 275C128 283 234 185 128 184S165 150 174 129"
          fill="none"
          stroke="white"
          stroke-width="2"
          stroke-dasharray="5 5"
        />
        <path
          d="m147 158 4 14 11-15-15 1M175 196l-18-10 1 17Z"
          fill="#ffbb86"
        />
        <path d="m120 67 91-39 26 66-65 44Z" fill="#fff" /><path
          d="m120 67 75 13 16-52"
          fill="#ffcf9f"
        /><path d="m172 138 23-58 42 14" fill="#ff906f" /><path
          d="m120 67 75 13-23 58"
          fill="#e1dbff"
        />
      </svg>
    </aside>
    <form
      onsubmit={(e) => {
        e.preventDefault();
        if (!org) return;
        if (step === 3) run(save);
        else if (step === 1 || step === 2) {
          if (shared && (login.trim() || !settings.accounts.length)) {
            error =
              "Add a GitHub account before continuing. Clear any unused login.";
            return;
          }
          if (step === 2 && shared) {
            try {
              validate(settings, original?.version ?? latest);
            } catch (e) {
              error = (e as Error).message;
              return;
            }
          }
          error = "";
          step++;
        }
      }}
    >
      <fieldset disabled={busy}>
        {#if !org}
          {#if returning}
            <h1>Return to KiteReviewer</h1>
            <p>
              Go back to the original tab to finish setup. If you closed it,
              check the app and pipelines before trying again.
            </p>
          {:else}
            <h1>Connect to Buildkite</h1>
            <p>
              Sign in on Buildkite to choose your organization and find existing
              reviewers.
            </p>
            <div class="note">
              <ShieldCheck size={18} />
              <div>
                KiteReviewer requests access to read organizations and clusters,
                manage pipelines and write secrets. Nothing changes until you
                confirm setup.
              </div>
            </div>
            <button type="button" class="connect" onclick={() => run(connect)}>
              Connect with Buildkite <ArrowRight size={17} />
            </button>
          {/if}
        {:else if step === 0}
          <h1>Reviewers</h1>
          {#if notice}<p role="status">{notice}</p>{/if}
          {#if !latest}<p role="alert">
              This build has no published runtime. Open the released wizard to
              create or upgrade a reviewer. Existing reviewers can still be
              edited.
            </p>{/if}
          {#each reviewers as r}<div class="item">
              <button type="button" class="plain edit" onclick={() => start(r)}>
                {@render kite()}<span>
                  {r.name}<em>
                    {r.accounts.length
                      ? `Shared (${r.accounts.length}) · `
                      : ""}{r.model} · {r.approve
                      ? "Approvals enabled"
                      : "Comments only"}
                  </em>
                </span><Settings2 size={18} /> Edit
              </button>
              <div class="runtime">
                <button
                  class="plain"
                  type="button"
                  aria-label={`How to install ${r.name}`}
                  onclick={() => {
                    start(r);
                    step = 7;
                  }}
                >
                  How to install
                </button>
                <button
                  class="plain"
                  type="button"
                  aria-label={`How to customize ${r.name}`}
                  onclick={() => {
                    start(r);
                    step = 6;
                  }}
                >
                  How to customize
                </button>
                <button
                  class="plain remove"
                  type="button"
                  aria-label={`How to remove ${r.name}`}
                  onclick={() => {
                    start(r);
                    step = 5;
                  }}
                >
                  How to remove
                </button>
                <span>
                  Runtime {r.version}{latest === r.version
                    ? " · Up to date"
                    : ""}
                </span>
                {#if newer(latest, r.version)}<button
                    type="button"
                    onclick={() => preview(r, "upgrade")}
                  >
                    Upgrade <ArrowRight size={14} />
                  </button>{/if}
                {#if r.previous && r.accounts.length && !supportsSharing(r.previous)}<span>
                    Previous runtime does not support sharing.
                  </span>
                {:else if r.previous && r.requested && !supportsInteractions(r.previous)}<span>
                    Clear the optional reviewer in Edit before rolling back.
                  </span>
                {:else if r.previous && (provider(r.model) !== "Anthropic" || supportsClaude(r.previous))}<button
                    class="plain"
                    type="button"
                    onclick={() => preview(r, "rollback")}
                  >
                    Roll back
                  </button>{:else if r.previous}<span>
                    Switch to OpenAI before rolling back.
                  </span>{/if}
              </div>
            </div>{/each}
          {#if clusters.length && latest}<button
              type="button"
              onclick={() => start()}
            >
              <Plus size={17} />New reviewer
            </button>{/if}
        {:else if step === 1}
          <h1>Set up a reviewer</h1>
          <p>Give your GitHub App a name and choose where it runs.</p>
          <label>
            Reviewer name<input
              required
              maxlength="34"
              minlength="2"
              pattern="[a-zA-Z0-9][a-zA-Z0-9_ \-]+"
              title="Use letters, numbers, spaces, underscores or hyphens"
              placeholder="e.g. Scout"
              bind:value={settings.name}
            />
          </label>
          <label>
            GitHub App owner <i>Blank for personal account</i><input
              placeholder="Organization login"
              pattern="[a-zA-Z0-9\-]+"
              bind:value={owner}
            />
          </label>
          {@render accessField()}
          <label>
            Buildkite organization<select value={org} onchange={switchOrg}>
              {#each orgs as o}<option value={o.slug}>{o.name}</option>{/each}
            </select>
          </label>
          <label>
            Cluster<select
              required
              bind:value={settings.cluster}
              onchange={() => (settings.queue = "")}
            >
              {#each clusters as c}<option value={c.id}>{c.name}</option>{/each}
            </select>
          </label>
          {#if !clusters.length}<p role="alert">
              No accessible clusters in this organization.
            </p>{:else}{@render queueField()}{/if}
        {:else if step === 2}
          <h1>{original ? `Edit ${original.name}` : "Review rules"}</h1>
          <p>
            Review non-draft pull requests when opened, reopened or marked
            ready.
          </p>
          {#if original}{@render accessField()}{@render queueField()}{/if}
          <div class="model-fields">
            <label>
              Model provider
              <select
                value={selectedProvider}
                onchange={(e) => {
                  settings.model =
                    e.currentTarget.value === "Anthropic"
                      ? "claude-sonnet-5-5"
                      : defaults.model;
                  selectedProvider = provider(settings.model);
                  if (original && provider(original.model) === selectedProvider)
                    settings.model = original.model;
                  custom = !MODEL_IDS[selectedProvider].includes(
                    settings.model,
                  );
                }}
              >
                <option>OpenAI</option><option disabled={!claudeAvailable}>
                  Anthropic
                </option>
              </select>
            </label>
            <label>
              Model
              <select
                value={custom ? "" : settings.model}
                onchange={(e) => {
                  settings.model = e.currentTarget.value;
                  custom = !settings.model;
                }}
              >
                {#each MODEL_IDS[selectedProvider] as id}<option value={id}>
                    {id}
                  </option>{/each}
                <option value="">Enter a model ID…</option>
              </select>
            </label>
          </div>
          {#if custom}
            <label>
              Model ID<input
                required
                pattern={modelId.source}
                bind:value={settings.model}
                autocomplete="off"
                spellcheck="false"
              />
            </label>
          {/if}
          {#if settings.model && provider(settings.model) !== selectedProvider}
            <p role="alert">
              Choose {provider(settings.model)} for this model ID.
            </p>
          {:else if !claudeAvailable}<em>
              Upgrade the reviewer to use Anthropic.
            </em>
          {:else}<em>
              Choose a model your organization has enabled in Buildkite.
            </em>{/if}
          <label>
            Shared policy repository <i>Optional</i><input
              placeholder="owner/repository"
              pattern={repository.source}
              title="Use owner/repository"
              bind:value={settings.policy}
            />
          </label>
          {#if shared}<em>
              Use a listed owner and grant the App access to this repository.
              Its guidance goes to the model for every account, including public
              projects.
            </em>{/if}
          {@render policyDetails()}
          {#if original && !supportsTrust(original.version)}
            <p role="alert">
              This version can review and approve external PRs. Upgrade to
              enable contributor checks.
            </p>
          {:else}
            <label>
              Whose PRs get reviewed?
              <select bind:value={settings.everyone}>
                <option value={false}>Trusted contributors only</option>
                <option value={true}>Everyone, including forks</option>
              </select>
            </label>
            {#if settings.everyone}
              <p role="alert">
                Untrusted PRs can influence model output and increase costs.
                External PRs receive comments only.
              </p>
            {:else}
              <p>Only same-repository PRs from authors with write access.</p>
            {/if}
          {/if}
          <label class="toggle">
            <input type="checkbox" bind:checked={settings.updates} />Review new
            commits
          </label>
          {#if interactions}
            <label>
              Also review requests for <i>Optional</i>
              <input
                placeholder="username or org/team"
                pattern={requestedReviewer.source}
                title="Enter a GitHub username or org/team without @"
                bind:value={settings.requested}
              />
            </label>
            <em>
              GitHub still notifies that person or team. Their request stays
              open.
            </em>
            <p>
              People with write access can also comment <b>@app-slug review</b>
              or rerun the GitHub Check. The same PR rules apply.
            </p>
          {:else}
            <p>Upgrade for mentions, review requests and GitHub Checks.</p>
          {/if}
          <label class="toggle">
            <input type="checkbox" bind:checked={settings.approve} />Approve
            {original && !supportsTrust(original.version)
              ? "PRs"
              : "trusted PRs"} when the model considers them safe to merge
          </label>
        {:else if step === 6}
          <h1>How to customize {settings.name}</h1>
          <div class="guide">
            <h3>Request a review</h3>
            {#if interactions}
              <p>
                With write access, comment on an eligible, non-draft PR or
                choose <b>Re-run</b> on the bot’s review check.
              </p>
              <code>@{appSlug || "your-app-slug"} review</code>
              {#if !appSlug}
                <p>
                  Replace <b>your-app-slug</b> with the part after github.com/apps/
                  in the app’s URL.
                </p>
              {/if}
              <details class="policy">
                <summary>Use GitHub’s reviewer picker</summary>
                <p>
                  If GitHub doesn’t list the app, grant a dedicated GitHub user
                  or team access to the repository. In <b>Edit reviewer</b>,
                  enter its username or org/team under
                  <b>Also review requests for</b>.
                </p>
                <p>
                  Requesting that account triggers the bot too. GitHub still
                  notifies the account and leaves its request open.
                </p>
              </details>
              {#if settings.requested}<p>
                  Requests for <b>{settings.requested}</b> also trigger this reviewer.
                </p>{/if}
            {:else}
              <p>
                Upgrade this reviewer to enable mentions, review requests and
                GitHub Checks.
              </p>
            {/if}
            <h3>Customize one repository</h3>
            <p>
              Put project rules in <b>AGENTS.md</b> at the repository root. Add
              focused checks in <b>.agents/skills/&lt;name&gt;/SKILL.md</b>.
              Both are optional.
            </p>
            <details class="policy">
              <summary>See project examples</summary>
              <code>AGENTS.md</code>
              <blockquote>
                All prices in this project use integer cents. Flag calculations
                that mix dollars and cents.
              </blockquote>
              <code>.agents/skills/billing/SKILL.md</code>
              <blockquote>
                When a payment is retried, check whether it can charge the
                customer twice.
              </blockquote>
            </details>
            <h3>Share rules across repositories</h3>
            {#if settings.policy}
              <p>
                Shared policy: <a
                  href={`https://github.com/${settings.policy}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  {settings.policy} ↗
                </a>
              </p>
            {:else}
              <p>
                No shared policy yet. In <b>Edit reviewer</b>, set
                <b>Shared policy repository</b>
                to <b>owner/repository</b>.
              </p>
            {/if}
            <p>
              Give the GitHub App access to the shared repository. It needs a
              root <b>policy.md</b> or reviews fail. Add optional skills under
              <b>skills/&lt;name&gt;/SKILL.md</b>.
            </p>
            <details class="policy">
              <summary>See shared examples</summary>
              <code>policy.md</code>
              <blockquote>
                Flag changes that break existing API clients. Identify the
                affected endpoint and caller.
              </blockquote>
              <code>skills/pagination/SKILL.md</code>
              <blockquote>
                Check that a page boundary cannot skip or repeat records with
                identical timestamps.
              </blockquote>
            </details>
            <h3>When changes take effect</h3>
            <p>
              Each review starts with built-in instructions, then reads shared
              and project files from each repository’s <b>default branch</b>.
              Changes apply on the next review after merging. A PR cannot change
              its own instructions.
            </p>
            {@render policyDetails()}
          </div>
        {:else if step === 5 && original}
          <h1>How to remove {original.name}</h1>
          <p>
            Nothing changes here. Keep this page open while you remove the
            reviewer in GitHub and Buildkite.
          </p>
          <h3>1. Stop new reviews</h3>
          <p>
            Uninstall GitHub App {original.name} (ID {original.appId}) from the
            account it watches. In Buildkite, disable the GitHub pull requests
            trigger on the webhook pipeline. Wait for running builds to finish
            or cancel them.
          </p>
          <h3>2. Clean up Buildkite</h3>
          <p>
            Remove the trigger, both pipelines and the app key secret in the
            selected cluster. Check that nothing else uses them first.
          </p>
          <div class="row">
            Webhook pipeline<strong>kr-{original.id}-webhook</strong>
          </div>
          <div class="row">
            Review pipeline<strong>kr-{original.id}-review</strong>
          </div>
          <div class="row">
            Cluster secret<strong>KR_{original.id.toUpperCase()}_KEY</strong>
          </div>
          <h3>3. Retire the GitHub App</h3>
          <p>
            If no other installations use this app, its owner can <a
              href="https://docs.github.com/en/apps/maintaining-github-apps/deleting-a-github-app"
              target="_blank"
              rel="noreferrer"
            >
              delete the registration ↗
            </a>. Keep your repositories and shared policies.
          </p>
        {:else if operation && original && target}
          <h1>
            {operation === "upgrade" ? "Upgrade" : "Roll back"}
            {original.name}
          </h1>
          <p>
            Both the webhook and review pipelines will use this image on their
            next run.
          </p>
          <div class="row">Installed<strong>{original.version}</strong></div>
          <div class="row">
            {operation === "upgrade"
              ? "New release"
              : "Previous release"}<strong>{target}</strong>
          </div>
          {#if usesStepImage(target) !== usesStepImage(original.version)}
            <p>
              {usesStepImage(target)
                ? "Both jobs now use step images. Check that your queue supports them, for example on Buildkite hosted Linux."
                : "Both jobs will need Docker on the agent again."}
            </p>
          {/if}
          {#if !supportsTrust(target)}
            <p role="alert">
              This version removes contributor checks. It can review and approve
              PRs from forks.
            </p>
          {:else if !supportsTrust(original.version)}
            <p>
              After upgrade, {original.everyone
                ? "external PRs receive comments only"
                : "only same-repository PRs from authors with write access qualify"}.
            </p>
          {:else}
            <div class="note">
              <ShieldCheck size={18} />
              <div>
                Keep your GitHub App, repository access, model and review rules. {operation ===
                "upgrade"
                  ? "You can roll back one release."
                  : "This uses the previous runtime with your current settings."}
              </div>
            </div>
          {/if}
          {#if supportsConversationalReviews(target) && !supportsConversationalReviews(original.version)}
            <h3>Enable 👀 reactions on GitHub</h3>
            <p>
              Mention the app and include the word “review” anywhere in a PR
              comment. To let the app acknowledge requests with 👀, set
              <b>Issues</b> to <b>Read and write</b> in the GitHub App’s
              <b>Permissions &amp; events</b>. Each installation owner must
              approve the change. Reviews still run without reactions.
            </p>
          {/if}
          {#if supportsInteractions(target) && !supportsInteractions(original.version)}
            <h3>Enable mentions and Checks on GitHub</h3>
            <p>
              The upgrade updates the Buildkite trigger. In your GitHub App’s
              <b>Permissions &amp; events</b>, give Checks read and write access
              and Issues at least read access. Subscribe to Issue comment and
              Check run. Keep Pull request enabled.
            </p>
            <p>
              Ask each installation owner to approve the new permissions.
              Automatic reviews can continue without Checks while approval is
              pending.
            </p>
          {:else if !supportsInteractions(target) && supportsInteractions(original.version)}
            <p role="alert">
              Rolling back stops mentions, review requests and Checks. GitHub
              App permissions stay unchanged.
            </p>
          {/if}
          {#if original.version === "0.1.0"}<p>
              Enable OpenAI in Buildkite Model Providers. The old key stays in
              Buildkite for rollback.
            </p>{/if}
          {#if target === "0.1.0"}<p>
              This requires the original OpenAI secret.
            </p>{/if}
          <details>
            <summary>Image changes</summary><code>
              − {image(original.version)}
            </code><code>+ {image(target)}</code>
          </details>
          {#if !target.startsWith("0.")}<a
              href="https://github.com/users/zhming0/packages/container/kitereviewer/versions"
              target="_blank"
              rel="noreferrer"
            >
              Published images ↗
            </a>{/if}
          <p>
            Confirm your agents can pull the target image before continuing.
          </p>
        {:else if step === 3}
          <h1>{original ? "Confirm changes" : "Confirm setup"}</h1>
          <p>
            {settings.name} · {clusters.find((c) => c.id === settings.cluster)
              ?.name}
          </p>
          {#each changes as k}<div class="row">
              {rows[k]}<strong>
                {#if original}<s>{display(k, original[k])}</s> →
                {/if}{display(k, settings[k])}
              </strong>
            </div>{/each}
          {#if !changes.length}<p>No changes to save.</p>{/if}
          {#if shared && changes.includes("accounts")}<p>
              Shared reviewers use a public GitHub App. Only listed account IDs
              can trigger builds. All use the same rules and budget.
            </p>{/if}
          {@render policyDetails()}
          {#if original}<p>
              Only the settings above will change. Manage repository access in
              GitHub.
            </p>
          {:else}<div class="note">
              <ShieldCheck size={19} />
              <div>
                <b>Resources and permissions</b><br />Two Buildkite pipelines, a
                signed GitHub trigger and one secret for the GitHub App private
                key. The GitHub App reads contents, writes pull request reviews
                and Checks, uses Issues write access for 👀 reactions, and
                receives PR, issue comment and Check run events. Register the
                App and select repositories on GitHub. Keep this tab open until
                installation.
              </div>
            </div>
            <p>GitHub owner: {owner || "Personal account"}</p>{/if}
          <p>
            Enable {provider(settings.model)} in Buildkite Model Providers. {provider(
              settings.model,
            )} receives diffs, source files, prior bot reviews and guidance. Builds
            and requests may incur charges.
          </p>
        {:else if pending}
          <h1>Register {settings.name} on GitHub</h1>
          <p>
            Both pipelines are in place. The trigger stays disabled until GitHub
            returns the app credentials.
          </p>
          {#if busy}
            <p role="status">
              Complete registration in the GitHub tab. Keep this tab open.
            </p>
          {:else if error}
            <p>
              Check the GitHub App, pipelines and secrets for kr-{pending.id} before
              retrying. Reload to reconnect.
            </p>
          {:else}
            <p>Keep this page open. GitHub will open in a new tab.</p>
            <button
              type="button"
              class="connect"
              onclick={() => run(registerApp)}
            >
              Register on GitHub ↗
            </button>
          {/if}
        {:else if install || step === 7}
          <h1>Install {settings.name}</h1>
          {#if original && shared}
            <p>
              To add another account, choose <b>Edit reviewer</b>, add its
              GitHub login and save first.
            </p>
            <p>
              If GitHub only shows the App owner, check that the App is public.
              In the owner’s Developer settings, open <b>
                GitHub Apps → Edit → Advanced → Make public
              </b>.
            </p>
          {:else if original}
            <p>Private Apps can only be installed on the owner’s account.</p>
            {#if supportsSharing(original.version)}
              <p>
                For another account, choose <b>
                  Edit reviewer → GitHub access → Shared
                </b>. Save the allowed accounts before making the App public.
              </p>
            {:else}
              <p>
                Upgrade this reviewer before sharing it with another account.
              </p>
            {/if}
          {/if}
          <p>Choose which repositories the app may review on GitHub.</p>
          {#if shared}<p>
              Repeat for each account: {settings.accounts
                .map((a) => a.login)
                .join(", ")}.
            </p>{/if}
          {@render installLink()}
          {#if appSlug && interactions}
            <h3>Request your first review</h3>
            <p>
              GitHub doesn’t list the app in the reviewer picker. After
              installation, anyone with write access can post this comment on an
              eligible, non-draft pull request:
            </p>
            <code>@{appSlug} review</code>
            <p>Type the full comment even if GitHub doesn’t suggest the app.</p>
            {#if settings.requested}
              <p>
                You can also select <b>{settings.requested}</b> in the reviewer picker.
                GitHub will notify them too.
              </p>
            {/if}
          {/if}
        {:else}
          <h1>{original ? "Changes saved" : `${settings.name} is ready`}</h1>
          {#if shared}
            {#if !original?.accounts.length}<p>
                The account filter is saved. In GitHub, open the App owner’s
                Developer settings → GitHub Apps → Edit → Advanced → Make
                public.
              </p>{/if}
            <p>
              Install on each allowed account and choose repositories: {settings.accounts
                .map((a) => a.login)
                .join(", ")}.
            </p>
            {@render installLink()}
          {/if}
          <p>
            {settings.name} · {settings.model} · {settings.approve
              ? "Approvals enabled"
              : "Comments only"}
          </p>
        {/if}
        {#if error}<p role="alert">{error}</p>{/if}
        {#if busy && !pending}<p role="status">Working…</p>{/if}
        <footer>
          {#if !pending && step >= 4}
            {#if step === 6 || step === 7}
              <button
                type="button"
                class="plain"
                onclick={() => run(editFromGuide)}
              >
                Edit reviewer
              </button>
            {:else if install && step === 4}
              <button type="button" class="plain" onclick={() => (step = 6)}>
                How to customize
              </button>
            {/if}
            {#if step === 6 && install}
              <button type="button" onclick={() => (step = 4)}>
                Back to installation
              </button>
            {:else}<button type="button" onclick={() => run(load)}>
                View reviewers <ArrowRight size={16} />
              </button>{/if}
          {:else if step > 0 && !pending}
            {#if step > 1 || reviewers.length}<button
                class="plain"
                type="button"
                onclick={() => {
                  error = "";
                  if (operation) {
                    operation = undefined;
                    step = 0;
                  } else if (step === 1 || (step === 2 && original)) step = 0;
                  else step--;
                }}
              >
                <ArrowLeft size={16} /> Back
              </button>{/if}
            <button
              disabled={!operation &&
                ((step === 2 &&
                  provider(settings.model) !== selectedProvider) ||
                  (step === 3 && !changes.length) ||
                  !clusters.length)}
            >
              {operation
                ? operation === "upgrade"
                  ? "Upgrade reviewer"
                  : "Roll back reviewer"
                : step === 3
                  ? original
                    ? "Save changes"
                    : "Create pipelines"
                  : "Continue"}<ArrowRight size={17} />
            </button>
          {/if}
        </footer>
      </fieldset>
    </form>
  </section>
  {#if !returning}
    <div class="caption">
      {org
        ? "Changes are saved in Buildkite."
        : "Reloading or closing this tab signs you out of KiteReviewer. Installed reviewers keep running."}
    </div>
  {/if}
</main>
