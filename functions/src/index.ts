import crypto from "node:crypto";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { streamSSE } from "hono/streaming";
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

async function requireUser(c: any) {
  const token = bearer(c);
  if (!token) return null;
  const r = await pool.query(
    `select u.id, u.username, u.role, u.status
       from app.auth_sessions s
       join app.app_users u on u.id = s.user_id
      where s.token_hash = $1
        and s.revoked_at is null
        and s.expires_at > now()
        and u.status = 'active'`,
    [hashToken(token)]
  );
  return r.rows[0] || null;
}

async function requireAdmin(c: any) {
  const user = await requireUser(c);
  return user && user.role === "super_admin" ? user : null;
}

function safeProvider(key: string): ProviderKey | null {
  return (key in PROVIDERS ? key : null) as ProviderKey | null;
}

interface ChatParticipant {
  providerKey: ProviderKey;
  providerName: string;
  baseUrl: string;
  protocol: "openai" | "anthropic";
  apiKey: string;
  modelId: string;
  supportsVision: boolean;
  inputPrice: number;
  outputPrice: number;
}

interface StreamTarget extends ChatParticipant {
  messageId: string;
}

interface ChatMessage {
  role: "user" | "assistant";
  content:
    | string
    | Array<
        | { type: "text"; text: string }
        | { type: "image_url"; image_url: { url: string } }
      >;
}

interface IncomingAttachment {
  fileName: string;
  mimeType?: string;
  sizeBytes?: number;
  text?: string;
  dataUrl?: string;
  status?: "ok" | "failed";
  error?: string;
}

interface WebSearchResult {
  title?: string;
  url?: string;
  snippet?: string;
  summary?: string;
  site_name?: string | null;
  date?: string | null;
  authority?: number;
}

interface CurrentTimeAnchor {
  isoUtc: string;
  date: string;
  time: string;
  weekday: string;
  year: string;
  month: string;
  day: string;
  display: string;
}

class ChatRequestError extends Error {
  constructor(
    public status: number,
    message: string
  ) {
    super(message);
  }
}

function providerProtocol(key: ProviderKey, baseUrl: string): "openai" | "anthropic" {
  return key === "anthropic" && /api\.anthropic\.com/i.test(baseUrl)
    ? "anthropic"
    : "openai";
}

function modelSupportsVision(key: ProviderKey, modelId: string, configured = false) {
  if (configured) return true;
  const id = modelId.toLowerCase();
  if (key === "openai") return /gpt-(?:4o|4\.1|4\.5|5|image)|o(?:1|3|4)-(?:vision|image)/.test(id);
  if (key === "gemini") return id.startsWith("gemini-");
  if (key === "deepseek") return /(?:^|[-_/])(?:vl|vision|ocr)(?:$|[-_/])/.test(id);
  if (key === "kimi") return /(?:vision|vl|kimi-latest)/.test(id);
  if (key === "anthropic") return /^claude-(?:3|4|sonnet|opus|haiku)/.test(id);
  return false;
}

function mapParticipant(row: any): ChatParticipant {
  const key = row.provider_key as ProviderKey;
  const baseUrl = String(row.api_base_url || PROVIDERS[key].baseUrl);
  return {
    providerKey: key,
    providerName: row.display_name || PROVIDERS[key].name,
    baseUrl,
    protocol: providerProtocol(key, baseUrl),
    apiKey: decryptText(
      Buffer.from(row.encrypted_api_key),
      Buffer.from(row.key_nonce || [])
    ),
    modelId: row.model_id,
    supportsVision: modelSupportsVision(
      key,
      String(row.model_id || ""),
      Boolean(row.supports_vision)
    ),
    inputPrice: Number(row.input_price_per_million || 0),
    outputPrice: Number(row.output_price_per_million || 0)
  };
}

async function loadEnabledParticipants() {
  const result = await pool.query(
    `select p.provider_key, p.display_name, p.api_base_url,
            p.encrypted_api_key, p.key_nonce,
            m.model_id, m.supports_vision,
            m.input_price_per_million, m.output_price_per_million
       from app.ai_providers p
       join app.ai_models m on m.provider_id = p.id
      where p.enabled = true
        and p.key_configured = true
        and p.encrypted_api_key is not null
        and m.enabled = true
      order by
        case p.provider_key
          when 'openai' then 1
          when 'gemini' then 2
          when 'deepseek' then 3
          when 'kimi' then 4
          when 'anthropic' then 5
          else 99
        end,
        m.sort_order,
        m.model_id`
  );
  return result.rows
    .filter((row: any) => safeProvider(row.provider_key))
    .map((row: any) => mapParticipant(row));
}

async function loadRetryTarget(userId: string, messageId: string) {
  if (!/^[0-9a-f-]{36}$/i.test(messageId)) {
    throw new ChatRequestError(400, "回答编号无效");
  }
  const result = await pool.query(
    `select m.id as message_id, m.conversation_id, m.turn_id, m.provider_key, m.model_id,
            p.display_name, p.api_base_url, p.encrypted_api_key, p.key_nonce,
            am.supports_vision, am.input_price_per_million, am.output_price_per_million
       from app.messages m
       join app.conversations c on c.id = m.conversation_id
       join app.ai_providers p on p.provider_key = m.provider_key
       join app.ai_models am on am.provider_id = p.id and am.model_id = m.model_id
      where m.id = $1
        and m.user_id = $2
        and m.role = 'assistant'
        and c.status = 'active'
        and p.enabled = true
        and p.key_configured = true
        and p.encrypted_api_key is not null
        and am.enabled = true`,
    [messageId, userId]
  );
  const row = result.rows[0];
  if (!row) throw new ChatRequestError(404, "该回答不可重试，请检查模型是否仍已启用");
  return {
    conversationId: row.conversation_id as string,
    turnId: (row.turn_id || crypto.randomUUID()) as string,
    target: {
      ...mapParticipant({ ...row, provider_key: row.provider_key }),
      messageId: row.message_id
    } as StreamTarget
  };
}

