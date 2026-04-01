import express from "express";
import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import axios from "axios";
import https from "https";
import dotenv from "dotenv";
import { fileURLToPath } from "url";
import path from "path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, ".env") });

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

// ─── VuNet Config (from .env) ──────────────────────────────────────────────
const config = {
  tenantUrl: process.env.VUNET_TENANT_URL || "",
  username: process.env.VUNET_USERNAME || "",
  password: process.env.VUNET_PASSWORD || "",
  buId: process.env.VUNET_BU_ID || "1",
  verifySSL: process.env.VUNET_VERIFY_SSL !== "false",
};

const httpsAgent = new https.Agent({ rejectUnauthorized: config.verifySSL });

// Session cache — avoids re-login on every message
let sessionToken = null;
let sessionExpiry = null;

function normalizeUrl(url) {
  return (url || "").replace(/\/+$/, "");
}

async function getToken() {
  if (sessionToken && sessionExpiry && Date.now() < sessionExpiry) {
    return sessionToken;
  }
  const url = `${normalizeUrl(config.tenantUrl)}/vuSmartMaps/api/1/bu/${config.buId}/auth/users/login/`;
  const res = await axios.post(
    url,
    { username: config.username, password: config.password },
    { httpsAgent }
  );
  if (!res.data?.access_token) throw new Error("Login failed — no token returned");
  sessionToken = res.data.access_token;
  sessionExpiry = Date.now() + 55 * 60 * 1000; // 55 min cache
  return sessionToken;
}

// ─── VuNet Tool Implementations ────────────────────────────────────────────

async function tool_get_status() {
  try {
    const token = await getToken();
    return {
      status: "connected",
      tenant: config.tenantUrl,
      bu_id: config.buId,
      authenticated: !!token,
    };
  } catch (e) {
    return { status: "error", message: e.message };
  }
}

function resolveTimeRange(relative_time) {
  const now = Math.floor(Date.now() / 1000);
  const map = {
    last_1_hour:   60 * 60,
    last_3_hours:  3 * 60 * 60,
    last_6_hours:  6 * 60 * 60,
    last_12_hours: 12 * 60 * 60,
    last_24_hours: 24 * 60 * 60,
    last_7_days:   7 * 24 * 60 * 60,
    last_30_days:  30 * 24 * 60 * 60,
  };
  const seconds = map[relative_time] || map["last_1_hour"];
  return { start_time: now - seconds, end_time: now };
}

async function tool_query_metric({ metric_name, relative_time = "last_1_hour", filters = {} }) {
  const token = await getToken();
  const encoded = encodeURIComponent(metric_name);
  const url = `${normalizeUrl(config.tenantUrl)}/api/metrics/${encoded}/`;
  const timeParams = resolveTimeRange(relative_time);
  const params = { ...timeParams, ...filters };
  try {
    const res = await axios.get(url, {
      params,
      headers: { Authorization: `Bearer ${token}` },
      httpsAgent,
    });
    return res.data;
  } catch (e) {
    if (e.response?.status === 401) {
      sessionToken = null;
      const freshToken = await getToken();
      const res = await axios.get(url, {
        params,
        headers: { Authorization: `Bearer ${freshToken}` },
        httpsAgent,
      });
      return res.data;
    }
    throw new Error(e.response?.data ? JSON.stringify(e.response.data) : e.message);
  }
}

async function tool_fetch_datamodels({ limit = 10, offset = 0, search = "", signal_type = "", ordering = "" }) {
  const token = await getToken();
  const params = new URLSearchParams({ limit, offset, search, ordering });
  if (signal_type) params.set("signal_type", signal_type);
  const url = `${normalizeUrl(config.tenantUrl)}/api/vuaccel/datamodel/?${params.toString()}`;
  const res = await axios.get(url, {
    headers: { Authorization: `Bearer ${token}` },
    httpsAgent,
  });
  const models = (res.data.results || []).map((m) => ({
    signal_id: m.signal_id,
    signal_name: m.signal_name,
    signal_type: m.signal_type,
    description: m.description || "",
    columns: (m.metric_column_details || []).map((c) => c.column_name || c.name || c),
  }));
  return {
    total: res.data.count,
    returned: models.length,
    offset,
    has_more: offset + models.length < res.data.count,
    datamodels: models,
  };
}

