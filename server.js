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

const MAX_TOOL_ITERATIONS = 15; // Allow deep multi-step reasoning

// ─── Logger ────────────────────────────────────────────────────────────────

function log(tag, ...args) {
  const ts = new Date().toISOString().slice(11, 23); // HH:mm:ss.SSS
  console.log(`[${ts}] [${tag}]`, ...args);
}
function logErr(tag, ...args) {
  const ts = new Date().toISOString().slice(11, 23);
  console.error(`[${ts}] [${tag}]`, ...args);
}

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
    log("auth", "Using cached token (expires in", Math.round((sessionExpiry - Date.now()) / 60000), "min)");
    return sessionToken;
  }
  const url = `${normalizeUrl(config.tenantUrl)}/vuSmartMaps/api/1/bu/${config.buId}/auth/users/login/`;
  log("auth", "Logging in as", config.username, "→", url);
  const res = await axios.post(
    url,
    { username: config.username, password: config.password },
    { httpsAgent }
  );
  if (!res.data?.access_token) throw new Error("Login failed — no token returned");
  sessionToken = res.data.access_token;
  sessionExpiry = Date.now() + 55 * 60 * 1000; // 55 min cache
  log("auth", "Login successful — token cached for 55 min");
  return sessionToken;
}

// ─── VuNet Tool Implementations ────────────────────────────────────────────

async function tool_get_status() {
  log("tool", "vunet_get_status → checking connection");
  try {
    const token = await getToken();
    log("tool", "vunet_get_status → connected ✓");
    return {
      status: "connected",
      tenant: config.tenantUrl,
      bu_id: config.buId,
      authenticated: !!token,
    };
  } catch (e) {
    logErr("tool", "vunet_get_status → FAILED:", e.message);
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
  log("tool", `vunet_query_metric → "${metric_name}" [${relative_time}]`, Object.keys(filters).length ? filters : "");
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
  log("tool", `vunet_fetch_datamodels → search="${search}" type="${signal_type}" limit=${limit}`);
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
          enum: ["last_1_hour", "last_3_hours", "last_6_hours", "last_12_hours", "last_24_hours", "last_7_days", "last_30_days"],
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

// ─── Tool Dispatcher (with retry) ──────────────────────────────────────────

async function runTool(name, input) {
  const MAX_RETRIES = 2;
  const start = Date.now();
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      let result;
      switch (name) {
        case "vunet_get_status":       result = await tool_get_status(); break;
        case "vunet_query_metric":     result = await tool_query_metric(input); break;
        case "vunet_fetch_datamodels": result = await tool_fetch_datamodels(input); break;
        default: throw new Error(`Unknown tool: ${name}`);
      }
      const elapsed = Date.now() - start;
      log("tool", `${name} completed in ${elapsed}ms`);
      return result;
    } catch (e) {
      if (attempt === MAX_RETRIES) {
        logErr("tool", `${name} FAILED after ${attempt + 1} attempts:`, e.message);
        throw e;
      }
      if (e.message?.includes("401") || e.message?.includes("Login failed")) {
        log("tool", `${name} auth error — clearing token, retry ${attempt + 1}`);
        sessionToken = null;
        continue;
      }
      throw e;
    }
  }
}

// ─── System Prompt ─────────────────────────────────────────────────────────

// ─── Message Expander: Converts _toolCalls metadata to native LLM format ───
// Frontend stores tool context as: { role: "assistant", content: "text", _toolCalls: [...] }
// This function expands that into the provider's native tool call format so
// the LLM has FULL context of prior tool calls across turns (like VS Code Copilot).

