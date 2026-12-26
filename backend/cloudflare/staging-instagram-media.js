import { ObjectId } from "mongodb";
import { validateNativeServiceMongoConfig } from "./native-service-mongodb.js";

// Media listing for Instagram Login accounts. Tokens stay server-side.
export async function listStagingInstagramMedia({ env, MongoClient, authenticatedUserId, search = "", fetchImpl = fetch }) {
  if (typeof authenticatedUserId !== "string" || !/^[a-f0-9]{24}$/i.test(authenticatedUserId)) {
    throw new TypeError("AUTHENTICATED_USER_REQUIRED");
  }
  const { uri, dbName } = validateNativeServiceMongoConfig(env);
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000, maxPoolSize: 1 });
  let account;
  try {
    await client.connect();
    account = await client.db(dbName).collection("instagramaccounts").findOne(
      { userId: new ObjectId(authenticatedUserId), status: "active" },
      { projection: { accessToken: 1, instagramBusinessId: 1, tokenExpiresAt: 1 } }
    );
    if (!account?.accessToken || !account?.instagramBusinessId) {
      return { status: 404, body: { success: false, message: "No active Instagram account found. Reconnect Instagram and try again." } };
    }

    // Instagram Login tokens last 60 days. Refresh before expiry so media listing
    // does not silently stop working for accounts that remain connected.
    const expiresAt = account.tokenExpiresAt ? new Date(account.tokenExpiresAt).getTime() : 0;
    if (expiresAt && expiresAt <= Date.now() + 7 * 24 * 60 * 60 * 1000) {
      const appSecret = env?.TRIGGERDM_RUNTIME === "production"
        ? env.PRODUCTION_INSTAGRAM_APP_SECRET
        : (env.INSTAGRAM_APP_SECRET || env.STAGING_INSTAGRAM_APP_SECRET);
      if (appSecret) {
        const refreshUrl = new URL("https://graph.instagram.com/refresh_access_token");
        refreshUrl.searchParams.set("grant_type", "ig_refresh_token");
        refreshUrl.searchParams.set("access_token", account.accessToken);
        const refreshResponse = await fetchImpl(refreshUrl.toString(), { method: "GET" });
        const refreshed = refreshResponse.ok ? await refreshResponse.json() : null;
        if (refreshed?.access_token && Number.isFinite(Number(refreshed.expires_in))) {
          account.accessToken = refreshed.access_token;
          await client.db(dbName).collection("instagramaccounts").updateOne(
            { _id: account._id, userId: new ObjectId(authenticatedUserId) },
            { $set: { accessToken: refreshed.access_token, pageAccessToken: refreshed.access_token,
              tokenExpiresAt: new Date(Date.now() + Number(refreshed.expires_in) * 1000),
              lastSyncedAt: new Date(), updatedAt: new Date() } }
          );
        }
      }
    }
  } finally {
    await client.close();
  }

  const query = String(search).trim().toLowerCase().slice(0, 256);
  const normalize = value => String(value || "").split(/[?#]/)[0].replace(/\\/+$/, "").toLowerCase();
  const results = [];
  // Use the connected professional account ID and a pinned Graph API version.
  let next = new URL(`https://graph.instagram.com/v25.0/${encodeURIComponent(account.instagramBusinessId)}/media`);
  next.searchParams.set("fields", "id,caption,media_type,media_url,thumbnail_url,permalink,timestamp");
  next.searchParams.set("limit", "100");

  for (let page = 0; page < (query ? 20 : 1) && next; page++) {
    let response;
    try {
      response = await fetchImpl(next.toString(), {
        method: "GET", headers: { Authorization: "Bearer " + account.accessToken },
        signal: AbortSignal.timeout(12000),
      });
    } catch (error) {
      console.warn("Instagram media request failed", { category: error?.name === "TimeoutError" ? "TIMEOUT" : "NETWORK" });
      return { status: 502, body: { success: false, message: "Instagram could not be reached. Please retry in a moment." } };
    }
    if (!response.ok) {
      let graphError = null;
      try { graphError = await response.json(); } catch {}
      console.warn("Instagram media Graph API rejected request", {
        status: response.status,
        code: Number.isInteger(graphError?.error?.code) ? graphError.error.code : null,
        type: typeof graphError?.error?.type === "string" ? graphError.error.type : null,
        subcode: Number.isInteger(graphError?.error?.error_subcode) ? graphError.error.error_subcode : null,
      });
      const invalidToken = [190, 102].includes(graphError?.error?.code);
      return { status: 502, body: { success: false,
        message: invalidToken
          ? "Your Instagram connection needs to be refreshed. Reconnect Instagram from Accounts."
          : "Instagram rejected the media request. Please reconnect Instagram if the problem continues." } };
    }
    let payload;
    try { payload = await response.json(); } catch {
      return { status: 502, body: { success: false, message: "Instagram returned an unreadable media response." } };
    }
    if (!Array.isArray(payload?.data)) {
      return { status: 502, body: { success: false, message: "Instagram returned an unexpected media response." } };
    }
    results.push(...payload.data.filter(post => !query ||
      String(post.caption || "").toLowerCase().includes(query) ||
      normalize(post.permalink).includes(normalize(query))));
    const nextUrl = payload.paging?.next;
    if (!query || !nextUrl) break;
    let candidate;
    try { candidate = new URL(nextUrl); } catch { break; }
    if (candidate.protocol !== "https:" || candidate.hostname !== "graph.instagram.com") break;
    next = candidate;
  }
  return { status: 200, body: { success: true, data: results } };
}