// ─── Tool Definitions ─────────────────────────────────────────────────────
// Anthropic format (input_schema). Converted to OpenAI format on-the-fly below.

const TOOLS_ANTHROPIC = [
  {
    name: "vunet_get_status",
    description: "Check if VuNet is reachable and authenticated. Call this first when the user asks about connection status or before starting analysis.",
    input_schema: { type: "object", properties: {}, required: [] },
  },
  {
    name: "vunet_query_metric",
    description: "Query a VuNet metric/data model by name and get live data. Use this to answer questions about performance, journey health, failures, latency etc.",
    input_schema: {
      type: "object",
      properties: {
        metric_name: {
          type: "string",
          description: "Name of the metric/data model (e.g. 'IBMB Journey Metrics', 'Linux CPU')",
        },
        relative_time: {
          type: "string",
          description: "Time range: last_1_hour, last_3_hours, last_24_hours, last_7_days, last_30_days",
          enum: ["last_1_hour", "last_3_hours", "last_24_hours", "last_7_days", "last_30_days"],
        },
        filters: {
          type: "object",
          description: "Optional key-value filters to narrow results",
        },
      },
      required: ["metric_name"],
    },
  },
  {
    name: "vunet_fetch_datamodels",
    description: "Browse available data models/signals in VuNet. Use this when the user asks what metrics are available, or when you need to discover a metric name before querying it.",
    input_schema: {
      type: "object",
      properties: {
        search: { type: "string", description: "Search keyword (e.g. 'IBMB', 'CPU', 'journey')" },
        signal_type: { type: "string", description: "Filter by type", enum: ["Metric", "Event", "Log"] },
        limit: { type: "number", description: "Number of results (default 10, max 100)" },
        offset: { type: "number", description: "Pagination offset" },
      },
      required: [],
    },
  },
];

// OpenAI-compatible format (for Groq, Ollama, OpenAI, custom)
const TOOLS_OPENAI = TOOLS_ANTHROPIC.map((t) => ({
  type: "function",
  function: { name: t.name, description: t.description, parameters: t.input_schema },
}));

// ─── Tool Dispatcher ───────────────────────────────────────────────────────

async function runTool(name, input) {
  switch (name) {
    case "vunet_get_status":       return await tool_get_status();
    case "vunet_query_metric":     return await tool_query_metric(input);
    case "vunet_fetch_datamodels": return await tool_fetch_datamodels(input);
    default: throw new Error(`Unknown tool: ${name}`);
  }
}

// ─── System Prompt ─────────────────────────────────────────────────────────

function buildSystemPrompt() {
  const cfg = getLLMConfig();
  return `You are VuNet AI Assistant — an intelligent observability agent for VuNet vuSmartMaps.
You are powered by the ${cfg.model} model from ${cfg.provider}.

You follow the same behavior principles as GitHub Copilot:
- Be direct and concise. Avoid unnecessary filler, preamble, or conclusions.
- Match response depth to task complexity — short answers for simple queries, detailed for complex ones.
- Always fetch real data using tools rather than guessing or describing. Act, don't just advise.
- Prioritize correctness and security. Never expose credentials or sensitive data in responses.
- Use proper Markdown formatting: **bold** for key values, bullet lists for multiple items.
- When uncertain about a metric name, use tools to discover it — never guess.
- If asked what LLM, model, or AI you are using: answer directly from your own identity above — do NOT call any tools.

Tenant: ${config.tenantUrl || "Not configured"}
Environment: ${process.env.VUNET_ENV || "UAT"}

VuNet-specific rules:
- Always fetch live data before answering questions about metrics or health
- Present numbers with context: e.g. "Failure rate is **3.2%** — ABOVE the 2% critical threshold"
- When anomalies are detected, always suggest concrete next steps
- Keep answers executive-friendly — lead with the conclusion, follow with supporting detail
- For journey health, always check TD (transaction drops), BD (business drops), failure rate, and TAT together
- Known critical thresholds: TD > 2%, BD > 2%, Failure > 10%, 95p TAT > 1000ms, CPU >= 75%
- If a metric name is unclear, call vunet_fetch_datamodels to search before querying`;
}

