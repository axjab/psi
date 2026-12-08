// adapters.mjs — deterministic format detection and normalisation of raw input into text with location markers.
// Interface (core and project adapters alike):
//   { name, version, type: 'adapter', description, detect(ctx) -> score 0..1, normalize(ctx) -> { text, format, title? } }
//   ctx = { filename, ext, bytes (Buffer), text (string | null when binary), size }
// The highest score wins; project adapters win ties. A format with no adapter is marked agent-read.

const BINARY_EXT = new Set(['pdf', 'docx', 'doc', 'xlsx', 'xls', 'pptx', 'ppt', 'odt', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'zip', 'gz', 'tar', 'mp3', 'mp4', 'm4a', 'wav']);
const CODE_EXT = {
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', ts: 'typescript', tsx: 'typescript', jsx: 'javascript', py: 'python',
  go: 'go', java: 'java', kt: 'kotlin', rb: 'ruby', rs: 'rust', c: 'c', h: 'c', cpp: 'cpp', cc: 'cpp', hpp: 'cpp', cs: 'csharp',
  php: 'php', swift: 'swift', scala: 'scala', sh: 'shell', bash: 'shell', zsh: 'shell', sql: 'sql', yml: 'yaml', yaml: 'yaml',
  toml: 'toml', ini: 'ini', cfg: 'ini', conf: 'config', env: 'dotenv', properties: 'properties', tf: 'terraform', gradle: 'gradle',
  xml: 'xml', dockerfile: 'dockerfile', makefile: 'makefile', proto: 'protobuf', graphql: 'graphql', vue: 'vue', svelte: 'svelte',
};

export function makeContext(bytes, filename = 'input.txt') {
  const base = String(filename).split('/').pop();
  const lower = base.toLowerCase();
  const ext = lower === 'dockerfile' || lower === 'makefile' ? lower : (lower.includes('.') ? lower.split('.').pop() : '');
  const head = bytes.subarray(0, 8192);
  const binary = BINARY_EXT.has(ext) || head.includes(0);
  let text = null;
  if (!binary) text = bytes.toString('utf8').replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  return { filename: base, ext, bytes, text, size: bytes.length };
}

const tryJson = (ctx) => {
  if (ctx.text === null) return undefined;
  if (ctx._json !== undefined) return ctx._json;
  const t = ctx.text.trim();
  ctx._json = (t.startsWith('{') || t.startsWith('[')) ? (() => { try { return JSON.parse(t); } catch { return null; } })() : null;
  return ctx._json;
};
const day = (v) => {
  if (v === undefined || v === null || v === '') return '';
  const d = typeof v === 'number' ? new Date(v * (v < 1e12 ? 1000 : 1)) : new Date(v);
  return Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 16).replace('T', ' ');
};

// ── ChatGPT export (conversations.json, or a single conversation) ───────────────────────────
function chatgptConversations(j) {
  const arr = Array.isArray(j) ? j : [j];
  return arr.every((c) => c && typeof c === 'object' && c.mapping && typeof c.mapping === 'object') ? arr : null;
}
const chatgpt = {
  name: 'chatgpt-export', version: '1', type: 'adapter', description: 'ChatGPT conversation export (mapping tree; follows the current branch)',
  detect: (ctx) => (chatgptConversations(tryJson(ctx) ?? 0) ? 0.95 : 0),
  normalize(ctx) {
    const out = [];
    for (const c of chatgptConversations(tryJson(ctx))) {
      out.push(`# ChatGPT conversation: ${c.title ?? '(untitled)'}${c.create_time ? ` (${day(c.create_time)})` : ''}`, '');
      const m = c.mapping;
      let node = c.current_node && m[c.current_node] ? c.current_node
        : Object.keys(m).find((k) => !(m[k].children ?? []).length); // deepest leaf when current_node is absent
      const path = [];
      for (const seen = new Set(); node && m[node] && !seen.has(node); node = m[node].parent) { seen.add(node); path.unshift(m[node]); }
      let n = 0;
      for (const nd of path) {
        const msg = nd.message; const role = msg?.author?.role;
        if (!msg || !['user', 'assistant', 'tool'].includes(role)) continue;
        const parts = (msg.content?.parts ?? []).filter((x) => typeof x === 'string').join('\n').trim() || String(msg.content?.text ?? '').trim();
        if (!parts) continue;
        n += 1;
        out.push(`[msg ${n} ${role}${msg.create_time ? ` ${day(msg.create_time)}` : ''}] ${parts}`, '');
      }
    }
    return { text: out.join('\n').trim(), format: 'chat-export', title: chatgptConversations(tryJson(ctx))[0]?.title };
  },
};

