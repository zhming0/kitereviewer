export const models = ["gpt-4.1-mini", "gpt-4.1", "gpt-4o-mini"];
export const defaults = {
  name: "",
  cluster: "",
  model: models[0],
  policy: "",
  updates: true,
  approve: false,
};
export type Settings = typeof defaults;
export type Reviewer = Settings & { id: string; revision: string };
export const repository = /^[a-zA-Z0-9_\-]+\/(?!\.{1,2}$)[\w.\-]+$/;
export function validate(s: Settings) {
  if (
    typeof s.name !== "string" ||
    typeof s.cluster !== "string" ||
    !/^[a-zA-Z0-9][\w -]{1,33}$/.test(s.name) ||
    !/^[\w-]+$/.test(s.cluster) ||
    !models.includes(s.model) ||
    typeof s.policy !== "string" ||
    (s.policy && !repository.test(s.policy)) ||
    typeof s.updates !== "boolean" ||
    typeof s.approve !== "boolean"
  )
    throw Error("Check reviewer name, cluster, model and policy repository.");
}