async function createChatTurn(
  userId: string,
  content: string,
  conversationId: string | null,
  participants: ChatParticipant[],
  attachments: IncomingAttachment[] = []
) {
  const client = await pool.connect();
  const turnId = crypto.randomUUID();
  try {
    await client.query("begin");
    let activeConversationId = conversationId;
    if (activeConversationId) {
      if (!/^[0-9a-f-]{36}$/i.test(activeConversationId)) {
        throw new ChatRequestError(400, "对话编号无效");
      }
      const found = await client.query(
        `select id from app.conversations
          where id = $1 and user_id = $2 and status = 'active'`,
        [activeConversationId, userId]
      );
      if (!found.rows[0]) throw new ChatRequestError(404, "对话不存在或已删除");
    } else {
      const title = content.replace(/\s+/g, " ").slice(0, 30) || "新对话";
      const created = await client.query(
        `insert into app.conversations (user_id, title, last_message_at)
         values ($1, $2, now())
         returning id`,
        [userId, title]
      );
      activeConversationId = created.rows[0].id;
    }

    const userMessage = await client.query(
      `insert into app.messages
        (conversation_id, user_id, turn_id, role, content, status, completed_at)
       values ($1, $2, $3, 'user', $4, 'completed', now())
       returning id`,
      [activeConversationId, userId, turnId, content]
    );
    for (const attachment of attachments.slice(0, 5)) {
      const fileName = (attachment.fileName || "未命名附件").slice(0, 255);
      const text = (attachment.text || "").slice(0, 60_000);
      const parseStatus = attachment.status === "failed" ? "failed" : "ok";
      await client.query(
        `insert into app.attachments
          (user_id, conversation_id, message_id, file_name, mime_type,
           size_bytes, storage_path, extracted_text, parse_status, parse_error)
         values ($1, $2, $3, $4, $5, $6, 'inline-extracted-text', $7, $8, $9)`,
        [
          userId,
          activeConversationId,
          userMessage.rows[0].id,
          fileName,
          attachment.mimeType || "application/octet-stream",
          Math.max(0, Number(attachment.sizeBytes || 0)),
          text,
          parseStatus,
          attachment.error || null
        ]
      );
    }

    const assistants: StreamTarget[] = [];
    for (const participant of participants) {
      const inserted = await client.query(
        `insert into app.messages
          (conversation_id, user_id, turn_id, role, provider_key, model_id, content, status)
         values ($1, $2, $3, 'assistant', $4, $5, '', 'pending')
         returning id`,
        [
          activeConversationId,
          userId,
          turnId,
          participant.providerKey,
          participant.modelId
        ]
      );
      assistants.push({ ...participant, messageId: inserted.rows[0].id });
    }

    await client.query(
      `update app.conversations
          set title = case when title = '新对话' then $2 else title end,
              updated_at = now(),
              last_message_at = now()
        where id = $1`,
      [activeConversationId, content.replace(/\s+/g, " ").slice(0, 30) || "新对话"]
    );
    await client.query("commit");
    return {
      conversationId: activeConversationId as string,
      turnId,
      userMessageId: userMessage.rows[0].id as string,
      assistants
    };
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
}

async function loadConversationHistory(conversationId: string) {
  const result = await pool.query(
    `select role, provider_key, model_id, content, turn_id, created_at, attachments
       from (
         select m.role, m.provider_key, m.model_id, m.content, m.turn_id, m.created_at,
                coalesce(
                  json_agg(
                    json_build_object(
                      'fileName', a.file_name,
                      'mimeType', a.mime_type,
                      'sizeBytes', a.size_bytes,
                      'status', a.parse_status,
                      'error', a.parse_error,
                      'text', a.extracted_text
                    )
                    order by a.created_at
                  ) filter (where a.id is not null),
                  '[]'::json
                ) as attachments
           from app.messages m
           left join app.attachments a on a.message_id = m.id
          where m.conversation_id = $1
            and m.content <> ''
            and (m.role = 'user' or (m.role = 'assistant' and m.status = 'completed'))
          group by m.id
          order by m.created_at desc
          limit 80
       ) recent
      order by created_at`,
    [conversationId]
  );
  return result.rows;
}

function messagesForParticipant(
  history: any[],
  target: ChatParticipant,
  includePreviousAnswers = false
): ChatMessage[] {
  const messages = history
    .filter(
      (row) =>
        row.role === "user" ||
        (row.role === "assistant" &&
          row.provider_key === target.providerKey &&
          row.model_id === target.modelId)
    )
    .map((row) => {
      const attachmentText =
        row.role === "user" && Array.isArray(row.attachments)
          ? row.attachments
              .map((attachment: any) =>
                attachment.status === "ok"
                  ? `[附件：${attachment.fileName}]\n${attachment.text || ""}`
                  : `[附件：${attachment.fileName}] 转换失败：${attachment.error || "无法读取"}`
              )
              .join("\n\n")
              .slice(0, 80_000)
          : "";
      const baseContent =
        row.role === "assistant" && !includePreviousAnswers
          ? "[上一轮回答已省略]"
          : (row.content as string);
      return {
        role: row.role as "user" | "assistant",
        content:
          row.role === "user" && attachmentText
            ? `${baseContent}\n\n以下是用户上传附件的内容：\n\n${attachmentText}`
            : baseContent
      };
    });

  const normalized: ChatMessage[] = [];
  for (const message of messages) {
    const previous = normalized[normalized.length - 1];
    if (previous && previous.role === message.role) {
      previous.content += `\n\n${message.content}`;
    } else {
      normalized.push({ ...message });
    }
  }
  return normalized;
}

function withImageParts(
  messages: ChatMessage[],
  images: IncomingAttachment[]
): ChatMessage[] {
  if (!images.length) return messages;
  const result = messages.map((message) => ({ ...message })) as ChatMessage[];
  const lastUserIndex = result.map((message) => message.role).lastIndexOf("user");
  if (lastUserIndex < 0) return result;
  const current = result[lastUserIndex];
  const text =
    typeof current.content === "string" ? current.content : "请分析用户上传的图片。";
  current.content = [
    { type: "text", text },
    ...images
      .filter((image) => image.dataUrl)
      .map((image) => ({
        type: "image_url" as const,
        image_url: { url: image.dataUrl as string }
      }))
  ];
  return result;
}

function usableInlineImages(attachments: IncomingAttachment[]) {
  return attachments
    .filter(
      (attachment) =>
        attachment.status !== "failed" &&
        typeof attachment.dataUrl === "string" &&
        attachment.dataUrl.length <= 2_000_000 &&
        /^data:image\/(?:png|jpe?g|webp|gif);base64,/i.test(attachment.dataUrl)
    )
    .slice(0, 5);
}

function withImageDescription(
  messages: ChatMessage[],
  description: string
): ChatMessage[] {
  const result = messages.map((message) => ({ ...message })) as ChatMessage[];
  const lastUser = [...result].reverse().find((message) => message.role === "user");
  if (!lastUser || typeof lastUser.content !== "string") return result;
  lastUser.content = `${lastUser.content}\n\n图片识别内容：\n${description}`;
  return result;
}

async function describeImages(images: IncomingAttachment[]) {
  const target = await loadVisionTarget();
  if (!target) throw new Error("NO_VISION_MODEL");
  const response = await fetch(`${target.baseUrl.replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${target.apiKey}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      model: target.modelId,
      stream: false,
      max_tokens: 2000,
      messages: [
        {
          role: "user",
          content: [
            {
              type: "text",
              text: "请识别图片中的文字，并详细描述图片里的产品、品牌、外形、部件和用途。只描述能够确认的事实。"
            },
            ...images
              .filter((image) => image.dataUrl)
              .map((image) => ({
                type: "image_url",
                image_url: { url: image.dataUrl }
              }))
          ]
        }
      ]
    }),
    signal: AbortSignal.timeout(60_000)
  });
  if (!response.ok) throw new Error(`VISION_HTTP_${response.status}`);
  const data = (await response.json()) as any;
  const rawContent = data.choices?.[0]?.message?.content;
  const content =
    typeof rawContent === "string"
      ? rawContent
      : Array.isArray(rawContent)
        ? rawContent.map((item: any) => item?.text || "").join("\n")
        : "";
  return normalizeExtractedText(content);
}

function estimateTokens(text: string) {
  const cjk = (text.match(/[\u3400-\u9fff]/g) || []).length;
  const other = text.replace(/[\u3400-\u9fff]/g, "").length;
  return Math.max(1, Math.ceil(cjk + other / 4));
}

function searchFailureMessage(error: unknown, providerName = "联网搜索") {
  const message = error instanceof Error ? error.message : "";
  if (error instanceof Error && error.name === "AbortError") return "联网搜索超时";
  if (message.includes("SEARCH_NOT_CONFIGURED")) return "DeepSeek 密钥尚未配置";
  if (message.includes("401")) return `${providerName} 密钥无法使用联网搜索`;
  if (message.includes("402")) return "联网搜索额度不足";
  if (message.includes("429")) return "联网搜索请求过于频繁";
  if (message.includes("400")) return "联网搜索请求参数异常";
  if (message.includes("404")) return "联网搜索接口不可用";
  if (/HTTP 5\d\d/.test(message)) return "联网搜索服务暂时异常";
  if (/timeout|abort/i.test(message)) return "联网搜索超时";
  if (/fetch failed|ECONN|ENOTFOUND|network/i.test(message)) return "联网搜索网络连接失败";
  return "联网搜索暂时不可用";
}

async function getDeepseekApiKey() {
  const provider = await pool.query(
    `select encrypted_api_key, key_nonce
       from app.ai_providers
      where provider_key = 'deepseek'
        and key_configured = true
        and encrypted_api_key is not null
      limit 1`
  );
  const row = provider.rows[0];
  if (!row) throw new Error("SEARCH_NOT_CONFIGURED");
  return decryptText(
    Buffer.from(row.encrypted_api_key),
    Buffer.from(row.key_nonce || [])
  );
}

function currentTimeAnchor(now = new Date()): CurrentTimeAnchor {
  const parts = new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "long",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23"
  }).formatToParts(now);
  const value = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value || "";
  const year = value("year");
  const month = value("month");
  const day = value("day");
  const time = `${value("hour")}:${value("minute")}:${value("second")}`;
  const date = `${year}-${month}-${day}`;
  const weekday = value("weekday");
  return {
    isoUtc: now.toISOString(),
    date,
    time,
    weekday,
    year,
    month,
    day,
    display: `${date} ${weekday} ${time}（北京时间，UTC+8）`
  };
}

function searchDateValue(value: string | null | undefined) {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function twelveMonthsBefore(anchor: CurrentTimeAnchor) {
  const cutoff = new Date(anchor.isoUtc);
  cutoff.setUTCFullYear(cutoff.getUTCFullYear() - 1);
  return cutoff.getTime();
}

function sortSearchResults(results: WebSearchResult[], anchor: CurrentTimeAnchor) {
  return [...results].sort((left, right) => {
    const leftDate = searchDateValue(left.date);
    const rightDate = searchDateValue(right.date);
    const cutoff = twelveMonthsBefore(anchor);
    const anchorDate = Date.parse(anchor.isoUtc);
    const leftRecent = leftDate >= cutoff && leftDate <= anchorDate ? 1 : 0;
    const rightRecent = rightDate >= cutoff && rightDate <= anchorDate ? 1 : 0;
    if (leftRecent !== rightRecent) return rightRecent - leftRecent;
    if (leftDate !== rightDate) return rightDate - leftDate;
    return Number(right.authority || 0) - Number(left.authority || 0);
  });
}

function dedupeSearchResults(results: WebSearchResult[]) {
  const unique = new Map<string, WebSearchResult>();
  for (const item of results) {
    const key = String(item.url || item.title || "").trim().toLowerCase();
    if (!key || unique.has(key)) continue;
    unique.set(key, item);
  }
  return [...unique.values()];
}

function usableSearchResults(results: WebSearchResult[]) {
  return results.filter((item) => {
    const url = String(item.url || '').trim();
    const description = String(item.summary || item.snippet || '').trim();
    return /^https?:\/\//i.test(url) && Boolean(description);
  });
}

async function searchWithProvider(
  target: ChatParticipant,
  question: string,
  anchor: CurrentTimeAnchor
) {
  const normalizedQuestion =
    [...question.trim().replace(/\s+/g, " ")].slice(0, 128).join("") ||
    `${anchor.year}年${anchor.month}月最新信息`;
  if (target.providerKey === "kimi") {
    const response = await fetch(`${target.baseUrl.replace(/\/$/, "")}/tools/search_pro`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${target.apiKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        text_query: `${anchor.year}年${anchor.month}月 最新资料 ${normalizedQuestion}`,
        limit: 8,
        timeout_seconds: 30
      }),
      signal: AbortSignal.timeout(45_000)
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`HTTP ${response.status}`);
    }
    const data = (await response.json()) as {
      search_results?: Array<WebSearchResult & {
        chunks?: Array<{ text?: string; score?: number }>;
      }>;
    };
    return sortSearchResults(
      usableSearchResults(dedupeSearchResults(
        (data.search_results || []).map((item) => ({
          ...item,
          summary: item.chunks
            ?.map((chunk) => chunk.text || "")
            .filter(Boolean)
            .join("\n")
            .slice(0, 900) || item.snippet
        }))
      )),
      anchor
    ).slice(0, 8);
  }

  if (target.providerKey === "deepseek") {
    return searchWithDeepseekKey(
      target.apiKey,
      target.baseUrl,
      question,
      anchor
    );
  }

  throw new Error("PROVIDER_SEARCH_NOT_APPLICABLE");
}

async function searchWithDeepseekKey(
  apiKey: string,
  baseUrl: string,
  question: string,
  anchor: CurrentTimeAnchor
) {
  const normalizedQuestion =
    [...question.trim().replace(/\s+/g, " ")].slice(0, 128).join("") ||
    `${anchor.year}年${anchor.month}月最新信息`;
  const response = await fetch(`${baseUrl.replace(/\/$/, "")}/tools/search`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      query: `${anchor.year}年${anchor.month}月 最新资料 ${normalizedQuestion}`.slice(0, 128),
      ori_question: normalizedQuestion,
      count: 8,
      need_content: false
    }),
    signal: AbortSignal.timeout(30_000)
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`HTTP ${response.status}`);
  }
  const data = (await response.json()) as { results?: WebSearchResult[] };
  return sortSearchResults(
    usableSearchResults(dedupeSearchResults(Array.isArray(data.results) ? data.results : [])),
    anchor
  ).slice(0, 8);
}

async function searchWithDeepseekFallback(
  question: string,
  anchor: CurrentTimeAnchor
) {
  return searchWithDeepseekKey(
    await getDeepseekApiKey(),
    "https://api.deepseek.com/v1",
    question,
    anchor
  );
}

function buildSearchContext(results: WebSearchResult[], anchor: CurrentTimeAnchor) {
  const items = results.map((item, index) => {
    const summary = (item.summary || item.snippet || "").slice(0, 900);
    const sourceDate = searchDateValue(item.date);
    const freshness = !sourceDate
      ? "发布日期未知"
      : sourceDate > Date.parse(anchor.isoUtc)
        ? "日期晚于当前时间，请核实"
        : sourceDate >= twelveMonthsBefore(anchor)
          ? "最近 12 个月资料"
          : "较早资料";
    return [
      `[${index + 1}] ${item.title || "未命名网页"}`,
      `来源：${item.url || "未提供"}`,
      item.site_name ? `站点：${item.site_name}` : "",
      item.date ? `发布时间：${item.date}` : "",
      `资料时效：${freshness}`,
      summary ? `摘要：${summary}` : ""
    ]
      .filter(Boolean)
      .join("\n");
  });
  return [
    "你正在进行多轮对话。请只回答用户最新一条消息中的问题，不要复述、总结或续写上一轮的回答，也不要沿用上一轮的编号（例如“一、二、三”）。如果需要参考历史信息，请用一两句话简要说明即可，不要重新回答旧问题。",
    `当前日期：${anchor.date}（北京时间，UTC+8）。`,
    "请优先参考最近 12 个月内发布或更新的资料；较早资料仅用于对照参考。分析这些资料后，再回答我。",
    results.length ? "以下是本次联网取得的搜索资料：" : "",
    ...items
  ].filter(Boolean).join("\n\n");
}

const TEXT_FILE_EXTENSIONS = new Set([
  "txt", "md", "markdown", "csv", "tsv", "json", "xml", "yaml", "yml",
  "html", "htm", "css", "scss", "js", "jsx", "ts", "tsx", "vue", "py",
  "java", "go", "rs", "sql", "log", "ini", "conf", "toml", "sh"
]);

function fileExtension(name: string) {
  return name.split(".").pop()?.toLowerCase() || "";
}

function normalizeExtractedText(value: string) {
  return value
    .replace(/<｜\/?ref｜>/g, "")
    .replace(/<｜\/?box｜>\[\[[^\]]+\]\]/g, "")
    .replace(/\u0000/g, "")
    .trim()
    .slice(0, 60_000);
}

async function parseWithDeepseekOcr(file: File, timeoutMs = 180_000) {
  const apiKey = await getDeepseekApiKey();
  const form = new FormData();
  form.append("purpose", "text_recognition");
  form.append(
    "file",
    new Blob([await file.arrayBuffer()], { type: file.type || "application/octet-stream" }),
    file.name
  );
  const response = await fetch("https://api.deepseek.com/v1/tools/ocr", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}` },
    body: form,
    signal: AbortSignal.timeout(timeoutMs)
  });
  const raw = (await response.text()).trim();
  if (!response.ok) throw new Error(`OCR_HTTP_${response.status}`);
  const data = JSON.parse(raw) as {
    error?: { message?: string };
    pages?: Array<{ text?: string }>;
    page_count?: number;
  };
  if (data.error) throw new Error(`OCR_FAILED:${data.error.message || "无法识别文件"}`);
  const text = normalizeExtractedText(
    (data.pages || []).map((page) => page.text || "").join("\n\n")
  );
  if (!text) throw new Error("OCR_EMPTY");
  return { text, pages: Number(data.page_count || data.pages?.length || 0) };
}

