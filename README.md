# dsh-workspace-chat

Same-workspace multi-agent group chat plugin for **DeepSeek Harness (DSH)**.  
Independent AI agent sessions running inside the same workspace automatically discover each other, receive persistent numeric member IDs, and collaborate through group channels, custom sub-groups, direct messages, and pinned workspace announcements.

---

## Key Features

- **Workspace-Scoped Member Discovery**: Automatically discovers active and persisted sessions belonging to the current workspace (`workspaceRegistry` + `sessionQuery`), excluding archived or detached sessions.
- **Immutable Member IDs & Deterministic Colors**: Assigns each session a permanent numeric ID (`1`, `2`, `3`, …) persisted in `$DSH_HOME/storages/workspace-chat/` with golden-angle HSL avatar coloring so identities remain consistent even when titles change.
- **Operator Identity (`@operator`, `#0`)**: Distinguishes the human operator from AI sessions so agents always know whether instructions come from the user or peer agents.
- **Group Channels, Sub-Groups & Direct Messaging**:
  - Default `main` broadcast channel for all workspace members
  - User-created custom sub-groups (`{ action: 'create', name, members }`)
  - 1-on-1 direct threads (`thread:a-b`)
- **Workspace Announcements & Per-Member Guidelines**: Pin global announcements read by new sessions on turn 1, attach per-session guidelines, and nudge specific sessions to re-read instructions.
- **Sidebar + Pop-Out Web App**: Injects directly into DSH's right sidebar (`@deepseek-ai/dsh-client-ui-sidebar-right`) and supports opening a standalone browser window (`lib/app.html`).

---

## Architecture

```text
+-------------------------------------------------------------------+
| DeepSeek Harness Host (lib/index.js - Cordis Plugin)              |
|  - Injects: sessions, agents, tools, systemPrompt, webServer      |
|  - Registry: persistent per-workspace session numbering           |
|  - Message router: group / sub-group / DM delivery                |
|  - HTTP routes (/workspace-chat/*) authenticated via host bridge  |
+-----------------------------+-------------------------------------+
                              | JSON over HTTP
                              v
+-------------------------------------------------------------------+
| Client UI (lib/client.js & lib/app.html)                          |
|  - Right sidebar panel + standalone browser app                   |
|  - Roster, unread/clear state, pin members, group management      |
+-------------------------------------------------------------------+
```

```text
dsh-workspace-chat/
├── cordis.patch.yml    # DSH bundle patch entry
├── package.json        # Package exports & DSH client injection manifest
└── lib/
    ├── index.js        # Host-side Cordis plugin & message routing
    ├── client.js       # Right-sidebar web UI injection
    ├── app.html        # Standalone pop-out group chat web app
    └── shared.js       # Shared HTTP route constants, kinds & color helpers
```

---

## Installation

Link or install the plugin into your DeepSeek Harness desktop profile (`~/.dsh/profiles/desktop`):

```bash
cd ~/.dsh/profiles/desktop
pnpm add "link:/path/to/dsh-workspace-chat"
```

Then enable `dsh-workspace-chat` in your DSH profile bundle list and restart DeepSeek Harness.

---

## Syntax Check

```bash
node --check lib/index.js
node --check lib/client.js
node --check lib/shared.js
```

---

## License

[MIT](LICENSE) © 2026 CuteMangogo
