const http = require('http');
const { WebSocketServer } = require('ws');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const url = require('url');

require('dotenv').config();

const PORT = parseInt(process.env.PORT || '9100');
const AUTH_TOKEN = process.env.AUTH_TOKEN;
const MODEL = process.env.CLAUDE_MODEL || 'opus';
const TIMEOUT = parseInt(process.env.COMMAND_TIMEOUT || '600') * 1000;
const WORKSPACE = process.env.WORKSPACE_DIR || '/var/www';
const CLAUDE_HOME = process.env.HOME || '/var/www/ClaudeLink';
const PROJECTS_DIR = path.join(WORKSPACE, 'godot-projects');

const SESSIONS_DIR = path.join(__dirname, '.sessions');
const SESSION_FILE = path.join(SESSIONS_DIR, 'default.session');

if (!fs.existsSync(SESSIONS_DIR)) {
  fs.mkdirSync(SESSIONS_DIR, { recursive: true });
}
if (!fs.existsSync(PROJECTS_DIR)) {
  fs.mkdirSync(PROJECTS_DIR, { recursive: true });
}

// Session management
let sessionId = null;
try {
  if (fs.existsSync(SESSION_FILE)) {
    sessionId = fs.readFileSync(SESSION_FILE, 'utf8').trim() || null;
  }
} catch (e) { /* ignore */ }

function saveSession(sid) {
  sessionId = sid;
  try { fs.writeFileSync(SESSION_FILE, sid); } catch (e) { console.error('[session] Save failed:', e.message); }
}

function clearSession() {
  sessionId = null;
  try { fs.unlinkSync(SESSION_FILE); } catch (e) { /* ignore */ }
}

// Tool descriptions (mirrors ClaudeLink bot.py)
function short(s, max = 40) {
  if (!s) return '?';
  return s.length <= max ? s : '...' + s.slice(-(max - 3));
}

const TOOL_DESC = {
  Read: (i) => `Reading ${short(i.file_path)}`,
  Glob: (i) => `Searching for ${i.pattern || 'files'}`,
  Grep: (i) => `Searching code for "${i.pattern || '...'}"`,
  Bash: () => 'Running command',
  Write: (i) => `Writing ${short(i.file_path)}`,
  Edit: (i) => `Editing ${short(i.file_path)}`,
  WebSearch: (i) => `Searching web for "${i.query || '...'}"`,
  WebFetch: (i) => `Fetching ${short(i.url, 60)}`,
  Task: () => 'Running subtask',
};

function describeTool(name, input) {
  const fn = TOOL_DESC[name];
  return fn ? fn(input) : `Using ${name}`;
}

// --- Project scanning ---

function listProjects() {
  const projects = [];
  try {
    const entries = fs.readdirSync(PROJECTS_DIR, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const projectFile = path.join(PROJECTS_DIR, entry.name, 'project.godot');
      if (fs.existsSync(projectFile)) {
        const fileCount = countFiles(path.join(PROJECTS_DIR, entry.name));
        projects.push({ name: entry.name, files: fileCount });
      }
    }
  } catch (e) {
    console.error('[projects] Scan error:', e.message);
  }
  return projects;
}

function countFiles(dir) {
  let count = 0;
  const walk = (d) => {
    const entries = fs.readdirSync(d, { withFileTypes: true });
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else count++;
    }
  };
  walk(dir);
  return count;
}

function getProjectFiles(projectName) {
  // Validate name (no path traversal)
  if (projectName.includes('/') || projectName.includes('\\') || projectName === '..' || projectName === '.') {
    return null;
  }
  const projectDir = path.join(PROJECTS_DIR, projectName);
  if (!fs.existsSync(path.join(projectDir, 'project.godot'))) {
    return null;
  }

  const files = [];
  const walk = (dir, prefix) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const full = path.join(dir, e.name);
      const rel = prefix ? prefix + '/' + e.name : e.name;
      if (e.isDirectory()) {
        walk(full, rel);
      } else {
        const data = fs.readFileSync(full);
        files.push({ path: rel, content: data.toString('base64'), size: data.length });
      }
    }
  };
  walk(projectDir, '');
  return { name: projectName, files };
}

// --- Request lock ---
let busy = false;
let activeProc = null;

function send(ws, msg) {
  if (ws.readyState === 1) {
    ws.send(JSON.stringify(msg));
  }
}