async function loadVisionTarget() {
  const result = await pool.query(
    `select p.provider_key, p.display_name, p.api_base_url,
            p.encrypted_api_key, p.key_nonce,
            m.model_id, m.supports_vision,
            m.input_price_per_million, m.output_price_per_million
       from app.ai_providers p
       join app.ai_models m on m.provider_id = p.id
      where p.enabled = true
        and p.key_configured = true
        and p.encrypted_api_key is not null
        and m.enabled = true
      order by
        case p.provider_key when 'gemini' then 1 when 'openai' then 2 else 9 end,
        m.sort_order,
        m.model_id
      limit 20`
  );
  return (
    result.rows
      .map((row: any) => mapParticipant(row))
      .find((participant) => participant.supportsVision) || null
  );
}

async function parseImageWithVision(file: File) {
  const target = await loadVisionTarget();
  if (!target) throw new Error("NO_VISION_MODEL");
  const base64 = Buffer.from(await file.arrayBuffer()).toString("base64");
  const response = await fetch(`${target.baseUrl.replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${target.apiKey}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      model: target.modelId,
      stream: false,
      max_tokens: 2000,
      messages: [
        {
          role: "user",
          content: [
            {
              type: "text",
              text: "请识别图片中的所有文字，并完整描述图片内容，包括可见产品、品牌、外观、部件和用途。只描述能够确认的事实，不确定的信息明确标注。"
            },
            {
              type: "image_url",
              image_url: {
                url: `data:${file.type || "image/png"};base64,${base64}`
              }
            }
          ]
        }
      ]
    }),
    signal: AbortSignal.timeout(60_000)
  });
  if (!response.ok) throw new Error(`VISION_HTTP_${response.status}`);
  const data = (await response.json()) as any;
  const rawContent = data.choices?.[0]?.message?.content;
  const content =
    typeof rawContent === "string"
      ? rawContent
      : Array.isArray(rawContent)
        ? rawContent.map((item: any) => item?.text || "").join("\n")
        : "";
  const text = normalizeExtractedText(content);
  if (!text) throw new Error("VISION_EMPTY");
  return {
    text,
    method: "vision" as const,
    model: `${target.providerName} · ${target.modelId}`
  };
}

function friendlyUpstreamError(error: unknown) {
  if (error instanceof ChatRequestError) return error.message;
  if (error instanceof Error && error.name === "AbortError") return "回答超时，请重试";
  const message = error instanceof Error ? error.message : "";
  if (message.includes("401")) return "密钥无效或已过期，请联系管理员";
  if (message.includes("403")) return "当前密钥没有调用该模型的权限";
  if (message.includes("404")) return "模型不存在或接口地址不正确";
  if (message.includes("429")) return "请求过于频繁，请稍后重试";
  if (message.includes("AI_EMPTY_RESPONSE")) return "模型没有返回文字内容，请重试";
  return "连接 AI 服务失败，请稍后重试";
}

async function readUpstreamSse(
  body: ReadableStream<Uint8Array> | null,
  onEvent: (eventName: string, data: string) => Promise<void>
) {
  if (!body) throw new Error("上游没有返回回答内容");
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  async function processBlock(block: string) {
    const lines = block.split(/\r?\n/);
    const eventName =
      lines.find((line) => line.startsWith("event:"))?.slice(6).trim() || "message";
    const data = lines
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n");
    if (data) await onEvent(eventName, data);
  }

  while (true) {
    const { value, done } = await reader.read();
    buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
    let match = buffer.match(/\r?\n\r?\n/);
    while (match && match.index !== undefined) {
      const block = buffer.slice(0, match.index);
      buffer = buffer.slice(match.index + match[0].length);
      if (block.trim()) await processBlock(block);
      match = buffer.match(/\r?\n\r?\n/);
    }
    if (done) break;
  }
  if (buffer.trim()) await processBlock(buffer);
}

async function callOpenAICompatible(
  target: ChatParticipant,
  messages: ChatMessage[],
  searchContext: string,
  signal: AbortSignal,
  onDelta: (text: string) => Promise<void>
) {
  const url = `${target.baseUrl.replace(/\/$/, "")}/chat/completions`;
  const requestBody = {
    model: target.modelId,
    stream: true,
    stream_options: { include_usage: true },
    messages: [
      {
        role: "system",
        content: searchContext
      },
      ...messages
    ]
  };

  let response = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${target.apiKey}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(requestBody),
    signal
  });

  if (!response.ok && response.status >= 400 && response.status < 500) {
    const errorText = await response.text();
    if (/stream_options|include_usage/i.test(errorText)) {
      const { stream_options: _unsupported, ...fallbackBody } = requestBody;
      response = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${target.apiKey}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify(fallbackBody),
        signal
      });
    } else {
      throw new Error(`HTTP ${response.status}`);
    }
  }
  if (!response.ok) throw new Error(`HTTP ${response.status}`);

  let content = "";
  let inputTokens = 0;
  let outputTokens = 0;
  await readUpstreamSse(response.body, async (_eventName, data) => {
    if (data === "[DONE]") return;
    const parsed = JSON.parse(data);
    if (parsed.usage) {
      inputTokens = Number(parsed.usage.prompt_tokens || parsed.usage.input_tokens || inputTokens);
      outputTokens = Number(
        parsed.usage.completion_tokens || parsed.usage.output_tokens || outputTokens
      );
    }
    const delta = parsed.choices?.[0]?.delta?.content;
    if (typeof delta === "string" && delta) {
      content += delta;
      await onDelta(delta);
    }
  });
  return { content, inputTokens, outputTokens };
}

async function callOpenAIResponsesWithWebSearch(
  target: ChatParticipant,
  messages: ChatMessage[],
  instructions: string,
  signal: AbortSignal,
  onDelta: (text: string) => Promise<void>,
  onSearchAccepted: () => Promise<void>
) {
  const responseInput = messages.map((message) => ({
    role: message.role,
    content:
      typeof message.content === "string"
        ? message.content
        : message.content.map((part) =>
            part.type === "text"
              ? { type: "input_text", text: part.text }
              : { type: "input_image", image_url: part.image_url.url }
          )
  }));
  const response = await fetch(`${target.baseUrl.replace(/\/$/, "")}/responses`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${target.apiKey}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      model: target.modelId,
      input: responseInput,
      instructions,
      stream: true,
      tools: [{ type: "web_search" }],
      tool_choice: "auto",
      include: ["web_search_call.action.sources"]
    }),
    signal
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`HTTP ${response.status}`);
  }

  let content = "";
  let inputTokens = 0;
  let outputTokens = 0;
  let nativeSearchDetected = false;
  let nativeSearchCompleted = false;
  let nativeSearchResultCount: number | null = null;
  await readUpstreamSse(response.body, async (eventName, data) => {
    if (data === "[DONE]") return;
    const parsed = JSON.parse(data);
    const eventType = String(parsed.type || eventName || "");
    const searchItem =
      parsed.item?.type === "web_search_call"
        ? parsed.item
        : parsed.output_item?.type === "web_search_call"
          ? parsed.output_item
          : null;
    if (
      eventType === "response.web_search_call.failed" ||
      searchItem?.status === "failed"
    ) {
      throw new Error("NATIVE_SEARCH_FAILED");
    }
    const searchCompleted =
      eventType === "response.web_search_call.completed" ||
      Boolean(searchItem && (!searchItem.status || searchItem.status === "completed"));
    if (searchCompleted) {
      nativeSearchCompleted = true;
      const action = searchItem?.action || parsed.action;
      const possibleResults = [
        action?.sources,
        action?.results,
        searchItem?.sources,
        searchItem?.results
      ];
      const explicitResults = possibleResults.find((value) => Array.isArray(value));
      if (Array.isArray(explicitResults)) {
        nativeSearchResultCount = explicitResults.length;
      }
    }
    const hasNativeResults =
      nativeSearchCompleted &&
      nativeSearchResultCount !== null && nativeSearchResultCount > 0;
    if (hasNativeResults && !nativeSearchDetected) {
      nativeSearchDetected = true;
      await onSearchAccepted();
    }
    if (eventType === "response.output_text.delta") {
      if (!hasNativeResults) throw new Error("NATIVE_SEARCH_NOT_USED");
      const delta = String(parsed.delta || "");
      if (delta) {
        content += delta;
        await onDelta(delta);
      }
    }
    if (eventType === "response.completed") {
      inputTokens = Number(parsed.response?.usage?.input_tokens || inputTokens);
      outputTokens = Number(parsed.response?.usage?.output_tokens || outputTokens);
    }
    if (eventType === "response.failed" || eventType === "response.incomplete") {
      throw new Error(eventType === "response.failed" ? "RESPONSE_FAILED" : "RESPONSE_INCOMPLETE");
    }
  });
  if (!nativeSearchDetected) throw new Error("NATIVE_SEARCH_NOT_USED");
  return { content, inputTokens, outputTokens };
}

async function callAnthropic(
  target: ChatParticipant,
  messages: ChatMessage[],
  searchContext: string,
  signal: AbortSignal,
  onDelta: (text: string) => Promise<void>,
  webSearchEnabled: boolean,
  onSearchAccepted: () => Promise<void>
) {
  const anthropicMessages = messages.map((message) => {
    if (typeof message.content === "string") return message;
    return {
      role: message.role,
      content: message.content.map((part) => {
        if (part.type === "text") return part;
        const match = part.image_url.url.match(/^data:([^;]+);base64,(.+)$/);
        return match
          ? {
              type: "image",
              source: { type: "base64", media_type: match[1], data: match[2] }
            }
          : { type: "text", text: "[图片数据无法解析]" };
      })
    };
  });
  const headers = {
    "x-api-key": target.apiKey,
    "anthropic-version": "2023-06-01",
    "Content-Type": "application/json"
  };
  const requestBody = {
    model: target.modelId,
    max_tokens: 4096,
    stream: true,
    system: searchContext,
    messages: anthropicMessages
  };
  const response = await fetch(`${target.baseUrl.replace(/\/$/, "")}/messages`, {
    method: "POST",
    headers,
    body: JSON.stringify(
      webSearchEnabled
        ? {
            ...requestBody,
            tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 5 }]
          }
        : requestBody
    ),
    signal
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);

  let content = "";
  let inputTokens = 0;
  let outputTokens = 0;
  let nativeSearchDetected = false;
  await readUpstreamSse(response.body, async (_eventName, data) => {
    const parsed = JSON.parse(data);
    if (parsed.type === "message_start") {
      inputTokens = Number(parsed.message?.usage?.input_tokens || inputTokens);
      outputTokens = Number(parsed.message?.usage?.output_tokens || outputTokens);
    }
    if (parsed.type === "message_delta") {
      outputTokens = Number(parsed.usage?.output_tokens || outputTokens);
    }
    if (
      parsed.type === "content_block_start" &&
      parsed.content_block?.type === "web_search_tool_result"
    ) {
      const searchResults = Array.isArray(parsed.content_block.content)
        ? parsed.content_block.content
        : [];
      const searchFailed = searchResults.some((item: { type?: string }) =>
        String(item.type || "").includes("error")
      );
      if (searchFailed) throw new Error("NATIVE_SEARCH_FAILED");
      if (searchResults.length && !nativeSearchDetected) {
        nativeSearchDetected = true;
        await onSearchAccepted();
      }
    }
    if (parsed.type === "content_block_delta" && parsed.delta?.type === "text_delta") {
      if (webSearchEnabled && !nativeSearchDetected) {
        throw new Error("NATIVE_SEARCH_NOT_USED");
      }
      const delta = String(parsed.delta.text || "");
      if (delta) {
        content += delta;
        await onDelta(delta);
      }
    }
  });
  if (webSearchEnabled && !nativeSearchDetected) {
    throw new Error("NATIVE_SEARCH_NOT_USED");
  }
  return { content, inputTokens, outputTokens };
}

async function loadSummaryTarget() {
  const setting = await pool.query(
    `select value from app.app_settings where key = 'summary_model' limit 1`
  );
  const preferred = setting.rows[0]?.value as
    | { providerKey?: string; modelId?: string }
    | undefined;
  const orderedProviders = ["deepseek", "gemini", "openai", "kimi", "anthropic"];
  const preferredProvider = preferred?.providerKey;
  const preferredModel = preferred?.modelId;
  const result = await pool.query(
    `select p.provider_key, p.display_name, p.api_base_url,
            p.encrypted_api_key, p.key_nonce,
            m.model_id, m.input_price_per_million, m.output_price_per_million
       from app.ai_providers p
       join app.ai_models m on m.provider_id = p.id
      where p.enabled = true
        and p.key_configured = true
        and p.encrypted_api_key is not null
        and m.enabled = true
        and ($1::text is null or p.provider_key = $1)
        and ($2::text is null or m.model_id = $2)
      order by
        case p.provider_key
          when 'deepseek' then 1
          when 'gemini' then 2
          when 'openai' then 3
          when 'kimi' then 4
          when 'anthropic' then 5
          else 99
        end,
        m.sort_order
      limit 1`,
    [preferredProvider || null, preferredModel || null]
  );
  let row = result.rows[0];
  if (!row && preferredProvider) {
    const fallback = await pool.query(
      `select p.provider_key, p.display_name, p.api_base_url,
              p.encrypted_api_key, p.key_nonce,
              m.model_id, m.input_price_per_million, m.output_price_per_million
         from app.ai_providers p
         join app.ai_models m on m.provider_id = p.id
        where p.enabled = true
          and p.key_configured = true
          and p.encrypted_api_key is not null
          and m.enabled = true
        order by array_position($1::text[], p.provider_key), m.sort_order
        limit 1`,
      [orderedProviders]
    );
    row = fallback.rows[0];
  }
  if (!row) return null;
  return mapParticipant(row);
}

async function callSummaryModel(target: ChatParticipant, transcript: string) {
  const system = [
    "你是严谨的会议纪要助手。请阅读多位 AI 的讨论并输出中文 Markdown 纪要。",
    "必须包含：标题、摘要、共识、分歧、下一步问题。",
    "共识部分要标注哪些模型明确认可；分歧部分要写清各方立场与模型名称。",
    "不得编造对话中没有出现的事实。结构清晰，适合直接阅读。"
  ].join("\n");
  const signal = AbortSignal.timeout(180_000);
  if (target.protocol === "anthropic") {
    const response = await fetch(`${target.baseUrl.replace(/\/$/, "")}/messages`, {
      method: "POST",
      headers: {
        "x-api-key": target.apiKey,
        "anthropic-version": "2023-06-01",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model: target.modelId,
        max_tokens: 4096,
        system,
        messages: [{ role: "user", content: transcript }]
      }),
      signal
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = (await response.json()) as any;
    const content = (data.content || [])
      .filter((item: any) => item.type === "text")
      .map((item: any) => item.text || "")
      .join("\n");
    return {
      content,
      inputTokens: Number(data.usage?.input_tokens || estimateTokens(transcript)),
      outputTokens: Number(data.usage?.output_tokens || estimateTokens(content))
    };
  }

  const response = await fetch(`${target.baseUrl.replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${target.apiKey}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      model: target.modelId,
      stream: false,
      messages: [
        { role: "system", content: system },
        { role: "user", content: transcript }
      ]
    }),
    signal
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const data = (await response.json()) as any;
  const content = String(data.choices?.[0]?.message?.content || "");
  return {
    content,
    inputTokens: Number(data.usage?.prompt_tokens || estimateTokens(transcript)),
    outputTokens: Number(data.usage?.completion_tokens || estimateTokens(content))
  };
}