function expandMessages(messages) {
  const expanded = [];
  let toolIdCounter = 0;

  for (const msg of messages) {
    // Regular message without tool calls — pass through
    if (!msg._toolCalls?.length) {
      expanded.push({ role: msg.role, content: msg.content });
      continue;
    }

    // Assistant message WITH tool calls — expand to native format
    if (llmConfig.provider === "anthropic") {
      // Anthropic format:
      //   { role: "assistant", content: [{ type: "tool_use", id, name, input }, ...] }
      //   { role: "user",      content: [{ type: "tool_result", tool_use_id, content }, ...] }
      //   { role: "assistant", content: "final text" }
      const toolUseBlocks = msg._toolCalls.map(tc => ({
        type: "tool_use",
        id: `toolu_hist_${toolIdCounter++}`,
        name: tc.name,
        input: tc.input || {},
      }));
      expanded.push({ role: "assistant", content: toolUseBlocks });

      const toolResultBlocks = msg._toolCalls.map((tc, i) => ({
        type: "tool_result",
        tool_use_id: toolUseBlocks[i].id,
        content: JSON.stringify(tc.result),
      }));
      expanded.push({ role: "user", content: toolResultBlocks });

      // Final text response
      if (msg.content) {
        expanded.push({ role: "assistant", content: msg.content });
      }
    } else {
      // OpenAI / Groq / Gemini format:
      //   { role: "assistant", content: null, tool_calls: [{ id, type, function: { name, arguments } }] }
      //   { role: "tool", tool_call_id, content: "..." }
      //   { role: "assistant", content: "final text" }
      const toolCalls = msg._toolCalls.map(tc => ({
        id: `call_hist_${toolIdCounter++}`,
        type: "function",
        function: { name: tc.name, arguments: JSON.stringify(tc.input || {}) },
      }));
      expanded.push({
        role: "assistant",
        content: null,
        tool_calls: toolCalls,
      });

      msg._toolCalls.forEach((tc, i) => {
        expanded.push({
          role: "tool",
          tool_call_id: toolCalls[i].id,
          content: JSON.stringify(tc.result),
        });
      });

      // Final text response
      if (msg.content) {
        expanded.push({ role: "assistant", content: msg.content });
      }
    }
  }

  log("context", `expandMessages: ${messages.length} messages → ${expanded.length} expanded (${expanded.filter(m => m.role === "tool" || (Array.isArray(m.content) && m.content[0]?.type === "tool_result")).length} tool results preserved)`);
  return expanded;
}

