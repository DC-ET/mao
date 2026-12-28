<p align="center">
  <img src="docs/assets/logo.png" alt="Mao" width="80" />
</p>

<h1 align="center">Mao</h1>

<p align="center">
  <strong>Self-hosted AI agent platform for teams</strong><br/>
  Deploy once — your whole team shares role-based agents, reachable from the web, desktop, mobile, terminal and IM bots. Every session, tool call and token is logged, auditable and cost-tracked.
</p>

<p align="center">
  <a href="README.md">English</a> · <a href="README.zh-CN.md">中文</a>
</p>

<p align="center">
  <a href="https://github.com/DC-ET/mao/actions/workflows/ci.yml"><img src="https://github.com/DC-ET/mao/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="https://github.com/DC-ET/mao/releases"><img src="https://img.shields.io/github/v/release/DC-ET/mao?include_prereleases&sort=semver" alt="Release" /></a>
  <a href="https://github.com/DC-ET/mao/stargazers"><img src="https://img.shields.io/github/stars/DC-ET/mao?style=social" alt="GitHub Stars" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-black.svg" alt="License: MIT" /></a>
</p>

<p align="center">
  <a href="https://mao.etarch.cn/welcome" target="_blank"><strong>Live site</strong></a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#one-platform-every-client">Clients</a> ·
  <a href="skills/mao-cli/reference/project.md">Architecture & features</a> ·
  <a href="USER_GUIDE.md">Docs</a> ·
  <a href="skills/mao-cli/reference/deploy.md">Self-hosting</a>
</p>

<p align="center">
  <img src="docs/assets/client3.png" alt="Mao workbench" width="960" />
</p>

<p align="center">
  <img src="docs/assets/admin.png" alt="Mao admin console" width="960" />
</p>

---

Most agent tools are built for individuals: they live on each person's laptop, API keys scatter everywhere, and every new device or teammate starts from zero.

**Mao treats agents as team infrastructure.** Models, tools and role-based agents are configured centrally on your own server. Team members don't install anything — they open a browser, a phone, a terminal, Feishu/DingTalk/WeChat, or your internal systems and start working. Every session, action and cost lands in your own database, and know-how accumulates per role instead of walking out the door with your people.

> **Language note:** this README is bilingual. The product UI is currently Chinese-language (as the screenshots show); internationalization has not landed yet.

## Why Mao

