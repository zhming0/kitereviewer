import type { begin } from "./pipelines.ts";

type Setup = Awaited<ReturnType<typeof begin>>;

// Keep the signed-in wizard open. Only the one-time GitHub code crosses tabs.
export function register(setup: Setup, owner: string) {
  const state = `github-${crypto.randomUUID()}`;
  const channel = new BroadcastChannel(state);
  const form = document.createElement("form");
  form.method = "POST";
  form.target = "_blank";
  form.rel = "noopener noreferrer";
  form.action = `https://github.com${owner ? `/organizations/${encodeURIComponent(owner)}` : ""}/settings/apps/new?state=${state}`;
  const input = document.createElement("input");
  input.type = "hidden";
  input.name = "manifest";
  input.value = JSON.stringify(setup.manifest);
  form.append(input);
  const code = new Promise<string>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(Error("Registration timed out.")),
      10 * 60_000,
    );
    channel.onmessage = (event) => {
      clearTimeout(timer);
      channel.postMessage("received");
      resolve(event.data);
    };
  });
  document.body.append(form);
  form.submit();
  form.remove();
  return code
    .finally(() => channel.close())
    .then(async (code) => {
      const result = await fetch(
        `https://api.github.com/app-manifests/${encodeURIComponent(code)}/conversions`,
        { method: "POST", credentials: "omit", redirect: "error" },
      );
      if (!result.ok) throw Error("GitHub registration failed.");
      return setup.finish(await result.json());
    });
}

export function returnToWizard(state: string, code: string) {
  const channel = new BroadcastChannel(state);
  channel.onmessage = () => {
    channel.close();
    window.close();
  };
  channel.postMessage(code);
}
