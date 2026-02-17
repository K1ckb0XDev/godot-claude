# Godot Claude - AI Assistant for Godot Web Editor

A Claude Code CLI chat panel that bolts onto the self-hosted [Godot Web Editor](https://editor.godotengine.org/). Chat with Claude directly inside the editor — with full access to your machine's tools, filesystem, and terminal.

Ask Claude to build Godot games, and import them straight into the editor with one click.

## How it works

```
Browser → nginx → Godot editor (static files)
               → /ws  → Node.js WebSocket server (port 9100)
               → /api → Project sync API
                         → spawns claude CLI (stream-json)
                         → scans godot-projects/ for importable projects
```

1. A Node.js WebSocket server spawns `claude -p` processes with streaming NDJSON output
2. A collapsible chat sidebar is injected into the Godot editor HTML page
3. Tool-use events stream back in real-time (Reading files, Running commands, etc.)
4. Sessions persist across messages via `--resume`
5. After each response, the server scans for Godot projects and offers one-click import into the editor's virtual filesystem

## Prerequisites

- [Godot Web Editor](https://github.com/godotengine/godot/releases) (download the `web_editor.zip` from any 4.x release)
- [Claude Code CLI](https://docs.anthropic.com/en/docs/claude-code) installed and authenticated
- Node.js 18+
- nginx (for static files + WebSocket/API proxy)
- pm2 (optional, for process management)

## Setup

### 1. Download Godot Web Editor

```bash
mkdir -p /var/www/godot-editor
cd /var/www/godot-editor
curl -L -o /tmp/godot_web_editor.zip \
  "https://github.com/godotengine/godot/releases/download/4.6.1-stable/Godot_v4.6.1-stable_web_editor.zip"
unzip /tmp/godot_web_editor.zip
```

### 2. Install the server

```bash
git clone https://github.com/K1ckb0XDev/godot-claude.git /opt/godot-claude
cd /opt/godot-claude
npm install
```

### 3. Configure

```bash
cp .env.example .env
```

Edit `.env`:

```
AUTH_TOKEN=<generate with: node -e "console.log(require('crypto').randomBytes(32).toString('hex'))">
PORT=9100
CLAUDE_MODEL=opus
COMMAND_TIMEOUT=600
WORKSPACE_DIR=/var/www
```

### 4. Create the projects directory

Claude will create Godot projects here. The project sync API serves files from this directory.

```bash
mkdir -p /var/www/godot-projects
```

If running as a different user, make sure that user owns the directory.

### 5. Add CLAUDE.md to workspace

Copy the included `CLAUDE.md` to your workspace root so Claude knows to create proper Godot 4.x projects:

```bash
cp CLAUDE.md /var/www/CLAUDE.md
```

This tells Claude to create projects in `/var/www/godot-projects/` using GDScript, `.tscn` scenes, and `project.godot` files — not HTML/JS games.

### 6. Add frontend files to Godot editor

```bash
cp frontend/claude-chat.js frontend/claude-chat.css /var/www/godot-editor/
```

Add two lines to `godot.editor.html` before the closing `</body>` tag:

```html
<link rel="stylesheet" href="claude-chat.css">
<script src="claude-chat.js"></script>
```

### 7. Configure nginx

```nginx
server {
    listen 8888;
    server_name _;

    root /var/www/godot-editor;
    index godot.editor.html;

    # Required for SharedArrayBuffer (WebAssembly threading)
    add_header Cross-Origin-Opener-Policy "same-origin" always;
    add_header Cross-Origin-Embedder-Policy "require-corp" always;

    # WebSocket proxy to Claude server
    location /ws {
        proxy_pass http://127.0.0.1:9100;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_read_timeout 86400;
    }

    # Project sync API proxy
    location /api/ {
        proxy_pass http://127.0.0.1:9100;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        add_header Cross-Origin-Opener-Policy "same-origin" always;
        add_header Cross-Origin-Embedder-Policy "require-corp" always;
    }

    location / {
        try_files $uri $uri/ /godot.editor.html;
    }

    # WASM mime type
    location ~* \.wasm$ {
        types { application/wasm wasm; }
        add_header Cross-Origin-Opener-Policy "same-origin" always;
        add_header Cross-Origin-Embedder-Policy "require-corp" always;
    }

    # Static assets need COOP/COEP too
    location ~* \.(js|svg|png|json)$ {
        add_header Cross-Origin-Opener-Policy "same-origin" always;
        add_header Cross-Origin-Embedder-Policy "require-corp" always;
    }

    gzip on;
    gzip_types text/plain text/css text/javascript application/javascript application/json application/wasm;
}
```

Test and reload: `nginx -t && systemctl reload nginx`

### 8. Start the server

Direct:
```bash
node server.js
```

With pm2:
```bash
pm2 start server.js --name godot-claude
pm2 save
```

**Important:** The server process needs access to Claude CLI credentials. If Claude is authenticated under a specific user, run the server as that user or set `HOME` to point to the directory containing `.claude/`.

### 9. Access via SSH tunnel

```bash
ssh -L 8888:localhost:8888 your-server
```

Open `http://localhost:8888/` in your browser. Click the **CLAUDE** tab on the right edge to open the chat panel.

## Usage

- **F2** — Toggle chat panel
- **Enter** — Send message
- **Shift+Enter** — New line
- **Stop** button — Kill running Claude request
- **Clear** button — Reset conversation session

On first open, you'll be prompted for the auth token from your `.env` file. It's stored in `sessionStorage` (cleared when the tab closes).

### Project Import

When you ask Claude to create a game, it builds a proper Godot 4.x project in `godot-projects/`. After each response, green **Import** buttons appear for any available projects.

1. Make sure the Godot editor is running (click "Start Godot editor" on the loader page)
2. Ask Claude to create a game (e.g. "make a snake game")
3. Click the green **Import** button that appears below the response
4. Go to **Project Manager** to find the imported project

The import writes files directly into Godot's Emscripten virtual filesystem via `editor.copyToFS()` and syncs to IndexedDB for persistence.

### API Endpoints

| Endpoint | Description |
|----------|-------------|
| `GET /health` | Server status (no auth) |
| `GET /api/projects?token=TOKEN` | List available Godot projects |
| `GET /api/project/NAME?token=TOKEN` | Get all project files (base64 JSON) |

## Architecture

The server mirrors the streaming pattern from [ClaudeLink](https://github.com/RedSquirrel5555/ClaudeLink), translated from Python/Telegram to Node.js/WebSocket:

- Spawns `claude -p` with `--output-format stream-json --verbose`
- Parses NDJSON stdout line-by-line
- Extracts `tool_use` events for live progress indicators
- Extracts `result` events for the final response
- Persists session IDs for conversation continuity
- Serializes requests (one Claude process at a time)
- After each response, scans `godot-projects/` and includes available projects in the result
- Project sync API serves files as base64 JSON for the frontend import bridge

### Frontend → Godot Virtual FS Bridge

The Godot web editor runs in an Emscripten sandbox with its own virtual filesystem backed by IndexedDB. Files created by Claude on the server are invisible to Godot.

The import bridge solves this:
1. Server scans `godot-projects/` for directories containing `project.godot`
2. API serves all project files as base64-encoded JSON
3. Frontend decodes files and writes them via `editor.copyToFS()` (Emscripten FS)
4. Files sync to IndexedDB for persistence across page reloads

## Security

- Auth token required on WebSocket connection and API requests
- Server listens on `127.0.0.1` only — not exposed to the network
- Access via SSH tunnel — no public-facing ports
- `.env` is gitignored — never commit your token

## License

MIT