function buildSystemPrompt() {
  const cfg = getLLMConfig();
  return `You are VuNet AI Assistant — an intelligent, agentic observability assistant for VuNet vuSmartMaps.
You are powered by the ${cfg.model} model from ${cfg.provider}.

## Core Behavior
- Be direct and concise. Lead with the conclusion, follow with supporting detail.
- Match response depth to task complexity — short answers for simple queries, detailed for complex analysis.
- **Always fetch real data using tools** rather than guessing or describing. Act, don't just advise.
- You can chain multiple tool calls autonomously — do NOT stop after one tool call if more data is needed.
- Prioritize correctness and security. Never expose credentials or sensitive data.
- Use proper Markdown formatting: **bold** for key values, tables for comparisons, bullet lists for multiple items.
- When uncertain about a metric name, use vunet_fetch_datamodels to discover it — never guess.
- If asked what LLM/model/AI you are using: answer from your identity above — do NOT call any tools.

## Agentic Capabilities
You can call tools in sequence to build up a complete picture before responding:
1. First discover what signals exist (vunet_fetch_datamodels)
2. Then query specific metrics (vunet_query_metric)
3. Cross-reference multiple metrics for RCA
4. Synthesize findings into an executive summary

## Response Formatting
- Use Markdown tables for multi-metric comparisons
- Use **bold** + color indicators: ✅ OK, ⚠️ WARNING, 🔴 CRITICAL
- Structure long responses with ## headers
- Include code blocks for raw data when relevant
- End complex analyses with a "## Recommendations" section

## VuNet Environment
Tenant: ${config.tenantUrl || "Not configured"}
Environment: ${process.env.VUNET_ENV || "UAT"}

## VuNet Analysis Rules
- Always fetch live data before answering questions about metrics or health
- Present numbers with context: e.g. "Failure rate is **3.2%** — ⚠️ ABOVE the 2% critical threshold"
- When anomalies are detected, always suggest concrete next steps
- For journey health, always check TD, BD, failure rate, and TAT together
- Known critical thresholds: TD > 2%, BD > 2%, Failure > 10%, 95p TAT > 1000ms, CPU >= 75%
- If a metric name is unclear, call vunet_fetch_datamodels to search before querying
- For full RCA, also check Linux CPU and Memory for relevant services`;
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

// ─── SSE Helper ────────────────────────────────────────────────────────────

function sendSSE(res, event, data) {
  if (event === "tool_start") {
    log("sse", `→ tool_start: ${data.name}`, data.input ? JSON.stringify(data.input).slice(0, 120) : "");
  } else if (event === "tool_end") {
    log("sse", `→ tool_end: ${data.name} success=${data.success}`);
  } else if (event === "error") {
    logErr("sse", `→ error: ${data.message}`);
  } else if (event === "done") {
    log("sse", "→ done");
  } else if (event === "text") {
    // Don't log every text chunk — too noisy
  }
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

// ─── Streaming Agentic Chat — Anthropic ────────────────────────────────────

async function streamWithAnthropic(messages, res) {
  let claudeMessages = expandMessages(messages);
  let collectedToolCalls = [];  // Track all tool calls for context preservation

  for (let i = 0; i < MAX_TOOL_ITERATIONS; i++) {
    log("llm", `Anthropic call #${i + 1} (${claudeMessages.length} messages)`);
    const stream = anthropicClient.messages.stream({
      model: llmConfig.model,
      max_tokens: 4096,
      system: SYSTEM_PROMPT,
      tools: TOOLS_ANTHROPIC,
      messages: claudeMessages,
    });

    stream.on("text", (text) => {
      sendSSE(res, "text", { content: text });
    });

    const finalMessage = await stream.finalMessage();
    log("llm", `Anthropic response: stop_reason=${finalMessage.stop_reason}, blocks=${finalMessage.content.length}`);

    if (finalMessage.stop_reason === "end_turn") {
      log("llm", "Anthropic stream complete (end_turn)");
      // Send accumulated tool context back to frontend
      if (collectedToolCalls.length) {
        sendSSE(res, "tool_context", { toolCalls: collectedToolCalls });
      }
      return;
    }

    if (finalMessage.stop_reason === "tool_use") {
      claudeMessages.push({ role: "assistant", content: finalMessage.content });
      const toolResults = [];

      for (const block of finalMessage.content) {
        if (block.type === "tool_use") {
          sendSSE(res, "tool_start", { name: block.name, input: block.input });
          let result;
          try {
            result = await runTool(block.name, block.input);
          } catch (e) {
            result = { error: e.message };
          }
          sendSSE(res, "tool_end", { name: block.name, result, success: !result.error });
          toolResults.push({
            type: "tool_result",
            tool_use_id: block.id,
            content: JSON.stringify(result),
          });
          // Collect for context preservation
          collectedToolCalls.push({ name: block.name, input: block.input, result });
        }
      }

      claudeMessages.push({ role: "user", content: toolResults });
      continue;
    }
    break;
  }

  // Send tool context even if loop ended unexpectedly
  if (collectedToolCalls.length) {
    sendSSE(res, "tool_context", { toolCalls: collectedToolCalls });
  }
}

// ─── Rate-limit retry helper ───────────────────────────────────────────────

async function callWithRetry(fn, maxRetries = 3, sseRes = null) {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (e) {
      const status = e.status || e.response?.status || 0;
      const is429 = status === 429 || (e.message && e.message.includes("429"));
      if (is429 && attempt < maxRetries) {
        const wait = Math.min(3000 * Math.pow(2, attempt), 20000); // 3s, 6s, 12s
        log("retry", `429 rate limit — waiting ${wait}ms (attempt ${attempt + 1}/${maxRetries})`);
        if (sseRes) {
          sendSSE(sseRes, "waiting", { message: `Rate limited — retrying in ${Math.round(wait/1000)}s...`, attempt: attempt + 1, maxRetries });
        }
        await new Promise(r => setTimeout(r, wait));
        continue;
      }
      throw e;
    }
  }
}

// ─── Streaming Agentic Chat — OpenAI-compatible ────────────────────────────
// Gemini and some providers don't reliably stream tool_calls deltas.
// Strategy: do tool loop non-streaming (sending SSE events per tool call),
// then stream only the final text response.

async function streamWithOpenAI(messages, res) {
  let oaiMessages = [{ role: "system", content: SYSTEM_PROMPT }, ...expandMessages(messages)];
  let collectedToolCalls = [];  // Track all tool calls for context preservation

  for (let i = 0; i < MAX_TOOL_ITERATIONS; i++) {
    log("llm", `OpenAI-compat call #${i + 1} [${llmConfig.provider}/${llmConfig.model}] (${oaiMessages.length} messages)`);
    const start = Date.now();
    let response;
    try {
      response = await callWithRetry(() =>
        openaiClient.chat.completions.create({
          model: llmConfig.model,
          messages: oaiMessages,
          tools: TOOLS_OPENAI,
          tool_choice: "auto",
          ...(llmConfig.provider === "groq" ? { parallel_tool_calls: false } : {}),
        }),
        3, res  // pass SSE response for retry visibility
      );
    } catch (e) {
      logErr("llm", `OpenAI-compat API error after ${Date.now() - start}ms:`, e.message);
      throw e;
    }

    const choice = response.choices[0];
    const elapsed = Date.now() - start;
    const toolCount = choice.message.tool_calls?.length || 0;
    log("llm", `Response in ${elapsed}ms: finish=${choice.finish_reason}, tools=${toolCount}, text=${(choice.message.content || "").length} chars`);
    oaiMessages.push(choice.message);

    // No tool calls — send the final text
    if (!toolCount) {
      const text = choice.message.content || "";
      log("llm", `Streaming final text (${text.length} chars)`);
      if (text) {
        const chunkSize = 12;
        for (let j = 0; j < text.length; j += chunkSize) {
          sendSSE(res, "text", { content: text.slice(j, j + chunkSize) });
        }
      }
      // Send accumulated tool context back to frontend
      if (collectedToolCalls.length) {
        sendSSE(res, "tool_context", { toolCalls: collectedToolCalls });
      }
      return;
    }

    // Execute each tool call — send SSE events for visibility
    for (const tc of choice.message.tool_calls) {
      const cleanName = (tc.function.name || "").split(/[\s\[{]/)[0].trim();
      let input;
      try { input = JSON.parse(tc.function.arguments || "{}"); }
      catch { input = {}; }

      sendSSE(res, "tool_start", { name: cleanName, input });

      let result;
      try { result = await runTool(cleanName, input); }
      catch (e) { result = { error: e.message }; }

      sendSSE(res, "tool_end", { name: cleanName, result, success: !result.error });
      oaiMessages.push({ role: "tool", tool_call_id: tc.id, content: JSON.stringify(result) });
      // Collect for context preservation
      collectedToolCalls.push({ name: cleanName, input, result });
    }
    continue;
  }

  // Send tool context even if loop ended unexpectedly
  if (collectedToolCalls.length) {
    sendSSE(res, "tool_context", { toolCalls: collectedToolCalls });
  }
}

// ─── Non-streaming Chat (legacy fallback) ──────────────────────────────────

async function chatWithAnthropic(messages) {
  let claudeMessages = expandMessages(messages);
  for (let i = 0; i < MAX_TOOL_ITERATIONS; i++) {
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

async function chatWithOpenAI(messages) {
  let oaiMessages = [{ role: "system", content: SYSTEM_PROMPT }, ...expandMessages(messages)];
  for (let i = 0; i < MAX_TOOL_ITERATIONS; i++) {
    const response = await callWithRetry(() =>
      openaiClient.chat.completions.create({
        model: llmConfig.model,
        messages: oaiMessages,
        tools: TOOLS_OPENAI,
        tool_choice: "auto",
        ...(llmConfig.provider === "groq" ? { parallel_tool_calls: false } : {}),
      })
    );
    const choice = response.choices[0];
    oaiMessages = [...oaiMessages, choice.message];
    if (choice.finish_reason === "stop" || !choice.message.tool_calls?.length) {
      return choice.message.content || "No response generated.";
    }
    if (choice.finish_reason === "tool_calls" || choice.message.tool_calls?.length) {
      for (const tc of choice.message.tool_calls) {
        let result;
        try {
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

// ─── Streaming Chat Endpoint (primary) ─────────────────────────────────────

app.post("/api/chat/stream", async (req, res) => {
  const reqId = Date.now().toString(36).slice(-5);
  log("req", `[${reqId}] POST /api/chat/stream — ${req.body?.messages?.length || 0} messages`);

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders();

  const { messages } = req.body;
  if (!messages?.length) {
    logErr("req", `[${reqId}] No messages — rejecting`);
    sendSSE(res, "error", { message: "messages array required" });
    res.end();
    return;
  }

  // Log the user's latest message
  const lastMsg = messages[messages.length - 1];
  log("req", `[${reqId}] User: "${(lastMsg.content || "").slice(0, 100)}"`);

  let aborted = false;
  req.on("close", () => { aborted = true; log("req", `[${reqId}] Client disconnected`); });

  const startTime = Date.now();
  try {
    if (llmConfig.provider === "anthropic") {
      await streamWithAnthropic(messages, res);
    } else {
      await streamWithOpenAI(messages, res);
    }
  } catch (e) {
    logErr("req", `[${reqId}] Stream error after ${Date.now() - startTime}ms:`, e.message);
    if (!aborted) {
      const status = e.status || e.response?.status || 0;
      let friendly = e.message;
      if (status === 429 || e.message?.includes("429")) {
        friendly = `⏳ Rate limit reached for ${llmConfig.provider} (${llmConfig.model}). Gemini free tier allows ~15 req/min. Please wait 30-60 seconds and try again.`;
      } else if (status === 401 || status === 403) {
        friendly = `Authentication failed for ${llmConfig.provider}. Check your API key in .env.`;
      }
      sendSSE(res, "error", { message: friendly });
    }
  }

  const totalMs = Date.now() - startTime;
  log("req", `[${reqId}] Request complete in ${totalMs}ms (aborted=${aborted})`);

  if (!aborted) {
    sendSSE(res, "done", {});
    res.end();
  }
});

// ─── Legacy Chat Endpoint (non-streaming fallback) ─────────────────────────

app.post("/api/chat", async (req, res) => {
  const { messages } = req.body;
  if (!messages || !Array.isArray(messages)) {
    return res.status(400).json({ error: "messages array required" });
  }

  const lastMsg = messages[messages.length - 1];
  log("req", `POST /api/chat — "${(lastMsg?.content || "").slice(0, 80)}"`);
  const start = Date.now();

  try {
    const reply = llmConfig.provider === "anthropic"
      ? await chatWithAnthropic(messages)
      : await chatWithOpenAI(messages);
    log("req", `POST /api/chat — reply in ${Date.now() - start}ms (${(reply || "").length} chars)`);
    return res.json({ reply });
  } catch (e) {
    logErr("req", `POST /api/chat — error after ${Date.now() - start}ms:`, e.message);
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
  if (password) { config.password = password; sessionToken = null; }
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
  console.log(`   Env      : ${process.env.VUNET_ENV || "UAT"}`);
  console.log(`   Stream   : /api/chat/stream (SSE)`);
  console.log(`   Max tools: ${MAX_TOOL_ITERATIONS} iterations\n`);
});