async function finishAssistantMessage(
  userId: string,
  conversationId: string,
  target: StreamTarget,
  content: string,
  status: "completed" | "failed" | "stopped",
  inputTokens: number,
  outputTokens: number,
  errorMessage: string | null
) {
  const cost = Number(
    (
      (inputTokens * target.inputPrice + outputTokens * target.outputPrice) /
      1_000_000
    ).toFixed(6)
  );
  await pool.query(
    `update app.messages
        set content = $2, status = $3, error_message = $4,
            tokens_in = $5, tokens_out = $6, cost_estimated = $7,
            completed_at = now()
      where id = $1`,
    [
      target.messageId,
      content,
      status,
      errorMessage,
      inputTokens,
      outputTokens,
      cost
    ]
  );
  if (inputTokens + outputTokens > 0) {
    await pool.query(
      `insert into app.usage_records
        (user_id, conversation_id, message_id, provider_key, model_id, kind,
         tokens_in, tokens_out, cost_estimated)
       values ($1, $2, $3, $4, $5, 'chat', $6, $7, $8)`,
      [
        userId,
        conversationId,
        target.messageId,
        target.providerKey,
        target.modelId,
        inputTokens,
        outputTokens,
        cost
      ]
    );
  }
  return { inputTokens, outputTokens, cost };
}

function streamAssistantTargets(
  c: any,
  userId: string,
  conversationId: string,
  turnId: string,
  targets: StreamTarget[],
  attachments: IncomingAttachment[] = []
) {
  return streamSSE(c, async (stream) => {
    let writeQueue = Promise.resolve();
    let closed = false;
    const controllers = new Map<string, AbortController>();
    stream.onAbort(() => {
      closed = true;
      for (const controller of controllers.values()) controller.abort();
    });
    const searchStates = new Map<string, { status: string; source: string }>();
    const send = (event: string, payload: unknown) => {
      if (closed) return Promise.resolve();
      writeQueue = writeQueue
        .then(() => stream.writeSSE({ event, data: JSON.stringify(payload) }))
        .catch(() => {
          closed = true;
        });
      return writeQueue;
    };
    const sendSearch = (payload: { providerKey: ProviderKey; modelId: string; status: string; source: string; [key: string]: unknown }) => {
      searchStates.set(`${payload.providerKey}:${payload.modelId}`, { status: payload.status, source: payload.source });
      return send('search', payload);
    };

    const history = await loadConversationHistory(conversationId);
    await send("start", {
      conversationId,
      turnId,
      assistants: targets.map((target) => ({
        messageId: target.messageId,
        providerKey: target.providerKey,
        providerName: target.providerName,
        modelId: target.modelId
      }))
    });

    const question =
      history.find((row) => row.role === "user" && row.turn_id === turnId)?.content ||
      [...history].reverse().find((row) => row.role === "user")?.content ||
      "";
    const images = usableInlineImages(attachments);
    let imageDescriptionPromise: Promise<string> | null = null;
    const imageDescription = () => {
      if (!imageDescriptionPromise) {
        imageDescriptionPromise = describeImages(images);
      }
      return imageDescriptionPromise;
    };
    const timeAnchor = currentTimeAnchor();

    const previousQuestions = history
      .filter((row) => row.role === "user" && row.turn_id !== turnId)
      .slice(-3)
      .map((row) => row.content.trim().slice(0, 300))
      .filter(Boolean);
    const needsConversationContext =
      question.trim().length <= 40 &&
      /(它|这个|那个|这些|那些|除了|还有|哪个|上述|前面|继续|这个方案|替代)/.test(
        question
      );
    const contextQuestions = needsConversationContext
      ? previousQuestions.slice(-2)
      : [];
    let searchQuestion = contextQuestions.length
      ? `当前问题：${question}\n最近对话主题：\n${contextQuestions.join("\n")}`
      : question;
    if (images.length) {
      try {
        const description = await imageDescription();
        searchQuestion = `${searchQuestion}\n图片识别内容：${description.slice(0, 1200)}`;
      } catch {
        // 图片识别失败时仍用原始问题执行强制联网检索。
      }
    }
    const baseInstructions = buildSearchContext([], timeAnchor);

    await Promise.all(
      targets.map(async (target) => {
        const controller = new AbortController();
        controllers.set(target.messageId, controller);
        const timeout = setTimeout(() => controller.abort(), 180_000);
        let content = "";
        let inputTokens = 0;
        let outputTokens = 0;
        try {
          let searchContext = baseInstructions;
          const applyDeepseekFallbackSearch = async (reason: string) => {
            await sendSearch({
              status: "searching",
              source: "fallback",
              providerKey: target.providerKey,
              modelId: target.modelId,
              message: `${target.providerName} ${reason}，正在改用 DeepSeek 联网后备搜索`
            });
            try {
              const fallbackResults = await searchWithDeepseekFallback(
                searchQuestion,
                timeAnchor
              );
              if (fallbackResults.length) {
                searchContext = buildSearchContext(fallbackResults, timeAnchor);
                await sendSearch({
                  status: "done",
                  source: "fallback",
                  providerKey: target.providerKey,
                  modelId: target.modelId,
                  count: fallbackResults.length,
                  message: `${target.providerName} 已通过 DeepSeek 后备搜索取得 ${fallbackResults.length} 条资料`
                });
              } else {
                await sendSearch({
                  status: "failed",
                  source: "fallback",
                  providerKey: target.providerKey,
                  modelId: target.modelId,
                  count: 0,
                  message: `${target.providerName} 后备搜索未取得资料，继续回答`
                });
              }
            } catch (error) {
              await sendSearch({
                status: "failed",
                source: "fallback",
                providerKey: target.providerKey,
                modelId: target.modelId,
                count: 0,
                message: `${target.providerName} 后备搜索未成功（${searchFailureMessage(error, "DeepSeek")}），继续回答`
              });
            }
          };
          const markNativeSearchFailed = async () => {
            await sendSearch({
              status: "failed",
              source: "native",
              providerKey: target.providerKey,
              modelId: target.modelId,
              count: 0,
              message: `${target.providerName} 原生联网未取得有效资料，准备启用后备搜索`
            });
          };

          if (target.providerKey === "deepseek" || target.providerKey === "kimi") {
            await sendSearch({
              status: "searching",
              source: "native",
              providerKey: target.providerKey,
              modelId: target.modelId,
              message: `正在使用 ${target.providerName} 自己的联网搜索`
            });
            let providerSearchReady = false;
            try {
              const providerResults = await searchWithProvider(
                target,
                searchQuestion,
                timeAnchor
              );
              if (providerResults.length) {
                providerSearchReady = true;
                searchContext = buildSearchContext(providerResults, timeAnchor);
                await sendSearch({
                  status: "done",
                  source: "native",
                  providerKey: target.providerKey,
                  modelId: target.modelId,
                  count: providerResults.length,
                  message: `${target.providerName} 已取得 ${providerResults.length} 条联网资料`
                });
              } else {
                await sendSearch({
                  status: "failed",
                  source: "native",
                  providerKey: target.providerKey,
                  modelId: target.modelId,
                  count: 0,
                  message: `${target.providerName} 未取得有效联网资料，继续回答`
                });
              }
            } catch (error) {
              await sendSearch({
                status: "failed",
                source: "native",
                providerKey: target.providerKey,
                modelId: target.modelId,
                count: 0,
                message: `${target.providerName} 联网未成功（${searchFailureMessage(error, target.providerName)}），继续回答`
              });
            }
            if (!providerSearchReady) {
              await applyDeepseekFallbackSearch("原生联网未取得有效资料");
            }
          } else {
            await sendSearch({
              status: "searching",
              source: "native",
              providerKey: target.providerKey,
              modelId: target.modelId,
              message: `正在启用 ${target.providerName} 原生联网`
            });
          }

          let messages = messagesForParticipant(
            history.filter((row) => row.turn_id === turnId),
            target
          );
          if (images.length) {
            if (target.supportsVision) {
              messages = withImageParts(messages, images);
            } else {
              try {
                messages = withImageDescription(messages, await imageDescription());
              } catch {
                messages = withImageDescription(
                  messages,
                  `用户上传了 ${images.length} 张图片，但系统暂时无法完成图片识别。请明确告知用户当前无法读取图片内容，并建议用户补充文字说明。`
                );
              }
            }
          }
          const onDelta = async (delta: string) => {
            content += delta;
            await send("delta", {
              messageId: target.messageId,
              providerKey: target.providerKey,
              modelId: target.modelId,
              text: delta
            });
          };
          let result;
          if (target.protocol === "anthropic") {
            let nativeSearchAccepted = false;
            try {
              result = await callAnthropic(
                target,
                messages,
                searchContext,
                controller.signal,
                onDelta,
                true,
                async () => {
                  nativeSearchAccepted = true;
                  await sendSearch({
                    status: "done",
                    source: "native",
                    providerKey: target.providerKey,
                    modelId: target.modelId,
                    message: `${target.providerName} 原生联网已触发`
                  });
                }
              );
            } catch (error) {
              if (nativeSearchAccepted && content) throw error;
              await markNativeSearchFailed();
              await applyDeepseekFallbackSearch("原生联网未实际触发");
              result = await callAnthropic(
                target,
                messages,
                searchContext,
                controller.signal,
                onDelta,
                false,
                async () => {}
              );
            }
          } else if (
            target.providerKey === "deepseek" ||
            target.providerKey === "kimi"
          ) {
            result = await callOpenAICompatible(
              target,
              messages,
              searchContext,
              controller.signal,
              onDelta
            );
          } else {
            let nativeSearchAccepted = false;
            try {
              result = await callOpenAIResponsesWithWebSearch(
                target,
                messages,
                searchContext,
                controller.signal,
                onDelta,
                async () => {
                  nativeSearchAccepted = true;
                  await sendSearch({
                    status: "done",
                    source: "native",
                    providerKey: target.providerKey,
                    modelId: target.modelId,
                    message: `${target.providerName} 原生联网已触发`
                  });
                }
              );
            } catch (error) {
              if (nativeSearchAccepted && content) throw error;
              await markNativeSearchFailed();
              await applyDeepseekFallbackSearch("原生联网未实际触发");
              result = await callOpenAICompatible(
                target,
                messages,
                searchContext,
                controller.signal,
                onDelta
              );
            }
          }
          if (!result.content.trim()) throw new Error("AI_EMPTY_RESPONSE");
          content = result.content || content;
          inputTokens =
            result.inputTokens ||
            estimateTokens(
              messages
                .map((message) =>
                  typeof message.content === "string"
                    ? message.content
                    : message.content
                        .map((part) => (part.type === "text" ? part.text : "[图片]"))
                        .join("\n")
                )
                .join("\n")
            );
          outputTokens = result.outputTokens || estimateTokens(content);
          const usage = await finishAssistantMessage(
            userId,
            conversationId,
            target,
            content,
            "completed",
            inputTokens,
            outputTokens,
            null
          );
          await send("done", {
            messageId: target.messageId,
            providerKey: target.providerKey,
            modelId: target.modelId,
            ...usage
          });
        } catch (error) {
          const lastSearch = searchStates.get(`${target.providerKey}:${target.modelId}`);
          if (lastSearch?.status === 'searching') {
            await sendSearch({
              status: 'failed',
              source: lastSearch.source,
              providerKey: target.providerKey,
              modelId: target.modelId,
              message: '本次未能确认联网结果'
            });
          }
          const stopped = controller.signal.aborted;
          const status = stopped ? "stopped" : "failed";
          const message = stopped
            ? "回答已停止"
            : friendlyUpstreamError(error);
          try {
            await finishAssistantMessage(
              userId,
              conversationId,
              target,
              content,
              status,
              inputTokens || estimateTokens(history.map((row) => row.content).join("\n")),
              outputTokens || estimateTokens(content),
              message
            );
          } catch {
            // 保存失败不阻塞其他模型卡片返回结果
          }
          await send("error", {
            messageId: target.messageId,
            providerKey: target.providerKey,
            modelId: target.modelId,
            message,
            stopped
          });
        } finally {
          clearTimeout(timeout);
          controllers.delete(target.messageId);
        }
      })
    );
    await send("turn_done", { conversationId, turnId });
  });
}