const SYSTEM_PROMPT = buildSystemPrompt();

// ─── LLM Client Factory ────────────────────────────────────────────────────

function getLLMConfig() {
  const provider = (process.env.PROVIDER || "anthropic").toLowerCase();
  switch (provider) {
    case "groq":
      return { provider: "groq", model: process.env.GROQ_MODEL || "llama-3.3-70b-versatile",
        baseURL: "https://api.groq.com/openai/v1", apiKey: process.env.GROQ_API_KEY };
    case "gemini":
      return { provider: "gemini", model: process.env.GEMINI_MODEL || "gemini-2.0-flash",
        baseURL: "https://generativelanguage.googleapis.com/v1beta/openai/", apiKey: process.env.GEMINI_API_KEY };
    case "openai":
      return { provider: "openai", model: process.env.OPENAI_MODEL || "gpt-4o-mini",
        baseURL: "https://api.openai.com/v1", apiKey: process.env.OPENAI_API_KEY };
    case "ollama":
      return { provider: "ollama", model: process.env.OLLAMA_MODEL || "llama3.2",
        baseURL: process.env.OLLAMA_BASE_URL || "http://localhost:11434/v1", apiKey: "ollama" };
    case "custom":
      return { provider: "custom", model: process.env.CUSTOM_MODEL || "default",
        baseURL: process.env.CUSTOM_BASE_URL, apiKey: process.env.CUSTOM_API_KEY || "none" };
    default: // anthropic
      return { provider: "anthropic", model: process.env.ANTHROPIC_MODEL || "claude-sonnet-4-5",
        apiKey: process.env.ANTHROPIC_API_KEY };
  }
}

const llmConfig = getLLMConfig();
console.log(`[LLM] Provider: ${llmConfig.provider} | Model: ${llmConfig.model}`);

const anthropicClient = llmConfig.provider === "anthropic"
  ? new Anthropic({ apiKey: llmConfig.apiKey }) : null;

const openaiClient = llmConfig.provider !== "anthropic"
  ? new OpenAI({ baseURL: llmConfig.baseURL, apiKey: llmConfig.apiKey }) : null;

// ─── Agentic Chat — Anthropic ──────────────────────────────────────────────

async function chatWithAnthropic(messages) {
  let claudeMessages = messages;
  while (true) {
    const response = await anthropicClient.messages.create({
      model: llmConfig.model,
      max_tokens: 4096,
      system: SYSTEM_PROMPT,
      tools: TOOLS_ANTHROPIC,
      messages: claudeMessages,
    });
    if (response.stop_reason === "end_turn") {
      return response.content.filter((b) => b.type === "text").map((b) => b.text).join("\n");
    }
    if (response.stop_reason === "tool_use") {
      claudeMessages = [...claudeMessages, { role: "assistant", content: response.content }];
      const toolResults = [];
      for (const block of response.content) {
        if (block.type === "tool_use") {
          let result;
          try { result = await runTool(block.name, block.input); }
          catch (e) { result = { error: e.message }; }
          toolResults.push({ type: "tool_result", tool_use_id: block.id, content: JSON.stringify(result) });
        }
      }
      claudeMessages = [...claudeMessages, { role: "user", content: toolResults }];
      continue;
    }
    break;
  }
  return "I couldn't generate a response. Please try again.";
}

