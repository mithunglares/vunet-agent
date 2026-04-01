# VuNet AI Agent

A standalone web-based AI Agent for **VuNet vuSmartMaps** — giving executives and operations teams a conversational interface to query journey health, metrics, incidents, and infrastructure data in real time.

> Built with Node.js + Express, powered by Claude (Anthropic) or Groq (free tier), connected live to your VuNet tenant.

---

## Features

- **Natural language queries** — Ask about journey health, failure rates, TAT, CPU, incidents
- **Live VuNet data** — Connects directly to your vuSmartMaps tenant via REST API
- **Agentic tool calls** — Automatically discovers metrics, queries data, and reasons over results
- **Multi-LLM support** — Anthropic Claude, Groq (free), OpenAI, Ollama (local), or any custom OpenAI-compatible endpoint
- **Executive-friendly UI** — Dark theme chat interface with quick action buttons
- **Configurable credentials** — Change tenant/credentials at runtime via the Settings panel

---

## Screenshots

> Chat UI with sidebar quick actions, dark theme, and markdown-rendered responses.

---

## Architecture

```
Browser (index.html)
    │
    ▼
Express Server (server.js) — port 4000
    │
    ├── LLM Provider (Anthropic / Groq / OpenAI / Ollama)
    │       └── Agentic loop: tool calls ↔ tool results
    │
    └── VuNet vuSmartMaps REST API
            ├── /auth/users/login/         → session token
            ├── /api/metrics/{name}/       → metric data
            └── /api/vuaccel/datamodel/    → browse signals
```

---

## Prerequisites

- **Node.js** v18+ (tested on v24)
- A **VuNet vuSmartMaps** tenant (UAT, Sandbox, or Production)
- An LLM API key — one of:
  - [Anthropic](https://console.anthropic.com) (Claude)
  - [Groq](https://console.groq.com) (free tier — llama-3.3-70b)
  - OpenAI, or a local Ollama instance

---

## Setup

### 1. Clone the repository

```bash
git clone https://github.com/your-org/vunet-agent.git
cd vunet-agent
```

### 2. Install dependencies

```bash
npm install
```

### 3. Configure environment

```bash
cp .env.example .env
```

Edit `.env` with your credentials (see [Configuration](#configuration) below).

### 4. Start the server

```bash
node server.js
```

Open your browser at **http://localhost:4000**

---

## Configuration

All configuration is in `.env`. Copy `.env.example` to get started.

### LLM Provider

Set `PROVIDER` to one of: `anthropic`, `groq`, `openai`, `ollama`, `custom`

```env
# Use Anthropic Claude (recommended)
PROVIDER=anthropic
ANTHROPIC_API_KEY=sk-ant-...
ANTHROPIC_MODEL=claude-sonnet-4-5

# OR use Groq (free tier)
PROVIDER=groq
GROQ_API_KEY=gsk_...
GROQ_MODEL=llama-3.3-70b-versatile

# OR use Ollama (fully local, no API key)
PROVIDER=ollama
OLLAMA_BASE_URL=http://localhost:11434/v1
OLLAMA_MODEL=llama3.2
```

### VuNet Tenant

```env
VUNET_TENANT_URL=https://your-tenant.vunetsystems.com
VUNET_USERNAME=your_username
VUNET_PASSWORD="your_password"     # wrap in quotes if it contains special characters
VUNET_BU_ID=1
VUNET_VERIFY_SSL=false             # set true in production with valid SSL
VUNET_ENV=UAT                      # label only (UAT / SANDBOX / PROD)
```

---

## Available Tools (Agent Capabilities)

| Tool | Description |
|------|-------------|
| `vunet_get_status` | Check VuNet connection and authentication status |
| `vunet_query_metric` | Query any metric/data model by name with time range |
| `vunet_fetch_datamodels` | Browse and search available signals/data models |

### Example queries

- *"Are you connected to VuNet?"*
- *"Show me the IBMB Journey health for the last 24 hours"*
- *"What is the failure rate for the UPI payment journey?"*
- *"List all available journey metrics"*
- *"What is the CPU usage on ng2 right now?"*
- *"Which LLM are you using?"*

---

## Switching LLM Provider

Edit `PROVIDER` in `.env` and restart the server:

```bash
# Switch to Groq (free)
PROVIDER=groq

# Switch to local Ollama (requires Ollama installed)
PROVIDER=ollama
```

Or update credentials live via the **⚙ Settings** button in the UI (no restart needed for VuNet credentials).

---

## Project Structure

```
vunet-agent/
├── server.js           # Express server, LLM routing, VuNet tool implementations
├── public/
│   └── index.html      # Chat UI (dark theme, sidebar, settings modal)
├── .env                # Your local credentials (git-ignored)
├── .env.example        # Template — copy to .env
├── package.json
└── README.md
```

---

## Security Notes

- `.env` is git-ignored — never commit real credentials
- SSL verification can be disabled for self-signed certs (`VUNET_VERIFY_SSL=false`)
- Session tokens are cached for 55 minutes and auto-refreshed on expiry
- Passwords containing special characters (`#`, `$`, etc.) should be wrapped in double quotes in `.env`

---

## License

MIT — feel free to use, modify, and distribute.

---

*Built for VuNet vuSmartMaps — Intelligent Observability*
