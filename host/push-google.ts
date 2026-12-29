import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import { request } from "node:https";
import type { TLSSocket } from "node:tls";
import type { PushIds, PushResponse } from "./push";

const grant = "https://oauth2.googleapis.com/token";
const scope = "https://www.googleapis.com/auth/firebase.messaging";

export type GoogleFile = { project_id: string; client_email: string; private_key: string };
type GoogleKey = { project: string; email: string; key: KeyObject };

export function googleCredentials({ project_id: project, client_email: email, private_key }: GoogleFile): GoogleKey {
  if (typeof project !== "string" || !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(project) ||
    typeof email !== "string" || !/^[^@\s]+@[a-z0-9.-]+\.iam\.gserviceaccount\.com$/.test(email) ||
    typeof private_key !== "string") throw new Error("Invalid settings");
  const key = createPrivateKey({ key: private_key, passphrase: "" });
  if (key.asymmetricKeyType !== "rsa" || (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) {
    throw new Error("Invalid signing key");
  }
  return { project, email, key };
}

function assertion({ email, key }: GoogleKey, iat: number) {
  const encode = (part: object) => Buffer.from(JSON.stringify(part)).toString("base64url");
  const data = encode({ alg: "RS256", typ: "JWT" }) + "." +
    encode({ iss: email, scope, aud: grant, iat, exp: iat + 3600 });
  return data + "." + sign("sha256", Buffer.from(data), key).toString("base64url");
}

type Reply = {
  status: number;
  retryAfter?: string;
  data?: {
    access_token?: string;
    expires_in?: number;
    error?: { details?: { errorCode?: string; fieldViolations?: { field?: string }[] }[] };
  };
};

export type GooglePost = (url: string, headers: Record<string, string>, body: string,
  allowed: () => boolean, signal: AbortSignal) => Promise<Reply>;

// https never follows redirects. Wait for TLS before the last access check, including on a slow first connection.
const post: GooglePost = (url, headers, body, allowed, signal) => new Promise(resolve => {
  const failed = () => resolve({ status: 0 });
  const req = request(url, {
    method: "POST", headers, rejectUnauthorized: true, signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
  }, response => {
    const chunks: Buffer[] = [];
    let size = 0;
    response.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= 16_384) chunks.push(chunk);
      else response.destroy();
    });
    response.on("error", failed);
    response.on("end", () => {
      const reply: Reply = { status: response.statusCode ?? 0, retryAfter: response.headers["retry-after"] };
      try {
        reply.data = JSON.parse(Buffer.concat(chunks).toString());
      } catch { /* Some failures have no JSON body. */ }
      resolve(reply);
    });
    response.on("close", failed);
  });
  req.on("error", failed);
  req.on("socket", (socket: TLSSocket) => {
    const write = () => {
      try {
        if (!req.destroyed && allowed()) return req.end(body);
      } catch { /* Access could not be checked. */ }
      req.destroy();
      failed();
    };
    if (socket.authorized) write();
    else socket.once("secureConnect", write);
  });
});

function result(reply: Reply): PushResponse {
  const { status, retryAfter } = reply;
  const details = reply.data?.error?.details;
  const invalid = Array.isArray(details) && details.some(detail =>
    status === 404 && detail?.errorCode === "UNREGISTERED" ||
    status === 403 && detail?.errorCode === "SENDER_ID_MISMATCH" ||
    status === 400 && Array.isArray(detail?.fieldViolations) &&
      detail.fieldViolations.some(violation => violation?.field === "message.token"));
  const delay = retryAfter && (/^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now());
  return { status, invalid, retryAfter: delay && delay > 0 ? delay : undefined };
}

type Bearer = { value: string; issued: number; refresh: number };

export class GooglePush {
  private bearer?: Bearer;
  private refreshing?: Promise<Bearer | PushResponse>;
  private stop = new AbortController();

  constructor(private key: GoogleKey, private sendPost: GooglePost = post) {}

  close() {
    this.stop.abort();
    this.bearer = undefined;
  }

  private async exchange(issued: number): Promise<Bearer | PushResponse> {
    const form = new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: assertion(this.key, Math.floor(issued / 1000)),
    });
    const reply = await this.sendPost(grant, { "content-type": "application/x-www-form-urlencoded" },
      form.toString(), () => !this.stop.signal.aborted, this.stop.signal);
    if (reply.status !== 200) {
      // A grant error never says anything about the phone.
      return { status: reply.status, retryAfter: result(reply).retryAfter };
    }
    const { access_token: value, expires_in: seconds } = reply.data ?? {};
    if (typeof value !== "string" || !value || typeof seconds !== "number" || !(seconds > 0)) return { status: 0 };
    return this.bearer = { value, issued, refresh: issued + (seconds - 300) * 1000 };
  }

  private token() {
    const now = Date.now();
    if (this.bearer && now >= this.bearer.issued && now < this.bearer.refresh) return this.bearer;
    return this.refreshing ??= this.exchange(now).finally(() => { this.refreshing = undefined; });
  }

  async send(token: string, ids: PushIds, done: boolean, allowed: () => boolean): Promise<PushResponse | undefined> {
    const url = "https://fcm.googleapis.com/v1/projects/" + this.key.project + "/messages:send";
    // FCM keeps only four collapse keys per phone. The app replaces the alert by its four ids instead.
    const body = JSON.stringify({ message: {
      token, data: { ...ids, q: String(ids.q), ...(done ? { done: "true" } : {}) },
      android: { priority: done ? "NORMAL" : "HIGH", ttl: "3600s" },
    } });
    for (let attempt = 0; attempt < 2; attempt++) {
      const bearer = await this.token();
      if ("status" in bearer) return bearer;
      if (!allowed()) return;
      const reply = await this.sendPost(url, {
        authorization: "Bearer " + bearer.value, "content-type": "application/json",
      }, body, allowed, this.stop.signal);
      if (reply.status !== 401) return result(reply);
      if (this.bearer === bearer) this.bearer = undefined;
      if (!allowed()) return;
    }
    return { status: 401 };
  }
}