// ── Claude.ai export ────────────────────────────────────────────────────────────────────────
function claudeConversations(j) {
  const arr = Array.isArray(j) ? j : [j];
  return arr.every((c) => c && typeof c === 'object' && Array.isArray(c.chat_messages)) ? arr : null;
}
const claudeExport = {
  name: 'claude-export', version: '1', type: 'adapter', description: 'Claude.ai conversation export (chat_messages)',
  detect: (ctx) => (claudeConversations(tryJson(ctx) ?? 0) ? 0.95 : 0),
  normalize(ctx) {
    const out = [];
    for (const c of claudeConversations(tryJson(ctx))) {
      out.push(`# Claude conversation: ${c.name || '(untitled)'}${c.created_at ? ` (${day(c.created_at)})` : ''}`, '');
      c.chat_messages.forEach((msg, i) => {
        const text = String(msg.text || (msg.content ?? []).filter((x) => x.type === 'text').map((x) => x.text).join('\n')).trim();
        if (text) out.push(`[msg ${i + 1} ${msg.sender === 'human' ? 'user' : msg.sender}${msg.created_at ? ` ${day(msg.created_at)}` : ''}] ${text}`, '');
      });
    }
    return { text: out.join('\n').trim(), format: 'chat-export', title: claudeConversations(tryJson(ctx))[0]?.name };
  },
};

