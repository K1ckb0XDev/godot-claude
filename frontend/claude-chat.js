/**
 * Claude Chat Panel for Godot Web Editor
 * Connects to godot-claude-server via WebSocket
 * Includes project import bridge (server FS → Godot virtual FS)
 */
(function () {
  'use strict';

  let ws = null;
  let authenticated = false;
  let isWorking = false;
  let token = sessionStorage.getItem('claude_token');

  // --- Minimal Markdown Renderer ---
  function renderMarkdown(text) {
    if (!text) return '';
    let html = '';
    const lines = text.split('\n');
    let inCode = false;
    let codeBlock = '';
    let codeLang = '';
    let inList = false;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];

      // Fenced code blocks
      if (line.match(/^```/)) {
        if (inCode) {
          html += `<pre><code class="lang-${esc(codeLang)}">${esc(codeBlock)}</code></pre>`;
          inCode = false;
          codeBlock = '';
          codeLang = '';
        } else {
          if (inList) { html += '</ul>'; inList = false; }
          inCode = true;
          codeLang = line.slice(3).trim();
        }
        continue;
      }

      if (inCode) {
        codeBlock += (codeBlock ? '\n' : '') + line;
        continue;
      }

      // Blank line
      if (!line.trim()) {
        if (inList) { html += '</ul>'; inList = false; }
        continue;
      }

      // Unordered list
      if (line.match(/^\s*[-*]\s+/)) {
        if (!inList) { html += '<ul>'; inList = true; }
        html += `<li>${inlineMarkdown(line.replace(/^\s*[-*]\s+/, ''))}</li>`;
        continue;
      }

      if (inList) { html += '</ul>'; inList = false; }

      // Headings
      const hMatch = line.match(/^(#{1,4})\s+(.*)/);
      if (hMatch) {
        html += `<p><strong>${inlineMarkdown(hMatch[2])}</strong></p>`;
        continue;
      }

      // Regular paragraph
      html += `<p>${inlineMarkdown(line)}</p>`;
    }

    if (inCode) {
      html += `<pre><code>${esc(codeBlock)}</code></pre>`;
    }
    if (inList) html += '</ul>';
    return html;
  }

  function inlineMarkdown(text) {
    let s = esc(text);
    // Inline code
    s = s.replace(/`([^`]+)`/g, '<code>$1</code>');
    // Bold
    s = s.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
    // Italic
    s = s.replace(/\*(.+?)\*/g, '<em>$1</em>');
    // Links
    s = s.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2" target="_blank">$1</a>');
    return s;
  }

  function esc(s) {
    const d = document.createElement('div');
    d.textContent = s;
    return d.innerHTML;
  }

  // --- Project Import (Server FS → Godot Virtual FS) ---

  function base64ToUint8Array(b64) {
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }

  async function importProject(projectName) {
    // Check if Godot editor is running and has copyToFS
    // editor is a let-scoped global from godot.editor.html
    let editorRef = null;
    try { editorRef = editor; } catch (e) { /* not defined */ }

    if (!editorRef || typeof editorRef.copyToFS !== 'function') {
      appendMessage('claude-msg-error', 'Start the Godot editor first (click "Start Godot editor"), then import.', false);
      return;
    }

    setStatus('working', `Importing ${projectName}...`);

    try {
      const res = await fetch(`/api/project/${encodeURIComponent(projectName)}?token=${encodeURIComponent(token)}`);
      if (!res.ok) {
        throw new Error(`Server returned ${res.status}`);
      }
      const data = await res.json();

      const projectPath = `/home/web_user/${data.name}`;
      let imported = 0;

      for (const file of data.files) {
        const fullPath = `${projectPath}/${file.path}`;
        const bytes = base64ToUint8Array(file.content);
        try {
          editorRef.copyToFS(fullPath, bytes.buffer);
          imported++;
        } catch (e) {
          console.error(`[import] Failed to write ${fullPath}:`, e);
        }
      }

      // Try to persist to IndexedDB via Emscripten FS
      // FS may be scoped inside the module, try multiple paths
      try {
        const fsRef = (typeof FS !== 'undefined') ? FS
          : (typeof Module !== 'undefined' && Module.FS) ? Module.FS : null;
        if (fsRef && fsRef.syncfs) {
          fsRef.syncfs(false, (err) => {
            if (err) console.error('[import] syncfs error:', err);
            else console.log('[import] Synced to IndexedDB');
          });
        } else {
          console.log('[import] FS.syncfs not available, Godot will sync on save/exit');
        }
      } catch (e) {
        console.warn('[import] Could not sync FS:', e);
      }

      appendMessage('claude-msg-assistant',
        `<div class="claude-import-success">` +
        `<strong>${esc(data.name)}</strong> imported (${imported} files)<br>` +
        `Go to <strong>Project Manager</strong> → click <strong>Scan</strong> to see it, ` +
        `or look in <code>/home/web_user/${esc(data.name)}/</code>` +
        `</div>`, true);

      setStatus('connected', 'Ready');
    } catch (e) {
      appendMessage('claude-msg-error', `Import failed: ${e.message}`, false);
      setStatus('connected', 'Ready');
    }
  }

  function renderProjectButtons(projects) {
    if (!projects || !projects.length) return '';
    let html = '<div class="claude-projects-bar">';
    for (const p of projects) {
      html += `<button class="claude-import-btn" data-project="${esc(p.name)}" onclick="window._claudeImport('${esc(p.name)}')">` +
        `Import "${esc(p.name)}" to Godot (${p.files} files)</button>`;
    }
    html += '</div>';
    return html;
  }

  // Expose import function globally for onclick handlers
  window._claudeImport = function (name) {
    importProject(name);
  };

  // --- DOM Construction ---
  function buildUI() {
    // Toggle button
    const toggle = document.createElement('button');
    toggle.id = 'claude-chat-toggle';
    toggle.textContent = 'CLAUDE';
    toggle.onclick = togglePanel;
    document.body.appendChild(toggle);

    // Panel
    const panel = document.createElement('div');
    panel.id = 'claude-chat-panel';
    panel.className = 'collapsed';

    // Header
    const header = document.createElement('div');
    header.id = 'claude-chat-header';
    const title = document.createElement('h3');
    title.textContent = 'Claude Code';
    header.appendChild(title);

    const btnGroup = document.createElement('div');
    const stopBtn = document.createElement('button');
    stopBtn.className = 'claude-header-btn stop-btn';
    stopBtn.textContent = 'Stop';
    stopBtn.onclick = () => { if (ws && authenticated) ws.send(JSON.stringify({ type: 'stop' })); };
    btnGroup.appendChild(stopBtn);

    const clearBtn = document.createElement('button');
    clearBtn.className = 'claude-header-btn';
    clearBtn.textContent = 'Clear';
    clearBtn.onclick = () => {
      if (ws && authenticated) {
        ws.send(JSON.stringify({ type: 'clear' }));
        document.getElementById('claude-chat-messages').innerHTML = '';
      }
    };
    btnGroup.appendChild(clearBtn);
    header.appendChild(btnGroup);
    panel.appendChild(header);

    // Status bar
    const status = document.createElement('div');
    status.id = 'claude-chat-status';
    const dot = document.createElement('span');
    dot.className = 'status-dot disconnected';
    dot.id = 'claude-status-dot';
    status.appendChild(dot);
    const statusText = document.createElement('span');
    statusText.id = 'claude-status-text';
    statusText.textContent = 'Disconnected';
    status.appendChild(statusText);
    panel.appendChild(status);

    // Messages
    const messages = document.createElement('div');
    messages.id = 'claude-chat-messages';
    panel.appendChild(messages);

    // Input area
    const inputArea = document.createElement('div');
    inputArea.id = 'claude-chat-input-area';
    const textarea = document.createElement('textarea');
    textarea.id = 'claude-chat-textarea';
    textarea.placeholder = 'Message Claude...';
    textarea.rows = 1;
    textarea.addEventListener('keydown', (e) => {
      e.stopPropagation(); // Prevent Godot from capturing keys
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendMessage();
      }
    });
    textarea.addEventListener('keyup', (e) => e.stopPropagation());
    textarea.addEventListener('keypress', (e) => e.stopPropagation());
    textarea.addEventListener('input', autoResize);
    inputArea.appendChild(textarea);

    const sendBtn = document.createElement('button');
    sendBtn.id = 'claude-chat-send';
    sendBtn.textContent = 'Send';
    sendBtn.onclick = sendMessage;
    inputArea.appendChild(sendBtn);
    panel.appendChild(inputArea);

    document.body.appendChild(panel);

    // Stop events from bubbling to document (Godot listens there)
    ['mousedown', 'mouseup', 'click', 'pointerdown', 'pointerup', 'wheel', 'contextmenu'].forEach((evt) => {
      panel.addEventListener(evt, (e) => e.stopPropagation());
    });
    toggle.addEventListener('mousedown', (e) => e.stopPropagation());
    toggle.addEventListener('click', (e) => e.stopPropagation());

    // Intercept ALL keyboard events at window level in capture phase
    // This fires BEFORE Godot's Emscripten handlers on document/canvas
    ['keydown', 'keyup', 'keypress'].forEach((evt) => {
      window.addEventListener(evt, (e) => {
        // Allow F2 through for toggle
        if (e.key === 'F2') return;
        // When chat panel has focus, block Godot from seeing keys
        if (panel.contains(document.activeElement) && !panel.classList.contains('collapsed')) {
          e.stopImmediatePropagation();
        }
      }, true); // capture phase = fires first
    });

    // Also block focus stealing via mouse on panel
    panel.addEventListener('mousedown', () => {
      // After any click inside panel, ensure canvas doesn't steal focus
      requestAnimationFrame(() => {
        if (!panel.contains(document.activeElement)) {
          document.getElementById('claude-chat-textarea').focus();
        }
      });
    });

    // Global F2 to toggle
    document.addEventListener('keydown', (e) => {
      if (e.key === 'F2') togglePanel();
    });
  }

  function autoResize() {
    const ta = document.getElementById('claude-chat-textarea');
    ta.style.height = 'auto';
    ta.style.height = Math.min(ta.scrollHeight, 120) + 'px';
  }

  function togglePanel() {
    const panel = document.getElementById('claude-chat-panel');
    const toggle = document.getElementById('claude-chat-toggle');
    const collapsed = panel.classList.toggle('collapsed');
    toggle.classList.toggle('open', !collapsed);
    if (!collapsed) {
      // Connect on first open
      if (!panelOpened) {
        panelOpened = true;
        connect();
      }
      document.getElementById('claude-chat-textarea').focus();
    }
  }

  // --- Status Updates ---
  function setStatus(state, text) {
    const dot = document.getElementById('claude-status-dot');
    const statusText = document.getElementById('claude-status-text');
    if (!dot || !statusText) return;
    dot.className = 'status-dot ' + state;
    statusText.textContent = text;
  }

  // --- Messages ---
  function appendMessage(cls, content, isHtml) {
    const messages = document.getElementById('claude-chat-messages');
    const div = document.createElement('div');
    div.className = 'claude-msg ' + cls;
    if (isHtml) {
      div.innerHTML = content;
    } else {
      div.textContent = content;
    }
    messages.appendChild(div);
    messages.scrollTop = messages.scrollHeight;
    return div;
  }

  function appendToolIndicator(desc) {
    const messages = document.getElementById('claude-chat-messages');
    const div = document.createElement('div');
    div.className = 'claude-tool-indicator';
    div.textContent = desc;
    messages.appendChild(div);
    messages.scrollTop = messages.scrollHeight;
  }

  function clearToolIndicators() {
    const messages = document.getElementById('claude-chat-messages');
    const indicators = messages.querySelectorAll('.claude-tool-indicator');
    indicators.forEach((el) => el.remove());
  }

  function setInputEnabled(enabled) {
    const ta = document.getElementById('claude-chat-textarea');
    const btn = document.getElementById('claude-chat-send');
    if (ta) ta.disabled = !enabled;
    if (btn) btn.disabled = !enabled;
    isWorking = !enabled;
    if (enabled) {
      setStatus('connected', 'Ready');
    }
  }

  // --- Send Message ---
  function sendMessage() {
    if (isWorking || !authenticated) return;
    const ta = document.getElementById('claude-chat-textarea');
    const text = ta.value.trim();
    if (!text) return;

    appendMessage('claude-msg-user', text, false);
    ta.value = '';
    ta.style.height = 'auto';
    setInputEnabled(false);
    setStatus('working', 'Working...');
    ws.send(JSON.stringify({ type: 'message', text }));
  }

  // --- WebSocket ---
  function connect() {
    if (!token) {
      showAuthModal();
      return;
    }

    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    ws = new WebSocket(`${protocol}//${location.host}/ws`);

    ws.onopen = () => {
      setStatus('connected', 'Authenticating...');
      ws.send(JSON.stringify({ type: 'auth', token }));
    };

    ws.onmessage = (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch (e) {
        return;
      }

      switch (msg.type) {
        case 'auth_ok':
          authenticated = true;
          setStatus('connected', 'Ready');
          setInputEnabled(true);
          break;

        case 'auth_fail':
          authenticated = false;
          sessionStorage.removeItem('claude_token');
          token = null;
          setStatus('disconnected', 'Auth failed');
          showAuthModal();
          break;

        case 'tool_use':
          setStatus('working', msg.description);
          appendToolIndicator(msg.description);
          break;

        case 'result':
          clearToolIndicators();
          // Render Claude's response
          let resultHtml = renderMarkdown(msg.text);
          // Append import buttons if projects were found
          if (msg.projects && msg.projects.length) {
            resultHtml += renderProjectButtons(msg.projects);
          }
          appendMessage('claude-msg-assistant', resultHtml, true);
          setInputEnabled(true);
          break;

        case 'error':
          clearToolIndicators();
          appendMessage('claude-msg-error', msg.text, false);
          setInputEnabled(true);
          break;

        case 'busy':
          appendMessage('claude-msg-error', 'Claude is busy. Wait for the current request to finish.', false);
          setInputEnabled(true);
          break;

        case 'cleared':
          setStatus('connected', 'Session cleared');
          break;
      }
    };

    ws.onclose = () => {
      authenticated = false;
      setStatus('disconnected', 'Disconnected - reconnecting...');
      setInputEnabled(false);
      setTimeout(connect, 3000);
    };

    ws.onerror = () => {
      setStatus('disconnected', 'Connection error');
    };
  }

  // --- Auth Modal ---
  function showAuthModal() {
    // Remove existing
    const existing = document.getElementById('claude-auth-modal');
    if (existing) existing.remove();

    const modal = document.createElement('div');
    modal.id = 'claude-auth-modal';
    const box = document.createElement('div');
    box.id = 'claude-auth-box';
    const h3 = document.createElement('h3');
    h3.textContent = 'Claude Access Token';
    box.appendChild(h3);
    const input = document.createElement('input');
    input.id = 'claude-auth-input';
    input.type = 'password';
    input.placeholder = 'Paste token...';
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') submitAuth();
    });
    input.addEventListener('keyup', (e) => e.stopPropagation());
    input.addEventListener('keypress', (e) => e.stopPropagation());
    box.appendChild(input);
    const btn = document.createElement('button');
    btn.id = 'claude-auth-submit';
    btn.textContent = 'Connect';
    btn.onclick = submitAuth;
    box.appendChild(btn);
    modal.appendChild(box);
    document.body.appendChild(modal);
    setTimeout(() => input.focus(), 100);
  }

  function submitAuth() {
    const input = document.getElementById('claude-auth-input');
    const val = input.value.trim();
    if (!val) return;
    token = val;
    sessionStorage.setItem('claude_token', token);
    const modal = document.getElementById('claude-auth-modal');
    if (modal) modal.remove();
    connect();
  }

  // --- Init ---
  let panelOpened = false;

  document.addEventListener('DOMContentLoaded', () => {
    buildUI();
    // Don't auto-connect — wait until the user opens the chat panel
  });
})();
