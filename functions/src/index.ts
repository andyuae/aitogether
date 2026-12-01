import crypto from "node:crypto";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { Pool } from "pg";
import { attachDatabasePool } from "@neon/functions";

const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 5 });
attachDatabasePool(pool);

const app = new Hono();
app.use("*", cors());

function hashToken(token: string) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function bearer(c: { req: { header: (name: string) => string | undefined } }) {
  return (c.req.header("Authorization") || "").replace(/^Bearer\s+/i, "");
}

app.post("/auth/login", async (c) => {
  let body: { username?: string; password?: string };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ message: "用户名或密码错误" }, 400);
  }
  const username = (body.username || "").trim();
  const password = body.password || "";
  if (!username || !password) {
    return c.json({ message: "用户名或密码错误" }, 400);
  }

  const found = await pool.query(
    `select id, username, role, status, password_hash
       from app.app_users
      where lower(username) = lower($1) and status = 'active'`,
    [username]
  );
  const user = found.rows[0];
  if (!user) return c.json({ message: "用户名或密码错误" }, 401);

  const check = await pool.query(
    `select (crypt($1, $2) = $2) as ok`,
    [password, user.password_hash]
  );
  if (!check.rows[0].ok) return c.json({ message: "用户名或密码错误" }, 401);

  const token = crypto.randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + 7 * 24 * 3600 * 1000);
  await pool.query(
    `insert into app.auth_sessions (user_id, token_hash, expires_at) values ($1, $2, $3)`,
    [user.id, hashToken(token), expiresAt]
  );
  await pool.query(`update app.app_users set last_login_at = now() where id = $1`, [user.id]);

  return c.json({
    token,
    user: { id: user.id, username: user.username, role: user.role, status: user.status }
  });
});

app.get("/auth/me", async (c) => {
  const token = bearer(c);
  if (!token) return c.json({ message: "未登录" }, 401);
  const r = await pool.query(
    `select u.id, u.username, u.role, u.status
       from app.auth_sessions s
       join app.app_users u on u.id = s.user_id
      where s.token_hash = $1 and s.revoked_at is null and s.expires_at > now()`,
    [hashToken(token)]
  );
  const user = r.rows[0];
  if (!user) return c.json({ message: "登录已过期" }, 401);
  return c.json({ user });
});

app.post("/auth/logout", async (c) => {
  const token = bearer(c);
  if (token) {
    await pool.query(
      `update app.auth_sessions set revoked_at = now() where token_hash = $1`,
      [hashToken(token)]
    );
  }
  return c.json({ ok: true });
});

type ProviderKey = "openai" | "gemini" | "deepseek" | "kimi" | "anthropic";

const PROVIDERS: Record<ProviderKey, { name: string; baseUrl: string; protocol: "openai" | "anthropic" }> = {
  openai: { name: "ChatGPT", baseUrl: "https://api.openai.com/v1", protocol: "openai" },
  gemini: { name: "Gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", protocol: "openai" },
  deepseek: { name: "DeepSeek", baseUrl: "https://api.deepseek.com/v1", protocol: "openai" },
  kimi: { name: "Kimi", baseUrl: "https://api.moonshot.cn/v1", protocol: "openai" },
  anthropic: { name: "Anthropic", baseUrl: "https://api.anthropic.com/v1", protocol: "anthropic" }
};

const encSecret = process.env.KEY_ENCRYPTION_SECRET || "";
const encKey = crypto.createHash("sha256").update(encSecret).digest();

function encryptText(text: string) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", encKey, iv);
  const data = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
  return { cipher: Buffer.concat([data, cipher.getAuthTag()]), nonce: iv };
}

function decryptText(cipherText: Buffer, nonce: Buffer) {
  const tag = cipherText.subarray(cipherText.length - 16);
  const data = cipherText.subarray(0, cipherText.length - 16);
  const decipher = crypto.createDecipheriv("aes-256-gcm", encKey, nonce);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
}

async function requireAdmin(c: any) {
  const token = bearer(c);
  if (!token) return null;
  const r = await pool.query(
    `select u.id, u.username, u.role
       from app.auth_sessions s
       join app.app_users u on u.id = s.user_id
      where s.token_hash = $1 and s.revoked_at is null and s.expires_at > now()`,
    [hashToken(token)]
  );
  const user = r.rows[0];
  return user && user.role === "super_admin" ? user : null;
}

function safeProvider(key: string): ProviderKey | null {
  return (key in PROVIDERS ? key : null) as ProviderKey | null;
}

async function ensureProvider(key: ProviderKey) {
  const def = PROVIDERS[key];
  await pool.query(
    `insert into app.ai_providers (provider_key, display_name, api_base_url)
     values ($1, $2, $3)
     on conflict (provider_key) do nothing`,
    [key, def.name, def.baseUrl]
  );
  const r = await pool.query(`select * from app.ai_providers where provider_key = $1`, [key]);
  return r.rows[0];
}