app.get("/chat/config", async (c) => {
  if (!(await requireUser(c))) return c.json({ message: "未登录或账号已停用" }, 401);
  try {
    const participants = await loadEnabledParticipants();
    return c.json({
      participants: participants.map((participant) => ({
        providerKey: participant.providerKey,
        providerName: participant.providerName,
        modelId: participant.modelId,
        inputPrice: participant.inputPrice,
        outputPrice: participant.outputPrice
      }))
    });
  } catch {
    return c.json({ message: "AI 模型配置读取失败" }, 500);
  }
});

app.post("/chat/attachments/parse", async (c) => {
  const user = await requireUser(c);
  if (!user) return c.json({ message: "未登录或账号已停用" }, 401);
  let form: FormData;
  try {
    form = await c.req.formData();
  } catch {
    return c.json({ message: "附件上传格式不正确" }, 400);
  }
  const file = form.get("file");
  if (!(file instanceof File)) {
    return c.json({ message: "请选择要上传的文件" }, 400);
  }
  if (file.size > 30 * 1024 * 1024) {
    return c.json({ message: "单个文件不能超过 30MB" }, 413);
  }

  try {
    const extension = fileExtension(file.name);
    const isText =
      file.type.startsWith("text/") ||
      file.type.includes("json") ||
      file.type.includes("xml") ||
      TEXT_FILE_EXTENSIONS.has(extension);
    if (isText) {
      const buffer = Buffer.from(await file.arrayBuffer());
      if (buffer.includes(0)) throw new Error("BINARY_TEXT_FILE");
      const text = normalizeExtractedText(buffer.toString("utf8"));
      if (!text) throw new Error("EMPTY_TEXT_FILE");
      return c.json({
        fileName: file.name,
        mimeType: file.type || "text/plain",
        sizeBytes: file.size,
        method: "text",
        pages: 1,
        text
      });
    }

    if (file.type.startsWith("image/")) {
      try {
        const vision = await parseImageWithVision(file);
        return c.json({
          fileName: file.name,
          mimeType: file.type,
          sizeBytes: file.size,
          method: vision.method,
          pages: 1,
          text: `视觉识别模型：${vision.model}\n\n${vision.text}`
        });
      } catch {
        // 视觉模型不可用时继续尝试 OCR 文字识别
      }
    }

    const parsed = await parseWithDeepseekOcr(
      file,
      file.type.startsWith("image/") ? 60_000 : 180_000
    );
    return c.json({
      fileName: file.name,
      mimeType: file.type || "application/octet-stream",
      sizeBytes: file.size,
      method: "ocr",
      pages: parsed.pages,
      text: parsed.text
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (message.includes("NOT_CONFIGURED")) {
      return c.json({ message: "DeepSeek 密钥未配置，无法转换该附件" }, 409);
    }
    if (message.includes("401")) return c.json({ message: "附件转换服务的密钥无效" }, 401);
    if (message.includes("402")) return c.json({ message: "附件转换额度不足" }, 402);
    if (message.includes("413")) return c.json({ message: "文件超过转换服务的体积限制" }, 413);
    if (message.includes("429")) return c.json({ message: "附件转换请求过多，请稍后重试" }, 429);
    return c.json(
      { message: "该文件暂时无法解析，请尝试转换为 PDF、图片或文本后重新上传" },
      422
    );
  }
});

app.get("/chat/conversations/:id", async (c) => {
  const user = await requireUser(c);
  if (!user) return c.json({ message: "未登录或账号已停用" }, 401);
  const conversationId = c.req.param("id");
  if (!/^[0-9a-f-]{36}$/i.test(conversationId)) {
    return c.json({ message: "对话编号无效" }, 400);
  }
  const conversationResult = await pool.query(
    `select id, title, created_at, updated_at, last_message_at
       from app.conversations
      where id = $1 and user_id = $2 and status = 'active'`,
    [conversationId, user.id]
  );
  const conversation = conversationResult.rows[0];
  if (!conversation) return c.json({ message: "对话不存在或已删除" }, 404);

  const messageResult = await pool.query(
    `select m.id, m.turn_id, m.role, m.provider_key, m.model_id, m.content, m.status,
            m.error_message, m.tokens_in, m.tokens_out, m.cost_estimated, m.created_at,
            coalesce(
              json_agg(
                json_build_object(
                  'fileName', a.file_name,
                  'mimeType', a.mime_type,
                  'sizeBytes', a.size_bytes,
                  'status', a.parse_status,
                  'error', a.parse_error
                )
                order by a.created_at
              ) filter (where a.id is not null),
              '[]'::json
            ) as attachments
       from app.messages m
       left join app.attachments a on a.message_id = m.id
      where m.conversation_id = $1 and m.user_id = $2
      group by m.id
      order by m.created_at, m.id`,
    [conversationId, user.id]
  );
  const messages = messageResult.rows;
  const userMessages = messages.filter((message: any) => message.role === "user");
  const turns = userMessages.map((question: any) => ({
    turnId: question.turn_id,
    question: question.content,
    createdAt: question.created_at,
    attachments: question.attachments,
    answers: messages
      .filter(
        (message: any) =>
          message.role === "assistant" && message.turn_id === question.turn_id
      )
      .sort((left: any, right: any) => {
        const order: Record<string, number> = {
          openai: 1,
          gemini: 2,
          deepseek: 3,
          kimi: 4,
          anthropic: 5
        };
        return (
          (order[left.provider_key] || 99) - (order[right.provider_key] || 99) ||
          String(left.model_id).localeCompare(String(right.model_id))
        );
      })
      .map((answer: any) => ({
        id: answer.id,
        providerKey: answer.provider_key,
        providerName:
          PROVIDERS[answer.provider_key as ProviderKey]?.name ||
          answer.provider_key,
        modelId: answer.model_id,
        content: answer.content,
        status: answer.status,
        error: answer.error_message,
        inputTokens: Number(answer.tokens_in || 0),
        outputTokens: Number(answer.tokens_out || 0),
        cost: Number(answer.cost_estimated || 0),
        createdAt: answer.created_at
      }))
  }));
  return c.json({
    conversation: {
      id: conversation.id,
      title: conversation.title,
      createdAt: conversation.created_at,
      updatedAt: conversation.updated_at,
      lastMessageAt: conversation.last_message_at
    },
    turns
  });
});

app.delete("/chat/conversations/:id", async (c) => {
  const user = await requireUser(c);
  if (!user) return c.json({ message: "未登录或账号已停用" }, 401);
  const conversationId = c.req.param("id");
  if (!/^[0-9a-f-]{36}$/i.test(conversationId)) {
    return c.json({ message: "对话编号无效" }, 400);
  }
  const result = await pool.query(
    `update app.conversations
        set status = 'deleted', deleted_at = now(), purge_after = now() + interval '30 days',
            updated_at = now()
      where id = $1 and user_id = $2 and status = 'active'
      returning id`,
    [conversationId, user.id]
  );
  if (!result.rows[0]) return c.json({ message: "对话不存在或已删除" }, 404);
  return c.json({ ok: true });
});

app.get("/chat/recent-conversation", async (c) => {
  const user = await requireUser(c);
  if (!user) return c.json({ message: "未登录或账号已停用" }, 401);
  const result = await pool.query(
    `select id, title, updated_at, last_message_at
       from app.conversations
      where user_id = $1 and status = 'active'
      order by coalesce(last_message_at, updated_at) desc
      limit 1`,
    [user.id]
  );
  return c.json({ conversation: result.rows[0] || null });
});

app.get("/chat/trash", async (c) => {
  const user = await requireUser(c);
  if (!user) return c.json({ message: "未登录或账号已停用" }, 401);
  const result = await pool.query(
    `select id, title, deleted_at, purge_after
       from app.conversations
      where user_id = $1 and status = 'deleted'
      order by deleted_at desc`,
    [user.id]
  );
  return c.json({ conversations: result.rows });
});

app.post("/chat/trash/:id/restore", async (c) => {
  const user = await requireUser(c);
  if (!user) return c.json({ message: "未登录或账号已停用" }, 401);
  const conversationId = c.req.param("id");
  if (!/^[0-9a-f-]{36}$/i.test(conversationId)) {
    return c.json({ message: "对话编号无效" }, 400);
  }
  const result = await pool.query(
    `update app.conversations
        set status = 'active', deleted_at = null, purge_after = null, updated_at = now()
      where id = $1 and user_id = $2 and status = 'deleted'
      returning id`,
    [conversationId, user.id]
  );
  if (!result.rows[0]) return c.json({ message: "回收站中没有这份对话" }, 404);
  return c.json({ ok: true });
});

app.delete("/chat/trash", async (c) => {
  const user = await requireUser(c);
  if (!user) return c.json({ message: "未登录或账号已停用" }, 401);
  const result = await pool.query(
    `delete from app.conversations
      where user_id = $1 and status = 'deleted'
      returning id`,
    [user.id]
  );
  return c.json({ deleted: result.rowCount || 0 });
});

app.delete("/chat/trash/:id", async (c) => {
  const user = await requireUser(c);
  if (!user) return c.json({ message: "未登录或账号已停用" }, 401);
  const conversationId = c.req.param("id");
  if (!/^[0-9a-f-]{36}$/i.test(conversationId)) {
    return c.json({ message: "对话编号无效" }, 400);
  }
  const result = await pool.query(
    `delete from app.conversations
      where id = $1 and user_id = $2 and status = 'deleted'
      returning id`,
    [conversationId, user.id]
  );
  if (!result.rows[0]) return c.json({ message: "回收站中没有这份对话" }, 404);
  return c.json({ ok: true });
});

app.get("/chat/conversations/:id/summaries", async (c) => {
  const user = await requireUser(c);
  if (!user) return c.json({ message: "未登录或账号已停用" }, 401);
  const conversationId = c.req.param("id");
  if (!/^[0-9a-f-]{36}$/i.test(conversationId)) {
    return c.json({ message: "对话编号无效" }, 400);
  }
  const result = await pool.query(
    `select s.id, s.version, s.provider_key, s.model_id, s.content_markdown,
            s.tokens_in, s.tokens_out, s.cost_estimated, s.created_at
       from app.summaries s
       join app.conversations c on c.id = s.conversation_id
      where s.conversation_id = $1 and s.user_id = $2 and c.status = 'active'
      order by s.version`,
    [conversationId, user.id]
  );
  return c.json({ summaries: result.rows });
});

app.post("/chat/summaries", async (c) => {
  const user = await requireUser(c);
  if (!user) return c.json({ message: "未登录或账号已停用" }, 401);
  let body: { conversationId?: string } = {};
  try {
    body = await c.req.json<{ conversationId?: string }>();
  } catch {
    body = {};
  }
  const conversationId = body.conversationId || "";
  if (!/^[0-9a-f-]{36}$/i.test(conversationId)) {
    return c.json({ message: "对话编号无效" }, 400);
  }
  const conversation = await pool.query(
    `select id from app.conversations
      where id = $1 and user_id = $2 and status = 'active'`,
    [conversationId, user.id]
  );
  if (!conversation.rows[0]) return c.json({ message: "对话不存在或已删除" }, 404);

  const target = await loadSummaryTarget();
  if (!target) return c.json({ message: "没有可用于总结的 AI 模型" }, 409);
  const history = await loadConversationHistory(conversationId);
  if (!history.length) return c.json({ message: "当前对话还没有可总结的内容" }, 409);
  const transcript = history
    .map((row: any) => {
      const role =
        row.role === "user"
          ? "用户"
          : row.provider_key === "openai"
            ? "ChatGPT"
            : row.provider_key === "gemini"
              ? "Gemini"
              : row.provider_key === "deepseek"
                ? "DeepSeek"
                : row.provider_key === "kimi"
                  ? "Kimi"
                  : row.provider_key === "anthropic"
                    ? "Anthropic"
                    : row.provider_key;
      const attachmentText = Array.isArray(row.attachments)
        ? row.attachments
            .map((attachment: any) =>
              attachment.status === "ok"
                ? `[附件 ${attachment.fileName}]\n${attachment.text || ""}`
                : `[附件 ${attachment.fileName}] 无法读取`
            )
            .join("\n")
        : "";
      return [
        `### ${role}`,
        row.content,
        attachmentText ? `附件内容：\n${attachmentText}` : ""
      ]
        .filter(Boolean)
        .join("\n\n");
    })
    .join("\n\n")
    .slice(0, 100_000);

  try {
    const generated = await callSummaryModel(target, transcript);
    if (!generated.content.trim()) {
      return c.json({ message: "总结模型没有返回内容，请重试" }, 502);
    }
    const versionResult = await pool.query(
      `select coalesce(max(version), 0) + 1 as version
         from app.summaries where conversation_id = $1`,
      [conversationId]
    );
    const version = Number(versionResult.rows[0].version);
    const cost = Number(
      (
        (generated.inputTokens * target.inputPrice +
          generated.outputTokens * target.outputPrice) /
        1_000_000
      ).toFixed(6)
    );
    const inserted = await pool.query(
      `insert into app.summaries
        (conversation_id, user_id, version, provider_key, model_id,
         content_markdown, tokens_in, tokens_out, cost_estimated)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       returning id, version, content_markdown, provider_key, model_id,
                 tokens_in, tokens_out, cost_estimated, created_at`,
      [
        conversationId,
        user.id,
        version,
        target.providerKey,
        target.modelId,
        generated.content.slice(0, 200_000),
        generated.inputTokens,
        generated.outputTokens,
        cost
      ]
    );
    const summary = inserted.rows[0];
    await pool.query(
      `insert into app.usage_records
        (user_id, conversation_id, summary_id, provider_key, model_id, kind,
         tokens_in, tokens_out, cost_estimated)
       values ($1, $2, $3, $4, $5, 'summary', $6, $7, $8)`,
      [
        user.id,
        conversationId,
        summary.id,
        target.providerKey,
        target.modelId,
        generated.inputTokens,
        generated.outputTokens,
        cost
      ]
    );
    return c.json({ summary });
  } catch {
    return c.json({ message: "会议总结生成失败，请稍后重试" }, 502);
  }
});

app.delete("/chat/summaries/:id", async (c) => {
  const user = await requireUser(c);
  if (!user) return c.json({ message: "未登录或账号已停用" }, 401);
  const id = c.req.param("id");
  if (!/^[0-9a-f-]{36}$/i.test(id)) {
    return c.json({ message: "总结编号无效" }, 400);
  }
  const result = await pool.query(
    `delete from app.summaries where id = $1 and user_id = $2 returning id`,
    [id, user.id]
  );
  if (!result.rows[0]) return c.json({ message: "总结不存在或无权删除" }, 404);
  return c.json({ ok: true });
});

app.post("/chat/stream", async (c) => {
  const user = await requireUser(c);
  if (!user) return c.json({ message: "未登录或账号已停用" }, 401);
  let body: {
    content?: string;
    conversationId?: string | null;
    attachments?: IncomingAttachment[];
  };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ message: "消息内容格式不正确" }, 400);
  }
  const content = (body.content || "").trim();
  if (!content) return c.json({ message: "请输入消息内容" }, 400);
  if (content.length > 20_000) return c.json({ message: "单条消息不能超过 2 万字" }, 413);

  try {
    const participants = await loadEnabledParticipants();
    if (!participants.length) {
      return c.json({ message: "管理员尚未启用并配置可用的 AI 模型" }, 409);
    }
    const turn = await createChatTurn(
      user.id,
      content,
      body.conversationId || null,
      participants,
      Array.isArray(body.attachments) ? body.attachments : []
    );
    return streamAssistantTargets(
      c,
      user.id,
      turn.conversationId,
      turn.turnId,
      turn.assistants,
      Array.isArray(body.attachments) ? body.attachments : []
    );
  } catch (error) {
    if (error instanceof ChatRequestError) {
      return c.json({ message: error.message }, error.status as any);
    }
    return c.json({ message: "创建对话失败，请稍后重试" }, 500);
  }
});

