import { setTimeout as sleep } from "node:timers/promises";

type ProviderHooks = {
  on(
    event: "after_provider_response",
    handle: (response: {
      status: number;
      headers: Record<string, string>;
    }) => void,
  ): void;
  on(
    event: "before_provider_request",
    handle: (
      request: unknown,
      context: { signal?: AbortSignal },
    ) => Promise<void>,
  ): void;
};

// Pi owns the retry count and conversation. Its default 2/4/8s delays can
// all expire inside one Buildkite token window.
export default function rateLimit(pi: ProviderHooks) {
  let retryAt = 0;
  pi.on("after_provider_response", ({ status, headers }) => {
    if (status !== 429) return;
    const retry = headers["retry-after"];
    const reset = headers["x-ratelimit-reset-tokens"]?.match(/^([\d.]+)s$/);
    const seconds = retry ?? reset?.[1];
    retryAt =
      seconds && Number.isFinite(Number(seconds))
        ? Date.now() + Number(seconds) * 1000
        : Date.parse(
            retry ?? headers["anthropic-ratelimit-input-tokens-reset"],
          );
  });
  pi.on("before_provider_request", async (_, ctx) => {
    const delay = retryAt - Date.now();
    retryAt = 0;
    if (delay > 0) {
      console.error(
        `Waiting ${Math.ceil(delay / 1000)}s more for the model rate limit to reset.`,
      );
      await sleep(delay, undefined, { signal: ctx.signal });
    }
  });
}
