export const models = ["gpt-4.1-mini", "gpt-4.1", "gpt-4o-mini"];
export const defaults = {
  name: "",
  cluster: "",
  model: models[0],
  policy: "",
  everyone: false,
  updates: true,
  approve: false,
};
export type Settings = typeof defaults;
export type Reviewer = Settings & {
  id: string;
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
export function supportsTrust(version: string) {
  return newer(version, "2026.12.17-1045358");
}
export function validate(s: Settings) {
  if (
    typeof s.name !== "string" ||
    typeof s.cluster !== "string" ||
    !/^[a-zA-Z0-9][\w -]{1,33}$/.test(s.name) ||
    !/^[\w-]+$/.test(s.cluster) ||
    !models.includes(s.model) ||
    typeof s.policy !== "string" ||
    (s.policy && !repository.test(s.policy)) ||
    typeof s.everyone !== "boolean" ||
    typeof s.updates !== "boolean" ||
    typeof s.approve !== "boolean"
  )
    throw Error("Check reviewer name, cluster, model and policy repository.");
}
