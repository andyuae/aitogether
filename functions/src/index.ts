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
  inputPrice: number;
  outputPrice: number;
}

interface StreamTarget extends ChatParticipant {
  messageId: string;
}

interface ChatMessage {
  role: "user" | "assistant";
  content: string;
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
    inputPrice: Number(row.input_price_per_million || 0),
    outputPrice: Number(row.output_price_per_million || 0)
  };
}

async function loadEnabledParticipants() {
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
      order by p.created_at, p.provider_key, m.sort_order, m.model_id`
  );
  return result.rows
    .filter((row: any) => safeProvider(row.provider_key))
    .map(mapParticipant);
}

async function loadRetryTarget(userId: string, messageId: string) {
  if (!/^[0-9a-f-]{36}$/i.test(messageId)) {
    throw new ChatRequestError(400, "回答编号无效");
  }
  const result = await pool.query(
    `select m.id as message_id, m.conversation_id, m.provider_key, m.model_id,
            p.display_name, p.api_base_url, p.encrypted_api_key, p.key_nonce,
            am.input_price_per_million, am.output_price_per_million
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
  participants: ChatParticipant[]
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
    `select role, provider_key, model_id, content, turn_id, created_at
       from (
         select role, provider_key, model_id, content, turn_id, created_at
           from app.messages
          where conversation_id = $1
            and content <> ''
            and (role = 'user' or (role = 'assistant' and status = 'completed'))
          order by created_at desc
          limit 80
       ) recent
      order by created_at`,
    [conversationId]
  );
  return result.rows;
}

function messagesForParticipant(history: any[], target: ChatParticipant): ChatMessage[] {
  const messages = history
    .filter(
      (row) =>
        row.role === "user" ||
        (row.role === "assistant" &&
          row.provider_key === target.providerKey &&
          row.model_id === target.modelId)
    )
    .map((row) => ({ role: row.role as "user" | "assistant", content: row.content as string }));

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

function estimateTokens(text: string) {
  const cjk = (text.match(/[\u3400-\u9fff]/g) || []).length;
  const other = text.replace(/[\u3400-\u9fff]/g, "").length;
  return Math.max(1, Math.ceil(cjk + other / 4));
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
        content:
          "你是一名严谨、直接的 AI 助手。请使用与用户相同的语言回答，并使用清晰的 Markdown 排版。"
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

async function callAnthropic(
  target: ChatParticipant,
  messages: ChatMessage[],
  signal: AbortSignal,
  onDelta: (text: string) => Promise<void>
) {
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
      stream: true,
      system:
        "你是一名严谨、直接的 AI 助手。请使用与用户相同的语言回答，并使用清晰的 Markdown 排版。",
      messages
    }),
    signal
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);

  let content = "";
  let inputTokens = 0;
  let outputTokens = 0;
  await readUpstreamSse(response.body, async (_eventName, data) => {
    const parsed = JSON.parse(data);
    if (parsed.type === "message_start") {
      inputTokens = Number(parsed.message?.usage?.input_tokens || inputTokens);
      outputTokens = Number(parsed.message?.usage?.output_tokens || outputTokens);
    }
    if (parsed.type === "message_delta") {
      outputTokens = Number(parsed.usage?.output_tokens || outputTokens);
    }
    if (parsed.type === "content_block_delta" && parsed.delta?.type === "text_delta") {
      const delta = String(parsed.delta.text || "");
      if (delta) {
        content += delta;
        await onDelta(delta);
      }
    }
  });
  return { content, inputTokens, outputTokens };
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
  targets: StreamTarget[]
) {
  return streamSSE(c, async (stream) => {
    let writeQueue = Promise.resolve();
    let closed = false;
    const controllers = new Map<string, AbortController>();
    stream.onAbort(() => {
      closed = true;
      for (const controller of controllers.values()) controller.abort();
    });
    const send = (event: string, payload: unknown) => {
      if (closed) return Promise.resolve();
      writeQueue = writeQueue
        .then(() => stream.writeSSE({ event, data: JSON.stringify(payload) }))
        .catch(() => {
          closed = true;
        });
      return writeQueue;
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

    await Promise.all(
      targets.map(async (target) => {
        const controller = new AbortController();
        controllers.set(target.messageId, controller);
        const timeout = setTimeout(() => controller.abort(), 180_000);
        let content = "";
        let inputTokens = 0;
        let outputTokens = 0;
        try {
          const messages = messagesForParticipant(history, target);
          const onDelta = async (delta: string) => {
            content += delta;
            await send("delta", {
              messageId: target.messageId,
              providerKey: target.providerKey,
              modelId: target.modelId,
              text: delta
            });
          };
          const result =
            target.protocol === "anthropic"
              ? await callAnthropic(target, messages, controller.signal, onDelta)
              : await callOpenAICompatible(target, messages, controller.signal, onDelta);
          if (!result.content.trim()) throw new Error("AI_EMPTY_RESPONSE");
          content = result.content || content;
          inputTokens =
            result.inputTokens || estimateTokens(messages.map((m) => m.content).join("\n"));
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

app.post("/chat/stream", async (c) => {
  const user = await requireUser(c);
  if (!user) return c.json({ message: "未登录或账号已停用" }, 401);
  let body: { content?: string; conversationId?: string | null };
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
      participants
    );
    return streamAssistantTargets(
      c,
      user.id,
      turn.conversationId,
      turn.turnId,
      turn.assistants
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
  let body: { messageId?: string };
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
      crypto.randomUUID(),
      [retry.target]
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
