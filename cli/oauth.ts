const clientId = "976095e37065e86f1351";
const scope =
  "read_organizations read_clusters read_pipelines write_pipelines write_secrets";

export async function authorize(send = fetch) {
  async function post(path: string, fields: Record<string, string>) {
    const response = await send(`https://buildkite.com/oauth/${path}`, {
      method: "POST",
      headers: { Accept: "application/json" },
      body: new URLSearchParams({ client_id: clientId, ...fields }),
      signal: AbortSignal.timeout(15000),
      redirect: "error",
    });
    const data = await response.json();
    if (!response.ok && !data.error)
      throw Error("Buildkite sign-in failed. Try again.");
    return data;
  }
  const device = await post("device_authorization", { scope });
  const url = device.verification_uri_complete || device.verification_uri;
  if (
    !device.device_code ||
    !device.user_code ||
    !url ||
    new URL(url).origin !== "https://buildkite.com"
  )
    throw Error(
      "Buildkite could not start sign-in. Check the OAuth application and requested scopes.",
    );
  const expires = Date.now() + (device.expires_in || 600) * 1000;
  let interval = device.interval > 0 ? device.interval * 1000 : 5000;
  let next = Date.now() + interval;
  return {
    code: device.user_code as string,
    url: url as string,
    async poll() {
      if (Date.now() >= expires)
        throw Error("Buildkite code expired. Connect again.");
      if (Date.now() < next) return { delay: next - Date.now() };
      next = Date.now() + interval;
      const result = await post("token", {
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: device.device_code,
      });
      switch (result.error) {
        case "slow_down":
          interval += 5000;
          next += 5000;
          return { delay: interval };
        case "authorization_pending":
          return { delay: interval };
        case "access_denied":
          throw Error("Buildkite access was denied. Connect again to retry.");
        case "expired_token":
          throw Error("Buildkite code expired. Connect again.");
      }
      if (result.error || !result.access_token)
        throw Error("Buildkite sign-in failed. Connect again.");
      return { token: result.access_token as string };
    },
  };
}