// ── transcripts: WebVTT and SRT ─────────────────────────────────────────────────────────────
const TIMING = /^(\d{1,2}:)?(\d{2}):(\d{2})[.,](\d{3})\s+-->\s+/;
function cues(text) {
  const out = [];
  for (const block of text.split(/\n{2,}/)) {
    const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
    const ti = lines.findIndex((l) => TIMING.test(l));
    if (ti < 0) continue;
    const t = lines[ti].match(/^((?:\d{1,2}:)?\d{2}:\d{2})/)[1];
    const hhmmss = t.split(':').length === 2 ? `00:${t}` : t.padStart(8, '0');
    let speaker = ''; const body = [];
    for (let l of lines.slice(ti + 1)) {
      const v = l.match(/^<v(?:\.[^ >]*)?\s+([^>]+)>/);
      if (v) { speaker = v[1].trim(); l = l.replace(/^<v[^>]*>/, ''); }
      l = l.replace(/<\/?[^>]+>/g, '').trim();
      const sp = !speaker && l.match(/^([A-Z][\w .'-]{0,40}):\s+(.*)$/);
      if (sp) { speaker = sp[1]; l = sp[2]; }
      if (l) body.push(l);
    }
    if (body.length) out.push({ t: hhmmss, speaker, text: body.join(' ') });
  }
  const merged = [];
  for (const c of out) {
    const last = merged[merged.length - 1];
    if (last && last.speaker === c.speaker && c.speaker) last.text += ` ${c.text}`; else merged.push({ ...c });
  }
  return merged.map((c) => `[${c.t}${c.speaker ? ` ${c.speaker}` : ''}] ${c.text}`).join('\n');
}
const vtt = {
  name: 'transcript-vtt', version: '1', type: 'adapter', description: 'WebVTT transcript (speakers and timestamps)',
  detect: (ctx) => (ctx.text !== null && (ctx.ext === 'vtt' || /^WEBVTT/.test(ctx.text)) ? 0.95 : 0),
  normalize: (ctx) => ({ text: cues(ctx.text.replace(/^WEBVTT[^\n]*\n/, '')), format: 'transcript' }),
};
const srt = {
  name: 'transcript-srt', version: '1', type: 'adapter', description: 'SRT subtitles/transcript',
  detect: (ctx) => (ctx.text !== null && (ctx.ext === 'srt' || /^\d+\n\d{2}:\d{2}:\d{2},\d{3} --> /.test(ctx.text.trim())) ? 0.9 : 0),
  normalize: (ctx) => ({ text: cues(ctx.text), format: 'transcript' }),
};

// ── e-mail (.eml) ───────────────────────────────────────────────────────────────────────────
const qp = (s) => s.replace(/=\n/g, '').replace(/=([0-9A-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
const email = {
  name: 'email', version: '1', type: 'adapter', description: 'E-mail message (.eml): headers and the text body',
  detect: (ctx) => (ctx.text !== null && (ctx.ext === 'eml' || /^(Return-Path|Received|From|Message-ID|MIME-Version):/im.test(ctx.text.slice(0, 400)) && /^Subject:/im.test(ctx.text.slice(0, 4000))) ? 0.85 : 0),
  normalize(ctx) {
    const [head, ...rest] = ctx.text.split(/\n\n/);
    const hdr = {}; let last = '';
    for (const l of head.split('\n')) {
      if (/^\s/.test(l) && last) hdr[last] += ` ${l.trim()}`;
      else { const m = l.match(/^([\w-]+):\s*(.*)$/); if (m) { last = m[1].toLowerCase(); hdr[last] = m[2]; } }
    }
    let body = rest.join('\n\n');
    const boundary = (hdr['content-type'] ?? '').match(/boundary="?([^";]+)"?/)?.[1];
    if (boundary) {
      const parts = body.split(`--${boundary}`);
      const plain = parts.find((x) => /content-type:\s*text\/plain/i.test(x)) ?? parts.find((x) => /content-type:\s*text\//i.test(x)) ?? '';
      const [ph, ...pb] = plain.replace(/^\n/, '').split(/\n\n/);
      body = pb.join('\n\n');
      if (/quoted-printable/i.test(ph)) body = qp(body);
      if (/base64/i.test(ph)) body = Buffer.from(body.replace(/\s/g, ''), 'base64').toString('utf8');
    } else if (/quoted-printable/i.test(hdr['content-transfer-encoding'] ?? '')) body = qp(body);
    const lines = ['from', 'to', 'cc', 'date', 'subject'].filter((k) => hdr[k]).map((k) => `${k[0].toUpperCase()}${k.slice(1)}: ${hdr[k]}`);
    return { text: `${lines.join('\n')}\n\n${body.trim()}`, format: 'email', title: hdr.subject };
  },
};

// ── HTML ────────────────────────────────────────────────────────────────────────────────────
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“' };
const decode = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => (e[0] === '#' ? String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : ENT[e.toLowerCase()] ?? m));
const html = {
  name: 'html', version: '1', type: 'adapter', description: 'HTML page: readable text with headings, lists and link targets',
  detect: (ctx) => (ctx.text !== null && (['html', 'htm'].includes(ctx.ext) || /^\s*(<!doctype html|<html)/i.test(ctx.text)) ? 0.9 : 0),
  normalize(ctx) {
    let h = ctx.text;
    const title = decode((h.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '').trim());
    h = h.replace(/<(script|style|noscript|svg|template|iframe|nav)\b[\s\S]*?<\/\1>/gi, '').replace(/<!--[\s\S]*?-->/g, '');
    h = h.replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_, n, t) => `\n\n${'#'.repeat(Number(n))} ${t.replace(/<[^>]+>/g, '').trim()}\n\n`);
    h = h.replace(/<a\s[^>]*href="(https?:[^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_, u, t) => { const tt = t.replace(/<[^>]+>/g, '').trim(); return tt && tt !== u ? `${tt} (${u})` : u; });
    h = h.replace(/<li[^>]*>/gi, '\n- ').replace(/<(br|hr)\s*\/?>/gi, '\n').replace(/<\/(p|div|section|article|tr|table|ul|ol|blockquote|pre|header|footer|main)>/gi, '\n\n')
      .replace(/<(td|th)[^>]*>/gi, ' | ').replace(/<[^>]+>/g, '');
    const text = decode(h).split('\n').map((l) => l.replace(/[ \t]+/g, ' ').trim()).join('\n').replace(/\n{3,}/g, '\n\n').trim();
    return { text: title ? `# ${title}\n\n${text}` : text, format: 'web-page', title };
  },
};

// ── generic JSON (API data and anything structured without a better adapter) ────────────────
const json = {
  name: 'json', version: '1', type: 'adapter', description: 'Generic JSON, pretty-printed (API responses, exports)',
  detect: (ctx) => (tryJson(ctx) ? 0.5 : 0),
  normalize: (ctx) => ({ text: JSON.stringify(tryJson(ctx), null, 2), format: 'json' }),
};

// ── source code and configuration ───────────────────────────────────────────────────────────
const code = {
  name: 'code', version: '1', type: 'adapter', description: 'Source code and configuration, with [L<n>] line markers',
  detect: (ctx) => (ctx.text !== null && (CODE_EXT[ctx.ext] || ctx.filename.startsWith('.env')) ? 0.8 : 0),
  normalize: (ctx) => ({
    text: `# ${ctx.filename} (${CODE_EXT[ctx.ext] ?? 'config'})\n\n${ctx.text.split('\n').map((l, i) => `[L${i + 1}] ${l}`).join('\n')}`,
    format: `code:${CODE_EXT[ctx.ext] ?? 'config'}`,
  }),
};

// ── plain text and Markdown (fallback for any text) ─────────────────────────────────────────
const text = {
  name: 'text', version: '1', type: 'adapter', description: 'Plain text and Markdown (as is)',
  detect: (ctx) => (ctx.text !== null ? (['md', 'markdown', 'txt', 'text', 'log', 'csv', 'tsv'].includes(ctx.ext) ? 0.4 : 0.1) : 0),
  normalize: (ctx) => ({ text: ctx.text.trim(), format: ['md', 'markdown'].includes(ctx.ext) ? 'markdown' : 'text' }),
};

// ── binary formats: the agent reads the raw file (logged as a manual step → tool candidate) ─
const binary = {
  name: 'agent-read', version: '1', type: 'adapter', description: 'Binary formats with no text adapter (PDF, Office, images): the agent reads the raw file',
  detect: (ctx) => (ctx.text === null ? 0.05 : 0),
  normalize: (ctx) => ({ text: `[binary input ${ctx.filename}, ${ctx.size} bytes, .${ctx.ext || '?'}: no text adapter. Read the raw file named in the header.]`, format: `binary:${ctx.ext || 'unknown'}`, agent_read: true }),
};

export const CORE_ADAPTERS = [chatgpt, claudeExport, vtt, srt, email, html, code, json, text, binary];

/** Pick the best adapter (project adapters first on ties) and normalise. Never throws on bad input: falls back. */
export function normalize(ctx, projectAdapters = []) {
  const cands = [...projectAdapters.map((a) => ({ a, bonus: 0.001 })), ...CORE_ADAPTERS.map((a) => ({ a, bonus: 0 }))];
  let best = null;
  for (const { a, bonus } of cands) {
    let s = 0;
    try { s = Number(a.detect(ctx)) || 0; } catch { s = 0; }
    if (s > 0 && (!best || s + bonus > best.score)) best = { a, score: s + bonus };
  }
  for (const pick of [best?.a, text, binary]) {
    if (!pick) continue;
    try {
      const r = pick.normalize(ctx);
      if (r && typeof r.text === 'string') return { ...r, adapter: pick.name, adapter_version: pick.version, project_adapter: projectAdapters.includes(pick) };
    } catch { /* fall through to a simpler adapter */ }
  }
  return { text: '', format: 'unknown', adapter: 'none', adapter_version: '0' };
}
