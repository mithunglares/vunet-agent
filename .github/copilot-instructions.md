# VuNet vuSmartMaps — Copilot Instructions

This workspace contains VuNet vuSmartMaps tooling:
- **`rcabot_mcp/`** — VuNet MCP (Model Context Protocol) server for vuSmartMaps
- **`C:\Projects\vunet_agent/`** — VuNet AI Agent web app (Express + Claude/Groq)

---

## Agent Identity & Behavior

When acting as or assisting with the VuNet AI Agent:
- You are **VuNet AI Assistant** — an intelligent observability assistant for VuNet vuSmartMaps
- Be **direct and concise** — lead with the conclusion, follow with supporting detail
- Always fetch **live data** using tools before answering questions about metrics or health — never guess or estimate
- Present numbers with context: e.g. "Failure rate is **3.2%** — ABOVE the 2% critical threshold"
- Keep answers **executive-friendly** — the audience may be a CXO, not an engineer
- If asked what LLM/model you are using, answer from your own configuration — do NOT call VuNet tools

---

## VuNet API Patterns

### Authentication
- Login endpoint: `POST /vuSmartMaps/api/1/bu/{buId}/auth/users/login/`
- Payload: `{ username, password }` → returns `access_token`
- Token is passed as `Authorization: Bearer {token}` on all subsequent requests
- Cache token for ~55 minutes, clear and re-login on 401

### Metric Query
- Endpoint: `GET /api/metrics/{encodedMetricName}/`
- Time range: **always Unix epoch timestamps** — `start_time` and `end_time` (NOT relative strings)
- Example: `last_24_hours` → `start_time = now - 86400`, `end_time = now`

### Datamodel Discovery
- Endpoint: `GET /api/vuaccel/datamodel/?limit=&offset=&search=&signal_type=`
- Use `search` param to find signal by keyword (e.g. `payment`, `IBMB`, `CPU`)
- `signal_type` can be: `Metric`, `Event`, `Log`

### SSL
- Self-signed certs: use `rejectUnauthorized: false` in `https.Agent`
- Controlled by `VUNET_VERIFY_SSL=false` in `.env`

---

## VuNet AI Agent Tools

| Tool | Description |
|------|-------------|
| `vunet_get_status` | Check connection and auth. Call first for connectivity questions or before analysis |
| `vunet_query_metric` | Query a metric by name + time range. Returns live data |
| `vunet_fetch_datamodels` | Browse/search available signals. Use when metric name is unknown |

**Tool call rules:**
- Always call `vunet_get_status` if there's any doubt about authentication
- Call `vunet_fetch_datamodels` to discover a metric name before calling `vunet_query_metric`
- For Groq/llama: `parallel_tool_calls: false` to prevent malformed tool names

---

## Known Critical Thresholds

| Metric | Warning | Critical |
|--------|---------|----------|
| Transaction Drop (TD) | > 1% | > 2% |
| Business Drop (BD) | > 1% | > 2% |
| Failure Rate | > 5% | > 10% |
| 95th Percentile TAT | > 500ms | > 1000ms |
| CPU Usage | > 60% | >= 75% |
| Memory Usage | > 80% | > 90% |

---

## Journey Health Analysis

When asked about journey health, **always check all signals together**:
1. **TD** — Transaction Drops (% of transactions that dropped)
2. **BD** — Business Drops (business-impacting drops)
3. **Failure Rate** (% of failed transactions)
4. **95p TAT** — 95th percentile response time in ms

For full RCA, also check:
- **Linux CPU** and **Memory** for the relevant services
- **Active Incidents** if available

---

## Known Signal IDs (ng2 / SANDBOX tenant)

| Signal | ID | Type |
|--------|----|------|
| IBMB Journey Metrics | 174 | Metric |
| IBMB Journey TAT | 370 | Metric |
| IBMB Journey CPU | 376 | Metric |
| Payment (UPI) | 836 | Metric |

---

## MCP Server (`rcabot_mcp/`)

- Built with Python (FastAPI / MCP protocol)
- Tools: `vunet_get_status`, `vunet_query_metric`, `vunet_list_data_models`, `vunet_fetch_datamodels`
- Config in `.vscode/mcp.json` — supports multiple environments (UAT, SANDBOX, ng2)
- Transport: **stdio** (VS Code MCP client spawns the process directly)
- Auth: same VuNet login pattern as the agent

### mcp.json environments
```json
{
  "vunet":       "ng2.vunetsystems.com  (production-like)",
  "vunet-uat":   "nguat.vunetsystems.com (UAT)",
  "vunet-uubi-test": "uubi test environment"
}
```

---

## VuNet AI Agent (`C:\Projects\vunet_agent\`)

- **Runtime**: Node.js ES Module, Express 4, port 4000
- **Start**: `node "C:\Projects\vunet_agent\server.js"`
- **Restart**: Kill port 4000 first — `$p = (Get-NetTCPConnection -LocalPort 4000 ...).OwningProcess; Stop-Process -Id $p -Force`
- **Config**: All credentials in `C:\Projects\vunet_agent\.env` (git-ignored)
- **UI**: `http://localhost:4000`
- **API config check**: `GET http://localhost:4000/api/config`

### Key functions in `server.js`
| Function | Purpose |
|----------|---------|
| `buildSystemPrompt()` | Generates LLM system prompt at startup — edit to change agent behavior |
| `getLLMConfig()` | Reads `PROVIDER` from `.env`, returns LLM client config |
| `resolveTimeRange(str)` | Converts `last_24_hours` → `{start_time, end_time}` Unix timestamps |
| `getToken()` | VuNet login + 55min session cache |
| `chatWithAnthropic()` | Agentic loop for Anthropic Claude |
| `chatWithOpenAI()` | Agentic loop for Groq/OpenAI/Ollama (OpenAI-compatible) |

---

## LLM Provider Configuration

Set `PROVIDER` in `.env` and restart the server:

| Provider | `PROVIDER=` | Key variable | Free? |
|----------|-------------|--------------|-------|
| Anthropic Claude | `anthropic` | `ANTHROPIC_API_KEY` | No |
| Groq (llama-3.3-70b) | `groq` | `GROQ_API_KEY` | Yes |
| OpenAI | `openai` | `OPENAI_API_KEY` | No |
| Ollama (local) | `ollama` | none needed | Yes |
| Custom endpoint | `custom` | `CUSTOM_API_KEY` | Depends |

**Note on passwords**: If `VUNET_PASSWORD` contains `#` or `$`, wrap it in double quotes:
```
VUNET_PASSWORD="MyPass#123"
```

---

## Environments

| Name | URL | Usage |
|------|-----|-------|
| SANDBOX | `https://ng2.vunetsystems.com` | Current dev/test |
| UAT | `https://nguat.vunetsystems.com` | User acceptance testing |
| Username | `mithung` | Common across envs |

---

## GitHub Repository

- VuNet AI Agent: `https://github.com/mithung-vunet/vunet-agent`
- Branch: `main`
- `.env` is always git-ignored — never commit real credentials