app.post("/chat/retry", async (c) => {
  const user = await requireUser(c);
  if (!user) return c.json({ message: "未登录或账号已停用" }, 401);
  let body: { messageId?: string; attachments?: IncomingAttachment[] };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ message: "回答编号格式不正确" }, 400);
  }
  try {
    const retry = await loadRetryTarget(user.id, body.messageId || "");
    await pool.query(
      `update app.messages
          set content = '', status = 'pending', error_message = null,
              tokens_in = 0, tokens_out = 0, cost_estimated = 0, completed_at = null
        where id = $1`,
      [retry.target.messageId]
    );
    return streamAssistantTargets(
      c,
      user.id,
      retry.conversationId,
      retry.turnId,
      [retry.target],
      Array.isArray(body.attachments) ? body.attachments : []
    );
  } catch (error) {
    if (error instanceof ChatRequestError) {
      return c.json({ message: error.message }, error.status as any);
    }
    return c.json({ message: "重试失败，请稍后再试" }, 500);
  }
});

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
  const list = Array.isArray(data.data) ? data.data : Array.isArray(data.models) ? data.models : null;
  if (!list) throw new Error("服务商返回的模型列表格式不正确");
  return [...new Set<string>(list.map((m: any) => (typeof m === "string" ? m : m?.id || m?.name))
    .filter((id: unknown): id is string => typeof id === "string" && Boolean(id.trim())))];
}

