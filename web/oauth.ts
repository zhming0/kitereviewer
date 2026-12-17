const client_id = "976095e37065e86f1351";
const scope =
  "read_organizations read_clusters read_pipelines write_pipelines write_secrets";
const key = "kitereviewer.oauth";

function base64url(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

export async function authorizationUrl(
  redirect_uri: string,
  storage = sessionStorage,
) {
  const state = crypto.randomUUID();
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  storage.setItem(key, JSON.stringify({ state, verifier }));
  const url = new URL("https://buildkite.com/oauth/authorize");
  url.search = new URLSearchParams({
    client_id,
    redirect_uri,
    scope,
    state,
    response_type: "code",
    code_challenge_method: "S256",
    code_challenge: base64url(new Uint8Array(digest)),
  }).toString();
  return url;
}

export async function exchange(
  params: URLSearchParams,
  redirect_uri: string,
  storage = sessionStorage,
  send = fetch,
) {
  const pending = storage.getItem(key);
  storage.removeItem(key);
  const login = pending && JSON.parse(pending);
  if (!login || login.state !== params.get("state"))
    throw Error("This sign-in link is invalid or expired. Connect again.");
  const code = params.get("code");
  if (!code || params.has("error"))
    throw Error("Buildkite access was not granted.");
  const response = await send("https://buildkite.com/oauth/token", {
    method: "POST",
    credentials: "omit",
    redirect: "error",
    body: new URLSearchParams({
      client_id,
      redirect_uri,
      code,
      grant_type: "authorization_code",
      code_verifier: login.verifier,
    }),
    signal: AbortSignal.timeout(15000),
  });
  const data = await response.json();
  if (!response.ok || !data.access_token)
    throw Error("Buildkite sign-in failed. Connect again.");
  return data.access_token as string;
}