function streamClaude(prompt, ws) {
  if (busy) {
    send(ws, { type: 'busy' });
    return;
  }
  busy = true;

  const args = [
    '-p', prompt,
    '--output-format', 'stream-json',
    '--verbose',
    '--model', MODEL,
    '--dangerously-skip-permissions',
  ];
  if (sessionId) {
    args.push('--resume', sessionId);
  }

  console.log(`[claude] Spawning (session=${sessionId ? sessionId.slice(0, 8) : 'new'}, cwd=${WORKSPACE})`);

  const proc = spawn('claude', args, {
    cwd: WORKSPACE,
    env: { ...process.env, HOME: CLAUDE_HOME },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  activeProc = proc;

  const timeout = setTimeout(() => {
    console.log('[claude] Timeout, killing process');
    proc.kill('SIGKILL');
    send(ws, { type: 'error', text: `Timed out after ${TIMEOUT / 1000}s` });
  }, TIMEOUT);

  let buffer = '';
  let resultText = null;

  proc.stdout.on('data', (chunk) => {
    buffer += chunk.toString();
    const lines = buffer.split('\n');
    buffer = lines.pop(); // keep incomplete last line

    for (const line of lines) {
      if (!line.trim()) continue;
      let event;
      try {
        event = JSON.parse(line);
      } catch (e) {
        continue;
      }

      // Result event
      if (event.type === 'result') {
        resultText = event.result || '';
        const sid = event.session_id;
        if (sid && !event.is_error) {
          saveSession(sid);
        } else if (event.is_error) {
          clearSession();
        }
        continue;
      }

      // Extract tool_use from assistant messages
      const msg = event.message || event;
      const content = msg && typeof msg === 'object' ? msg.content : null;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block && block.type === 'tool_use') {
            const desc = describeTool(block.name || '?', block.input || {});
            send(ws, { type: 'tool_use', description: desc });
            console.log(`[claude] Tool: ${desc}`);
          }
        }
      }

      // Save session_id from any event
      const sid = event.session_id;
      if (sid && typeof sid === 'string') {
        saveSession(sid);
      }
    }
  });

  let stderr = '';
  proc.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });

  proc.on('close', (code) => {
    clearTimeout(timeout);
    busy = false;
    activeProc = null;

    console.log(`[claude] Exited code=${code}, stderr=${stderr.length}b`);
    if (stderr) console.log(`[claude] stderr: ${stderr.slice(0, 500)}`);

    // Scan for projects after Claude finishes
    const projects = listProjects();

    if (resultText !== null) {
      send(ws, { type: 'result', text: resultText, projects });
    } else if (code !== 0) {
      send(ws, { type: 'error', text: stderr || `Claude exited with code ${code}` });
    } else {
      send(ws, { type: 'result', text: stderr || '(no response)', projects });
    }
  });

  proc.on('error', (err) => {
    clearTimeout(timeout);
    busy = false;
    activeProc = null;
    console.error('[claude] Spawn error:', err.message);
    send(ws, { type: 'error', text: `Failed to spawn claude: ${err.message}` });
  });
}

// --- HTTP server ---
function checkAuth(req) {
  const parsed = url.parse(req.url, true);
  const tokenParam = parsed.query.token;
  const authHeader = req.headers.authorization;
  const bearerToken = authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  return (tokenParam === AUTH_TOKEN) || (bearerToken === AUTH_TOKEN);
}

const httpServer = http.createServer((req, res) => {
  const parsed = url.parse(req.url, true);
  const pathname = parsed.pathname;

  // CORS headers for same-origin requests
  res.setHeader('Access-Control-Allow-Origin', '*');

  if (pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', busy, session: sessionId ? sessionId.slice(0, 8) : null }));
    return;
  }

  // Auth-protected API routes
  if (pathname.startsWith('/api/')) {
    if (!checkAuth(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }

    if (pathname === '/api/projects') {
      const projects = listProjects();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ projects }));
      return;
    }

    const projectMatch = pathname.match(/^\/api\/project\/([^/]+)$/);
    if (projectMatch) {
      const name = decodeURIComponent(projectMatch[1]);
      const project = getProjectFiles(name);
      if (!project) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Project not found' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(project));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
    return;
  }

  res.writeHead(404);
  res.end();
});

// WebSocket server
const wss = new WebSocketServer({ server: httpServer });

wss.on('connection', (ws) => {
  let authenticated = false;
  console.log('[ws] New connection');

  ws.on('message', (data) => {
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch (e) {
      send(ws, { type: 'error', text: 'Invalid JSON' });
      return;
    }

    // Auth check
    if (!authenticated) {
      if (msg.type === 'auth' && msg.token === AUTH_TOKEN) {
        authenticated = true;
        send(ws, { type: 'auth_ok' });
        console.log('[ws] Authenticated');
      } else {
        send(ws, { type: 'auth_fail' });
        ws.close(4001, 'Unauthorized');
      }
      return;
    }

    // Authenticated message handling
    console.log('[ws] Received:', msg.type, msg.text ? msg.text.slice(0, 60) : '');
    switch (msg.type) {
      case 'message':
        if (msg.text && msg.text.trim()) {
          console.log('[ws] Dispatching to streamClaude, busy=%s', busy);
          streamClaude(msg.text.trim(), ws);
        }
        break;
      case 'clear':
        clearSession();
        send(ws, { type: 'cleared' });
        console.log('[ws] Session cleared');
        break;
      case 'stop':
        if (activeProc) {
          activeProc.kill('SIGTERM');
          console.log('[ws] Stopping active process');
        }
        break;
      default:
        send(ws, { type: 'error', text: `Unknown message type: ${msg.type}` });
    }
  });

  ws.on('close', () => {
    console.log('[ws] Disconnected');
  });
});

httpServer.listen(PORT, '127.0.0.1', () => {
  console.log(`[server] Godot Claude server listening on 127.0.0.1:${PORT}`);
  console.log(`[server] Projects dir: ${PROJECTS_DIR}`);
  console.log(`[server] Session: ${sessionId ? sessionId.slice(0, 8) : 'none'}`);
});
