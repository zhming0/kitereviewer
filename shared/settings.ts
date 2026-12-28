export const modelId = /^[a-zA-Z0-9][\w.:\-]{0,127}$/;
export function provider(model: string) {
  return model.startsWith("claude-") ? "Anthropic" : "OpenAI";
}
export function supportsClaude(version: string) {
  return newer(version, "2026.12.17-1053933");
}
export function supportsInteractions(version: string) {
  return newer(version, "2026.12.17-1061221");
}
export function supportsConversationalReviews(version: string) {
  return newer(version, "2026.12.18-1012416");
}
export function usesStepImage(version: string) {
  return newer(version, "2026.12.17-1095336");
}
export function supportsSharing(version: string) {
  return newer(version, "2026.12.23-1101528");
}
export type Account = { login: string; id: number };
export const loginPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,38}$/;
export const defaults = {
  accounts: [] as Account[],
  name: "",
  cluster: "",
  queue: "",
  model: "gpt-5.4-mini",
  policy: "",
  requested: "",
  everyone: false,
  updates: true,
  approve: false,
};
export type Settings = typeof defaults;
export type Reviewer = Settings & {
  id: string;
  appId: string;
  appSlug?: string;
  revision: string;
  version: string;
  previous?: string;
};
export const registry = "ghcr.io/zhming0/kitereviewer";
export const calver = /^\d{4}\.([1-9]|1[0-2])\.([1-9]|[12]\d|3[01])-1\d{6}$/;
export function image(version: string) {
  if (version === "0.2.0" || version === "0.1.0")
    return `kitereviewer:${version}`;
  if (!calver.test(version)) throw Error("Unknown runtime version");
  return `${registry}:${version}`;
}
export function newer(latest: string, current: string) {
  return (
    calver.test(latest) &&
    latest.localeCompare(current, "en", { numeric: true }) > 0
  );
}
export const repository = /^[a-zA-Z0-9_\-]+\/(?!\.{1,2}$)[\w.\-]+$/;
export const queueKey = /^[a-zA-Z0-9][\w.:\-]{0,99}$/;
export const requestedReviewer =
  /^(?=[a-zA-Z0-9\-]{1,39}(?:\/|$))[a-zA-Z0-9](?:-?[a-zA-Z0-9])*(?:\/[a-zA-Z0-9][\w\-]{0,99})?$/;
export function supportsTrust(version: string) {
  return newer(version, "2026.12.17-1045358");
}
export function validate(s: Settings, version: string) {
  if (
    !Array.isArray(s.accounts) ||
    s.accounts.some(
      (a) =>
        !loginPattern.test(a.login) || !Number.isSafeInteger(a.id) || a.id < 1,
    ) ||
    new Set(s.accounts.map((a) => a.id)).size !== s.accounts.length
  )
    throw Error("Check the allowed GitHub accounts.");
  if (s.accounts.length) {
    if (!supportsSharing(version))
      throw Error("Shared reviewers require a newer runtime.");
    if (
      s.policy &&
      !s.accounts.some(
        (a) => a.login.toLowerCase() === s.policy.split("/")[0].toLowerCase(),
      )
    )
      throw Error(
        "Add the shared policy owner to the allowed GitHub accounts.",
      );
  }
  if (
    typeof s.name !== "string" ||
    typeof s.cluster !== "string" ||
    !/^[a-zA-Z0-9][\w -]{1,33}$/.test(s.name) ||
    !/^[\w-]+$/.test(s.cluster) ||
    typeof s.model !== "string" ||
    !modelId.test(s.model) ||
    typeof s.policy !== "string" ||
    (s.policy && !repository.test(s.policy)) ||
    typeof s.everyone !== "boolean" ||
    typeof s.updates !== "boolean" ||
    typeof s.approve !== "boolean"
  )
    throw Error("Check reviewer name, cluster, model and policy repository.");
  if (typeof s.queue !== "string" || (s.queue && !queueKey.test(s.queue)))
    throw Error("Enter a valid Buildkite queue key or leave it blank.");
  if (
    typeof s.requested !== "string" ||
    (s.requested && !requestedReviewer.test(s.requested))
  )
    throw Error("Enter a GitHub username or org/team slug without @.");
  if (s.requested && !supportsInteractions(version))
    throw Error(
      "Upgrade before setting a requested reviewer or clear it before rolling back.",
    );
  if (provider(s.model) === "Anthropic" && !supportsClaude(version))
    throw Error(
      "Reviewer runtime requires OpenAI. Upgrade before choosing Anthropic or switch to OpenAI before rolling back.",
    );
}
