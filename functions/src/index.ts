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

export default app;
