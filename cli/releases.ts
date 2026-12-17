import { newer, registry } from "../shared/settings.ts";

export async function latestRelease(send: typeof fetch = fetch) {
  const signal = AbortSignal.timeout(10_000);
  const { origin, pathname } = new URL(`https://${registry}`);
  const auth = await send(
    `${origin}/token?service=ghcr.io&scope=repository:${pathname.slice(1)}:pull`,
    { signal },
  );
  if (!auth.ok) throw Error(`GHCR token request failed: ${auth.status}`);
  const { token } = await auth.json();
  const list = `${origin}/v2${pathname}/tags/list`;
  let page = new URL(list);
  let latest = "";
  while (true) {
    const response = await send(page, {
      headers: { Authorization: `Bearer ${token}` },
      signal,
    });
    if (!response.ok) throw Error(`GHCR tag lookup failed: ${response.status}`);
    const { tags } = await response.json();
    for (const tag of tags) if (newer(tag, latest)) latest = tag;
    const next = response.headers
      .get("link")
      ?.match(/<([^>]+)>;\s*rel="next"/)?.[1];
    if (!next) return latest;
    page = new URL(next, page);
    if (page.origin !== origin) throw Error("Unexpected GHCR pagination URL");
  }
}