- **Background subagents** — delegate work and keep talking. When a child finishes, the parent reviews its result before resuming the [existing queue](skills/mao-cli/reference/desktop.md#后台子代理与排队).
- **One deployment, shared by the whole team** — centrally manage model API keys, accounts and RBAC permissions. Members are productive out of the box; their laptops need zero setup.
- **Role-based agents** — build separate agents for engineering, ops, support and data analysis, each with its own system prompt (versioned, rollbackable), [Skill packs](skills/mao-cli/reference/skill.md), [MCP servers](skills/mao-cli/reference/mcp.md) and [HTTP tools](skills/mao-cli/reference/http-tool.md).
- **One platform, every client** — the same agents serve Web, desktop, mobile, CLI, Feishu, DingTalk, WeChat and an embeddable chat widget for your internal apps.
- **Container-level isolation** — optionally enable the [Docker runtime](skills/mao-cli/reference/deploy.md#容器隔离运行时v0295) so cloud shells, file access and processes run inside a per-user container with strict boundaries between users and agents.
- **Team experience library** — after solving hard problems, agents automatically archive troubleshooting paths and domain knowledge to a per-agent experience library; future tasks retrieve before they execute. Know-how survives turnover.
- **Full audit trails & cost governance** — complete session traces, [per-call LLM ledgers](skills/mao-cli/reference/llm-call.md), [admin audit logs](skills/mao-cli/reference/audit.md), multi-dimensional [cost analytics](skills/mao-cli/reference/analytics.md) and monthly budget alerts/interception at global / user / agent level.
- **Agent issue reporting loop** — agents can silently report platform bugs, skill/tool defects or suspicious instructions (`report_issue`); admins triage them in one place, invisible to end users.
- **Dual execution boundary** — everyday tasks run in the server-side `CLOUD` environment; when agents need your local repos and toolchains, switch to `LOCAL` mode (Electron desktop or `mao-agent --local`) with tiered permissions and approval for dangerous operations. Settings lists your local devices; any client can pick an online computer to start a local task.
- **Proactive triggers & integrations** — beyond chat: [scheduled tasks](skills/mao-cli/reference/scheduled-task.md), [signal watchers](skills/mao-cli/reference/signal-watcher.md) that watch external endpoints for changes, plus an [Open API and webhooks](skills/mao-cli/reference/open-api.md).

## One platform, every client

One server, pick the entry point per scenario:

| Client | Best for | Requires |
|--------|----------|----------|
| [Web workbench](skills/mao-cli/reference/desktop.md) | Daily tasks, cloud workspace, shared workspace collaboration, file preview/editing, online terminal & Git | Browser |
| [Feishu](skills/mao-cli/reference/feishu-bot.md) / [DingTalk](skills/mao-cli/reference/dingtalk-bot.md) / [WeChat](skills/mao-cli/reference/weixin.md) | `@`-mention in group chats or 1:1 tasking, streaming progress cards | Nothing to install |
| [Embed SDK](skills/mao-cli/reference/embed-sdk.md) | Chat widget inside internal back-office apps, reads/operates host page context | One `<script>` tag |
| [mao-agent CLI](skills/mao-cli/reference/mao-agent.md) | Interactive terminal REPL, CI/CD pipelines, local directory access | Node.js CLI |
| [Android](skills/mao-cli/reference/android.md) | Mobile office, approvals & task follow-ups | APK (in-app OTA, switchable server) |
| [Electron desktop](skills/mao-cli/reference/electron.md) | Local file access, graphical tool approvals, global shortcuts & notifications | Desktop app |
| [Admin console](skills/mao-cli/reference/admin.md) | Models, agents, permissions, experience library, audit, cost & runtime config | Browser |

**Embedding into an internal app (Embed SDK):**

```html
<script src="https://mao.example.com/embed/mao-chat.js"></script>
<script>
  MaoChat.init({
    serverUrl: 'https://mao.example.com',
    agentId: 1,
    getToken: () => fetch('/your-backend/embed-token').then(r => r.json()).then(d => d.accessToken),
    context: () => ({ page: location.pathname }),
  });
</script>
```

SSO integration, host-page tool registration and the security boundary are covered in the [Embed SDK docs](skills/mao-cli/reference/embed-sdk.md).

## Architecture

<p align="center">
  <img src="docs/assets/mao-architecture-tech.jpeg" alt="Mao Architecture" width="960" />
</p>

Production uses a single domain split by path: workbench `/`, admin `/admin/`, API `/api/`, static uploads `/uploads/`. The core is a custom **Think-Act-Observe** agent harness with automatic context compaction, side tasks, and concurrent background subagents (`explorer` / `worker` / `reviewer`). See the [project notes](skills/mao-cli/reference/project.md) for the full picture and a [comparison with OpenAI Codex](skills/mao-cli/reference/project.md#与-openai-codex-对比).

## Quick start

### One-command self-hosting (Docker Compose)

Requirements: Docker 20.10+ with the Compose v2 plugin. One command brings up the full stack (MySQL 8, backend, workbench, admin console, Nginx entry):

```bash
git clone https://github.com/DC-ET/mao.git
cd mao
docker compose up -d --build
```

Open the workbench at `http://<host>/` and the admin console at `http://<host>/admin/` (initial account `admin` / `admin123` — change the password and add a model API key right away). Security secrets are auto-generated on first start and persisted in a volume; all data lives in named volumes, so upgrades are just `git pull && docker compose up -d --build`. Customization (port, MySQL password, outer reverse proxy, container isolation) is covered in the [Docker deployment notes](skills/mao-cli/reference/deploy.md#docker-compose-一键部署).

### Local development

Requirements: Node.js 22+, MySQL 8.x, and a C/C++ toolchain to compile `node-pty`. Detailed steps in the [install guide](skills/mao-cli/reference/install.md).

```bash
git clone https://github.com/DC-ET/mao.git
cd mao
mysql -e "CREATE DATABASE mao CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;"

cd backend-ts && npm install && npm run start:dev   # API & WS (:9080)
cd admin && npm install && npm run dev              # Admin console (:5200/admin/)
cd desktop && npm install && npm run dev            # Workbench (:5201)
```

To debug the local-directory mode (LOCAL): `cd desktop && npm run dev:electron`.

### Production deployment

1. Prepare Linux, Node.js 22+, Nginx, MySQL 8 (plus Docker with the `mao-runtime` image if you want container isolation).
2. Build `backend-ts`, `admin`, `desktop`; configure `backend-ts/.env`.
3. Start the backend, configure Nginx reverse proxy and HTTPS.
4. Open `/admin/` (initial account `admin` / `admin123`) and follow the setup wizard: **change the admin password**, then **add a model API key**.

Full production deployment, Docker isolation and upgrade procedures are in the [deployment guide](skills/mao-cli/reference/deploy.md); environment variables in the [config reference](skills/mao-cli/reference/config.md).

### Ops CLI (optional)

The platform ships [`mao-cli`](skills/mao-cli/SKILL.md) to manage resources (users, agents, models, skills, budgets, scheduled tasks, session message sending and question answering, local devices…) from scripts:

```bash
cd skills/mao-cli && npm install . -g
mao auth login --username admin --password '<your-password>'
mao agent list
```

## Documentation

Full docs live in [`skills/mao-cli/`](skills/mao-cli/SKILL.md) (also distributable as an agent skill):

- [Architecture & features](skills/mao-cli/reference/project.md) (includes an [OpenAI Codex comparison](skills/mao-cli/reference/project.md#与-openai-codex-对比))
- [User guide](USER_GUIDE.md) · [First-launch checklist](skills/mao-cli/business_process.md)
- [Local install](skills/mao-cli/reference/install.md) · [Production deployment](skills/mao-cli/reference/deploy.md) · [Configuration reference](skills/mao-cli/reference/config.md)
- [Troubleshooting & FAQ](skills/mao-cli/reference/troubleshooting.md) · [Changelog](CHANGELOG.md)

## Verification & testing

```bash
cd backend-ts && npm test && npm run build
cd admin && npm run build
cd desktop && npm run build
cd agent-cli && npm test
cd sdk/embed && npm test && npm run build
```

End-to-end tests (Playwright): run `bash scripts/e2e-setup.sh` once to initialize the isolated `mao_e2e` database, then `npm test` in the repo root.

## Contributing

Issues and pull requests are welcome — start with [CONTRIBUTING.md](CONTRIBUTING.md). For security issues, please follow [SECURITY.md](SECURITY.md) for private disclosure.

> Note: Mao is MIT-licensed and provides source code and self-hosting docs only — there is no official SaaS. Evaluate security and compliance boundaries before production use.

## License

[MIT License](LICENSE) © 2026 Mao Contributors

## Star history

<p align="center">
  <a href="https://star-history.com/#DC-ET/mao&Date">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=DC-ET/mao&type=Date&theme=dark" />
      <img src="https://api.star-history.com/svg?repos=DC-ET/mao&type=Date" alt="Star History Chart" width="560" />
    </picture>
  </a>
</p>