async function listRemoteModels(key: ProviderKey, baseUrl: string, apiKey: string) {
  const url = `${baseUrl.replace(/\/$/, "")}/models`;
  const headers: Record<string, string> =
    PROVIDERS[key].protocol === "anthropic"
      ? { "x-api-key": apiKey, "anthropic-version": "2023-06-01" }
      : { Authorization: `Bearer ${apiKey}` };
  const res = await fetch(url, { headers });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
  const data = JSON.parse(text);
  const list = Array.isArray(data.data) ? data.data : Array.isArray(data.models) ? data.models : [];
  return list.map((m: any) => (typeof m === "string" ? m : m.id || m.name)).filter(Boolean);
}

app.get("/providers", async (c) => {
  if (!(await requireAdmin(c))) return c.json({ message: "无权限" }, 403);
  const result = [];
  for (const key of Object.keys(PROVIDERS) as ProviderKey[]) {
    const row = await ensureProvider(key);
    const models = await pool.query(
      `select model_id, enabled from app.ai_models where provider_id = $1 order by sort_order, model_id`,
      [row.id]
    );
    result.push({
      key,
      name: PROVIDERS[key].name,
      baseUrl: row.api_base_url,
      configured: row.key_configured,
      enabled: row.enabled,
      models: models.rows.map((m: any) => m.model_id),
      selectedModels: models.rows.filter((m: any) => m.enabled).map((m: any) => m.model_id)
    });
  }
  return c.json({ providers: result });
});

app.post("/providers/:key/key", async (c) => {
  if (!(await requireAdmin(c))) return c.json({ message: "无权限" }, 403);
  const key = safeProvider(c.req.param("key"));
  if (!key) return c.json({ message: "未知平台" }, 400);
  const body = await c.req.json<{ apiKey?: string }>();
  const apiKey = (body.apiKey || "").trim();
  if (!apiKey) return c.json({ message: "密钥不能为空" }, 400);
  const row = await ensureProvider(key);
  const enc = encryptText(apiKey);
  await pool.query(
    `update app.ai_providers
        set encrypted_api_key = $2, key_nonce = $3, key_configured = true, enabled = true, updated_at = now()
      where id = $1`,
    [row.id, enc.cipher, enc.nonce]
  );
  return c.json({ ok: true });
});

app.post("/providers/:key/models", async (c) => {
  if (!(await requireAdmin(c))) return c.json({ message: "无权限" }, 403);
  const key = safeProvider(c.req.param("key"));
  if (!key) return c.json({ message: "未知平台" }, 400);
  const row = await ensureProvider(key);
  if (!row.key_configured || !row.encrypted_api_key) {
    return c.json({ message: "请先保存密钥" }, 400);
  }
  let apiKey: string;
  try {
    apiKey = decryptText(Buffer.from(row.encrypted_api_key), Buffer.from(row.key_nonce || []));
  } catch {
    return c.json({ message: "密钥解密失败，请重新保存" }, 500);
  }
  try {
    const ids = await listRemoteModels(key, row.api_base_url, apiKey);
    let order = 0;
    for (const id of ids) {
      await pool.query(
        `insert into app.ai_models (provider_id, model_id, display_name, sort_order)
         values ($1, $2, $2, $3)
         on conflict (provider_id, model_id) do nothing`,
        [row.id, id, order++]
      );
    }
    return c.json({ models: ids });
  } catch (e) {
    return c.json({ message: `拉取模型失败：${(e as Error).message}` }, 502);
  }
});

app.post("/providers/:key/test", async (c) => {
  if (!(await requireAdmin(c))) return c.json({ message: "无权限" }, 403);
  const key = safeProvider(c.req.param("key"));
  if (!key) return c.json({ message: "未知平台" }, 400);
  const row = await ensureProvider(key);
  if (!row.key_configured || !row.encrypted_api_key) {
    return c.json({ message: "请先保存密钥" }, 400);
  }
  try {
    const apiKey = decryptText(Buffer.from(row.encrypted_api_key), Buffer.from(row.key_nonce || []));
    const ids = await listRemoteModels(key, row.api_base_url, apiKey);
    return c.json({ ok: true, count: ids.length });
  } catch (e) {
    return c.json({ message: `连接失败：${(e as Error).message}` }, 502);
  }
});

app.post("/providers/:key/settings", async (c) => {
  if (!(await requireAdmin(c))) return c.json({ message: "无权限" }, 403);
  const key = safeProvider(c.req.param("key"));
  if (!key) return c.json({ message: "未知平台" }, 400);
  const body = await c.req.json<{ enabled?: boolean; baseUrl?: string; models?: string[] }>();
  const row = await ensureProvider(key);
  if (typeof body.enabled === "boolean") {
    await pool.query(`update app.ai_providers set enabled = $2, updated_at = now() where id = $1`, [row.id, body.enabled]);
  }
  if (typeof body.baseUrl === "string" && body.baseUrl.trim()) {
    await pool.query(`update app.ai_providers set api_base_url = $2, updated_at = now() where id = $1`, [row.id, body.baseUrl.trim()]);
  }
  if (Array.isArray(body.models)) {
    await pool.query(`update app.ai_models set enabled = false where provider_id = $1`, [row.id]);
    if (body.models.length) {
      await pool.query(`update app.ai_models set enabled = true where provider_id = $1 and model_id = any($2::text[])`, [row.id, body.models]);
    }
  }
  return c.json({ ok: true });
});

export default app;
