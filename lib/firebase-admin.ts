import "server-only";
import crypto from "crypto";

/** Server-only Firestore REST client authenticated with a Firebase service account. */
let accessToken: { value: string; expiresAt: number } | null = null;
export async function getFirebaseAccessToken(): Promise<string> {
  if (accessToken && accessToken.expiresAt > Date.now() + 60_000) return accessToken.value;
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (!raw) throw new Error("FIREBASE_SERVICE_ACCOUNT_JSON is not configured");
  const serviceAccount = JSON.parse(raw) as { project_id?: string; client_email?: string; private_key?: string };
  if (!serviceAccount.project_id || !serviceAccount.client_email || !serviceAccount.private_key) {
    throw new Error("Firebase service account is incomplete");
  }
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const unsigned = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({
    iss: serviceAccount.client_email, sub: serviceAccount.client_email,
    aud: "https://oauth2.googleapis.com/token", scope: "https://www.googleapis.com/auth/datastore",
    iat: now, exp: now + 3600,
  })}`;
  const signer = crypto.createSign("RSA-SHA256"); signer.update(unsigned);
  const assertion = `${unsigned}.${signer.sign(serviceAccount.private_key.replace(/\\n/g, "\n"), "base64url")}`;
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }),
  });
  if (!response.ok) throw new Error("Could not authenticate Firebase service account");
  const token = await response.json() as { access_token: string; expires_in: number };
  accessToken = { value: token.access_token, expiresAt: Date.now() + token.expires_in * 1000 };
  return accessToken.value;
}

function projectId(): string {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (!raw) throw new Error("FIREBASE_SERVICE_ACCOUNT_JSON is not configured");
  return (JSON.parse(raw) as { project_id: string }).project_id;
}

export async function firestoreRequest(path: string, init: RequestInit = {}) {
  const response = await fetch(`https://firestore.googleapis.com/v1/projects/${projectId()}/databases/(default)/documents/${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${await getFirebaseAccessToken()}`, "Content-Type": "application/json", ...init.headers },
  });
  const data = response.status === 204 ? null : await response.json().catch(() => null);
  if (!response.ok) throw new Error(`Firestore request failed (${response.status})`);
  return data;
}

export function firebaseProjectId(): string { return projectId(); }

export async function requestIsAdmin(request: Request): Promise<boolean> {
  const authHeader = request.headers.get("authorization");
  const token = authHeader?.match(/^Bearer (.+)$/i)?.[1];
  if (!token) return false;
  try {
    const [headerPart, claimPart, signaturePart] = token.split(".");
    if (!headerPart || !claimPart || !signaturePart) return false;
    const header = JSON.parse(Buffer.from(headerPart, "base64url").toString()) as { alg?: string; kid?: string };
    const claims = JSON.parse(Buffer.from(claimPart, "base64url").toString()) as { aud?: string; iss?: string; sub?: string; exp?: number; iat?: number; auth_time?: number };
    const pid = process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID;
    const now = Math.floor(Date.now() / 1000);
    if (header.alg !== "RS256" || !header.kid || claims.aud !== pid || claims.iss !== `https://securetoken.google.com/${pid}` ||
        !claims.sub || claims.sub.length > 128 || !claims.exp || claims.exp <= now || !claims.iat || claims.iat > now || !claims.auth_time || claims.auth_time > now) return false;
    const keysResponse = await fetch("https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com", { cache: "force-cache" });
    if (!keysResponse.ok) return false;
    const keys = await keysResponse.json() as { keys: JsonWebKey[] & { kid?: string }[] };
    const jwk = keys.keys.find(key => key.kid === header.kid);
    if (!jwk) return false;
    const verifier = crypto.createVerify("RSA-SHA256"); verifier.update(`${headerPart}.${claimPart}`);
    if (!verifier.verify(crypto.createPublicKey({ key: jwk, format: "jwk" }), Buffer.from(signaturePart, "base64url"))) return false;
    try { await firestoreRequest(`admins/${encodeURIComponent(claims.sub)}`); return true; }
    catch { return false; }
  } catch {
    return false;
  }
}