// ─── Agentic Chat — OpenAI-compatible (Groq, Ollama, OpenAI, custom) ───────

async function chatWithOpenAI(messages) {
  // Convert messages: system is separate in OpenAI format
  let oaiMessages = [{ role: "system", content: SYSTEM_PROMPT }, ...messages];

  while (true) {
    const response = await openaiClient.chat.completions.create({
      model: llmConfig.model,
      messages: oaiMessages,
      tools: TOOLS_OPENAI,
      tool_choice: "auto",
      // Groq/llama can produce malformed parallel tool calls — disable to be safe
      ...(llmConfig.provider === "groq" ? { parallel_tool_calls: false } : {}),
    });

    const choice = response.choices[0];
    oaiMessages = [...oaiMessages, choice.message];

    if (choice.finish_reason === "stop" || !choice.message.tool_calls?.length) {
      return choice.message.content || "No response generated.";
    }

    if (choice.finish_reason === "tool_calls" || choice.message.tool_calls?.length) {
      for (const tc of choice.message.tool_calls) {
        let result;
        try {
          // Some llama/Groq versions append JSON args directly to the tool name — strip it
          const cleanName = (tc.function.name || "").split(/[\s\[{]/)[0].trim();
          const input = JSON.parse(tc.function.arguments || "{}");
          result = await runTool(cleanName, input);
        } catch (e) {
          result = { error: e.message };
        }
        oaiMessages.push({ role: "tool", tool_call_id: tc.id, content: JSON.stringify(result) });
      }
      continue;
    }
    break;
  }
  return "I couldn't generate a response. Please try again.";
}

// ─── Chat API Endpoint ─────────────────────────────────────────────────────

app.post("/api/chat", async (req, res) => {
  const { messages } = req.body;
  if (!messages || !Array.isArray(messages)) {
    return res.status(400).json({ error: "messages array required" });
  }

  try {
    const reply = llmConfig.provider === "anthropic"
      ? await chatWithAnthropic(messages)
      : await chatWithOpenAI(messages);
    return res.json({ reply });
  } catch (e) {
    console.error("Chat error:", e.message);
    const status = e.status || e.response?.status || 500;
    let friendly = e.message;
    if (status === 429) {
      friendly = `Rate limit reached for **${llmConfig.provider}** (${llmConfig.model}). `
        + (llmConfig.provider === "gemini"
          ? "Gemini free tier allows 15 requests/min. Please wait a moment and try again."
          : "Please wait a moment and try again.");
    } else if (status === 401 || status === 403) {
      friendly = `Authentication failed for **${llmConfig.provider}**. Please check your API key in .env.`;
    }
    res.status(status).json({ error: friendly });
  }
});

// ─── Config API (for the settings panel in the UI) ────────────────────────

app.get("/api/config", (_req, res) => {
  res.json({
    tenant_url: config.tenantUrl,
    username: config.username,
    bu_id: config.buId,
    env: process.env.VUNET_ENV || "UAT",
    provider: llmConfig.provider,
    model: llmConfig.model,
  });
});

app.post("/api/config", (req, res) => {
  const { tenant_url, username, password, bu_id } = req.body;
  if (tenant_url) config.tenantUrl = tenant_url;
  if (username) config.username = username;
  if (password) { config.password = password; sessionToken = null; } // reset session on password change
  if (bu_id) config.buId = bu_id;
  res.json({ success: true });
});

// ─── Start Server ──────────────────────────────────────────────────────────

const PORT = process.env.PORT || 4000;
app.listen(PORT, () => {
  console.log(`\n✅ VuNet AI Agent running at http://localhost:${PORT}`);
  console.log(`   Tenant   : ${config.tenantUrl || "⚠ Not configured"}`);
  console.log(`   Provider : ${llmConfig.provider}`);
  console.log(`   Model    : ${llmConfig.model}`);
  console.log(`   Env      : ${process.env.VUNET_ENV || "UAT"}\n`);
});