function providerModelListKey(key: ProviderKey) {
  return `provider_model_list:${key}`;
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
    const storedList = await pool.query(
      `select value from app.app_settings where key = $1`,
      [providerModelListKey(key)]
    );
    const snapshot = storedList.rows[0]?.value as { models?: string[]; needsRefresh?: boolean } | undefined;
    const visibleModels = Array.isArray(snapshot?.models)
      ? snapshot.models
      : models.rows.map((m: any) => m.model_id);
    const enabledModels = new Set(models.rows.filter((m: any) => m.enabled).map((m: any) => m.model_id));
    result.push({
      key,
      name: PROVIDERS[key].name,
      baseUrl: row.api_base_url,
      configured: row.key_configured,
      enabled: row.enabled,
      models: visibleModels,
      selectedModels: visibleModels.filter((id: string) => enabledModels.has(id)),
      needsRefresh: Boolean(snapshot?.needsRefresh)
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
  let sameKey = false;
  if (row.encrypted_api_key && row.key_nonce) {
    try {
      sameKey = decryptText(Buffer.from(row.encrypted_api_key), Buffer.from(row.key_nonce)) === apiKey;
    } catch {
      // A new key can replace an unreadable old key.
    }
  }
  const enc = encryptText(apiKey);
  const client = await pool.connect();
  try {
    await client.query("begin");
    await client.query(
      `update app.ai_providers
        set encrypted_api_key = $2, key_nonce = $3, key_configured = true, enabled = true, updated_at = now()
      where id = $1`,
      [row.id, enc.cipher, enc.nonce]
    );
    if (!sameKey) {
      await client.query(`update app.ai_models set enabled = false where provider_id = $1`, [row.id]);
      await client.query(
        `insert into app.app_settings (key, value, updated_at) values ($1, $2::jsonb, now())
         on conflict (key) do update set value = excluded.value, updated_at = now()`,
        [providerModelListKey(key), JSON.stringify({ models: [], needsRefresh: true })]
      );
    }
    await client.query("commit");
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
  return c.json({ ok: true, needsRefresh: !sameKey });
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
    const client = await pool.connect();
    let selectedModels: string[] = [];
    try {
      await client.query("begin");
      const current = await client.query(
        `select encrypted_api_key, key_nonce, api_base_url from app.ai_providers where id = $1 for update`,
        [row.id]
      );
      const currentRow = current.rows[0];
      if (!currentRow || !Buffer.from(currentRow.encrypted_api_key).equals(Buffer.from(row.encrypted_api_key)) ||
          !Buffer.from(currentRow.key_nonce || []).equals(Buffer.from(row.key_nonce || [])) ||
          currentRow.api_base_url !== row.api_base_url) {
        throw new Error("密钥或接口地址已变化，请重新拉取");
      }
      await client.query(
        `update app.ai_models set enabled = false where provider_id = $1 and not (model_id = any($2::text[]))`,
        [row.id, ids]
      );
      for (const [order, id] of ids.entries()) {
        await client.query(
          `insert into app.ai_models (provider_id, model_id, display_name, sort_order, enabled)
           values ($1, $2, $2, $3, false)
           on conflict (provider_id, model_id) do update set sort_order = excluded.sort_order`,
          [row.id, id, order]
        );
      }
      await client.query(
        `insert into app.app_settings (key, value, updated_at) values ($1, $2::jsonb, now())
         on conflict (key) do update set value = excluded.value, updated_at = now()`,
        [providerModelListKey(key), JSON.stringify({ models: ids, needsRefresh: false })]
      );
      const enabled = await client.query(
        `select model_id from app.ai_models where provider_id = $1 and enabled = true and model_id = any($2::text[])`,
        [row.id, ids]
      );
      selectedModels = enabled.rows.map((item: any) => item.model_id);
      await client.query("commit");
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally {
      client.release();
    }
    return c.json({ models: ids, selectedModels });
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

app.post("/providers/:key/model-options", async (c) => {
  if (!(await requireAdmin(c))) return c.json({ message: "无权限" }, 403);
  return c.json({ message: "模型已使用默认设置，请刷新页面" }, 410);
});

function shanghaiMonth(value: string | undefined) {
  const parts = new Intl.DateTimeFormat("en", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit"
  }).formatToParts(new Date());
  const year = parts.find((part) => part.type === "year")?.value || "";
  const monthPart = parts.find((part) => part.type === "month")?.value || "";
  const fallback = `${year}-${monthPart}`;
  const month = value || fallback;
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(month) ? month : null;
}

function normalizeManagedUsername(value: unknown) {
  const username = String(value || "").trim();
  if (!username) return { error: "用户名不能为空" as const };
  if (username.length > 50) return { error: "用户名不能超过 50 个字符" as const };
  if (!/^[\p{L}\p{N}_-]+$/u.test(username)) {
    return { error: "用户名只能包含中文、英文、数字、下划线和短横线" as const };
  }
  return { username };
}

function validateManagedPassword(value: unknown, required: boolean) {
  const password = String(value || "");
  if (!password && !required) return { password: "" };
  if (password.length < 8) return { error: "密码最短 8 位" as const };
  if (password.length > 128) return { error: "密码不能超过 128 位" as const };
  return { password };
}

async function writeAdminAudit(
  client: { query: (text: string, values?: unknown[]) => Promise<unknown> },
  actorId: string,
  action: string,
  targetId: string,
  detail: Record<string, unknown> = {}
) {
  await client.query(
    `insert into app.admin_audit_logs (actor_id, action, target_type, target_id, detail)
     values ($1, $2, 'user', $3, $4::jsonb)`,
    [actorId, action, targetId, JSON.stringify(detail)]
  );
}

app.get("/admin/users", async (c) => {
  if (!(await requireAdmin(c))) return c.json({ message: "无权限" }, 403);
  const result = await pool.query(
    `select id, username, role, status, created_at, last_login_at
       from app.app_users
      order by
        case role when 'super_admin' then 0 else 1 end,
        created_at,
        username`
  );
  return c.json({
    users: result.rows.map((row) => ({
      id: row.id,
      username: row.username,
      role: row.role,
      status: row.status,
      createdAt: row.created_at,
      lastLoginAt: row.last_login_at
    }))
  });
});

app.post("/admin/users", async (c) => {
  const admin = await requireAdmin(c);
  if (!admin) return c.json({ message: "无权限" }, 403);
  let body: { username?: string; password?: string };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ message: "用户信息格式不正确" }, 400);
  }
  const usernameResult = normalizeManagedUsername(body.username);
  if ("error" in usernameResult) return c.json({ message: usernameResult.error }, 400);
  const passwordResult = validateManagedPassword(body.password, true);
  if ("error" in passwordResult) return c.json({ message: passwordResult.error }, 400);

  const client = await pool.connect();
  try {
    await client.query("begin");
    const exists = await client.query(
      `select id from app.app_users where lower(username) = lower($1)`,
      [usernameResult.username]
    );
    if (exists.rows[0]) {
      await client.query("rollback");
      return c.json({ message: "用户名已存在" }, 409);
    }
    const created = await client.query(
      `insert into app.app_users
        (username, password_hash, role, status, created_by)
       values ($1, crypt($2, gen_salt('bf', 12)), 'user', 'active', $3)
       returning id, username, role, status, created_at, last_login_at`,
      [usernameResult.username, passwordResult.password, admin.id]
    );
    const user = created.rows[0];
    await writeAdminAudit(client, admin.id, "user_create", user.id, {
      username: user.username
    });
    await client.query("commit");
    return c.json({
      user: {
        id: user.id,
        username: user.username,
        role: user.role,
        status: user.status,
        createdAt: user.created_at,
        lastLoginAt: user.last_login_at
      }
    });
  } catch (error) {
    await client.query("rollback");
    if ((error as { code?: string }).code === "23505") {
      return c.json({ message: "用户名已存在" }, 409);
    }
    return c.json({ message: "新增用户失败" }, 500);
  } finally {
    client.release();
  }
});

app.post("/admin/users/:id/update", async (c) => {
  const admin = await requireAdmin(c);
  if (!admin) return c.json({ message: "无权限" }, 403);
  const id = c.req.param("id");
  if (!/^[0-9a-f-]{36}$/i.test(id)) {
    return c.json({ message: "用户编号无效" }, 400);
  }
  let body: { username?: string; password?: string };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ message: "用户信息格式不正确" }, 400);
  }

  const client = await pool.connect();
  try {
    await client.query("begin");
    const found = await client.query(
      `select id, username, role, status from app.app_users where id = $1 for update`,
      [id]
    );
    const target = found.rows[0];
    if (!target) {
      await client.query("rollback");
      return c.json({ message: "用户不存在" }, 404);
    }

    const hasUsername = Object.prototype.hasOwnProperty.call(body, "username");
    const usernameResult = hasUsername
      ? normalizeManagedUsername(body.username)
      : { username: target.username };
    if ("error" in usernameResult) {
      await client.query("rollback");
      return c.json({ message: usernameResult.error }, 400);
    }
    const passwordResult = validateManagedPassword(body.password, false);
    if ("error" in passwordResult) {
      await client.query("rollback");
      return c.json({ message: passwordResult.error }, 400);
    }

    if (
      target.role === "super_admin" &&
      usernameResult.username.toLowerCase() !== String(target.username).toLowerCase()
    ) {
      await client.query("rollback");
      return c.json({ message: "超级管理员用户名不能修改" }, 403);
    }
    if (
      target.role === "super_admin" &&
      !passwordResult.password
    ) {
      await client.query("rollback");
      return c.json({ message: "超级管理员只能修改密码" }, 400);
    }
    if (!passwordResult.password && usernameResult.username === target.username) {
      await client.query("rollback");
      return c.json({ message: "没有需要保存的修改" }, 400);
    }

    const exists = await client.query(
      `select id from app.app_users
        where lower(username) = lower($1) and id <> $2`,
      [usernameResult.username, id]
    );
    if (exists.rows[0]) {
      await client.query("rollback");
      return c.json({ message: "用户名已存在" }, 409);
    }

    let updated;
    if (passwordResult.password) {
      updated = await client.query(
        `update app.app_users
            set username = $2,
                password_hash = crypt($3, gen_salt('bf', 12)),
                updated_at = now()
          where id = $1
          returning id, username, role, status, created_at, last_login_at`,
        [id, usernameResult.username, passwordResult.password]
      );
      const currentTokenHash = hashToken(bearer(c));
      await client.query(
        `update app.auth_sessions
            set revoked_at = now()
          where user_id = $1
            and revoked_at is null
            and token_hash <> $2`,
        [id, currentTokenHash]
      );
    } else {
      updated = await client.query(
        `update app.app_users
            set username = $2, updated_at = now()
          where id = $1
          returning id, username, role, status, created_at, last_login_at`,
        [id, usernameResult.username]
      );
    }
    const user = updated.rows[0];
    await writeAdminAudit(client, admin.id, "user_update", id, {
      username: user.username,
      passwordChanged: Boolean(passwordResult.password)
    });
    await client.query("commit");
    return c.json({
      user: {
        id: user.id,
        username: user.username,
        role: user.role,
        status: user.status,
        createdAt: user.created_at,
        lastLoginAt: user.last_login_at
      },
      passwordChanged: Boolean(passwordResult.password)
    });
  } catch (error) {
    await client.query("rollback");
    if ((error as { code?: string }).code === "23505") {
      return c.json({ message: "用户名已存在" }, 409);
    }
    return c.json({ message: "更新用户失败" }, 500);
  } finally {
    client.release();
  }
});

app.post("/admin/users/:id/status", async (c) => {
  const admin = await requireAdmin(c);
  if (!admin) return c.json({ message: "无权限" }, 403);
  const id = c.req.param("id");
  if (!/^[0-9a-f-]{36}$/i.test(id)) {
    return c.json({ message: "用户编号无效" }, 400);
  }
  let body: { enabled?: boolean };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ message: "状态格式不正确" }, 400);
  }
  if (typeof body.enabled !== "boolean") {
    return c.json({ message: "状态格式不正确" }, 400);
  }
  const client = await pool.connect();
  try {
    await client.query("begin");
    const found = await client.query(
      `select id, username, role from app.app_users where id = $1 for update`,
      [id]
    );
    const target = found.rows[0];
    if (!target) {
      await client.query("rollback");
      return c.json({ message: "用户不存在" }, 404);
    }
    if (target.role === "super_admin") {
      await client.query("rollback");
      return c.json({ message: "超级管理员账号不能停用" }, 403);
    }
    const status = body.enabled ? "active" : "disabled";
    await client.query(
      `update app.app_users set status = $2, updated_at = now() where id = $1`,
      [id, status]
    );
    if (!body.enabled) {
      await client.query(
        `update app.auth_sessions set revoked_at = now()
          where user_id = $1 and revoked_at is null`,
        [id]
      );
    }
    await writeAdminAudit(client, admin.id, body.enabled ? "user_enable" : "user_disable", id, {
      username: target.username
    });
    await client.query("commit");
    return c.json({ ok: true, status });
  } catch {
    await client.query("rollback");
    return c.json({ message: "修改账号状态失败" }, 500);
  } finally {
    client.release();
  }
});

app.delete("/admin/users/:id", async (c) => {
  const admin = await requireAdmin(c);
  if (!admin) return c.json({ message: "无权限" }, 403);
  const id = c.req.param("id");
  if (!/^[0-9a-f-]{36}$/i.test(id)) {
    return c.json({ message: "用户编号无效" }, 400);
  }
  const client = await pool.connect();
  try {
    await client.query("begin");
    const found = await client.query(
      `select id, username, role from app.app_users where id = $1 for update`,
      [id]
    );
    const target = found.rows[0];
    if (!target) {
      await client.query("rollback");
      return c.json({ message: "用户不存在" }, 404);
    }
    if (target.role === "super_admin") {
      await client.query("rollback");
      return c.json({ message: "超级管理员账号不能删除" }, 403);
    }
    await client.query(`delete from app.app_users where id = $1`, [id]);
    await writeAdminAudit(client, admin.id, "user_delete", id, {
      username: target.username
    });
    await client.query("commit");
    return c.json({ ok: true });
  } catch {
    await client.query("rollback");
    return c.json({ message: "删除用户失败" }, 500);
  } finally {
    client.release();
  }
});

app.get("/admin/usage", async (c) => {
  if (!(await requireAdmin(c))) return c.json({ message: "无权限" }, 403);
  const month = shanghaiMonth(c.req.query("month"));
  if (!month) return c.json({ message: "统计月份格式不正确" }, 400);

  const result = await pool.query(
    `with bounds as (
       select
         ($1::date::timestamp at time zone 'Asia/Shanghai') as start_at,
         (($1::date + interval '1 month')::timestamp at time zone 'Asia/Shanghai') as end_at
     )
     select
       u.provider_key,
       coalesce(p.display_name, u.provider_key) as provider_name,
       u.model_id,
       m.input_price_per_million,
       m.output_price_per_million,
       to_char((u.created_at at time zone 'Asia/Shanghai')::date, 'YYYY-MM-DD') as usage_date,
       sum(u.tokens_in)::bigint as tokens_in,
       sum(u.tokens_out)::bigint as tokens_out,
       sum(
         (u.tokens_in * coalesce(m.input_price_per_million, 0) +
          u.tokens_out * coalesce(m.output_price_per_million, 0)) / 1000000
       )::numeric(18, 6) as cost,
       count(*)::int as calls
     from app.usage_records u
     cross join bounds b
     left join app.ai_providers p on p.provider_key = u.provider_key
     left join app.ai_models m
       on m.provider_id = p.id and m.model_id = u.model_id
     where u.created_at >= b.start_at and u.created_at < b.end_at
     group by
       u.provider_key, p.display_name, u.model_id,
       m.input_price_per_million, m.output_price_per_million,
       (u.created_at at time zone 'Asia/Shanghai')::date
     order by
       case u.provider_key
         when 'openai' then 1
         when 'gemini' then 2
         when 'deepseek' then 3
         when 'kimi' then 4
         when 'anthropic' then 5
         else 99
       end,
       u.model_id,
       usage_date`,
    [`${month}-01`]
  );

  const models = new Map<string, any>();
  for (const row of result.rows) {
    const key = `${row.provider_key}\u0000${row.model_id}`;
    let model = models.get(key);
    if (!model) {
      model = {
        providerKey: row.provider_key,
        providerName: row.provider_name,
        modelId: row.model_id,
        inputPrice:
          row.input_price_per_million === null
            ? null
            : Number(row.input_price_per_million),
        outputPrice:
          row.output_price_per_million === null
            ? null
            : Number(row.output_price_per_million),
        pricingConfigured:
          row.input_price_per_million !== null &&
          row.output_price_per_million !== null,
        days: [],
        tokensIn: 0,
        tokensOut: 0,
        tokens: 0,
        cost: 0,
        calls: 0
      };
      models.set(key, model);
    }
    const tokensIn = Number(row.tokens_in || 0);
    const tokensOut = Number(row.tokens_out || 0);
    const cost = Number(row.cost || 0);
    const calls = Number(row.calls || 0);
    model.days.push({
      date: row.usage_date,
      tokensIn,
      tokensOut,
      tokens: tokensIn + tokensOut,
      cost,
      calls
    });
    model.tokensIn += tokensIn;
    model.tokensOut += tokensOut;
    model.tokens += tokensIn + tokensOut;
    model.cost += cost;
    model.calls += calls;
  }

  const usageModels = [...models.values()].map((model) => ({
    ...model,
    cost: Number(model.cost.toFixed(6))
  }));
  const totals = usageModels.reduce(
    (sum, model) => ({
      tokensIn: sum.tokensIn + model.tokensIn,
      tokensOut: sum.tokensOut + model.tokensOut,
      tokens: sum.tokens + model.tokens,
      cost: sum.cost + model.cost,
      calls: sum.calls + model.calls
    }),
    { tokensIn: 0, tokensOut: 0, tokens: 0, cost: 0, calls: 0 }
  );

  return c.json({
    month,
    timezone: "Asia/Shanghai",
    models: usageModels,
    totals: { ...totals, cost: Number(totals.cost.toFixed(6)) },
    pricingMissingModels: usageModels.filter((model) => !model.pricingConfigured).length
  });
});

app.get("/admin/usage/pricing", async (c) => {
  if (!(await requireAdmin(c))) return c.json({ message: "无权限" }, 403);
  const result = await pool.query(
    `select
       p.provider_key,
       coalesce(p.display_name, p.provider_key) as provider_name,
       m.model_id,
       coalesce(m.display_name, m.model_id) as model_name,
       m.enabled,
       m.input_price_per_million,
       m.output_price_per_million
     from app.ai_models m
     join app.ai_providers p on p.id = m.provider_id
     where p.key_configured = true
     order by
       case p.provider_key
         when 'openai' then 1
         when 'gemini' then 2
         when 'deepseek' then 3
         when 'kimi' then 4
         when 'anthropic' then 5
         else 99
       end,
       m.sort_order,
       m.model_id`
  );
  return c.json({
    models: result.rows.map((row) => ({
      providerKey: row.provider_key,
      providerName: row.provider_name,
      modelId: row.model_id,
      modelName: row.model_name,
      enabled: row.enabled,
      inputPrice:
        row.input_price_per_million === null
          ? null
          : Number(row.input_price_per_million),
      outputPrice:
        row.output_price_per_million === null
          ? null
          : Number(row.output_price_per_million)
    }))
  });
});

app.post("/admin/usage/pricing", async (c) => {
  if (!(await requireAdmin(c))) return c.json({ message: "无权限" }, 403);
  let body: {
    prices?: Array<{
      providerKey?: string;
      modelId?: string;
      inputPrice?: number;
      outputPrice?: number;
    }>;
  };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ message: "价格设置格式不正确" }, 400);
  }
  if (!Array.isArray(body.prices) || !body.prices.length) {
    return c.json({ message: "没有可保存的价格" }, 400);
  }
  if (body.prices.length > 200) {
    return c.json({ message: "一次保存的模型数量过多" }, 400);
  }

  const client = await pool.connect();
  try {
    await client.query("begin");
    let updated = 0;
    for (const item of body.prices) {
      const providerKey = String(item.providerKey || "");
      const modelId = String(item.modelId || "");
      const inputPrice = Number(item.inputPrice);
      const outputPrice = Number(item.outputPrice);
      if (
        !providerKey ||
        !modelId ||
        !Number.isFinite(inputPrice) ||
        !Number.isFinite(outputPrice) ||
        inputPrice < 0 ||
        outputPrice < 0 ||
        inputPrice > 100_000 ||
        outputPrice > 100_000
      ) {
        throw new ChatRequestError(400, "模型价格格式不正确");
      }
      const result = await client.query(
        `update app.ai_models m
            set input_price_per_million = $3,
                output_price_per_million = $4
           from app.ai_providers p
          where m.provider_id = p.id
            and p.provider_key = $1
            and m.model_id = $2`,
        [providerKey, modelId, inputPrice, outputPrice]
      );
      updated += result.rowCount || 0;
    }
    await client.query(
      `update app.usage_records u
          set cost_estimated = round(
            (
              u.tokens_in * coalesce(m.input_price_per_million, 0) +
              u.tokens_out * coalesce(m.output_price_per_million, 0)
            ) / 1000000,
            6
          )
         from app.ai_providers p
         join app.ai_models m on m.provider_id = p.id
        where u.provider_key = p.provider_key
          and u.model_id = m.model_id`
    );
    await client.query(
      `update app.messages msg
          set cost_estimated = round(
            (
              msg.tokens_in * coalesce(m.input_price_per_million, 0) +
              msg.tokens_out * coalesce(m.output_price_per_million, 0)
            ) / 1000000,
            6
          )
         from app.ai_providers p
         join app.ai_models m on m.provider_id = p.id
        where msg.provider_key = p.provider_key
          and msg.model_id = m.model_id`
    );
    await client.query(
      `update app.summaries summary
          set cost_estimated = round(
            (
              summary.tokens_in * coalesce(m.input_price_per_million, 0) +
              summary.tokens_out * coalesce(m.output_price_per_million, 0)
            ) / 1000000,
            6
          )
         from app.ai_providers p
         join app.ai_models m on m.provider_id = p.id
        where summary.provider_key = p.provider_key
          and summary.model_id = m.model_id`
    );
    await client.query("commit");
    return c.json({ ok: true, updated });
  } catch (error) {
    await client.query("rollback");
    if (error instanceof ChatRequestError) {
      return c.json({ message: error.message }, error.status as any);
    }
    return c.json({ message: "价格设置保存失败" }, 500);
  } finally {
    client.release();
  }
});

app.get("/admin/summary-settings", async (c) => {
  if (!(await requireAdmin(c))) return c.json({ message: "无权限" }, 403);
  const [providerResult, settingResult] = await Promise.all([
    pool.query(
      `select
         p.provider_key,
         coalesce(p.display_name, p.provider_key) as provider_name,
         p.key_configured,
         p.enabled,
         m.model_id,
         m.enabled as model_enabled,
         m.sort_order
       from app.ai_providers p
       left join app.ai_models m on m.provider_id = p.id
       order by
         case p.provider_key
           when 'openai' then 1
           when 'gemini' then 2
           when 'deepseek' then 3
           when 'kimi' then 4
           when 'anthropic' then 5
           else 99
         end,
         m.sort_order,
         m.model_id`
    ),
    pool.query(
      `select value from app.app_settings where key = 'summary_model' limit 1`
    )
  ]);
  const providers = new Map<string, any>();
  for (const row of providerResult.rows) {
    let provider = providers.get(row.provider_key);
    if (!provider) {
      provider = {
        key: row.provider_key,
        name: row.provider_name,
        configured: Boolean(row.key_configured),
        enabled: Boolean(row.enabled),
        models: []
      };
      providers.set(row.provider_key, provider);
    }
    if (row.model_id) {
      provider.models.push({
        modelId: row.model_id,
        enabled: Boolean(row.model_enabled)
      });
    }
  }
  const current = settingResult.rows[0]?.value as
    | { providerKey?: string; modelId?: string }
    | undefined;
  return c.json({
    providers: [...providers.values()],
    current: current?.providerKey && current?.modelId
      ? { providerKey: current.providerKey, modelId: current.modelId }
      : null
  });
});

app.post("/admin/summary-settings", async (c) => {
  const admin = await requireAdmin(c);
  if (!admin) return c.json({ message: "无权限" }, 403);
  let body: { providerKey?: string; modelId?: string };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ message: "小秘书设置格式不正确" }, 400);
  }
  const providerKey = String(body.providerKey || "");
  const modelId = String(body.modelId || "");
  if (!providerKey || !modelId) {
    return c.json({ message: "请选择服务商和模型" }, 400);
  }
  const usable = await pool.query(
    `select 1
       from app.ai_providers p
       join app.ai_models m on m.provider_id = p.id
      where p.provider_key = $1
        and m.model_id = $2
        and p.key_configured = true
        and p.enabled = true
        and m.enabled = true
      limit 1`,
    [providerKey, modelId]
  );
  if (!usable.rows[0]) {
    return c.json({ message: "所选服务商或模型当前不可用，请先在密钥配置中启用" }, 400);
  }
  await pool.query(
    `insert into app.app_settings (key, value, updated_by, updated_at)
     values ('summary_model', $1::jsonb, $2, now())
     on conflict (key) do update
       set value = excluded.value,
           updated_by = excluded.updated_by,
           updated_at = now()`,
    [JSON.stringify({ providerKey, modelId }), admin.id]
  );
  return c.json({ ok: true, providerKey, modelId });
});

export default app;
