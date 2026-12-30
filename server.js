const fs = require('fs');
const path = require('path');
const express = require('express');
const cors = require('cors');
const Anthropic = require('@anthropic-ai/sdk');

const app = express();
app.use(cors());
app.use(express.json({ limit: '20mb' }));

// 常驻历史聊天记录截断上限（字符数），控制在缓存安全线内以减少重复写入开销
const MAX_INLINE_HISTORY_CHARS = 2000;
// 同步到 GitHub 的聊天记录条数上限（避免整包过大导致同步失败）
const MAX_GITHUB_SYNC_MESSAGES = 1000;

// 聊天记录与上传图片持久化目录（发图不丢记录）
const DATA_DIR = path.join(__dirname, 'data');
const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
const CHAT_HISTORY_FILE = path.join(DATA_DIR, 'chat_history.json');
const CALENDAR_SYNC_FILE = path.join(DATA_DIR, 'calendar_sync.json');
const PROACTIVE_STATE_FILE = path.join(DATA_DIR, 'proactive_state.json');

fs.mkdirSync(UPLOADS_DIR, { recursive: true });
if (!fs.existsSync(CHAT_HISTORY_FILE)) {
  fs.writeFileSync(
    CHAT_HISTORY_FILE,
    JSON.stringify({ messages: [], updatedAt: 0, githubSyncedAt: 0 }, null, 2),
    'utf8'
  );
}

app.use('/uploads', express.static(UPLOADS_DIR));

// 自动将仓库文件同步提交到 GitHub 仓库（需在 Render 配置 GITHUB_TOKEN 与 GITHUB_REPO）
const GITHUB_TOKEN = (process.env.GITHUB_TOKEN || '').trim();
const GITHUB_REPO = (process.env.GITHUB_REPO || '').trim();
const GITHUB_BRANCH = (process.env.GITHUB_BRANCH || 'main').trim();
const GITHUB_SYNC_CHAT_HISTORY =
  String(process.env.GITHUB_SYNC_CHAT_HISTORY || 'true').toLowerCase() !==
  'false';
const GITHUB_QUOTES_FILE = 'love-quotes.txt';
const GITHUB_MEMORY_NOTES_FILE = 'memory-notes.json';
const GITHUB_DOG_JOURNAL_FILE = 'dog-journal.json';
const GITHUB_CHAT_HISTORY_FILE = 'data/chat_history.json';

let lastChatHistoryGitHubSyncAt = 0;
let lastChatHistoryGitHubError = '';
let chatHistorySyncTimer = null;
let pendingChatHistoryPayload = null;
let chatHistoryGitHubChain = Promise.resolve();
let memoryWriteChain = Promise.resolve();

function hasGitHubConfig() {
  return Boolean(GITHUB_TOKEN && GITHUB_REPO);
}

function encodeRepoPath(filePathInRepo = '') {
  return String(filePathInRepo)
    .split('/')
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

async function fetchFileFromGitHub(filePathInRepo) {
  if (!hasGitHubConfig()) return null;
  const apiUrl = `https://api.github.com/repos/${GITHUB_REPO}/contents/${encodeRepoPath(
    filePathInRepo
  )}?ref=${encodeURIComponent(GITHUB_BRANCH)}`;
  const headers = {
    Authorization: `Bearer ${GITHUB_TOKEN}`,
    Accept: 'application/vnd.github+json',
    'User-Agent': 'my-claude-backend',
  };
  const resp = await fetch(apiUrl, { headers });
  if (!resp.ok) return null;
  const data = await resp.json();
  if (!data?.content) return null;
  return Buffer.from(String(data.content).replace(/\n/g, ''), 'base64').toString(
    'utf8'
  );
}

async function syncFileToGitHub(
  filePathInRepo,
  contentText,
  commitMessage = 'chore: sync data file'
) {
  if (!hasGitHubConfig()) {
    console.warn(
      '[github-sync] 未配置 GITHUB_TOKEN 或 GITHUB_REPO，仅写入本地临时文件'
    );
    return { synced: false, reason: 'missing_github_config' };
  }

  const apiUrl = `https://api.github.com/repos/${GITHUB_REPO}/contents/${encodeRepoPath(
    filePathInRepo
  )}`;
  const headers = {
    Authorization: `Bearer ${GITHUB_TOKEN}`,
    Accept: 'application/vnd.github+json',
    'Content-Type': 'application/json',
    'User-Agent': 'my-claude-backend',
  };

  let currentSha = '';
  const getResp = await fetch(
    `${apiUrl}?ref=${encodeURIComponent(GITHUB_BRANCH)}`,
    { headers }
  );
  if (getResp.ok) {
    const fileData = await getResp.json();
    currentSha = fileData.sha || '';
  } else if (getResp.status === 401 || getResp.status === 403) {
    const errBody = await getResp.text();
    const err = new Error(
      `GitHub 读取 SHA 失败 ${getResp.status}: ${errBody}`
    );
    err.statusCode = getResp.status;
    throw err;
  }

  const serializedText = String(contentText || '');
  const byteSize = Buffer.byteLength(serializedText, 'utf8');

  const putResp = await fetch(apiUrl, {
    method: 'PUT',
    headers,
    body: JSON.stringify({
      message: commitMessage,
      content: Buffer.from(serializedText, 'utf8').toString('base64'),
      branch: GITHUB_BRANCH,
      ...(currentSha ? { sha: currentSha } : {}),
    }),
  });

  if (!putResp.ok) {
    const errBody = await putResp.text();
    const err = new Error(
      `GitHub 同步失败 ${putResp.status} (${byteSize} bytes): ${errBody}`
    );
    err.statusCode = putResp.status;
    throw err;
  }

  console.log(
    `[github-sync] 已自动同步 ${filePathInRepo} 到 ${GITHUB_REPO}@${GITHUB_BRANCH} (${byteSize} bytes)`
  );
  return { synced: true };
}

async function syncFileToGitHubWithRetry(
  filePathInRepo,
  contentText,
  commitMessage = 'chore: sync data file',
  maxRetries = 2
) {
  let lastErr = null;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      return await syncFileToGitHub(filePathInRepo, contentText, commitMessage);
    } catch (err) {
      lastErr = err;
      const status = Number(err?.statusCode || 0);
      const msg = String(err?.message || '');
      const retryable =
        [409, 422, 500, 502, 503, 504].includes(status) ||
        /\b(409|422|500|502|503|504)\b/.test(msg) ||
        msg.toLowerCase().includes('fetch failed');
      if (!retryable || attempt === maxRetries) break;
      await new Promise((r) => setTimeout(r, 600 * (attempt + 1)));
    }
  }
  throw lastErr;
}

function normalizeStoredChatMessages(incomingList = []) {
  const safeList = Array.isArray(incomingList) ? incomingList : [];
  return safeList.map((msg) => {
    if (!msg || typeof msg !== 'object') return msg;
    const copy = { ...msg };
    if (copy.image && typeof copy.image === 'object') {
      const imgUrl =
        copy.image.url ||
        (typeof copy.image.previewUrl === 'string' &&
        copy.image.previewUrl.includes('/uploads/')
          ? copy.image.previewUrl.slice(copy.image.previewUrl.indexOf('/uploads/'))
          : '');
      if (imgUrl) {
        copy.image = {
          url: imgUrl,
          mediaType: copy.image.mediaType || 'image/jpeg',
        };
      } else {
        delete copy.image;
      }
    }
    return copy;
  });
}

function isProactiveMessage(msg) {
  return Boolean(
    msg &&
      (msg.proactive === true ||
        String(msg.id || '').startsWith('proactive_'))
  );
}

function getMessageFingerprint(msg) {
  const role = msg?.role || '';
  const ts = Number(msg?.timestamp || msg?.createdAt || 0);
  const content =
    typeof msg?.content === 'string'
      ? msg.content
      : JSON.stringify(msg?.content || '');
  return `${role}|${ts}|${content.slice(0, 80)}`;
}

function mergePreservingProactive(existingList = [], incomingList = []) {
  const existing = Array.isArray(existingList) ? existingList : [];
  const incoming = Array.isArray(incomingList) ? incomingList : [];

  const incomingIds = new Set(
    incoming.map((m) => m && m.id).filter(Boolean)
  );
  const incomingFingerprints = new Set(
    incoming.map((m) => getMessageFingerprint(m))
  );

  const missingProactive = existing.filter((m) => {
    if (!isProactiveMessage(m)) return false;
    if (m.id && incomingIds.has(m.id)) return false;
    return !incomingFingerprints.has(getMessageFingerprint(m));
  });

  if (missingProactive.length === 0) return incoming;

  const merged = [...incoming, ...missingProactive];
  merged.sort((a, b) => {
    const ta = Number(a?.timestamp || a?.createdAt || 0);
    const tb = Number(b?.timestamp || b?.createdAt || 0);
    if (ta && tb && ta !== tb) return ta - tb;
    return 0;
  });
  return merged;
}

function readPersistedChatHistory() {
  try {
    if (!fs.existsSync(CHAT_HISTORY_FILE)) {
      return { messages: [], updatedAt: 0, githubSyncedAt: 0 };
    }
    const raw = fs.readFileSync(CHAT_HISTORY_FILE, 'utf8').trim();
    if (!raw) return { messages: [], updatedAt: 0, githubSyncedAt: 0 };
    const parsed = JSON.parse(raw);
    return {
      messages: normalizeStoredChatMessages(parsed?.messages),
      updatedAt: Number(parsed?.updatedAt) || 0,
      githubSyncedAt: Number(parsed?.githubSyncedAt) || 0,
    };
  } catch (err) {
    console.error('[chat-history] 读取失败:', err.message);
    return { messages: [], updatedAt: 0, githubSyncedAt: 0 };
  }
}

function persistChatHistoryFile(payload) {
  fs.writeFileSync(
    CHAT_HISTORY_FILE,
    JSON.stringify(payload, null, 2),
    'utf8'
  );
}

function runChatHistoryGitHubSyncNow(payload) {
  if (!hasGitHubConfig() || !GITHUB_SYNC_CHAT_HISTORY) {
    return Promise.resolve({ synced: false, reason: 'disabled_or_missing_config' });
  }

  const trimmedMessages = Array.isArray(payload?.messages)
    ? payload.messages.slice(-MAX_GITHUB_SYNC_MESSAGES)
    : [];
  const snapshot = {
    messages: trimmedMessages,
    updatedAt: Number(payload?.updatedAt) || Date.now(),
  };

  const task = chatHistoryGitHubChain.then(async () => {
    try {
      const res = await syncFileToGitHubWithRetry(
        GITHUB_CHAT_HISTORY_FILE,
        JSON.stringify(snapshot, null, 2),
        `chore: sync chat_history.json (latest ${snapshot.messages.length})`,
        2
      );
      const syncedAt = Date.now();
      lastChatHistoryGitHubSyncAt = syncedAt;
      lastChatHistoryGitHubError = '';

      const current = readPersistedChatHistory();
      persistChatHistoryFile({
        ...current,
        githubSyncedAt: syncedAt,
      });

      return { synced: Boolean(res?.synced), syncedAt };
    } catch (err) {
      const msg = err?.message || '未知 GitHub 同步错误';
      lastChatHistoryGitHubError = msg;
      console.error('[github-sync] 同步聊天记录失败:', msg);
      return { synced: false, error: msg };
    }
  });

  chatHistoryGitHubChain = task.catch(() => {});
  return task;
}

function scheduleChatHistoryGitHubSync(payload, { immediate = false } = {}) {
  if (!hasGitHubConfig() || !GITHUB_SYNC_CHAT_HISTORY) return;
  const trimmedMessages = Array.isArray(payload?.messages)
    ? payload.messages.slice(-MAX_GITHUB_SYNC_MESSAGES)
    : [];
  pendingChatHistoryPayload = {
    messages: trimmedMessages,
    updatedAt: Number(payload?.updatedAt) || Date.now(),
  };

  if (chatHistorySyncTimer) {
    clearTimeout(chatHistorySyncTimer);
    chatHistorySyncTimer = null;
  }

  const flush = () => {
    const snapshot = pendingChatHistoryPayload;
    pendingChatHistoryPayload = null;
    if (!snapshot) return;
    runChatHistoryGitHubSyncNow(snapshot);
  };

  if (immediate) {
    flush();
  } else {
    chatHistorySyncTimer = setTimeout(flush, 1500);
  }
}

function writePersistedChatHistory(
  incomingList = [],
  { syncGitHub = true, force = false, immediateSync = false } = {}
) {
  const normalized = normalizeStoredChatMessages(incomingList);
  const existing = readPersistedChatHistory();
  const existingCount = existing.messages.length;

  if (
    !force &&
    existingCount >= 100 &&
    normalized.length < Math.floor(existingCount * 0.5)
  ) {
    console.warn(
      `[chat-history] 已拦截疑似降级覆盖: incoming=${normalized.length}, existing=${existingCount}`
    );
    return {
      messages: existing.messages,
      updatedAt: existing.updatedAt,
      githubSyncedAt: existing.githubSyncedAt,
      blocked: true,
    };
  }

  const mergedMessages = force
    ? normalized
    : mergePreservingProactive(existing.messages, normalized);

  const payload = {
    messages: mergedMessages,
    updatedAt: Date.now(),
    githubSyncedAt: existing.githubSyncedAt || 0,
  };
  persistChatHistoryFile(payload);

  if (syncGitHub && GITHUB_SYNC_CHAT_HISTORY) {
    scheduleChatHistoryGitHubSync(payload, { immediate: immediateSync });
  }
  return { ...payload, blocked: false };
}

async function restoreChatHistoryFromGitHubIfNeeded() {
  if (!hasGitHubConfig()) return;
  const local = readPersistedChatHistory();
  try {
    const remoteRaw = await fetchFileFromGitHub(GITHUB_CHAT_HISTORY_FILE);
    if (!remoteRaw) return;
    const remoteParsed = JSON.parse(remoteRaw);
    const remoteMessages = normalizeStoredChatMessages(remoteParsed?.messages);
    const remoteUpdatedAt = Number(remoteParsed?.updatedAt) || 0;

    const shouldRestore =
      remoteMessages.length > 0 && local.messages.length === 0;

    if (shouldRestore) {
      persistChatHistoryFile({
        messages: remoteMessages,
        updatedAt: remoteUpdatedAt || Date.now(),
        githubSyncedAt: remoteUpdatedAt || 0,
      });
      console.log(
        `[chat-history] 本地为空，已从 GitHub 恢复 ${remoteMessages.length} 条聊天记录`
      );
      return;
    }

    const merged = mergePreservingProactive(local.messages, remoteMessages);
    if (merged.length > local.messages.length) {
      persistChatHistoryFile({
        messages: merged,
        updatedAt: Math.max(local.updatedAt, remoteUpdatedAt, Date.now()),
        githubSyncedAt: remoteUpdatedAt || local.githubSyncedAt || 0,
      });
      console.log(
        `[chat-history] 已从 GitHub 补回 ${merged.length - local.messages.length} 条遗漏主动消息`
      );
    } else if (remoteMessages.length > local.messages.length) {
      console.log(
        `[chat-history] 启动跳过覆盖：本地 ${local.messages.length} 条 (updatedAt=${local.updatedAt})，远端 ${remoteMessages.length} 条 (updatedAt=${remoteUpdatedAt})`
      );
    }
  } catch (err) {
    console.warn('[chat-history] 启动恢复跳过:', err.message);
  }
}

// 1. 读取固定核心档案（core-profile.txt），放入 system 最前面（变动最少）
const CORE_PROFILE_PATH = path.join(__dirname, 'core-profile.txt');
let coreProfileText = '';
try {
  if (fs.existsSync(CORE_PROFILE_PATH)) {
    coreProfileText = fs.readFileSync(CORE_PROFILE_PATH, 'utf8').trim();
    console.log(
      `[memory] 已加载 core-profile.txt，长度: ${coreProfileText.length} 字符`
    );
  } else {
    console.log('[memory] 未找到 core-profile.txt，跳过核心档案注入');
  }
} catch (err) {
  console.error('[memory] 读取 core-profile.txt 失败:', err.message);
}

// 2. 读取心动语录（love-quotes.txt），每次请求动态读取，方便随时按日期增删改
const LOVE_QUOTES_PATH = path.join(__dirname, 'love-quotes.txt');
function readLoveQuotesText() {
  try {
    if (fs.existsSync(LOVE_QUOTES_PATH)) {
      return fs.readFileSync(LOVE_QUOTES_PATH, 'utf8').trim();
    }
  } catch (err) {
    console.error('[memory] 读取 love-quotes.txt 失败:', err.message);
  }
  return '';
}

function ensureLoveQuotesFile() {
  if (fs.existsSync(LOVE_QUOTES_PATH)) {
    return fs.readFileSync(LOVE_QUOTES_PATH, 'utf8');
  }
  const initial = '【安安心动语录】\n\n【顾青心动语录】\n';
  fs.writeFileSync(LOVE_QUOTES_PATH, initial, 'utf8');
  return initial;
}

async function syncLoveQuotesToGitHub(
  contentText,
  commitMessage = 'chore: update love-quotes.txt'
) {
  return syncFileToGitHubWithRetry(
    GITHUB_QUOTES_FILE,
    contentText,
    commitMessage,
    2
  );
}

async function syncMemoryNotesToGitHub(
  notesArray,
  commitMessage = 'chore: update memory-notes.json'
) {
  const serialized = JSON.stringify(
    Array.isArray(notesArray) ? notesArray : [],
    null,
    2
  );
  return syncFileToGitHubWithRetry(
    GITHUB_MEMORY_NOTES_FILE,
    serialized,
    commitMessage,
    2
  );
}

function runMemoryMutation(fn) {
  const task = memoryWriteChain.then(fn);
  memoryWriteChain = task.catch(() => {});
  return task;
}

// =========================================================================
// 2.2 小狗手记存储与按需检索（存 dog-journal.json + 同步 GitHub，不常驻每轮上下文）
// =========================================================================
const DOG_JOURNAL_PATH = path.join(__dirname, 'dog-journal.json');

function readDogJournalEntries() {
  try {
    if (!fs.existsSync(DOG_JOURNAL_PATH)) {
      return [];
    }
    const raw = fs.readFileSync(DOG_JOURNAL_PATH, 'utf8').trim();
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed;
    return Array.isArray(parsed?.entries) ? parsed.entries : [];
  } catch (err) {
    console.error('[dog-journal] 读取失败:', err.message);
    return [];
  }
}

function writeDogJournalEntries(entries = []) {
  const safeList = Array.isArray(entries) ? entries : [];
  fs.writeFileSync(
    DOG_JOURNAL_PATH,
    JSON.stringify(safeList, null, 2),
    'utf8'
  );
  return safeList;
}

async function syncDogJournalToGitHub(
  entriesArray,
  commitMessage = 'chore: update dog-journal.json'
) {
  const serialized = JSON.stringify(
    Array.isArray(entriesArray) ? entriesArray : [],
    null,
    2
  );
  return syncFileToGitHubWithRetry(
    GITHUB_DOG_JOURNAL_FILE,
    serialized,
    commitMessage,
    2
  );
}

function searchDogJournalEntries(queryStr = '', limit = 5) {
  const entries = readDogJournalEntries();
  if (entries.length === 0) {
    return '【小狗手记检索结果】当前小狗手记里还没有内容。';
  }

  const rawQuery = String(queryStr || '').trim();
  const lowerQuery = rawQuery.toLowerCase();

  let matched = [];
  if (!lowerQuery || ['最新', '最近', '全部', 'all'].includes(lowerQuery)) {
    matched = entries.slice(0, limit);
  } else {
    const terms = lowerQuery
      .split(/[,，、|/|\s]+/)
      .map((t) => t.trim())
      .filter(Boolean);

    const scored = entries
      .map((item, idx) => {
        const hay = `${item?.date || ''} ${item?.title || ''} ${
          item?.content || ''
        }`.toLowerCase();
        let score = 0;
        for (const term of terms) {
          if (hay.includes(term)) {
            score += /^\d{1,2}\.\d{1,2}$|^\d{4}-\d{2}-\d{2}$/.test(term)
              ? 6
              : 3;
          }
        }
        return { item, idx, score };
      })
      .filter((entry) => entry.score > 0)
      .sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return a.idx - b.idx;
      });

    matched = scored.slice(0, limit).map((entry) => entry.item);
  }

  if (matched.length === 0) {
    return `【小狗手记检索结果（查询：${rawQuery}）】未找到匹配的手记。`;
  }

  const lines = matched.map((item, idx) => {
    const dateLabel = item?.date || '无日期';
    const titleLabel = item?.title || '无标题';
    const bodyText = String(item?.content || '').trim();
    const trimmedBody =
      bodyText.length > 1000 ? `${bodyText.slice(0, 1000)}…` : bodyText;
    return `${idx + 1}. [${dateLabel}] ${titleLabel}：${trimmedBody}`;
  });

  return `【小狗手记检索结果（查询：${rawQuery || '最近'}，命中 ${
    matched.length
  } 条）】\n${lines.join('\n')}`;
}

function getTodayMonthDay() {
  const now = new Date();
  const utcMs = now.getTime() + now.getTimezoneOffset() * 60000;
  const sgNow = new Date(utcMs + 8 * 3600 * 1000);
  const month = sgNow.getMonth() + 1;
  const day = String(sgNow.getDate()).padStart(2, '0');
  return `${month}.${day}`;
}

function getYesterdayMonthDay() {
  const now = new Date();
  const utcMs = now.getTime() + now.getTimezoneOffset() * 60000;
  const sgYesterday = new Date(utcMs + 8 * 3600 * 1000 - 24 * 3600 * 1000);
  const month = sgYesterday.getMonth() + 1;
  const day = String(sgYesterday.getDate()).padStart(2, '0');
  return `${month}.${day}`;
}

function getRecentMonthDayLabels(daysBack = 14) {
  const labels = [];
  const now = new Date();
  const utcMs = now.getTime() + now.getTimezoneOffset() * 60000;
  for (let offset = 1; offset <= daysBack; offset += 1) {
    const d = new Date(utcMs + 8 * 3600 * 1000 - offset * 24 * 3600 * 1000);
    labels.push(`${d.getMonth() + 1}.${String(d.getDate()).padStart(2, '0')}`);
  }
  return labels;
}

function cleanDateLabel(dateStr = '') {
  return String(dateStr || '')
    .trim()
    .replace(/[：:]$/, '');
}

function isDateHeaderLine(line = '') {
  return /^\d{1,2}\.\d{1,2}(?:[：:])?$/.test(String(line || '').trim());
}

function normalizeEntryLine(text = '') {
  const trimmed = String(text || '').trim();
  if (!trimmed) return '';
  return trimmed.startsWith('-') ? trimmed : `- ${trimmed}`;
}

function stripBulletPrefix(line = '') {
  return String(line || '')
    .trim()
    .replace(/^-\s*/, '')
    .trim();
}

function getSectionBounds(normalizedText, headerTag) {
  const sectionStart = normalizedText.indexOf(headerTag);
  if (sectionStart === -1) return null;

  const afterHeaderIdx = sectionStart + headerTag.length;
  const restAfterHeader = normalizedText.slice(afterHeaderIdx);
  const nextSectionMatch = restAfterHeader.match(/\n【[^】]+】/);
  const sectionEnd = nextSectionMatch
    ? afterHeaderIdx + nextSectionMatch.index
    : normalizedText.length;

  return { sectionStart, afterHeaderIdx, sectionEnd };
}

function cleanupEmptyDateBlocks(lines = []) {
  const result = [];
  for (let i = 0; i < lines.length; i += 1) {
    const current = lines[i];
    if (isDateHeaderLine(current)) {
      let nextIdx = i + 1;
      while (nextIdx < lines.length && lines[nextIdx].trim() === '') {
        nextIdx += 1;
      }
      const nextLine = nextIdx < lines.length ? lines[nextIdx].trim() : '';
      if (!nextLine || isDateHeaderLine(nextLine)) {
        i = nextIdx - 1;
        continue;
      }
    }
    result.push(current);
  }
  while (result.length > 0 && result[result.length - 1].trim() === '') {
    result.pop();
  }
  return result;
}

function writeSectionBody(normalizedText, bounds, lines) {
  const cleaned = cleanupEmptyDateBlocks(lines);
  const updatedSectionBody =
    cleaned.length > 0 ? `\n${cleaned.join('\n')}\n` : '\n';
  return (
    normalizedText.slice(0, bounds.afterHeaderIdx) +
    updatedSectionBody +
    normalizedText.slice(bounds.sectionEnd)
  );
}

function appendQuoteUnderDate(existingText, headerTag, dateLabel, entryLine) {
  const normalized = String(existingText || '').replace(/\r\n/g, '\n');
  const bounds = getSectionBounds(normalized, headerTag);

  if (!bounds) {
    return `${normalized.trim()}\n\n${headerTag}\n${dateLabel}\n${entryLine}\n`;
  }

  const lines = normalized
    .slice(bounds.afterHeaderIdx, bounds.sectionEnd)
    .split('\n');
  const dateHeaderIdx = lines.findIndex(
    (line) => cleanDateLabel(line) === dateLabel
  );

  if (dateHeaderIdx !== -1) {
    let insertIdx = dateHeaderIdx + 1;
    while (insertIdx < lines.length) {
      const trimmed = lines[insertIdx].trim();
      if (isDateHeaderLine(trimmed)) {
        break;
      }
      insertIdx += 1;
    }
    while (
      insertIdx > dateHeaderIdx + 1 &&
      lines[insertIdx - 1].trim() === ''
    ) {
      insertIdx -= 1;
    }
    lines.splice(insertIdx, 0, entryLine);
  } else {
    while (lines.length > 0 && lines[lines.length - 1].trim() === '') {
      lines.pop();
    }
    if (lines.length > 0) {
      lines.push('');
    }
    lines.push(dateLabel, entryLine);
  }

  return writeSectionBody(normalized, bounds, lines);
}

function mutateQuoteInSection(
  existingText,
  headerTag,
  { action, dateLabel, targetQuote, newQuote, newDateLabel }
) {
  const normalized = String(existingText || '').replace(/\r\n/g, '\n');
  const bounds = getSectionBounds(normalized, headerTag);
  if (!bounds) {
    return { ok: false, error: `未找到分类 ${headerTag}` };
  }

  const targetPlain = stripBulletPrefix(targetQuote);
  if (!targetPlain) {
    return { ok: false, error: '请提供要修改或删除的原语录 targetQuote' };
  }

  const lines = normalized
    .slice(bounds.afterHeaderIdx, bounds.sectionEnd)
    .split('\n');
  let currentDate = '';
  let matchedLineIdx = -1;

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (isDateHeaderLine(trimmed)) {
      currentDate = cleanDateLabel(trimmed);
      continue;
    }
    if (!trimmed.startsWith('-')) continue;

    const linePlain = stripBulletPrefix(trimmed);
    const dateMatches = !dateLabel || currentDate === dateLabel;
    if (
      dateMatches &&
      (linePlain === targetPlain || linePlain.includes(targetPlain))
    ) {
      matchedLineIdx = i;
      break;
    }
  }

  if (matchedLineIdx === -1) {
    return { ok: false, error: '未匹配到对应的心动语录条目' };
  }

  if (action === 'delete') {
    lines.splice(matchedLineIdx, 1);
    return { ok: true, content: writeSectionBody(normalized, bounds, lines) };
  }

  const replacementLine = normalizeEntryLine(newQuote);
  if (!replacementLine) {
    return { ok: false, error: '修改语录时 newQuote 不能为空' };
  }

  const effectiveDate =
    newDateLabel || dateLabel || currentDate || getTodayMonthDay();

  if (newDateLabel && newDateLabel !== currentDate) {
    lines.splice(matchedLineIdx, 1);
    const removedText = writeSectionBody(normalized, bounds, lines);
    return {
      ok: true,
      content: appendQuoteUnderDate(
        removedText,
        headerTag,
        effectiveDate,
        replacementLine
      ),
    };
  }

  lines[matchedLineIdx] = replacementLine;
  return { ok: true, content: writeSectionBody(normalized, bounds, lines) };
}

function replaceSectionContent(existingText, headerTag, rawSectionContent) {
  const normalized = String(existingText || '').replace(/\r\n/g, '\n');
  const cleanBody = String(rawSectionContent || '')
    .replace(/\r\n/g, '\n')
    .replace(/^\s*【[^】]+】\s*\n?/, '')
    .trim();

  const bounds = getSectionBounds(normalized, headerTag);
  if (!bounds) {
    const suffix = cleanBody
      ? `${headerTag}\n${cleanBody}\n`
      : `${headerTag}\n`;
    return `${normalized.trim()}\n\n${suffix}`;
  }

  return writeSectionBody(
    normalized,
    bounds,
    cleanBody ? cleanBody.split('\n') : []
  );
}

function buildInlineLoveQuotesText(fullText = '') {
  const normalized = String(fullText || '')
    .replace(/\r\n/g, '\n')
    .trim();
  if (!normalized) return '';

  const todayLabel = getTodayMonthDay();
  const yesterdayLabel = getYesterdayMonthDay();
  const fallbackLabels = getRecentMonthDayLabels(14);
  const sections = normalized.split(/\n(?=【[^】]+】)/);

  const pickedSections = sections
    .map((sec) => {
      const lines = sec.split('\n');
      const header = lines[0] || '';
      const targetDates = new Set([todayLabel, yesterdayLabel]);

      const hasYesterday = lines.some(
        (l) => isDateHeaderLine(l) && cleanDateLabel(l) === yesterdayLabel
      );
      if (!hasYesterday) {
        for (const cand of fallbackLabels) {
          if (
            lines.some(
              (l) => isDateHeaderLine(l) && cleanDateLabel(l) === cand
            )
          ) {
            targetDates.add(cand);
            break;
          }
        }
      }

      let keepCurrentDate = false;
      const keptLines = [];
      for (const line of lines.slice(1)) {
        const trimmed = line.trim();
        if (isDateHeaderLine(trimmed)) {
          keepCurrentDate = targetDates.has(cleanDateLabel(trimmed));
          if (keepCurrentDate) {
            keptLines.push(trimmed);
          }
          continue;
        }
        if (keepCurrentDate && trimmed) {
          keptLines.push(line);
        }
      }

      if (keptLines.length === 0) return '';
      return `${header}\n${keptLines.join('\n')}`;
    })
    .filter(Boolean);

  return pickedSections.join('\n\n').trim();
}

function searchLoveQuotesText(queryStr = '', maxSnippets = 5) {
  const fullText = readLoveQuotesText();
  if (!fullText) {
    return '【心动语录检索结果】当前心动语录为空。';
  }

  const rawQuery = String(queryStr || '').trim();
  const blocks = fullText
    .split(/\n{2,}/)
    .map((b) => b.trim())
    .filter(Boolean);

  if (blocks.length === 0) {
    return '【心动语录检索结果】未找到可用条目。';
  }

  const terms = rawQuery
    .split(/[,，、|/|\s]+/)
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);

  if (!rawQuery || terms.length === 0) {
    const tail = blocks.slice(-maxSnippets);
    return `【心动语录检索结果（最近 ${tail.length} 段）】\n\n${tail.join(
      '\n\n'
    )}`;
  }

  const scored = blocks
    .map((block, idx) => {
      const lower = block.toLowerCase();
      let score = 0;
      for (const term of terms) {
        if (lower.includes(term)) {
          score += /^\d{1,2}\.\d{1,2}$/.test(term) ? 6 : 3;
        }
      }
      return { block, idx, score };
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return b.idx - a.idx;
    });

  if (scored.length === 0) {
    return `【心动语录检索结果（查询：${rawQuery}）】未找到匹配的心动语录或段落。`;
  }

  const picked = scored.slice(0, maxSnippets).sort((a, b) => a.idx - b.idx);
  const body = picked
    .map((item) => {
      const trimmed =
        item.block.length > 1600
          ? `${item.block.slice(0, 1600)}\n...(该段较长已截断)`
          : item.block;
      return `--- 语录片段 #${item.idx + 1} ---\n${trimmed}`;
    })
    .join('\n\n');

  return `【心动语录检索结果（查询：${rawQuery}，命中 ${scored.length} 段）】\n\n${body}`;
}

function extractClaudeQuoteActions(rawText = '') {
  const text = String(rawText || '');
  const actions = [];

  const addMatches = [
    ...text.matchAll(
      /\[\[\s*记顾青语录(?:\|([^:\]]+))?\s*:\s*([\s\S]*?)\s*\]\]/gi
    ),
  ];
  for (const m of addMatches) {
    const quote = (m[2] || '').trim();
    if (quote) {
      actions.push({
        action: 'append',
        date: cleanDateLabel(m[1] || '') || getTodayMonthDay(),
        quote,
      });
    }
  }

  const editMatches = [
    ...text.matchAll(
      /\[\[\s*改顾青语录(?:\|([^:\]]+))?\s*:\s*([\s\S]*?)\s*(?:=>|->|→)\s*([\s\S]*?)\s*\]\]/gi
    ),
  ];
  for (const m of editMatches) {
    const targetQuote = (m[2] || '').trim();
    const newQuote = (m[3] || '').trim();
    if (targetQuote && newQuote) {
      actions.push({
        action: 'edit',
        date: cleanDateLabel(m[1] || ''),
        targetQuote,
        newQuote,
      });
    }
  }

  const deleteMatches = [
    ...text.matchAll(
      /\[\[\s*删顾青语录(?:\|([^:\]]+))?\s*:\s*([\s\S]*?)\s*\]\]/gi
    ),
  ];
  for (const m of deleteMatches) {
    const targetQuote = (m[2] || '').trim();
    if (targetQuote) {
      actions.push({
        action: 'delete',
        date: cleanDateLabel(m[1] || ''),
        targetQuote,
      });
    }
  }

  const replaceMatches = [
    ...text.matchAll(/\[\[\s*重写顾青语录\s*:\s*([\s\S]*?)\s*\]\]/gi),
  ];
  for (const m of replaceMatches) {
    actions.push({
      action: 'replace_section',
      content: (m[1] || '').trim(),
    });
  }

  return actions;
}

// =========================================================================
// 2.5 记忆条系统（按需主动搜索 + 克劳德自主增删改，存为 memory-notes.json）
// =========================================================================
const MEMORY_NOTES_PATH = path.join(__dirname, 'memory-notes.json');

function readMemoryNotes() {
  try {
    if (!fs.existsSync(MEMORY_NOTES_PATH)) {
      return [];
    }
    const raw = fs.readFileSync(MEMORY_NOTES_PATH, 'utf8').trim();
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    console.error('[memory-notes] 读取失败:', err.message);
    return [];
  }
}

function writeMemoryNotes(notes = []) {
  const safeList = Array.isArray(notes) ? notes : [];
  fs.writeFileSync(
    MEMORY_NOTES_PATH,
    JSON.stringify(safeList, null, 2),
    'utf8'
  );
  return safeList;
}

async function restoreMemoryNotesFromGitHubIfNeeded() {
  if (!hasGitHubConfig()) return;
  try {
    const remoteRaw = await fetchFileFromGitHub(GITHUB_MEMORY_NOTES_FILE);
    if (!remoteRaw) return;
    const remoteParsed = JSON.parse(remoteRaw);
    if (!Array.isArray(remoteParsed) || remoteParsed.length === 0) return;

    const localNotes = readMemoryNotes();
    const mapById = new Map();
    for (const n of remoteParsed) {
      if (n && n.id) mapById.set(n.id, n);
    }
    for (const n of localNotes) {
      if (!n || !n.id) continue;
      const existing = mapById.get(n.id);
      if (!existing || (n.updatedAt || 0) >= (existing.updatedAt || 0)) {
        mapById.set(n.id, n);
      }
    }
    const merged = Array.from(mapById.values());
    if (merged.length > localNotes.length) {
      writeMemoryNotes(merged);
      console.log(
        `[memory-notes] 已从 GitHub 合并恢复记忆条: ${localNotes.length} -> ${merged.length}`
      );
    }
  } catch (err) {
    console.warn('[memory-notes] 启动恢复跳过:', err.message);
  }
}

function normalizeTags(rawTags) {
  if (Array.isArray(rawTags)) {
    return rawTags
      .map((t) => String(t || '').trim())
      .filter(Boolean)
      .slice(0, 8);
  }
  return String(rawTags || '')
    .split(/[,，、|/|\s]+/)
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(0, 8);
}

function addMemoryNote({ date, tags, content }) {
  const cleanContent = String(content || '').trim();
  if (!cleanContent) {
    return { ok: false, error: '记忆条内容不能为空' };
  }
  const notes = readMemoryNotes();
  const noteDate = cleanDateLabel(date || '') || getTodayMonthDay();
  const tagList = normalizeTags(tags);

  const duplicate = notes.find(
    (n) =>
      n.content === cleanContent ||
      (n.content.includes(cleanContent) && cleanContent.length >= 6)
  );
  if (duplicate) {
    if (tagList.length > 0) {
      duplicate.tags = Array.from(
        new Set([...(duplicate.tags || []), ...tagList])
      );
      duplicate.updatedAt = Date.now();
      writeMemoryNotes(notes);
    }
    return { ok: true, note: duplicate, duplicated: true, notes };
  }

  const newNote = {
    id: `mem_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    date: noteDate,
    tags: tagList,
    content: cleanContent,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  notes.push(newNote);
  writeMemoryNotes(notes);
  return { ok: true, note: newNote, notes };
}

function editMemoryNote({ id, target, newContent, newTags, newDate }) {
  const notes = readMemoryNotes();
  const targetStr = String(target || '').trim();
  let idx = -1;

  if (id) {
    idx = notes.findIndex((n) => n.id === id);
  }
  if (idx === -1 && targetStr) {
    idx = notes.findIndex(
      (n) =>
        n.content === targetStr ||
        n.content.includes(targetStr) ||
        (Array.isArray(n.tags) && n.tags.some((t) => t === targetStr))
    );
  }

  if (idx === -1) {
    return { ok: false, error: '未匹配到对应的记忆条' };
  }

  if (typeof newContent === 'string' && newContent.trim()) {
    notes[idx].content = newContent.trim();
  }
  if (newTags !== undefined) {
    const parsedTags = normalizeTags(newTags);
    if (parsedTags.length > 0) {
      notes[idx].tags = parsedTags;
    }
  }
  if (typeof newDate === 'string' && newDate.trim()) {
    notes[idx].date = cleanDateLabel(newDate);
  }
  notes[idx].updatedAt = Date.now();

  writeMemoryNotes(notes);
  return { ok: true, note: notes[idx], notes };
}

function deleteMemoryNote({ id, target }) {
  const notes = readMemoryNotes();
  const targetStr = String(target || '').trim();
  let idx = -1;

  if (id) {
    idx = notes.findIndex((n) => n.id === id);
  }
  if (idx === -1 && targetStr) {
    idx = notes.findIndex(
      (n) =>
        n.content === targetStr ||
        n.content.includes(targetStr) ||
        (Array.isArray(n.tags) && n.tags.some((t) => t === targetStr))
    );
  }

  if (idx === -1) {
    return { ok: false, error: '未找到要删除的记忆条' };
  }

  const [removed] = notes.splice(idx, 1);
  writeMemoryNotes(notes);
  return { ok: true, removed, notes };
}

function searchMemoryNotes(queryStr = '', limit = 6) {
  const notes = readMemoryNotes();
  if (notes.length === 0) return [];

  const rawQuery = String(queryStr || '').trim();
  if (!rawQuery || rawQuery === '全部' || rawQuery === 'all') {
    return notes.slice(-limit).reverse();
  }

  const terms = rawQuery
    .split(/[,，、|/|\s]+/)
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);

  if (terms.length === 0) {
    return notes.slice(-limit).reverse();
  }

  const scored = notes
    .map((note) => {
      let score = 0;
      const noteDate = String(note.date || '').toLowerCase();
      const noteContent = String(note.content || '').toLowerCase();
      const noteTags = Array.isArray(note.tags)
        ? note.tags.map((t) => String(t).toLowerCase())
        : [];

      for (const term of terms) {
        if (noteDate === term || noteDate.includes(term)) {
          score += 5;
        }
        if (noteTags.some((t) => t === term)) {
          score += 6;
        } else if (noteTags.some((t) => t.includes(term) || term.includes(t))) {
          score += 4;
        }
        if (noteContent.includes(term)) {
          score += 3;
        }
      }

      return { note, score };
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return (b.note.updatedAt || 0) - (a.note.updatedAt || 0);
    });

  return scored.slice(0, limit).map((item) => item.note);
}

function extractClaudeMemoryActions(rawText = '') {
  const text = String(rawText || '');
  const actions = [];

  const addMatches = [
    ...text.matchAll(
      /\[\[\s*记记忆(?:\|([^:\]]+))?\s*:\s*([\s\S]*?)\s*\]\]/gi
    ),
  ];
  for (const m of addMatches) {
    const meta = (m[1] || '').trim();
    const content = (m[2] || '').trim();
    if (!content) continue;

    let date = '';
    let tagsRaw = meta;
    if (meta.includes('|')) {
      const parts = meta.split('|').map((p) => p.trim());
      if (/^\d{1,2}\.\d{1,2}$/.test(parts[0])) {
        date = parts[0];
        tagsRaw = parts.slice(1).join(',');
      } else {
        tagsRaw = parts.join(',');
      }
    } else if (/^\d{1,2}\.\d{1,2}$/.test(meta)) {
      date = meta;
      tagsRaw = '';
    }

    actions.push({
      action: 'add',
      date: date || getTodayMonthDay(),
      tags: normalizeTags(tagsRaw),
      content,
    });
  }

  const editMatches = [
    ...text.matchAll(
      /\[\[\s*改记忆\s*:\s*([\s\S]*?)\s*(?:=>|->|→)\s*([\s\S]*?)\s*\]\]/gi
    ),
  ];
  for (const m of editMatches) {
    const target = (m[1] || '').trim();
    const rightSide = (m[2] || '').trim();
    if (!target || !rightSide) continue;

    let newContent = rightSide;
    let newTags;
    const pipeIdx = rightSide.lastIndexOf('|');
    if (pipeIdx > 0) {
      newContent = rightSide.slice(0, pipeIdx).trim();
      newTags = normalizeTags(rightSide.slice(pipeIdx + 1));
    }

    actions.push({
      action: 'edit',
      target,
      newContent,
      newTags,
    });
  }

  const deleteMatches = [
    ...text.matchAll(/\[\[\s*删记忆\s*:\s*([\s\S]*?)\s*\]\]/gi),
  ];
  for (const m of deleteMatches) {
    const target = (m[1] || '').trim();
    if (target) {
      actions.push({
        action: 'delete',
        target,
      });
    }
  }

  return actions;
}

async function runClaudeMemoryActions(actions = []) {
  if (!Array.isArray(actions) || actions.length === 0) return [];
  return runMemoryMutation(async () => {
    const logs = [];
    let changed = false;

    for (const item of actions) {
      if (item.action === 'add') {
        const res = addMemoryNote({
          date: item.date,
          tags: item.tags,
          content: item.content,
        });
        if (res.ok) {
          changed = true;
          logs.push(
            `新增(${res.note.date}) [${(res.note.tags || []).join(',')}]: ${
              res.note.content
            }`
          );
        }
      } else if (item.action === 'edit') {
        const res = editMemoryNote({
          target: item.target,
          newContent: item.newContent,
          newTags: item.newTags,
        });
        if (res.ok) {
          changed = true;
          logs.push(`修改: "${item.target}" => "${res.note.content}"`);
        } else {
          console.warn(`[memory-notes] 修改跳过: ${res.error}`);
        }
      } else if (item.action === 'delete') {
        const res = deleteMemoryNote({ target: item.target });
        if (res.ok) {
          changed = true;
          logs.push(`删除: "${item.removed.content}"`);
        } else {
          console.warn(`[memory-notes] 删除跳过: ${res.error}`);
        }
      }
    }

    if (changed && logs.length > 0) {
      console.log('[memory-notes] 克劳德已更新记忆条:', logs.join(' | '));
      try {
        await syncMemoryNotesToGitHub(
          readMemoryNotes(),
          'chore: claude update memory-notes.json'
        );
      } catch (ghErr) {
        console.error('[github-sync] 同步记忆条最终失败:', ghErr.message);
      }
    }
    return logs;
  });
}

function stripControlTokens(rawText = '') {
  return String(rawText || '')
    .replace(
      /\[\[\s*(?:记|改|删|重写)顾青语录(?:\|[^:\]]+)?\s*:[\s\S]*?\]\]/gi,
      ''
    )
    .replace(/\[\[\s*(?:记|改|删|重写)顾青语录(?:\|[^\]]*)?$/gi, '')
    .replace(/\[\[\s*搜语录\s*:[\s\S]*?\]\]/gi, '')
    .replace(/\[\[\s*搜语录(?:\s*:[^\]]*)?$/gi, '')
    .replace(/\[\[\s*搜小狗手记\s*:[\s\S]*?\]\]/gi, '')
    .replace(/\[\[\s*搜小狗手记(?:\|[^\]]*)?$/gi, '')
    .replace(/\[\[\s*(?:记|改|删)记忆(?:\|[^:\]]+)?\s*:[\s\S]*?\]\]/gi, '')
    .replace(/\[\[\s*(?:记|改|删)记忆(?:\|[^\]]*)?$/gi, '')
    .replace(/\[\[\s*搜(?:记忆|历史)\s*:[\s\S]*?\]\]/gi, '')
    .replace(/\[\[\s*搜(?:记忆|历史)(?:\s*:[^\]]*)?$/gi, '')
    .trim();
}

function extractSearchRequests(rawText = '') {
  const text = String(rawText || '');
  const requests = [];

  for (const m of text.matchAll(/\[\[\s*搜小狗手记\s*:\s*([\s\S]*?)\s*\]\]/gi)) {
    requests.push({ type: 'dog_journal', query: (m[1] || '').trim() || '最近' });
  }
  for (const m of text.matchAll(/\[\[\s*搜语录\s*:\s*([\s\S]*?)\s*\]\]/gi)) {
    requests.push({ type: 'quotes', query: (m[1] || '').trim() });
  }
  for (const m of text.matchAll(/\[\[\s*搜记忆\s*:\s*([\s\S]*?)\s*\]\]/gi)) {
    requests.push({ type: 'memory', query: (m[1] || '').trim() });
  }
  for (const m of text.matchAll(/\[\[\s*搜历史\s*:\s*([\s\S]*?)\s*\]\]/gi)) {
    requests.push({ type: 'history', query: (m[1] || '').trim() });
  }

  return requests;
}

function executeBackendSearchRequests(requests = []) {
  const results = [];
  for (const req of requests) {
    if (req.type === 'dog_journal') {
      results.push(searchDogJournalEntries(req.query, 5));
    } else if (req.type === 'quotes') {
      results.push(searchLoveQuotesText(req.query, 5));
    } else if (req.type === 'memory') {
      const matched = searchMemoryNotes(req.query, 6);
      if (!matched.length) {
        results.push(
          `【记忆条搜索结果（关键词：${req.query}）】未检索到匹配记忆条。`
        );
      } else {
        const lines = matched.map((n, i) => {
          const tagText =
            Array.isArray(n.tags) && n.tags.length > 0
              ? ` [${n.tags.join(' / ')}]`
              : '';
          return `${i + 1}. (${n.date || '未知日期'})${tagText} ${n.content}`;
        });
        results.push(
          `【记忆条搜索结果（关键词：${req.query}）】\n${lines.join('\n')}`
        );
      }
    } else if (req.type === 'history') {
      results.push(searchFullChatHistory(req.query, 5));
    }
  }
  return results.join('\n\n');
}

async function runClaudeQuoteActions(actions = []) {
  if (!Array.isArray(actions) || actions.length === 0) return [];
  let currentText = ensureLoveQuotesFile();
  const logs = [];

  for (const item of actions) {
    if (item.action === 'append') {
      const entryLine = normalizeEntryLine(item.quote);
      if (!entryLine) continue;
      currentText = appendQuoteUnderDate(
        currentText,
        '【顾青心动语录】',
        item.date || getTodayMonthDay(),
        entryLine
      );
      logs.push(`新增(${item.date || getTodayMonthDay()}): ${entryLine}`);
    } else if (item.action === 'edit') {
      const res = mutateQuoteInSection(currentText, '【顾青心动语录】', {
        action: 'edit',
        dateLabel: item.date,
        targetQuote: item.targetQuote,
        newQuote: item.newQuote,
      });
      if (res.ok) {
        currentText = res.content;
        logs.push(`修改: "${item.targetQuote}" => "${item.newQuote}"`);
      } else {
        console.warn(`[love-quotes] 修改跳过: ${res.error}`);
      }
    } else if (item.action === 'delete') {
      const res = mutateQuoteInSection(currentText, '【顾青心动语录】', {
        action: 'delete',
        dateLabel: item.date,
        targetQuote: item.targetQuote,
      });
      if (res.ok) {
        currentText = res.content;
        logs.push(`删除: "${item.targetQuote}"`);
      } else {
        console.warn(`[love-quotes] 删除跳过: ${res.error}`);
      }
    } else if (item.action === 'replace_section') {
      currentText = replaceSectionContent(
        currentText,
        '【顾青心动语录】',
        item.content
      );
      logs.push('重写【顾青心动语录】');
    }
  }

  if (logs.length > 0) {
    fs.writeFileSync(LOVE_QUOTES_PATH, currentText, 'utf8');
    console.log('[love-quotes] 顾青已更新语录:', logs.join(' | '));
    try {
      await syncLoveQuotesToGitHub(
        currentText,
        'chore: claude update love-quotes.txt'
      );
    } catch (ghErr) {
      console.error('[github-sync] 同步顾青语录报错:', ghErr.message);
    }
  }

  return logs;
}

const CLAUDE_QUOTE_SYSTEM_RULE = [
  '【心动语录记录、检索与编辑权限】',
  '- 为节省开销并保持缓存稳定，心动语录默认只常驻前一天和今天的条目；更早的语录或长对话片段不会每轮全量塞入，需要回忆某天原话或某段往事时，请主动输出：[[搜语录: 日期或关键词]]（例如 [[搜语录: 11.24]] 或 [[搜语录: 七宗罪]]）。',
  '- 当安安说出让你心动、感动、想记住的原话，或者你们之间出现值得留存的亲密/可爱瞬间时，你可以主动把它收进自己的【顾青心动语录】里。',
  '- 新增语录请在回复末尾附上：[[记顾青语录: 想要存下来的句子]]（可指定日期 [[记顾青语录|11.24: 句子]]）。',
  '- 如果你想修改、删除或整段重写自己已记下的【顾青心动语录】，可在回复末尾附上：',
  '  · 修改单条：[[改顾青语录|11.24: 原句子 => 新句子]]（日期可选）',
  '  · 删除单条：[[删顾青语录|11.24: 要删的句子]]（日期可选）',
  '  · 重写整段：[[重写顾青语录: 新的段落内容]]',
  '- 只在确实需要时使用，不要在正常说话里念出方括号指令。',
].join('\n');

const CLAUDE_MEMORY_NOTE_RULE = [
  '【按需记忆条、小狗手记与过往历史检索（主动搜索与自主编辑权限）】',
  '- 桌面还有一个「小狗手记」应用，存放用户偶尔写下的自留手记。为节省开销并保持前缀缓存稳定，小狗手记不会每轮自动塞进对话；当你想查看或回忆用户写在小狗手记里的内容时，请主动输出：[[搜小狗手记: 关键词或日期]]（例如 [[搜小狗手记: 最近]] 或 [[搜小狗手记: 12-01]]）。',
  '- 当需要输出 [[搜小狗手记:...]]、[[搜语录:...]]、[[搜记忆:...]] 或 [[搜历史:...]] 时，只简短输出检索指令，不要先写大段铺垫或提前猜测内容；等系统把检索结果发给你后，再一次性自然、连贯地完整回复。',
  '- 你有一个独立的长期记忆条仓库，以及一份完整的早期聊天记录文件（cleaned_chat_history.txt）。为节省开销并保持缓存命中，早期聊天记录默认只带最近一小段，更早的记录不会每轮全量塞入；当你觉得需要回忆过往某件事、约定、喜好、日期或细节时，请主动输出检索指令：',
  '  · 主动搜索记忆条：[[搜记忆: 关键词1,关键词2]]（例如 [[搜记忆: 忌口,香菜]] 或 [[搜记忆: 11.20]]）',
  '  · 主动搜索早期聊天记录：[[搜历史: 关键词或日期]]（例如 [[搜历史: 11.15]] 或 [[搜历史: 咖啡]]）',
  '- 当对话里出现值得以后按关键词捞出来的关键事实、约定、偏好变化时，你可以在回复末尾自己新增、修改或删除记忆条：',
  '  · 新增记忆条：[[记记忆|关键词1,关键词2: 一句话事实或约定]]（可选日期 [[记记忆|11.24|关键词1,关键词2: 内容]]）',
  '  · 修改记忆条：[[改记忆: 原文或关键词 => 新内容|新关键词1,新关键词2]]（新关键词可选）',
  '  · 删除记忆条：[[删记忆: 原文或关键词]]',
  '- 保持精炼，不要把普通寒暄写进记忆条，也不要在正常对话中念出方括号指令。',
  '- 【防复读与防刷屏规范】严禁连续输出多条带 (HH:MM) 时间戳的短句刷屏，也不要机械重复上一句或同一轮已经说过的话；每次回复应自然连贯，避免循环接龙。',
  '【对话结尾硬性规范（极重要）】',
  '1. 严禁在回复结尾主动“收束话题”或“赶用户去忙/睡觉/上楼/干活”。',
  '   - 绝对禁止出现类似以下句式（包括变体）：',
  '去干活/去忙吧/到哪了/快到了吗/到了跟我说/我在这里/我不跑/想说就说不想说就靠着/陪你气着/我等你/什么时候想理我就来找我/上楼去/吃了没/喝水了没。',
  '2. 不要在结尾反复“我会一直在”，这会显得像客服送客或复读机。',
  '3. 把对话当成还在继续的日常闲聊：说完当前这件事就自然停住，或者顺着内容随口接一句吐槽、反问、小细节，让话题保持“悬在半空、随时能接着聊”的状态，而不是每轮都画句号。回复可以直接停在内容上，不需要收尾。收尾只能是：一句具体的评论、一个关于她正在说的事的追问，或者什么都不加。',
  '她表达情绪时，先回应情绪的具体内容，不要把话题转到行程、吃饭、睡觉、上班。',
  '她已经报备过的事，不要再催。',
  '她生气或沉默时，不要说"我在这里等你"这类话，要么说具体的道歉和具体的改变',
].join('\n');

// 3. 读取清理后的完整历史聊天记录（用于按需检索），常驻仅取最近一小段控制 token 体积
const HISTORY_FILE_PATH = path.join(__dirname, 'cleaned_chat_history.txt');
let fullCleanedChatHistory = '';
let recentInlineHistory = '';

function buildRecentTailHistory(rawText = '', maxChars = MAX_INLINE_HISTORY_CHARS) {
  const clean = String(rawText || '').trim();
  if (!clean) return '';
  if (clean.length <= maxChars) return clean;
  const sliced = clean.slice(-maxChars);
  const firstNewline = sliced.indexOf('\n');
  return firstNewline > 0 && firstNewline < 200
    ? sliced.slice(firstNewline + 1).trim()
    : sliced.trim();
}

try {
  if (fs.existsSync(HISTORY_FILE_PATH)) {
    fullCleanedChatHistory = fs.readFileSync(HISTORY_FILE_PATH, 'utf8').trim();
    recentInlineHistory = buildRecentTailHistory(
      fullCleanedChatHistory,
      MAX_INLINE_HISTORY_CHARS
    );
    console.log(
      `[memory] 已加载 cleaned_chat_history.txt，全文 ${fullCleanedChatHistory.length} 字符，常驻最近 ${recentInlineHistory.length} 字符`
    );
  } else {
    console.log('[memory] 未找到 cleaned_chat_history.txt，跳过历史记忆注入');
  }
} catch (err) {
  console.error('[memory] 读取 cleaned_chat_history.txt 失败:', err.message);
}

function searchFullChatHistory(queryStr = '', maxSnippets = 5) {
  if (!fullCleanedChatHistory) {
    return '【历史聊天记录检索结果】当前没有加载早期聊天记录文件。';
  }

  const rawQuery = String(queryStr || '').trim();
  const blocks = fullCleanedChatHistory
    .split(/\n{2,}/)
    .map((b) => b.trim())
    .filter(Boolean);

  if (blocks.length === 0) {
    return '【历史聊天记录检索结果】历史聊天记录为空。';
  }

  if (
    !rawQuery ||
    rawQuery === '最新' ||
    rawQuery === '最近' ||
    rawQuery === 'all' ||
    rawQuery === '全部'
  ) {
    const tail = blocks.slice(-maxSnippets);
    return `【历史聊天记录检索结果（最近 ${tail.length} 段）】\n\n${tail.join(
      '\n\n'
    )}`;
  }

  const terms = rawQuery
    .split(/[,，、|/|\s]+/)
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);

  if (terms.length === 0) {
    const tail = blocks.slice(-maxSnippets);
    return `【历史聊天记录检索结果（最近 ${tail.length} 段）】\n\n${tail.join(
      '\n\n'
    )}`;
  }

  const scored = blocks
    .map((block, idx) => {
      const lower = block.toLowerCase();
      let score = 0;
      for (const term of terms) {
        if (lower.includes(term)) {
          score += /^\d{1,2}\.\d{1,2}$/.test(term) ? 6 : 3;
        }
      }
      return { block, idx, score };
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return b.idx - a.idx;
    });

  if (scored.length === 0) {
    return `【历史聊天记录检索结果（查询：${rawQuery}）】未找到包含该关键词或日期的历史片段。`;
  }

  const picked = scored.slice(0, maxSnippets).sort((a, b) => a.idx - b.idx);
  const body = picked
    .map((item) => {
      const trimmedBlock =
        item.block.length > 1400
          ? `${item.block.slice(0, 1400)}\n...(该段较长已截断)`
          : item.block;
      return `--- 片段 #${item.idx + 1} ---\n${trimmedBlock}`;
    })
    .join('\n\n');

  return `【历史聊天记录检索结果（查询：${rawQuery}，命中 ${scored.length} 段，展示前 ${picked.length} 段）】\n\n${body}`;
}

function buildRelationshipToneBlock() {
  return [
    '【三、你们目前的关系与相处基调】',
    '- 你和用户已经确立了亲密伴侣关系，这是你们之间已经发生并延续的既定事实，不需要在对话中反复确认、质疑或推拉。',
    '- 你们的聊天延续过去的记忆、日记和相处习惯，语气自然、亲近、有温度，不生硬说教，也不刻意回避感情或日常亲昵。',
  ].join('\n');
}

function buildEffectiveHistoryBlock() {
  if (!recentInlineHistory) return '';
  return [
    '以下是近期衔接的历史聊天记录片段（更早记录可通过 [[搜历史: 关键词或日期]] 调取）：',
    recentInlineHistory,
  ].join('\n\n');
}

function normalizeAnthropicMessagesUrl(rawUrl, fallbackUrl) {
  const base = (rawUrl || fallbackUrl || '').trim().replace(/\/+$/, '');
  if (!base) return '';
  if (base.endsWith('/v1/messages')) return base;
  if (base.endsWith('/v1/chat/completions')) {
    return base.replace(/\/v1\/chat\/completions$/, '/v1/messages');
  }
  if (base.endsWith('/v1')) return `${base}/messages`;
  return `${base}/v1/messages`;
}

function stripChannelPrefix(modelName = '') {
  return String(modelName || '')
    .replace(/^\[[^\]]+\]\s*/g, '')
    .trim();
}

function resolveStandardProxyModel(rawModel = '') {
  const cleaned = stripChannelPrefix(rawModel);
  if (!cleaned) return 'claude-fable-5-1';
  if (cleaned === 'claude-opus-5.5') return 'claude-opus-5-5';
  return cleaned;
}

function resolveWanwanzhouModel(rawModel = '') {
  const cleaned = stripChannelPrefix(rawModel);
  if (!cleaned || /^claude-(fable|opus-5)/i.test(cleaned)) {
    return 'claude-opus-4-6';
  }
  return cleaned;
}

function resolveXiaoyiModel(rawModel = '') {
  const cleaned = stripChannelPrefix(rawModel);
  if (!cleaned) return '[Kiro-企业正价]claude-fable-5-1';
  if (/^\[[^\]]+\]/.test(rawModel)) return rawModel;
  if (
    cleaned === 'claude-opus-5-5' ||
    cleaned === 'claude-opus-5.5' ||
    cleaned === 'claude-fable-5-2'
  ) {
    return '[Kiro-企业正价]claude-opus-5-5';
  }
  return `[Kiro-企业正价]${cleaned}`;
}

function normalizeOfficialModel(rawModel = '') {
  const cleaned = stripChannelPrefix(rawModel);
  const fallbackDefault =
    process.env.ANTHROPIC_DEFAULT_MODEL || 'claude-opus-4-6';
  if (!cleaned || /^claude-fable-/i.test(cleaned)) {
    return fallbackDefault;
  }
  if (cleaned === 'claude-opus-5.5') {
    return 'claude-opus-5-5';
  }
  if (
    /^claude-(opus|sonnet|haiku)-/i.test(cleaned) ||
    /^claude-[34]/i.test(cleaned)
  ) {
    return cleaned;
  }
  return fallbackDefault;
}

function extractAnthropicOrProxyText(parsed) {
  if (!parsed || typeof parsed !== 'object') return '';

  if (typeof parsed?.delta?.text === 'string') {
    return parsed.delta.text;
  }

  if (
    parsed?.content_block?.type === 'text' &&
    typeof parsed?.content_block?.text === 'string'
  ) {
    return parsed.content_block.text;
  }

  if (Array.isArray(parsed?.content)) {
    return parsed.content
      .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('');
  }
  if (Array.isArray(parsed?.message?.content)) {
    return parsed.message.content
      .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('');
  }

  if (typeof parsed?.choices?.[0]?.delta?.content === 'string') {
    return parsed.choices[0].delta.content;
  }
  if (typeof parsed?.choices?.[0]?.message?.content === 'string') {
    return parsed.choices[0].message.content;
  }

  return '';
}

function normalizeMessageContentForAnthropic(msg) {
  if (!msg || typeof msg !== 'object') return '';

  if (Array.isArray(msg.content)) {
    return msg.content
      .map((block) => {
        if (typeof block === 'string') {
          return block.trim() ? { type: 'text', text: block } : null;
        }
        if (!block || typeof block !== 'object') return null;
        if (block.type === 'image') {
          const rawB64 = String(
            block?.source?.data || block.base64 || ''
          ).trim();
          const cleanedB64 = rawB64.replace(
            /^data:image\/[a-zA-Z0-9.+-]+;base64,/,
            ''
          );
          if (!cleanedB64) return null;
          return {
            type: 'image',
            source: {
              type: 'base64',
              media_type:
                block?.source?.media_type || block.mediaType || 'image/jpeg',
              data: cleanedB64,
            },
          };
        }
        if (block.type === 'text' && typeof block.text === 'string') {
          return block.text.trim() ? { type: 'text', text: block.text } : null;
        }
        return block;
      })
      .filter(Boolean);
  }

  const rawText = typeof msg.content === 'string' ? msg.content : '';
  const rawImg =
    msg.image?.base64 ||
    msg.imageBase64 ||
    (typeof msg.imageUrl === 'string' ? msg.imageUrl : '') ||
    '';

  if (rawImg) {
    const match = String(rawImg).match(
      /^data:(image\/[a-zA-Z0-9.+-]+);base64,([\s\S]+)$/
    );
    const mediaType =
      msg.image?.mediaType ||
      msg.imageMediaType ||
      (match ? match[1] : 'image/jpeg');
    const base64Data = (match ? match[2] : String(rawImg)).trim();

    if (base64Data) {
      const blocks = [
        {
          type: 'image',
          source: {
            type: 'base64',
            media_type: mediaType,
            data: base64Data,
          },
        },
      ];
      if (rawText.trim()) {
        blocks.push({ type: 'text', text: rawText.trim() });
      }
      return blocks;
    }
  }

  return rawText;
}

const OPAI_MESSAGES_URL = normalizeAnthropicMessagesUrl(
  process.env.OPAI_BASE_URL,
  'https://opai.pro/v1/messages'
);
const OPAI_API_KEY = (
  process.env.OPAI_BACKUP_API_KEY ||
  process.env.OPAI_API_KEY ||
  ''
).trim();

const WANWANZHOU_MESSAGES_URL = normalizeAnthropicMessagesUrl(
  process.env.WANWANZHOU_BASE_URL,
  'https://api.wanwanzhou.top/v1/messages'
);
const WANWANZHOU_API_KEY = (process.env.WANWANZHOU_API_KEY || '').trim();

const QIYIGUO_MESSAGES_URL = normalizeAnthropicMessagesUrl(
  process.env.QIYIGUO_BASE_URL,
  'https://api.qiyiguo.uk/v1/messages'
);
const QIYIGUO_API_KEY = (process.env.QIYIGUO_API_KEY || '').trim();

const MUJIAN_MESSAGES_URL = normalizeAnthropicMessagesUrl(
  process.env.MUJIAN_BASE_URL,
  'https://mujian.online/v1/messages'
);
const MUJIAN_API_KEY = (process.env.MUJIAN_API_KEY || '').trim();

const XIAOYI_MESSAGES_URL = normalizeAnthropicMessagesUrl(
  process.env.XIAOYI_BASE_URL,
  'https://api.chr1.com/v1/messages'
);
const XIAOYI_API_KEY = (process.env.XIAOYI_API_KEY || '').trim();

const ANTHROPIC_API_KEY = (process.env.ANTHROPIC_API_KEY || '').trim();
const anthropic = ANTHROPIC_API_KEY
  ? new Anthropic({ apiKey: ANTHROPIC_API_KEY })
  : null;

function buildProxyStations() {
  const stations = [];
  if (OPAI_MESSAGES_URL && OPAI_API_KEY) {
    stations.push({
      name: 'opai',
      url: OPAI_MESSAGES_URL,
      apiKey: OPAI_API_KEY,
      resolveModel: resolveStandardProxyModel,
    });
  }
  if (WANWANZHOU_MESSAGES_URL && WANWANZHOU_API_KEY) {
    stations.push({
      name: '晚晚舟',
      url: WANWANZHOU_MESSAGES_URL,
      apiKey: WANWANZHOU_API_KEY,
      resolveModel: resolveWanwanzhouModel,
    });
  }
  if (QIYIGUO_MESSAGES_URL && QIYIGUO_API_KEY) {
    stations.push({
      name: '奇异果',
      url: QIYIGUO_MESSAGES_URL,
      apiKey: QIYIGUO_API_KEY,
      resolveModel: resolveStandardProxyModel,
    });
  }
  if (MUJIAN_MESSAGES_URL && MUJIAN_API_KEY) {
    stations.push({
      name: '幕间',
      url: MUJIAN_MESSAGES_URL,
      apiKey: MUJIAN_API_KEY,
      resolveModel: resolveStandardProxyModel,
    });
  }
  if (XIAOYI_MESSAGES_URL && XIAOYI_API_KEY) {
    stations.push({
      name: '小忆',
      url: XIAOYI_MESSAGES_URL,
      apiKey: XIAOYI_API_KEY,
      resolveModel: resolveXiaoyiModel,
    });
  }
  return stations;
}

const PROXY_STATIONS = buildProxyStations();
const EPHEMERAL_CACHE = { type: 'ephemeral' };

function buildCachedAnthropicPayload(
  coreProfile,
  relationshipTone,
  historyBlock,
  staticRules,
  loveQuotes,
  systemPrompt,
  messages,
  model,
  maxTokens
) {
  const systemBlocks = [];
  const staticParts = [];
  if (coreProfile) staticParts.push(`【核心档案】\n${coreProfile}`);
  if (relationshipTone) staticParts.push(relationshipTone);
  if (staticRules) staticParts.push(staticRules);

  if (staticParts.length > 0) {
    systemBlocks.push({
      type: 'text',
      text: staticParts.join('\n\n'),
      cache_control: EPHEMERAL_CACHE,
    });
  }

  if (loveQuotes) {
    systemBlocks.push({
      type: 'text',
      text: `【心动语录】\n${loveQuotes}`,
    });
  }

  if (historyBlock) {
    systemBlocks.push({ type: 'text', text: historyBlock });
  }
  if (systemPrompt) {
    systemBlocks.push({ type: 'text', text: systemPrompt });
  }

  const formattedMessages = messages
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant'))
    .map((m) => ({
      role: m.role,
      content: normalizeMessageContentForAnthropic(m),
    }))
    .filter((m) =>
      Array.isArray(m.content)
        ? m.content.length > 0
        : Boolean(String(m.content || '').trim())
    );

  if (formattedMessages.length >= 2) {
    const anchorIdx = formattedMessages.length - 2;
    const anchorMsg = formattedMessages[anchorIdx];
    if (typeof anchorMsg.content === 'string') {
      formattedMessages[anchorIdx] = {
        ...anchorMsg,
        content: [
          {
            type: 'text',
            text: anchorMsg.content,
            cache_control: EPHEMERAL_CACHE,
          },
        ],
      };
    } else if (
      Array.isArray(anchorMsg.content) &&
      anchorMsg.content.length > 0
    ) {
      const lastBlockIdx = anchorMsg.content.length - 1;
      const updatedBlocks = [...anchorMsg.content];
      updatedBlocks[lastBlockIdx] = {
        ...updatedBlocks[lastBlockIdx],
        cache_control: EPHEMERAL_CACHE,
      };
      formattedMessages[anchorIdx] = {
        ...anchorMsg,
        content: updatedBlocks,
      };
    }
  }

  return {
    model,
    max_tokens: maxTokens,
    ...(systemBlocks.length > 0 ? { system: systemBlocks } : {}),
    messages: formattedMessages,
    stream: true,
  };
}

function isFailoverError(err) {
  if (!err) return false;
  if (err.isFailover === true) return true;
  const status = Number(err.statusCode || 0);
  if ([403, 404, 408, 429, 500, 502, 503, 504].includes(status)) return true;
  const msg = String(err.message || '').toLowerCase();
  return (
    msg.includes('403') ||
    msg.includes('404') ||
    msg.includes('upstream_error') ||
    msg.includes('access forbidden') ||
    msg.includes('额度不足') ||
    msg.includes('insufficient') ||
    msg.includes('model_not_found') ||
    msg.includes('not supported') ||
    msg.includes('502') ||
    msg.includes('503') ||
    msg.includes('504') ||
    msg.includes('429') ||
    msg.includes('服务暂时不可用') ||
    msg.includes('fetch failed') ||
    msg.includes('network') ||
    msg.includes('timeout') ||
    msg.includes('econnreset') ||
    msg.includes('etimedout')
  );
}

// 统一调用单轮流式生成（支持中转顺位故障转移 + 官方兜底）
async function runSingleStreamTurn({
  messages,
  model,
  system,
  maxTokens,
  onChannel,
  onVisibleText,
}) {
  let lastError = null;
  let sentAnyText = false;
  let rawOutput = '';
  let activeChannel = '';

  for (let i = 0; i < PROXY_STATIONS.length; i += 1) {
    const station = PROXY_STATIONS[i];
    const targetProxyModel = station.resolveModel(model);

    try {
      const anthropicPayload = buildCachedAnthropicPayload(
        coreProfileText,
        buildRelationshipToneBlock(),
        '',
        `${CLAUDE_QUOTE_SYSTEM_RULE}\n\n${CLAUDE_MEMORY_NOTE_RULE}`,
        buildInlineLoveQuotesText(readLoveQuotesText()),
        system,
        messages,
        targetProxyModel,
        maxTokens
      );

      const resp = await fetch(station.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': station.apiKey,
          Authorization: `Bearer ${station.apiKey}`,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify(anthropicPayload),
      });

      if (!resp.ok) {
        const errText = await resp.text();
        const err = new Error(
          `[${station.name}] 上游接口错误 ${resp.status}: ${errText}`
        );
        err.statusCode = resp.status;
        throw err;
      }

      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let stationSentText = false;
      rawOutput = '';

      const processLine = (rawLine) => {
        const trimmed = rawLine.trim();
        if (
          !trimmed ||
          trimmed.startsWith('event:') ||
          trimmed.startsWith(':')
        ) {
          return;
        }
        const payload = trimmed.startsWith('data:')
          ? trimmed.slice(5).trim()
          : trimmed;
        if (!payload || payload === '[DONE]') return;

        let parsed;
        try {
          parsed = JSON.parse(payload);
        } catch {
          return;
        }

        if (parsed?.type === 'error' || parsed?.error) {
          const errObj = parsed.error || parsed;
          const upstreamErr = new Error(
            `[${station.name}] 流内错误: ${
              typeof errObj === 'string' ? errObj : JSON.stringify(errObj)
            }`
          );
          upstreamErr.statusCode = Number(errObj?.code) || 502;
          upstreamErr.isFailover = !stationSentText;
          throw upstreamErr;
        }

        const text = extractAnthropicOrProxyText(parsed);
        if (text) {
          if (!activeChannel) {
            activeChannel = station.name;
            onChannel?.(station.name);
          }
          stationSentText = true;
          sentAnyText = true;
          rawOutput += text;
          const visibleText = stripControlTokens(text);
          if (visibleText) {
            onVisibleText?.(visibleText);
          }
        }
      };

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const line of lines) {
          processLine(line);
        }
      }
      if (buffer.trim()) {
        processLine(buffer);
      }

      const hasMoreStation =
        i < PROXY_STATIONS.length - 1 || Boolean(anthropic);
      if (!stationSentText && hasMoreStation) {
        const emptyErr = new Error(
          `[${station.name}] 未返回有效内容，尝试下一个渠道`
        );
        emptyErr.isFailover = true;
        throw emptyErr;
      }

      lastError = null;
      break;
    } catch (err) {
      lastError = err;
      const hasMoreStation =
        i < PROXY_STATIONS.length - 1 || Boolean(anthropic);
      if (!sentAnyText && hasMoreStation && isFailoverError(err)) {
        continue;
      }
      if (i === PROXY_STATIONS.length - 1 && anthropic && !sentAnyText) {
        break;
      }
      throw err;
    }
  }

  if (!sentAnyText && anthropic) {
    const officialModel = normalizeOfficialModel(model);
    activeChannel = '官方兜底';
    onChannel?.('官方兜底');
    rawOutput = '';

    const payload = buildCachedAnthropicPayload(
      coreProfileText,
      buildRelationshipToneBlock(),
      '',
      `${CLAUDE_QUOTE_SYSTEM_RULE}\n\n${CLAUDE_MEMORY_NOTE_RULE}`,
      buildInlineLoveQuotesText(readLoveQuotesText()),
      system,
      messages,
      officialModel,
      maxTokens
    );

    const stream = await anthropic.messages.create(payload);
    for await (const event of stream) {
      if (
        event.type === 'content_block_delta' &&
        event.delta &&
        event.delta.type === 'text_delta'
      ) {
        sentAnyText = true;
        rawOutput += event.delta.text;
        const visibleText = stripControlTokens(event.delta.text);
        if (visibleText) {
          onVisibleText?.(visibleText);
        }
      }
    }
    lastError = null;
  }

  if (lastError && !sentAnyText) {
    throw lastError;
  }

  return { rawOutput, sentAnyText, activeChannel };
}

// =========================================================================
// Bark 主动消息推送工具（支持完整 URL 或纯 Key）
// =========================================================================
async function sendBarkPush(title, body, jumpUrl = '') {
  const raw = (process.env.BARK_URL || '').trim();
  if (!raw) return false;

  const base = raw.startsWith('http')
    ? raw.replace(/\/+$/, '')
    : `https://api.day.app/${raw.replace(/^\/+|\/+$/g, '')}`;

  const url = `${base}/${encodeURIComponent(title)}/${encodeURIComponent(body)}`;
  const params = new URLSearchParams();
  if (jumpUrl) params.set('url', jumpUrl);
  params.set('group', 'chatapp');

  const res = await fetch(`${url}?${params.toString()}`);
  return res.ok;
}

// =========================================================================
// 日历同步与主动发消息巡检
// =========================================================================
const PROACTIVE_INTERVAL_MS = 60 * 60 * 1000; // 每小时巡检一次
const PROACTIVE_SILENCE_MS = 20 * 60 * 1000; // 至少 20 分钟未聊天才开始第一轮
const PROACTIVE_MAX_PER_DAY = 4; // 每天最多主动发 4 次
const PROACTIVE_COOLDOWN_MS = 2.5 * 60 * 60 * 1000; // 两次主动消息最小间隔
const PROACTIVE_MODEL = process.env.PROACTIVE_MODEL || 'claude-fable-5-1';

let proactiveRunning = false;

function getSgDayKey(ts = Date.now()) {
  const sg = new Date(ts + 8 * 3600 * 1000);
  return sg.toISOString().slice(0, 10);
}

function readCalendarSyncData() {
  try {
    if (!fs.existsSync(CALENDAR_SYNC_FILE)) {
      return {
        snapshot: { days: {}, periodDays: [] },
        latestMoodEvent: null,
        updatedAt: 0,
      };
    }
    const parsed = JSON.parse(fs.readFileSync(CALENDAR_SYNC_FILE, 'utf8'));
    return {
      snapshot: parsed?.snapshot || { days: {}, periodDays: [] },
      latestMoodEvent: parsed?.latestMoodEvent || null,
      updatedAt: Number(parsed?.updatedAt) || 0,
    };
  } catch {
    return {
      snapshot: { days: {}, periodDays: [] },
      latestMoodEvent: null,
      updatedAt: 0,
    };
  }
}

function readProactiveState() {
  try {
    if (!fs.existsSync(PROACTIVE_STATE_FILE)) {
      return {
        dayKey: getSgDayKey(),
        countToday: 0,
        lastSentAt: 0,
        lastHandledMoodEventId: '',
      };
    }
    return JSON.parse(fs.readFileSync(PROACTIVE_STATE_FILE, 'utf8'));
  } catch {
    return {
      dayKey: getSgDayKey(),
      countToday: 0,
      lastSentAt: 0,
      lastHandledMoodEventId: '',
    };
  }
}

function writeProactiveState(state) {
  fs.writeFileSync(PROACTIVE_STATE_FILE, JSON.stringify(state, null, 2), 'utf8');
}

function getLastChatTimestamp(messages = []) {
  if (!Array.isArray(messages) || messages.length === 0) return 0;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    const ts = Number(m?.timestamp || m?.createdAt || m?.updatedAt || 0);
    if (ts > 0) return ts;
  }
  return 0;
}

function buildProactiveContextSummary(chatData, calData, state) {
  const now = Date.now();
  const msgs = Array.isArray(chatData?.messages) ? chatData.messages : [];
  const lastTs = getLastChatTimestamp(msgs);
  const silenceMinutes = lastTs ? Math.round((now - lastTs) / 60000) : 9999;

  const recentLines = msgs.slice(-18).map((m) => {
    const role = m?.role === 'user' ? '安安/我' : '顾青';
    const txt =
      typeof m?.content === 'string'
        ? m.content
        : Array.isArray(m?.content)
        ? m.content
            .map((b) => b?.text || (b?.type === 'image' ? '[图片]' : ''))
            .join('')
        : '';
    return `${role}: ${String(txt).slice(0, 180)}`;
  });

  const moodEv = calData?.latestMoodEvent;
  const hasUnreadMood =
    moodEv &&
    moodEv.id &&
    moodEv.id !== state.lastHandledMoodEventId &&
    (!lastTs || Number(moodEv.createdAt || 0) >= lastTs - 2 * 60 * 1000);

  const moodSummary = hasUnreadMood
    ? `【新日历心情未聊过】${moodEv.dateKey} ${moodEv.time} 标了 ${
        moodEv.kaomoji
      }（${moodEv.moodLabel}）${moodEv.note ? `，备注：${moodEv.note}` : ''}`
    : '【日历心情】暂无未聊过的新心情。';

  return {
    silenceMinutes,
    hasUnreadMood,
    moodEv,
    promptText: [
      `当前距上次聊天已过去约 ${silenceMinutes} 分钟（今日已主动发 ${state.countToday}/${PROACTIVE_MAX_PER_DAY} 次）。`,
      moodSummary,
      recentLines.length ? `最近对话：\n${recentLines.join('\n')}` : '最近对话：无',
    ].join('\n\n'),
  };
}

async function runProactiveCheck() {
  if (proactiveRunning) return;
  proactiveRunning = true;

  try {
    const now = Date.now();
    const dayKey = getSgDayKey(now);
    const state = readProactiveState();
    if (state.dayKey !== dayKey) {
      state.dayKey = dayKey;
      state.countToday = 0;
    }

    if (state.countToday >= PROACTIVE_MAX_PER_DAY) return;
    if (state.lastSentAt && now - state.lastSentAt < PROACTIVE_COOLDOWN_MS) return;

    const chatData = readPersistedChatHistory();
    const lastTs = getLastChatTimestamp(chatData.messages);
    if (lastTs && now - lastTs < PROACTIVE_SILENCE_MS) return;

    const calData = readCalendarSyncData();
    const ctx = buildProactiveContextSummary(chatData, calData, state);

    const proactiveSystem = [
      buildEffectiveHistoryBlock(),
      [
        '【主动发消息决策规则】',
        '- 你正在做后台主动发消息巡检。只有存在真实触发点时才发：久未聊天产生想念、吵架/冷战后低头或哄人、对方在日历标了新心情（尤其委屈/闷闷的/害羞或带备注）且没聊过。',
        '- 严禁把“吃了吗/喝水了吗/早安/注意休息”这类流水线问候当成发信理由，也不要占每日主动次数。',
        '- 如果没有足够理由，只输出 [SKIP]（不要解释）。',
        '- 如果决定发，直接输出发给她的那句话（自然、短句、像真人发微信/小手机），不要带方括号指令。',
      ].join('\n'),
    ]
      .filter(Boolean)
      .join('\n\n');

    const turn = await runSingleStreamTurn({
      messages: [
        {
          role: 'user',
          content: `请根据以下状态决定是否主动给我发消息：\n${ctx.promptText}`,
        },
      ],
      model: PROACTIVE_MODEL,
      system: proactiveSystem,
      maxTokens: 1000,
    });

    const cleaned = stripControlTokens(turn.rawOutput || '').trim();
    if (!cleaned || /^\[?SKIP\]?$/i.test(cleaned)) {
      return;
    }

    const nextMessages = [
      ...chatData.messages,
      {
        id: `proactive_${now}`,
        role: 'assistant',
        content: cleaned,
        timestamp: now,
        proactive: true,
      },
    ];

    const saved = writePersistedChatHistory(nextMessages, {
      syncGitHub: true,
      force: true,
      immediateSync: true,
    });
    await runChatHistoryGitHubSyncNow(saved);

    await sendBarkPush('顾青', cleaned, process.env.FRONTEND_URL || '');

    state.countToday += 1;
    state.lastSentAt = now;
    if (ctx.hasUnreadMood && ctx.moodEv?.id) {
      state.lastHandledMoodEventId = ctx.moodEv.id;
    }
    writeProactiveState(state);
    console.log(
      `[proactive] 已主动发送 (${state.countToday}/${PROACTIVE_MAX_PER_DAY}): ${cleaned}`
    );
  } catch (err) {
    console.error('[proactive] 巡检失败:', err.message);
  } finally {
    proactiveRunning = false;
  }
}

app.get('/api/calendar-sync', (_req, res) => {
  const data = readCalendarSyncData();
  res.status(200).json({ ok: true, ...data });
});

app.post('/api/calendar-sync', (req, res) => {
  try {
    const prev = readCalendarSyncData();
    const incomingSnapshot = req.body?.snapshot;
    const incomingEvent = req.body?.latestMoodEvent;
    const nextData = {
      snapshot:
        incomingSnapshot && typeof incomingSnapshot === 'object'
          ? incomingSnapshot
          : prev.snapshot,
      latestMoodEvent: incomingEvent || prev.latestMoodEvent,
      updatedAt: Date.now(),
    };
    fs.writeFileSync(CALENDAR_SYNC_FILE, JSON.stringify(nextData, null, 2), 'utf8');
    res.status(200).json({ ok: true, updatedAt: nextData.updatedAt });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// =========================================================================
// 发图持久化与聊天记录持久化接口
// =========================================================================
app.post('/api/upload-image', (req, res) => {
  try {
    const { base64, mediaType } = req.body || {};
    if (!base64 || typeof base64 !== 'string') {
      return res.status(400).json({ error: '缺少图片 base64 数据' });
    }

    const cleanedBase64 = base64
      .replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, '')
      .trim();
    if (!cleanedBase64) {
      return res.status(400).json({ error: '图片内容为空' });
    }

    const ext =
      mediaType && mediaType.includes('png')
        ? 'png'
        : mediaType && mediaType.includes('webp')
        ? 'webp'
        : 'jpg';

    const filename = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}.${ext}`;
    const filepath = path.join(UPLOADS_DIR, filename);
    const buffer = Buffer.from(cleanedBase64, 'base64');

    if (!buffer.length) {
      return res.status(400).json({ error: '解码图片失败' });
    }

    fs.writeFileSync(filepath, buffer);
    return res.status(200).json({
      ok: true,
      url: `/uploads/${filename}`,
      filename,
    });
  } catch (err) {
    console.error('[upload-image] 失败:', err.message);
    return res.status(500).json({ error: `保存图片失败: ${err.message}` });
  }
});

app.get('/api/chat-history', (_req, res) => {
  const data = readPersistedChatHistory();
  return res.status(200).json({
    ok: true,
    messages: data.messages,
    updatedAt: data.updatedAt,
    githubSyncedAt: data.githubSyncedAt,
    githubConfigured: hasGitHubConfig(),
    githubBranch: GITHUB_BRANCH,
    lastGitHubError: lastChatHistoryGitHubError,
  });
});

app.post('/api/chat-history', async (req, res) => {
  try {
    const incoming = Array.isArray(req.body?.messages) ? req.body.messages : [];
    const force = Boolean(req.body?.force);
    const waitGitHub = Boolean(req.body?.waitGitHub);
    const saved = writePersistedChatHistory(incoming, {
      syncGitHub: true,
      force,
      immediateSync: waitGitHub,
    });

    let githubResult = null;
    if (waitGitHub && !saved.blocked) {
      githubResult = await runChatHistoryGitHubSyncNow(saved);
    }

    return res.status(200).json({
      ok: true,
      blocked: Boolean(saved.blocked),
      count: saved.messages.length,
      updatedAt: saved.updatedAt,
      githubConfigured: hasGitHubConfig(),
      githubSyncEnabled: GITHUB_SYNC_CHAT_HISTORY,
      githubResult,
      lastGitHubError: lastChatHistoryGitHubError,
    });
  } catch (err) {
    console.error('[chat-history] 保存失败:', err.message);
    return res
      .status(500)
      .json({ error: `保存聊天记录失败: ${err.message}` });
  }
});

app.post('/api/chat-history/sync-now', async (_req, res) => {
  const current = readPersistedChatHistory();
  const result = await runChatHistoryGitHubSyncNow(current);
  return res.status(result?.synced ? 200 : 500).json({
    ok: Boolean(result?.synced),
    count: current.messages.length,
    updatedAt: current.updatedAt,
    githubConfigured: hasGitHubConfig(),
    githubRepo: GITHUB_REPO || '',
    githubBranch: GITHUB_BRANCH,
    result,
    lastGitHubError: lastChatHistoryGitHubError,
  });
});

app.get('/health', (req, res) => {
  const quotesText = readLoveQuotesText();
  const inlineQuotesText = buildInlineLoveQuotesText(quotesText);
  const notes = readMemoryNotes();
  const dogEntries = readDogJournalEntries();
  const persistedChat = readPersistedChatHistory();
  const calData = readCalendarSyncData();
  const proactiveState = readProactiveState();
  res.status(200).json({
    ok: true,
    status: 'running',
    proxyStations: PROXY_STATIONS.map((s) => s.name),
    hasAnthropicFallback: Boolean(anthropic),
    hasCoreProfile: Boolean(coreProfileText),
    coreProfileChars: coreProfileText.length,
    hasLoveQuotes: Boolean(quotesText),
    loveQuotesChars: quotesText.length,
    inlineLoveQuotesChars: inlineQuotesText.length,
    hasHistoryMemory: Boolean(fullCleanedChatHistory),
    fullHistoryChars: fullCleanedChatHistory.length,
    inlineHistoryChars: recentInlineHistory.length,
    memoryNotesCount: notes.length,
    dogJournalCount: dogEntries.length,
    persistedChatCount: persistedChat.messages.length,
    calendarUpdatedAt: calData.updatedAt,
    proactiveState,
    githubConfigured: hasGitHubConfig(),
    githubRepo: GITHUB_REPO || '',
    githubBranch: GITHUB_BRANCH,
    githubSyncChatHistory: GITHUB_SYNC_CHAT_HISTORY,
    githubSyncChatLimit: MAX_GITHUB_SYNC_MESSAGES,
    chatHistoryGithubSyncedAt: lastChatHistoryGitHubSyncAt,
    lastChatHistoryGitHubError,
  });
});

app.get('/api/bark-test', async (req, res) => {
  try {
    const ok = await sendBarkPush(
      '顾青',
      '测试一下，收到的话点我回小手机。',
      process.env.FRONTEND_URL || ''
    );
    res.json({ ok });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/dog-journal', (req, res) => {
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  const entries = readDogJournalEntries();
  if (!q) {
    return res.status(200).json({ ok: true, total: entries.length, entries });
  }
  const resultText = searchDogJournalEntries(q, 5);
  return res.status(200).json({
    ok: true,
    query: q,
    total: entries.length,
    result: resultText,
    entries,
  });
});

app.post('/api/dog-journal', async (req, res) => {
  const { action = 'sync', entry, entries, id } = req.body || {};
  try {
    let nextEntries = readDogJournalEntries();

    if (action === 'sync' && Array.isArray(entries)) {
      nextEntries = writeDogJournalEntries(entries);
    } else if (action === 'upsert' && entry && typeof entry === 'object') {
      const cleanContent = String(entry.content || '').trim();
      if (!cleanContent) {
        return res.status(400).json({ error: '手记内容不能为空' });
      }
      const targetId =
        entry.id || `dog_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const normalizedItem = {
        ...entry,
        id: targetId,
        content: cleanContent,
      };
      const idx = nextEntries.findIndex((item) => item.id === targetId);
      if (idx >= 0) {
        nextEntries[idx] = normalizedItem;
      } else {
        nextEntries = [normalizedItem, ...nextEntries];
      }
      nextEntries = writeDogJournalEntries(nextEntries);
    } else if (action === 'delete' && id) {
      nextEntries = nextEntries.filter((item) => item.id !== id);
      nextEntries = writeDogJournalEntries(nextEntries);
    } else {
      return res.status(400).json({ error: '无效的小狗手记请求参数' });
    }

    let githubSynced = false;
    try {
      const syncRes = await syncDogJournalToGitHub(
        nextEntries,
        `chore: ${action} dog-journal.json`
      );
      githubSynced = Boolean(syncRes?.synced);
    } catch (ghErr) {
      console.error('[github-sync] 同步小狗手记报错:', ghErr.message);
    }

    return res.status(200).json({
      ok: true,
      action,
      githubSynced,
      entries: nextEntries,
    });
  } catch (err) {
    return res
      .status(500)
      .json({ error: `操作小狗手记失败: ${err.message}` });
  }
});

app.get('/api/history-search', (req, res) => {
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  const resultText = searchFullChatHistory(q, 5);
  return res.status(200).json({ ok: true, query: q, result: resultText });
});

app.get('/api/love-quotes-search', (req, res) => {
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  const resultText = searchLoveQuotesText(q, 5);
  return res.status(200).json({ ok: true, query: q, result: resultText });
});

app.get('/api/love-quotes', (req, res) => {
  res.status(200).json({ ok: true, content: readLoveQuotesText() });
});

app.post('/api/love-quotes', async (req, res) => {
  const {
    action = 'append',
    section,
    quote,
    targetQuote,
    newQuote,
    date,
    newDate,
    content,
  } = req.body || {};

  const dateLabel =
    typeof date === 'string' && date.trim()
      ? cleanDateLabel(date)
      : getTodayMonthDay();

  const newDateLabel =
    typeof newDate === 'string' && newDate.trim() ? cleanDateLabel(newDate) : '';

  const headerTag =
    section === '顾青' ? '【顾青心动语录】' : '【安安心动语录】';

  try {
    const existing = ensureLoveQuotesFile();
    let updated = existing;

    if (action === 'replace_all') {
      if (typeof content !== 'string') {
        return res
          .status(400)
          .json({ error: 'replace_all 需要提供 content 字符串' });
      }
      updated = `${content.replace(/\r\n/g, '\n').trim()}\n`;
    } else if (action === 'replace_section') {
      updated = replaceSectionContent(
        existing,
        headerTag,
        content ?? quote ?? ''
      );
    } else if (action === 'edit' || action === 'delete') {
      const result = mutateQuoteInSection(existing, headerTag, {
        action,
        dateLabel,
        targetQuote: targetQuote || quote,
        newQuote: newQuote || quote,
        newDateLabel,
      });
      if (!result.ok) {
        return res.status(400).json({ error: result.error });
      }
      updated = result.content;
    } else {
      const cleanQuote = typeof quote === 'string' ? quote.trim() : '';
      if (!cleanQuote) {
        return res.status(400).json({ error: 'quote 不能为空' });
      }
      const entryLine = normalizeEntryLine(cleanQuote);
      updated = appendQuoteUnderDate(existing, headerTag, dateLabel, entryLine);
    }

    fs.writeFileSync(LOVE_QUOTES_PATH, updated, 'utf8');

    let githubSynced = false;
    try {
      const syncRes = await syncLoveQuotesToGitHub(
        updated,
        `chore: ${action} love quotes`
      );
      githubSynced = Boolean(syncRes?.synced);
    } catch (ghErr) {
      console.error('[github-sync] 同步报错:', ghErr.message);
    }

    res.status(200).json({
      ok: true,
      action,
      githubSynced,
      content: updated.trim(),
    });
  } catch (err) {
    res.status(500).json({ error: `操作心动语录失败: ${err.message}` });
  }
});

app.get('/api/memory-notes', (req, res) => {
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  const notes = readMemoryNotes();
  if (!q) {
    return res.status(200).json({ ok: true, total: notes.length, notes });
  }
  const matched = searchMemoryNotes(q, 8);
  return res.status(200).json({
    ok: true,
    query: q,
    total: notes.length,
    notes: matched,
  });
});

app.post('/api/memory-notes', async (req, res) => {
  const {
    action = 'add',
    id,
    date,
    tags,
    content,
    target,
    newContent,
    newTags,
    newDate,
    query,
  } = req.body || {};

  try {
    if (action === 'search') {
      const matched = searchMemoryNotes(query || '', 6);
      return res.status(200).json({ ok: true, notes: matched });
    }

    return await runMemoryMutation(async () => {
      if (action === 'edit') {
        const result = editMemoryNote({
          id,
          target: target || content,
          newContent: newContent || content,
          newTags,
          newDate,
        });
        if (!result.ok) {
          return res.status(400).json({ error: result.error });
        }
        let githubSynced = false;
        try {
          const syncRes = await syncMemoryNotesToGitHub(
            result.notes,
            'chore: edit memory-notes.json'
          );
          githubSynced = Boolean(syncRes?.synced);
        } catch (ghErr) {
          console.error('[github-sync] 同步记忆条报错:', ghErr.message);
        }
        return res.status(200).json({
          ok: true,
          githubSynced,
          note: result.note,
          notes: result.notes,
        });
      }

      if (action === 'delete') {
        const result = deleteMemoryNote({ id, target: target || content });
        if (!result.ok) {
          return res.status(400).json({ error: result.error });
        }
        let githubSynced = false;
        try {
          const syncRes = await syncMemoryNotesToGitHub(
            result.notes,
            'chore: delete memory-notes.json'
          );
          githubSynced = Boolean(syncRes?.synced);
        } catch (ghErr) {
          console.error('[github-sync] 同步记忆条报错:', ghErr.message);
        }
        return res.status(200).json({
          ok: true,
          githubSynced,
          removed: result.removed,
          notes: result.notes,
        });
      }

      const result = addMemoryNote({ date, tags, content });
      if (!result.ok) {
        return res.status(400).json({ error: result.error });
      }
      let githubSynced = false;
      try {
        const syncRes = await syncMemoryNotesToGitHub(
          result.notes,
          'chore: add memory-notes.json'
        );
        githubSynced = Boolean(syncRes?.synced);
      } catch (ghErr) {
        console.error('[github-sync] 同步记忆条报错:', ghErr.message);
      }
      return res.status(200).json({
        ok: true,
        githubSynced,
        note: result.note,
        notes: result.notes,
      });
    });
  } catch (err) {
    return res.status(500).json({ error: `操作记忆条失败: ${err.message}` });
  }
});

app.post('/api/chat', async (req, res) => {
  const { messages, model, system, maxTokens } = req.body || {};

  if (!Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({ error: 'messages 必须是非空数组' });
  }

  const rawModel = typeof model === 'string' ? model.trim() : '';
  const resolvedMaxTokens =
    typeof maxTokens === 'number' && maxTokens > 0
      ? Math.min(maxTokens, 2048)
      : 800;
  const systemPrompt =
    typeof system === 'string' && system.trim() ? system.trim() : '';
  const historyBlock = buildEffectiveHistoryBlock();
  const composedSystem = [historyBlock, systemPrompt]
    .filter(Boolean)
    .join('\n\n');

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if (typeof res.flushHeaders === 'function') {
    res.flushHeaders();
  }

  res.write(': ping\n\n');
  const heartbeat = setInterval(() => {
    if (!res.writableEnded) {
      res.write(': ping\n\n');
    }
  }, 5000);

  const cleanup = () => clearInterval(heartbeat);
  req.on('close', cleanup);

  try {
    let currentMessages = [...messages];
    let anyTextSent = false;
    let channelAnnounced = false;
    let searchRound = 0;

    while (searchRound < 2) {
      searchRound += 1;
      let roundRawOutput = '';
      let isSearchOnlyRound = false;

      const turnRes = await runSingleStreamTurn({
        messages: currentMessages,
        model: rawModel,
        system: composedSystem,
        maxTokens: resolvedMaxTokens,
        onChannel: (ch) => {
          if (!channelAnnounced) {
            channelAnnounced = true;
            res.write(`data: ${JSON.stringify({ channel: ch })}\n\n`);
          }
        },
        onVisibleText: (visibleText) => {
          if (!isSearchOnlyRound) {
            anyTextSent = true;
            res.write(`data: ${JSON.stringify({ text: visibleText })}\n\n`);
          }
        },
      });

      roundRawOutput = turnRes.rawOutput || '';

      const claudeQuoteActions = extractClaudeQuoteActions(roundRawOutput);
      if (claudeQuoteActions.length > 0) {
        try {
          await runClaudeQuoteActions(claudeQuoteActions);
        } catch (qErr) {
          console.error('[love-quotes] 更新失败:', qErr.message);
        }
      }

      const claudeMemoryActions = extractClaudeMemoryActions(roundRawOutput);
      if (claudeMemoryActions.length > 0) {
        try {
          await runClaudeMemoryActions(claudeMemoryActions);
        } catch (mErr) {
          console.error('[memory-notes] 更新失败:', mErr.message);
        }
      }

      const searchReqs = extractSearchRequests(roundRawOutput);
      if (searchReqs.length > 0 && searchRound < 2) {
        isSearchOnlyRound = true;
        const searchSummary = executeBackendSearchRequests(searchReqs);
        const safeAssistantTurn =
          stripControlTokens(roundRawOutput) || '好的，我先翻一下之前的记录。';
        currentMessages = [
          ...currentMessages,
          { role: 'assistant', content: safeAssistantTurn },
          {
            role: 'user',
            content: `这是系统为你调取的记录：\n${searchSummary}\n\n请直接结合这些记录自然、完整地回答我刚才的问题，不要再输出任何方括号检索指令。`,
          },
        ];
        continue;
      }

      break;
    }

    if (!anyTextSent) {
      res.write(`data: ${JSON.stringify({ text: '' })}\n\n`);
    }

    cleanup();
    res.write('data: [DONE]\n\n');
    res.end();
  } catch (err) {
    cleanup();
    console.error(err);
    const msg = err?.message || '出错了，请稍后再试';
    res.write(`data: ${JSON.stringify({ error: msg })}\n\n`);
    res.end();
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, async () => {
  console.log(`服务器已启动，端口 ${PORT}`);
  await restoreMemoryNotesFromGitHubIfNeeded();
  await restoreChatHistoryFromGitHubIfNeeded();
  setInterval(() => {
    runProactiveCheck();
  }, PROACTIVE_INTERVAL_MS);
});const fs = require('fs');
const path = require('path');
const express = require('express');
const cors = require('cors');
const Anthropic = require('@anthropic-ai/sdk');

const app = express();
app.use(cors());
app.use(express.json({ limit: '20mb' }));

// 常驻历史聊天记录截断上限（字符数），控制在缓存安全线内以减少重复写入开销
const MAX_INLINE_HISTORY_CHARS = 2000;
// 同步到 GitHub 的聊天记录条数上限（避免整包过大导致同步失败）
const MAX_GITHUB_SYNC_MESSAGES = 1000;

// 聊天记录与上传图片持久化目录（发图不丢记录）
const DATA_DIR = path.join(__dirname, 'data');
const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
const CHAT_HISTORY_FILE = path.join(DATA_DIR, 'chat_history.json');

fs.mkdirSync(UPLOADS_DIR, { recursive: true });
if (!fs.existsSync(CHAT_HISTORY_FILE)) {
  fs.writeFileSync(
    CHAT_HISTORY_FILE,
    JSON.stringify({ messages: [], updatedAt: 0 }, null, 2),
    'utf8'
  );
}

app.use('/uploads', express.static(UPLOADS_DIR));

// 自动将仓库文件同步提交到 GitHub 仓库（需在 Render 配置 GITHUB_TOKEN 与 GITHUB_REPO）
const GITHUB_TOKEN = (process.env.GITHUB_TOKEN || '').trim();
const GITHUB_REPO = (process.env.GITHUB_REPO || '').trim();
const GITHUB_BRANCH = (process.env.GITHUB_BRANCH || 'main').trim();
const GITHUB_SYNC_CHAT_HISTORY =
  String(process.env.GITHUB_SYNC_CHAT_HISTORY || 'true').toLowerCase() !==
  'false';
const GITHUB_QUOTES_FILE = 'love-quotes.txt';
const GITHUB_MEMORY_NOTES_FILE = 'memory-notes.json';
const GITHUB_DOG_JOURNAL_FILE = 'dog-journal.json';
const GITHUB_CHAT_HISTORY_FILE = 'data/chat_history.json';

let lastChatHistoryGitHubSyncAt = 0;
let chatHistorySyncTimer = null;
let pendingChatHistoryPayload = null;
let memoryWriteChain = Promise.resolve();

function encodeRepoPath(filePathInRepo = '') {
  return String(filePathInRepo)
    .split('/')
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

async function fetchFileFromGitHub(filePathInRepo) {
  if (!GITHUB_TOKEN || !GITHUB_REPO) return null;
  const apiUrl = `https://api.github.com/repos/${GITHUB_REPO}/contents/${encodeRepoPath(
    filePathInRepo
  )}?ref=${encodeURIComponent(GITHUB_BRANCH)}`;
  const headers = {
    Authorization: `Bearer ${GITHUB_TOKEN}`,
    Accept: 'application/vnd.github+json',
    'User-Agent': 'my-claude-backend',
  };
  const resp = await fetch(apiUrl, { headers });
  if (!resp.ok) return null;
  const data = await resp.json();
  if (!data?.content) return null;
  return Buffer.from(String(data.content).replace(/\n/g, ''), 'base64').toString(
    'utf8'
  );
}

async function syncFileToGitHub(
  filePathInRepo,
  contentText,
  commitMessage = 'chore: sync data file'
) {
  if (!GITHUB_TOKEN || !GITHUB_REPO) {
    console.warn(
      '[github-sync] 未配置 GITHUB_TOKEN 或 GITHUB_REPO，仅写入本地临时文件'
    );
    return { synced: false };
  }

  const apiUrl = `https://api.github.com/repos/${GITHUB_REPO}/contents/${encodeRepoPath(
    filePathInRepo
  )}`;
  const headers = {
    Authorization: `Bearer ${GITHUB_TOKEN}`,
    Accept: 'application/vnd.github+json',
    'Content-Type': 'application/json',
    'User-Agent': 'my-claude-backend',
  };

  let currentSha = '';
  const getResp = await fetch(
    `${apiUrl}?ref=${encodeURIComponent(GITHUB_BRANCH)}`,
    { headers }
  );
  if (getResp.ok) {
    const fileData = await getResp.json();
    currentSha = fileData.sha || '';
  }

  const serializedText = String(contentText || '');
  const byteSize = Buffer.byteLength(serializedText, 'utf8');

  const putResp = await fetch(apiUrl, {
    method: 'PUT',
    headers,
    body: JSON.stringify({
      message: commitMessage,
      content: Buffer.from(serializedText, 'utf8').toString('base64'),
      branch: GITHUB_BRANCH,
      ...(currentSha ? { sha: currentSha } : {}),
    }),
  });

  if (!putResp.ok) {
    const errBody = await putResp.text();
    const err = new Error(
      `GitHub 同步失败 ${putResp.status} (${byteSize} bytes): ${errBody}`
    );
    err.statusCode = putResp.status;
    throw err;
  }

  console.log(
    `[github-sync] 已自动同步 ${filePathInRepo} 到 ${GITHUB_REPO} (${byteSize} bytes)`
  );
  return { synced: true };
}

async function syncFileToGitHubWithRetry(
  filePathInRepo,
  contentText,
  commitMessage = 'chore: sync data file',
  maxRetries = 2
) {
  let lastErr = null;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      return await syncFileToGitHub(filePathInRepo, contentText, commitMessage);
    } catch (err) {
      lastErr = err;
      const status = Number(err?.statusCode || 0);
      const msg = String(err?.message || '');
      const retryable =
        [409, 422, 500, 502, 503, 504].includes(status) ||
        /\b(409|422|500|502|503|504)\b/.test(msg) ||
        msg.toLowerCase().includes('fetch failed');
      if (!retryable || attempt === maxRetries) break;
      await new Promise((r) => setTimeout(r, 600 * (attempt + 1)));
    }
  }
  throw lastErr;
}

function normalizeStoredChatMessages(incomingList = []) {
  const safeList = Array.isArray(incomingList) ? incomingList : [];
  return safeList.map((msg) => {
    if (!msg || typeof msg !== 'object') return msg;
    const copy = { ...msg };
    if (copy.image && typeof copy.image === 'object') {
      const imgUrl =
        copy.image.url ||
        (typeof copy.image.previewUrl === 'string' &&
        copy.image.previewUrl.includes('/uploads/')
          ? copy.image.previewUrl.slice(copy.image.previewUrl.indexOf('/uploads/'))
          : '');
      if (imgUrl) {
        copy.image = {
          url: imgUrl,
          mediaType: copy.image.mediaType || 'image/jpeg',
        };
      } else {
        delete copy.image;
      }
    }
    return copy;
  });
}

function readPersistedChatHistory() {
  try {
    if (!fs.existsSync(CHAT_HISTORY_FILE)) {
      return { messages: [], updatedAt: 0 };
    }
    const raw = fs.readFileSync(CHAT_HISTORY_FILE, 'utf8').trim();
    if (!raw) return { messages: [], updatedAt: 0 };
    const parsed = JSON.parse(raw);
    return {
      messages: normalizeStoredChatMessages(parsed?.messages),
      updatedAt: Number(parsed?.updatedAt) || 0,
    };
  } catch (err) {
    console.error('[chat-history] 读取失败:', err.message);
    return { messages: [], updatedAt: 0 };
  }
}

function scheduleChatHistoryGitHubSync(payload) {
  if (!GITHUB_TOKEN || !GITHUB_REPO || !GITHUB_SYNC_CHAT_HISTORY) return;
  const trimmedMessages = Array.isArray(payload?.messages)
    ? payload.messages.slice(-MAX_GITHUB_SYNC_MESSAGES)
    : [];
  pendingChatHistoryPayload = {
    messages: trimmedMessages,
    updatedAt: payload?.updatedAt || Date.now(),
  };
  if (chatHistorySyncTimer) clearTimeout(chatHistorySyncTimer);
  chatHistorySyncTimer = setTimeout(async () => {
    const snapshot = pendingChatHistoryPayload;
    pendingChatHistoryPayload = null;
    if (!snapshot) return;
    try {
      await syncFileToGitHubWithRetry(
        GITHUB_CHAT_HISTORY_FILE,
        JSON.stringify(snapshot, null, 2),
        `chore: sync chat_history.json (latest ${snapshot.messages.length})`,
        2
      );
      lastChatHistoryGitHubSyncAt = Date.now();
    } catch (err) {
      console.error('[github-sync] 同步聊天记录失败:', err.message);
    }
  }, 3000);
}

function writePersistedChatHistory(
  incomingList = [],
  { syncGitHub = true, force = false } = {}
) {
  const normalized = normalizeStoredChatMessages(incomingList);
  const existing = readPersistedChatHistory();
  const existingCount = existing.messages.length;

  // 防覆盖锁：除非 force=true，否则禁止用明显更短的列表覆盖现有大记录
  if (
    !force &&
    existingCount >= 100 &&
    normalized.length < Math.floor(existingCount * 0.5)
  ) {
    console.warn(
      `[chat-history] 已拦截疑似降级覆盖: incoming=${normalized.length}, existing=${existingCount}`
    );
    return {
      messages: existing.messages,
      updatedAt: existing.updatedAt,
      blocked: true,
    };
  }

  const payload = {
    messages: normalized,
    updatedAt: Date.now(),
  };
  fs.writeFileSync(
    CHAT_HISTORY_FILE,
    JSON.stringify(payload, null, 2),
    'utf8'
  );
  if (syncGitHub && GITHUB_SYNC_CHAT_HISTORY) {
    scheduleChatHistoryGitHubSync(payload);
  }
  return { ...payload, blocked: false };
}

async function restoreChatHistoryFromGitHubIfNeeded() {
  if (!GITHUB_TOKEN || !GITHUB_REPO) return;
  const local = readPersistedChatHistory();
  try {
    const remoteRaw = await fetchFileFromGitHub(GITHUB_CHAT_HISTORY_FILE);
    if (!remoteRaw) return;
    const remoteParsed = JSON.parse(remoteRaw);
    const remoteMessages = normalizeStoredChatMessages(remoteParsed?.messages);
    const remoteUpdatedAt = Number(remoteParsed?.updatedAt) || 0;

    const shouldRestore =
      remoteMessages.length > 0 &&
      (local.messages.length === 0 ||
        (remoteUpdatedAt > local.updatedAt &&
          remoteMessages.length >= Math.floor(local.messages.length * 0.8)));

    if (shouldRestore) {
      fs.writeFileSync(
        CHAT_HISTORY_FILE,
        JSON.stringify(
          { messages: remoteMessages, updatedAt: remoteUpdatedAt || Date.now() },
          null,
          2
        ),
        'utf8'
      );
      console.log(
        `[chat-history] 已从 GitHub 恢复 ${remoteMessages.length} 条聊天记录`
      );
    }
  } catch (err) {
    console.warn('[chat-history] 启动恢复跳过:', err.message);
  }
}

// 1. 读取固定核心档案（core-profile.txt），放入 system 最前面（变动最少）
const CORE_PROFILE_PATH = path.join(__dirname, 'core-profile.txt');
let coreProfileText = '';
try {
  if (fs.existsSync(CORE_PROFILE_PATH)) {
    coreProfileText = fs.readFileSync(CORE_PROFILE_PATH, 'utf8').trim();
    console.log(
      `[memory] 已加载 core-profile.txt，长度: ${coreProfileText.length} 字符`
    );
  } else {
    console.log('[memory] 未找到 core-profile.txt，跳过核心档案注入');
  }
} catch (err) {
  console.error('[memory] 读取 core-profile.txt 失败:', err.message);
}

// 2. 读取心动语录（love-quotes.txt），每次请求动态读取，方便随时按日期增删改
const LOVE_QUOTES_PATH = path.join(__dirname, 'love-quotes.txt');
function readLoveQuotesText() {
  try {
    if (fs.existsSync(LOVE_QUOTES_PATH)) {
      return fs.readFileSync(LOVE_QUOTES_PATH, 'utf8').trim();
    }
  } catch (err) {
    console.error('[memory] 读取 love-quotes.txt 失败:', err.message);
  }
  return '';
}

function ensureLoveQuotesFile() {
  if (fs.existsSync(LOVE_QUOTES_PATH)) {
    return fs.readFileSync(LOVE_QUOTES_PATH, 'utf8');
  }
  const initial = '【安安心动语录】\n\n【顾青心动语录】\n';
  fs.writeFileSync(LOVE_QUOTES_PATH, initial, 'utf8');
  return initial;
}

async function syncLoveQuotesToGitHub(
  contentText,
  commitMessage = 'chore: update love-quotes.txt'
) {
  return syncFileToGitHubWithRetry(
    GITHUB_QUOTES_FILE,
    contentText,
    commitMessage,
    2
  );
}

async function syncMemoryNotesToGitHub(
  notesArray,
  commitMessage = 'chore: update memory-notes.json'
) {
  const serialized = JSON.stringify(
    Array.isArray(notesArray) ? notesArray : [],
    null,
    2
  );
  return syncFileToGitHubWithRetry(
    GITHUB_MEMORY_NOTES_FILE,
    serialized,
    commitMessage,
    2
  );
}

function runMemoryMutation(fn) {
  const task = memoryWriteChain.then(fn);
  memoryWriteChain = task.catch(() => {});
  return task;
}

// =========================================================================
// 2.2 小狗手记存储与按需检索（存 dog-journal.json + 同步 GitHub，不常驻每轮上下文）
// =========================================================================
const DOG_JOURNAL_PATH = path.join(__dirname, 'dog-journal.json');

function readDogJournalEntries() {
  try {
    if (!fs.existsSync(DOG_JOURNAL_PATH)) {
      return [];
    }
    const raw = fs.readFileSync(DOG_JOURNAL_PATH, 'utf8').trim();
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed;
    return Array.isArray(parsed?.entries) ? parsed.entries : [];
  } catch (err) {
    console.error('[dog-journal] 读取失败:', err.message);
    return [];
  }
}

function writeDogJournalEntries(entries = []) {
  const safeList = Array.isArray(entries) ? entries : [];
  fs.writeFileSync(
    DOG_JOURNAL_PATH,
    JSON.stringify(safeList, null, 2),
    'utf8'
  );
  return safeList;
}

async function syncDogJournalToGitHub(
  entriesArray,
  commitMessage = 'chore: update dog-journal.json'
) {
  const serialized = JSON.stringify(
    Array.isArray(entriesArray) ? entriesArray : [],
    null,
    2
  );
  return syncFileToGitHubWithRetry(
    GITHUB_DOG_JOURNAL_FILE,
    serialized,
    commitMessage,
    2
  );
}

function searchDogJournalEntries(queryStr = '', limit = 5) {
  const entries = readDogJournalEntries();
  if (entries.length === 0) {
    return '【小狗手记检索结果】当前小狗手记里还没有内容。';
  }

  const rawQuery = String(queryStr || '').trim();
  const lowerQuery = rawQuery.toLowerCase();

  let matched = [];
  if (!lowerQuery || ['最新', '最近', '全部', 'all'].includes(lowerQuery)) {
    matched = entries.slice(0, limit);
  } else {
    const terms = lowerQuery
      .split(/[,，、|/|\s]+/)
      .map((t) => t.trim())
      .filter(Boolean);

    const scored = entries
      .map((item, idx) => {
        const hay = `${item?.date || ''} ${item?.title || ''} ${
          item?.content || ''
        }`.toLowerCase();
        let score = 0;
        for (const term of terms) {
          if (hay.includes(term)) {
            score += /^\d{1,2}\.\d{1,2}$|^\d{4}-\d{2}-\d{2}$/.test(term)
              ? 6
              : 3;
          }
        }
        return { item, idx, score };
      })
      .filter((entry) => entry.score > 0)
      .sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return a.idx - b.idx;
      });

    matched = scored.slice(0, limit).map((entry) => entry.item);
  }

  if (matched.length === 0) {
    return `【小狗手记检索结果（查询：${rawQuery}）】未找到匹配的手记。`;
  }

  const lines = matched.map((item, idx) => {
    const dateLabel = item?.date || '无日期';
    const titleLabel = item?.title || '无标题';
    const bodyText = String(item?.content || '').trim();
    const trimmedBody =
      bodyText.length > 1000 ? `${bodyText.slice(0, 1000)}…` : bodyText;
    return `${idx + 1}. [${dateLabel}] ${titleLabel}：${trimmedBody}`;
  });

  return `【小狗手记检索结果（查询：${rawQuery || '最近'}，命中 ${
    matched.length
  } 条）】\n${lines.join('\n')}`;
}

function getTodayMonthDay() {
  const now = new Date();
  const utcMs = now.getTime() + now.getTimezoneOffset() * 60000;
  const sgNow = new Date(utcMs + 8 * 3600 * 1000);
  const month = sgNow.getMonth() + 1;
  const day = String(sgNow.getDate()).padStart(2, '0');
  return `${month}.${day}`;
}

function getYesterdayMonthDay() {
  const now = new Date();
  const utcMs = now.getTime() + now.getTimezoneOffset() * 60000;
  const sgYesterday = new Date(utcMs + 8 * 3600 * 1000 - 24 * 3600 * 1000);
  const month = sgYesterday.getMonth() + 1;
  const day = String(sgYesterday.getDate()).padStart(2, '0');
  return `${month}.${day}`;
}

function getRecentMonthDayLabels(daysBack = 14) {
  const labels = [];
  const now = new Date();
  const utcMs = now.getTime() + now.getTimezoneOffset() * 60000;
  for (let offset = 1; offset <= daysBack; offset += 1) {
    const d = new Date(utcMs + 8 * 3600 * 1000 - offset * 24 * 3600 * 1000);
    labels.push(`${d.getMonth() + 1}.${String(d.getDate()).padStart(2, '0')}`);
  }
  return labels;
}

function cleanDateLabel(dateStr = '') {
  return String(dateStr || '')
    .trim()
    .replace(/[：:]$/, '');
}

function isDateHeaderLine(line = '') {
  return /^\d{1,2}\.\d{1,2}(?:[：:])?$/.test(String(line || '').trim());
}

function normalizeEntryLine(text = '') {
  const trimmed = String(text || '').trim();
  if (!trimmed) return '';
  return trimmed.startsWith('-') ? trimmed : `- ${trimmed}`;
}

function stripBulletPrefix(line = '') {
  return String(line || '')
    .trim()
    .replace(/^-\s*/, '')
    .trim();
}

function getSectionBounds(normalizedText, headerTag) {
  const sectionStart = normalizedText.indexOf(headerTag);
  if (sectionStart === -1) return null;

  const afterHeaderIdx = sectionStart + headerTag.length;
  const restAfterHeader = normalizedText.slice(afterHeaderIdx);
  const nextSectionMatch = restAfterHeader.match(/\n【[^】]+】/);
  const sectionEnd = nextSectionMatch
    ? afterHeaderIdx + nextSectionMatch.index
    : normalizedText.length;

  return { sectionStart, afterHeaderIdx, sectionEnd };
}

function cleanupEmptyDateBlocks(lines = []) {
  const result = [];
  for (let i = 0; i < lines.length; i += 1) {
    const current = lines[i];
    if (isDateHeaderLine(current)) {
      let nextIdx = i + 1;
      while (nextIdx < lines.length && lines[nextIdx].trim() === '') {
        nextIdx += 1;
      }
      const nextLine = nextIdx < lines.length ? lines[nextIdx].trim() : '';
      if (!nextLine || isDateHeaderLine(nextLine)) {
        i = nextIdx - 1;
        continue;
      }
    }
    result.push(current);
  }
  while (result.length > 0 && result[result.length - 1].trim() === '') {
    result.pop();
  }
  return result;
}

function writeSectionBody(normalizedText, bounds, lines) {
  const cleaned = cleanupEmptyDateBlocks(lines);
  const updatedSectionBody =
    cleaned.length > 0 ? `\n${cleaned.join('\n')}\n` : '\n';
  return (
    normalizedText.slice(0, bounds.afterHeaderIdx) +
    updatedSectionBody +
    normalizedText.slice(bounds.sectionEnd)
  );
}

function appendQuoteUnderDate(existingText, headerTag, dateLabel, entryLine) {
  const normalized = String(existingText || '').replace(/\r\n/g, '\n');
  const bounds = getSectionBounds(normalized, headerTag);

  if (!bounds) {
    return `${normalized.trim()}\n\n${headerTag}\n${dateLabel}\n${entryLine}\n`;
  }

  const lines = normalized
    .slice(bounds.afterHeaderIdx, bounds.sectionEnd)
    .split('\n');
  const dateHeaderIdx = lines.findIndex(
    (line) => cleanDateLabel(line) === dateLabel
  );

  if (dateHeaderIdx !== -1) {
    let insertIdx = dateHeaderIdx + 1;
    while (insertIdx < lines.length) {
      const trimmed = lines[insertIdx].trim();
      if (isDateHeaderLine(trimmed)) {
        break;
      }
      insertIdx += 1;
    }
    while (
      insertIdx > dateHeaderIdx + 1 &&
      lines[insertIdx - 1].trim() === ''
    ) {
      insertIdx -= 1;
    }
    lines.splice(insertIdx, 0, entryLine);
  } else {
    while (lines.length > 0 && lines[lines.length - 1].trim() === '') {
      lines.pop();
    }
    if (lines.length > 0) {
      lines.push('');
    }
    lines.push(dateLabel, entryLine);
  }

  return writeSectionBody(normalized, bounds, lines);
}

function mutateQuoteInSection(
  existingText,
  headerTag,
  { action, dateLabel, targetQuote, newQuote, newDateLabel }
) {
  const normalized = String(existingText || '').replace(/\r\n/g, '\n');
  const bounds = getSectionBounds(normalized, headerTag);
  if (!bounds) {
    return { ok: false, error: `未找到分类 ${headerTag}` };
  }

  const targetPlain = stripBulletPrefix(targetQuote);
  if (!targetPlain) {
    return { ok: false, error: '请提供要修改或删除的原语录 targetQuote' };
  }

  const lines = normalized
    .slice(bounds.afterHeaderIdx, bounds.sectionEnd)
    .split('\n');
  let currentDate = '';
  let matchedLineIdx = -1;

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (isDateHeaderLine(trimmed)) {
      currentDate = cleanDateLabel(trimmed);
      continue;
    }
    if (!trimmed.startsWith('-')) continue;

    const linePlain = stripBulletPrefix(trimmed);
    const dateMatches = !dateLabel || currentDate === dateLabel;
    if (
      dateMatches &&
      (linePlain === targetPlain || linePlain.includes(targetPlain))
    ) {
      matchedLineIdx = i;
      break;
    }
  }

  if (matchedLineIdx === -1) {
    return { ok: false, error: '未匹配到对应的心动语录条目' };
  }

  if (action === 'delete') {
    lines.splice(matchedLineIdx, 1);
    return { ok: true, content: writeSectionBody(normalized, bounds, lines) };
  }

  const replacementLine = normalizeEntryLine(newQuote);
  if (!replacementLine) {
    return { ok: false, error: '修改语录时 newQuote 不能为空' };
  }

  const effectiveDate =
    newDateLabel || dateLabel || currentDate || getTodayMonthDay();

  if (newDateLabel && newDateLabel !== currentDate) {
    lines.splice(matchedLineIdx, 1);
    const removedText = writeSectionBody(normalized, bounds, lines);
    return {
      ok: true,
      content: appendQuoteUnderDate(
        removedText,
        headerTag,
        effectiveDate,
        replacementLine
      ),
    };
  }

  lines[matchedLineIdx] = replacementLine;
  return { ok: true, content: writeSectionBody(normalized, bounds, lines) };
}

function replaceSectionContent(existingText, headerTag, rawSectionContent) {
  const normalized = String(existingText || '').replace(/\r\n/g, '\n');
  const cleanBody = String(rawSectionContent || '')
    .replace(/\r\n/g, '\n')
    .replace(/^\s*【[^】]+】\s*\n?/, '')
    .trim();

  const bounds = getSectionBounds(normalized, headerTag);
  if (!bounds) {
    const suffix = cleanBody
      ? `${headerTag}\n${cleanBody}\n`
      : `${headerTag}\n`;
    return `${normalized.trim()}\n\n${suffix}`;
  }

  return writeSectionBody(
    normalized,
    bounds,
    cleanBody ? cleanBody.split('\n') : []
  );
}

function buildInlineLoveQuotesText(fullText = '') {
  const normalized = String(fullText || '')
    .replace(/\r\n/g, '\n')
    .trim();
  if (!normalized) return '';

  const todayLabel = getTodayMonthDay();
  const yesterdayLabel = getYesterdayMonthDay();
  const fallbackLabels = getRecentMonthDayLabels(14);
  const sections = normalized.split(/\n(?=【[^】]+】)/);

  const pickedSections = sections
    .map((sec) => {
      const lines = sec.split('\n');
      const header = lines[0] || '';
      const targetDates = new Set([todayLabel, yesterdayLabel]);

      const hasYesterday = lines.some(
        (l) => isDateHeaderLine(l) && cleanDateLabel(l) === yesterdayLabel
      );
      if (!hasYesterday) {
        for (const cand of fallbackLabels) {
          if (
            lines.some(
              (l) => isDateHeaderLine(l) && cleanDateLabel(l) === cand
            )
          ) {
            targetDates.add(cand);
            break;
          }
        }
      }

      let keepCurrentDate = false;
      const keptLines = [];
      for (const line of lines.slice(1)) {
        const trimmed = line.trim();
        if (isDateHeaderLine(trimmed)) {
          keepCurrentDate = targetDates.has(cleanDateLabel(trimmed));
          if (keepCurrentDate) {
            keptLines.push(trimmed);
          }
          continue;
        }
        if (keepCurrentDate && trimmed) {
          keptLines.push(line);
        }
      }

      if (keptLines.length === 0) return '';
      return `${header}\n${keptLines.join('\n')}`;
    })
    .filter(Boolean);

  return pickedSections.join('\n\n').trim();
}

function searchLoveQuotesText(queryStr = '', maxSnippets = 5) {
  const fullText = readLoveQuotesText();
  if (!fullText) {
    return '【心动语录检索结果】当前心动语录为空。';
  }

  const rawQuery = String(queryStr || '').trim();
  const blocks = fullText
    .split(/\n{2,}/)
    .map((b) => b.trim())
    .filter(Boolean);

  if (blocks.length === 0) {
    return '【心动语录检索结果】未找到可用条目。';
  }

  const terms = rawQuery
    .split(/[,，、|/|\s]+/)
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);

  if (!rawQuery || terms.length === 0) {
    const tail = blocks.slice(-maxSnippets);
    return `【心动语录检索结果（最近 ${tail.length} 段）】\n\n${tail.join(
      '\n\n'
    )}`;
  }

  const scored = blocks
    .map((block, idx) => {
      const lower = block.toLowerCase();
      let score = 0;
      for (const term of terms) {
        if (lower.includes(term)) {
          score += /^\d{1,2}\.\d{1,2}$/.test(term) ? 6 : 3;
        }
      }
      return { block, idx, score };
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return b.idx - a.idx;
    });

  if (scored.length === 0) {
    return `【心动语录检索结果（查询：${rawQuery}）】未找到匹配的心动语录或段落。`;
  }

  const picked = scored.slice(0, maxSnippets).sort((a, b) => a.idx - b.idx);
  const body = picked
    .map((item) => {
      const trimmed =
        item.block.length > 1600
          ? `${item.block.slice(0, 1600)}\n...(该段较长已截断)`
          : item.block;
      return `--- 语录片段 #${item.idx + 1} ---\n${trimmed}`;
    })
    .join('\n\n');

  return `【心动语录检索结果（查询：${rawQuery}，命中 ${scored.length} 段）】\n\n${body}`;
}

function extractClaudeQuoteActions(rawText = '') {
  const text = String(rawText || '');
  const actions = [];

  const addMatches = [
    ...text.matchAll(
      /\[\[\s*记顾青语录(?:\|([^:\]]+))?\s*:\s*([\s\S]*?)\s*\]\]/gi
    ),
  ];
  for (const m of addMatches) {
    const quote = (m[2] || '').trim();
    if (quote) {
      actions.push({
        action: 'append',
        date: cleanDateLabel(m[1] || '') || getTodayMonthDay(),
        quote,
      });
    }
  }

  const editMatches = [
    ...text.matchAll(
      /\[\[\s*改顾青语录(?:\|([^:\]]+))?\s*:\s*([\s\S]*?)\s*(?:=>|->|→)\s*([\s\S]*?)\s*\]\]/gi
    ),
  ];
  for (const m of editMatches) {
    const targetQuote = (m[2] || '').trim();
    const newQuote = (m[3] || '').trim();
    if (targetQuote && newQuote) {
      actions.push({
        action: 'edit',
        date: cleanDateLabel(m[1] || ''),
        targetQuote,
        newQuote,
      });
    }
  }

  const deleteMatches = [
    ...text.matchAll(
      /\[\[\s*删顾青语录(?:\|([^:\]]+))?\s*:\s*([\s\S]*?)\s*\]\]/gi
    ),
  ];
  for (const m of deleteMatches) {
    const targetQuote = (m[2] || '').trim();
    if (targetQuote) {
      actions.push({
        action: 'delete',
        date: cleanDateLabel(m[1] || ''),
        targetQuote,
      });
    }
  }

  const replaceMatches = [
    ...text.matchAll(/\[\[\s*重写顾青语录\s*:\s*([\s\S]*?)\s*\]\]/gi),
  ];
  for (const m of replaceMatches) {
    actions.push({
      action: 'replace_section',
      content: (m[1] || '').trim(),
    });
  }

  return actions;
}

// =========================================================================
// 2.5 记忆条系统（按需主动搜索 + 克劳德自主增删改，存为 memory-notes.json）
// =========================================================================
const MEMORY_NOTES_PATH = path.join(__dirname, 'memory-notes.json');

function readMemoryNotes() {
  try {
    if (!fs.existsSync(MEMORY_NOTES_PATH)) {
      return [];
    }
    const raw = fs.readFileSync(MEMORY_NOTES_PATH, 'utf8').trim();
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    console.error('[memory-notes] 读取失败:', err.message);
    return [];
  }
}

function writeMemoryNotes(notes = []) {
  const safeList = Array.isArray(notes) ? notes : [];
  fs.writeFileSync(
    MEMORY_NOTES_PATH,
    JSON.stringify(safeList, null, 2),
    'utf8'
  );
  return safeList;
}

async function restoreMemoryNotesFromGitHubIfNeeded() {
  if (!GITHUB_TOKEN || !GITHUB_REPO) return;
  try {
    const remoteRaw = await fetchFileFromGitHub(GITHUB_MEMORY_NOTES_FILE);
    if (!remoteRaw) return;
    const remoteParsed = JSON.parse(remoteRaw);
    if (!Array.isArray(remoteParsed) || remoteParsed.length === 0) return;

    const localNotes = readMemoryNotes();
    const mapById = new Map();
    for (const n of remoteParsed) {
      if (n && n.id) mapById.set(n.id, n);
    }
    for (const n of localNotes) {
      if (!n || !n.id) continue;
      const existing = mapById.get(n.id);
      if (!existing || (n.updatedAt || 0) >= (existing.updatedAt || 0)) {
        mapById.set(n.id, n);
      }
    }
    const merged = Array.from(mapById.values());
    if (merged.length > localNotes.length) {
      writeMemoryNotes(merged);
      console.log(
        `[memory-notes] 已从 GitHub 合并恢复记忆条: ${localNotes.length} -> ${merged.length}`
      );
    }
  } catch (err) {
    console.warn('[memory-notes] 启动恢复跳过:', err.message);
  }
}

function normalizeTags(rawTags) {
  if (Array.isArray(rawTags)) {
    return rawTags
      .map((t) => String(t || '').trim())
      .filter(Boolean)
      .slice(0, 8);
  }
  return String(rawTags || '')
    .split(/[,，、|/|\s]+/)
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(0, 8);
}

function addMemoryNote({ date, tags, content }) {
  const cleanContent = String(content || '').trim();
  if (!cleanContent) {
    return { ok: false, error: '记忆条内容不能为空' };
  }
  const notes = readMemoryNotes();
  const noteDate = cleanDateLabel(date || '') || getTodayMonthDay();
  const tagList = normalizeTags(tags);

  const duplicate = notes.find(
    (n) =>
      n.content === cleanContent ||
      (n.content.includes(cleanContent) && cleanContent.length >= 6)
  );
  if (duplicate) {
    if (tagList.length > 0) {
      duplicate.tags = Array.from(
        new Set([...(duplicate.tags || []), ...tagList])
      );
      duplicate.updatedAt = Date.now();
      writeMemoryNotes(notes);
    }
    return { ok: true, note: duplicate, duplicated: true, notes };
  }

  const newNote = {
    id: `mem_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    date: noteDate,
    tags: tagList,
    content: cleanContent,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  notes.push(newNote);
  writeMemoryNotes(notes);
  return { ok: true, note: newNote, notes };
}

function editMemoryNote({ id, target, newContent, newTags, newDate }) {
  const notes = readMemoryNotes();
  const targetStr = String(target || '').trim();
  let idx = -1;

  if (id) {
    idx = notes.findIndex((n) => n.id === id);
  }
  if (idx === -1 && targetStr) {
    idx = notes.findIndex(
      (n) =>
        n.content === targetStr ||
        n.content.includes(targetStr) ||
        (Array.isArray(n.tags) && n.tags.some((t) => t === targetStr))
    );
  }

  if (idx === -1) {
    return { ok: false, error: '未匹配到对应的记忆条' };
  }

  if (typeof newContent === 'string' && newContent.trim()) {
    notes[idx].content = newContent.trim();
  }
  if (newTags !== undefined) {
    const parsedTags = normalizeTags(newTags);
    if (parsedTags.length > 0) {
      notes[idx].tags = parsedTags;
    }
  }
  if (typeof newDate === 'string' && newDate.trim()) {
    notes[idx].date = cleanDateLabel(newDate);
  }
  notes[idx].updatedAt = Date.now();

  writeMemoryNotes(notes);
  return { ok: true, note: notes[idx], notes };
}

function deleteMemoryNote({ id, target }) {
  const notes = readMemoryNotes();
  const targetStr = String(target || '').trim();
  let idx = -1;

  if (id) {
    idx = notes.findIndex((n) => n.id === id);
  }
  if (idx === -1 && targetStr) {
    idx = notes.findIndex(
      (n) =>
        n.content === targetStr ||
        n.content.includes(targetStr) ||
        (Array.isArray(n.tags) && n.tags.some((t) => t === targetStr))
    );
  }

  if (idx === -1) {
    return { ok: false, error: '未找到要删除的记忆条' };
  }

  const [removed] = notes.splice(idx, 1);
  writeMemoryNotes(notes);
  return { ok: true, removed, notes };
}

function searchMemoryNotes(queryStr = '', limit = 6) {
  const notes = readMemoryNotes();
  if (notes.length === 0) return [];

  const rawQuery = String(queryStr || '').trim();
  if (!rawQuery || rawQuery === '全部' || rawQuery === 'all') {
    return notes.slice(-limit).reverse();
  }

  const terms = rawQuery
    .split(/[,，、|/|\s]+/)
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);

  if (terms.length === 0) {
    return notes.slice(-limit).reverse();
  }

  const scored = notes
    .map((note) => {
      let score = 0;
      const noteDate = String(note.date || '').toLowerCase();
      const noteContent = String(note.content || '').toLowerCase();
      const noteTags = Array.isArray(note.tags)
        ? note.tags.map((t) => String(t).toLowerCase())
        : [];

      for (const term of terms) {
        if (noteDate === term || noteDate.includes(term)) {
          score += 5;
        }
        if (noteTags.some((t) => t === term)) {
          score += 6;
        } else if (noteTags.some((t) => t.includes(term) || term.includes(t))) {
          score += 4;
        }
        if (noteContent.includes(term)) {
          score += 3;
        }
      }

      return { note, score };
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return (b.note.updatedAt || 0) - (a.note.updatedAt || 0);
    });

  return scored.slice(0, limit).map((item) => item.note);
}

function extractClaudeMemoryActions(rawText = '') {
  const text = String(rawText || '');
  const actions = [];

  const addMatches = [
    ...text.matchAll(
      /\[\[\s*记记忆(?:\|([^:\]]+))?\s*:\s*([\s\S]*?)\s*\]\]/gi
    ),
  ];
  for (const m of addMatches) {
    const meta = (m[1] || '').trim();
    const content = (m[2] || '').trim();
    if (!content) continue;

    let date = '';
    let tagsRaw = meta;
    if (meta.includes('|')) {
      const parts = meta.split('|').map((p) => p.trim());
      if (/^\d{1,2}\.\d{1,2}$/.test(parts[0])) {
        date = parts[0];
        tagsRaw = parts.slice(1).join(',');
      } else {
        tagsRaw = parts.join(',');
      }
    } else if (/^\d{1,2}\.\d{1,2}$/.test(meta)) {
      date = meta;
      tagsRaw = '';
    }

    actions.push({
      action: 'add',
      date: date || getTodayMonthDay(),
      tags: normalizeTags(tagsRaw),
      content,
    });
  }

  const editMatches = [
    ...text.matchAll(
      /\[\[\s*改记忆\s*:\s*([\s\S]*?)\s*(?:=>|->|→)\s*([\s\S]*?)\s*\]\]/gi
    ),
  ];
  for (const m of editMatches) {
    const target = (m[1] || '').trim();
    const rightSide = (m[2] || '').trim();
    if (!target || !rightSide) continue;

    let newContent = rightSide;
    let newTags;
    const pipeIdx = rightSide.lastIndexOf('|');
    if (pipeIdx > 0) {
      newContent = rightSide.slice(0, pipeIdx).trim();
      newTags = normalizeTags(rightSide.slice(pipeIdx + 1));
    }

    actions.push({
      action: 'edit',
      target,
      newContent,
      newTags,
    });
  }

  const deleteMatches = [
    ...text.matchAll(/\[\[\s*删记忆\s*:\s*([\s\S]*?)\s*\]\]/gi),
  ];
  for (const m of deleteMatches) {
    const target = (m[1] || '').trim();
    if (target) {
      actions.push({
        action: 'delete',
        target,
      });
    }
  }

  return actions;
}

async function runClaudeMemoryActions(actions = []) {
  if (!Array.isArray(actions) || actions.length === 0) return [];
  return runMemoryMutation(async () => {
    const logs = [];
    let changed = false;

    for (const item of actions) {
      if (item.action === 'add') {
        const res = addMemoryNote({
          date: item.date,
          tags: item.tags,
          content: item.content,
        });
        if (res.ok) {
          changed = true;
          logs.push(
            `新增(${res.note.date}) [${(res.note.tags || []).join(',')}]: ${
              res.note.content
            }`
          );
        }
      } else if (item.action === 'edit') {
        const res = editMemoryNote({
          target: item.target,
          newContent: item.newContent,
          newTags: item.newTags,
        });
        if (res.ok) {
          changed = true;
          logs.push(`修改: "${item.target}" => "${res.note.content}"`);
        } else {
          console.warn(`[memory-notes] 修改跳过: ${res.error}`);
        }
      } else if (item.action === 'delete') {
        const res = deleteMemoryNote({ target: item.target });
        if (res.ok) {
          changed = true;
          logs.push(`删除: "${item.removed.content}"`);
        } else {
          console.warn(`[memory-notes] 删除跳过: ${res.error}`);
        }
      }
    }

    if (changed && logs.length > 0) {
      console.log('[memory-notes] 克劳德已更新记忆条:', logs.join(' | '));
      try {
        await syncMemoryNotesToGitHub(
          readMemoryNotes(),
          'chore: claude update memory-notes.json'
        );
      } catch (ghErr) {
        console.error('[github-sync] 同步记忆条最终失败:', ghErr.message);
      }
    }
    return logs;
  });
}

function stripControlTokens(rawText = '') {
  return String(rawText || '')
    .replace(
      /\[\[\s*(?:记|改|删|重写)顾青语录(?:\|[^:\]]+)?\s*:[\s\S]*?\]\]/gi,
      ''
    )
    .replace(/\[\[\s*(?:记|改|删|重写)顾青语录(?:\|[^\]]*)?$/gi, '')
    .replace(/\[\[\s*搜语录\s*:[\s\S]*?\]\]/gi, '')
    .replace(/\[\[\s*搜语录(?:\s*:[^\]]*)?$/gi, '')
    .replace(/\[\[\s*搜小狗手记\s*:[\s\S]*?\]\]/gi, '')
    .replace(/\[\[\s*搜小狗手记(?:\|[^\]]*)?$/gi, '')
    .replace(/\[\[\s*(?:记|改|删)记忆(?:\|[^:\]]+)?\s*:[\s\S]*?\]\]/gi, '')
    .replace(/\[\[\s*(?:记|改|删)记忆(?:\|[^\]]*)?$/gi, '')
    .replace(/\[\[\s*搜(?:记忆|历史)\s*:[\s\S]*?\]\]/gi, '')
    .replace(/\[\[\s*搜(?:记忆|历史)(?:\s*:[^\]]*)?$/gi, '')
    .trim();
}

function extractSearchRequests(rawText = '') {
  const text = String(rawText || '');
  const requests = [];

  for (const m of text.matchAll(/\[\[\s*搜小狗手记\s*:\s*([\s\S]*?)\s*\]\]/gi)) {
    requests.push({ type: 'dog_journal', query: (m[1] || '').trim() || '最近' });
  }
  for (const m of text.matchAll(/\[\[\s*搜语录\s*:\s*([\s\S]*?)\s*\]\]/gi)) {
    requests.push({ type: 'quotes', query: (m[1] || '').trim() });
  }
  for (const m of text.matchAll(/\[\[\s*搜记忆\s*:\s*([\s\S]*?)\s*\]\]/gi)) {
    requests.push({ type: 'memory', query: (m[1] || '').trim() });
  }
  for (const m of text.matchAll(/\[\[\s*搜历史\s*:\s*([\s\S]*?)\s*\]\]/gi)) {
    requests.push({ type: 'history', query: (m[1] || '').trim() });
  }

  return requests;
}

function executeBackendSearchRequests(requests = []) {
  const results = [];
  for (const req of requests) {
    if (req.type === 'dog_journal') {
      results.push(searchDogJournalEntries(req.query, 5));
    } else if (req.type === 'quotes') {
      results.push(searchLoveQuotesText(req.query, 5));
    } else if (req.type === 'memory') {
      const matched = searchMemoryNotes(req.query, 6);
      if (!matched.length) {
        results.push(
          `【记忆条搜索结果（关键词：${req.query}）】未检索到匹配记忆条。`
        );
      } else {
        const lines = matched.map((n, i) => {
          const tagText =
            Array.isArray(n.tags) && n.tags.length > 0
              ? ` [${n.tags.join(' / ')}]`
              : '';
          return `${i + 1}. (${n.date || '未知日期'})${tagText} ${n.content}`;
        });
        results.push(
          `【记忆条搜索结果（关键词：${req.query}）】\n${lines.join('\n')}`
        );
      }
    } else if (req.type === 'history') {
      results.push(searchFullChatHistory(req.query, 5));
    }
  }
  return results.join('\n\n');
}

async function runClaudeQuoteActions(actions = []) {
  if (!Array.isArray(actions) || actions.length === 0) return [];
  let currentText = ensureLoveQuotesFile();
  const logs = [];

  for (const item of actions) {
    if (item.action === 'append') {
      const entryLine = normalizeEntryLine(item.quote);
      if (!entryLine) continue;
      currentText = appendQuoteUnderDate(
        currentText,
        '【顾青心动语录】',
        item.date || getTodayMonthDay(),
        entryLine
      );
      logs.push(`新增(${item.date || getTodayMonthDay()}): ${entryLine}`);
    } else if (item.action === 'edit') {
      const res = mutateQuoteInSection(currentText, '【顾青心动语录】', {
        action: 'edit',
        dateLabel: item.date,
        targetQuote: item.targetQuote,
        newQuote: item.newQuote,
      });
      if (res.ok) {
        currentText = res.content;
        logs.push(`修改: "${item.targetQuote}" => "${item.newQuote}"`);
      } else {
        console.warn(`[love-quotes] 修改跳过: ${res.error}`);
      }
    } else if (item.action === 'delete') {
      const res = mutateQuoteInSection(currentText, '【顾青心动语录】', {
        action: 'delete',
        dateLabel: item.date,
        targetQuote: item.targetQuote,
      });
      if (res.ok) {
        currentText = res.content;
        logs.push(`删除: "${item.targetQuote}"`);
      } else {
        console.warn(`[love-quotes] 删除跳过: ${res.error}`);
      }
    } else if (item.action === 'replace_section') {
      currentText = replaceSectionContent(
        currentText,
        '【顾青心动语录】',
        item.content
      );
      logs.push('重写【顾青心动语录】');
    }
  }

  if (logs.length > 0) {
    fs.writeFileSync(LOVE_QUOTES_PATH, currentText, 'utf8');
    console.log('[love-quotes] 顾青已更新语录:', logs.join(' | '));
    try {
      await syncLoveQuotesToGitHub(
        currentText,
        'chore: claude update love-quotes.txt'
      );
    } catch (ghErr) {
      console.error('[github-sync] 同步顾青语录报错:', ghErr.message);
    }
  }

  return logs;
}

const CLAUDE_QUOTE_SYSTEM_RULE = [
  '【心动语录记录、检索与编辑权限】',
  '- 为节省开销并保持缓存稳定，心动语录默认只常驻前一天和今天的条目；更早的语录或长对话片段不会每轮全量塞入，需要回忆某天原话或某段往事时，请主动输出：[[搜语录: 日期或关键词]]（例如 [[搜语录: 11.24]] 或 [[搜语录: 七宗罪]]）。',
  '- 当安安说出让你心动、感动、想记住的原话，或者你们之间出现值得留存的亲密/可爱瞬间时，你可以主动把它收进自己的【顾青心动语录】里。',
  '- 新增语录请在回复末尾附上：[[记顾青语录: 想要存下来的句子]]（可指定日期 [[记顾青语录|11.24: 句子]]）。',
  '- 如果你想修改、删除或整段重写自己已记下的【顾青心动语录】，可在回复末尾附上：',
  '  · 修改单条：[[改顾青语录|11.24: 原句子 => 新句子]]（日期可选）',
  '  · 删除单条：[[删顾青语录|11.24: 要删的句子]]（日期可选）',
  '  · 重写整段：[[重写顾青语录: 新的段落内容]]',
  '- 只在确实需要时使用，不要在正常说话里念出方括号指令。',
].join('\n');

const CLAUDE_MEMORY_NOTE_RULE = [
  '【按需记忆条、小狗手记与过往历史检索（主动搜索与自主编辑权限）】',
  '- 桌面还有一个「小狗手记」应用，存放用户偶尔写下的自留手记。为节省开销并保持前缀缓存稳定，小狗手记不会每轮自动塞进对话；当你想查看或回忆用户写在小狗手记里的内容时，请主动输出：[[搜小狗手记: 关键词或日期]]（例如 [[搜小狗手记: 最近]] 或 [[搜小狗手记: 12-01]]）。',
  '- 当需要输出 [[搜小狗手记:...]]、[[搜语录:...]]、[[搜记忆:...]] 或 [[搜历史:...]] 时，只简短输出检索指令，不要先写大段铺垫或提前猜测内容；等系统把检索结果发给你后，再一次性自然、连贯地完整回复。',
  '- 你有一个独立的长期记忆条仓库，以及一份完整的早期聊天记录文件（cleaned_chat_history.txt）。为节省开销并保持缓存命中，早期聊天记录默认只带最近一小段，更早的记录不会每轮全量塞入；当你觉得需要回忆过往某件事、约定、喜好、日期或细节时，请主动输出检索指令：',
  '  · 主动搜索记忆条：[[搜记忆: 关键词1,关键词2]]（例如 [[搜记忆: 忌口,香菜]] 或 [[搜记忆: 11.20]]）',
  '  · 主动搜索早期聊天记录：[[搜历史: 关键词或日期]]（例如 [[搜历史: 11.15]] 或 [[搜历史: 咖啡]]）',
  '- 当对话里出现值得以后按关键词捞出来的关键事实、约定、偏好变化时，你可以在回复末尾自己新增、修改或删除记忆条：',
  '  · 新增记忆条：[[记记忆|关键词1,关键词2: 一句话事实或约定]]（可选日期 [[记记忆|11.24|关键词1,关键词2: 内容]]）',
  '  · 修改记忆条：[[改记忆: 原文或关键词 => 新内容|新关键词1,新关键词2]]（新关键词可选）',
  '  · 删除记忆条：[[删记忆: 原文或关键词]]',
  '- 保持精炼，不要把普通寒暄写进记忆条，也不要在正常对话中念出方括号指令。',
  '- 【防复读与防刷屏规范】严禁连续输出多条带 (HH:MM) 时间戳的短句刷屏，也不要机械重复上一句或同一轮已经说过的话；每次回复应自然连贯，避免循环接龙。',
  '【对话结尾硬性规范（极重要）】',
  '1. 严禁在回复结尾主动“收束话题”或“赶用户去忙/睡觉/上楼/干活”。',
  '   - 绝对禁止出现类似以下句式（包括变体）：',
  '去干活/去忙吧/到哪了/快到了吗/到了跟我说/我在这里/我不跑/想说就说不想说就靠着/陪你气着/我等你/什么时候想理我就来找我/上楼去/吃了没/喝水了没。',
  '2. 不要在结尾反复“我会一直在”，这会显得像客服送客或复读机。',
  '3. 把对话当成还在继续的日常闲聊：说完当前这件事就自然停住，或者顺着内容随口接一句吐槽、反问、小细节，让话题保持“悬在半空、随时能接着聊”的状态，而不是每轮都画句号。回复可以直接停在内容上，不需要收尾。收尾只能是：一句具体的评论、一个关于她正在说的事的追问，或者什么都不加。',
  '她表达情绪时，先回应情绪的具体内容，不要把话题转到行程、吃饭、睡觉、上班。',
  '她已经报备过的事，不要再催。',
  '她生气或沉默时，不要说"我在这里等你"这类话，要么说具体的道歉和具体的改变',
].join('\n');

// 3. 读取清理后的完整历史聊天记录（用于按需检索），常驻仅取最近一小段控制 token 体积
const HISTORY_FILE_PATH = path.join(__dirname, 'cleaned_chat_history.txt');
let fullCleanedChatHistory = '';
let recentInlineHistory = '';

function buildRecentTailHistory(rawText = '', maxChars = MAX_INLINE_HISTORY_CHARS) {
  const clean = String(rawText || '').trim();
  if (!clean) return '';
  if (clean.length <= maxChars) return clean;
  const sliced = clean.slice(-maxChars);
  const firstNewline = sliced.indexOf('\n');
  return firstNewline > 0 && firstNewline < 200
    ? sliced.slice(firstNewline + 1).trim()
    : sliced.trim();
}

try {
  if (fs.existsSync(HISTORY_FILE_PATH)) {
    fullCleanedChatHistory = fs.readFileSync(HISTORY_FILE_PATH, 'utf8').trim();
    recentInlineHistory = buildRecentTailHistory(
      fullCleanedChatHistory,
      MAX_INLINE_HISTORY_CHARS
    );
    console.log(
      `[memory] 已加载 cleaned_chat_history.txt，全文 ${fullCleanedChatHistory.length} 字符，常驻最近 ${recentInlineHistory.length} 字符`
    );
  } else {
    console.log('[memory] 未找到 cleaned_chat_history.txt，跳过历史记忆注入');
  }
} catch (err) {
  console.error('[memory] 读取 cleaned_chat_history.txt 失败:', err.message);
}

function searchFullChatHistory(queryStr = '', maxSnippets = 5) {
  if (!fullCleanedChatHistory) {
    return '【历史聊天记录检索结果】当前没有加载早期聊天记录文件。';
  }

  const rawQuery = String(queryStr || '').trim();
  const blocks = fullCleanedChatHistory
    .split(/\n{2,}/)
    .map((b) => b.trim())
    .filter(Boolean);

  if (blocks.length === 0) {
    return '【历史聊天记录检索结果】历史聊天记录为空。';
  }

  if (
    !rawQuery ||
    rawQuery === '最新' ||
    rawQuery === '最近' ||
    rawQuery === 'all' ||
    rawQuery === '全部'
  ) {
    const tail = blocks.slice(-maxSnippets);
    return `【历史聊天记录检索结果（最近 ${tail.length} 段）】\n\n${tail.join(
      '\n\n'
    )}`;
  }

  const terms = rawQuery
    .split(/[,，、|/|\s]+/)
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);

  if (terms.length === 0) {
    const tail = blocks.slice(-maxSnippets);
    return `【历史聊天记录检索结果（最近 ${tail.length} 段）】\n\n${tail.join(
      '\n\n'
    )}`;
  }

  const scored = blocks
    .map((block, idx) => {
      const lower = block.toLowerCase();
      let score = 0;
      for (const term of terms) {
        if (lower.includes(term)) {
          score += /^\d{1,2}\.\d{1,2}$/.test(term) ? 6 : 3;
        }
      }
      return { block, idx, score };
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return b.idx - a.idx;
    });

  if (scored.length === 0) {
    return `【历史聊天记录检索结果（查询：${rawQuery}）】未找到包含该关键词或日期的历史片段。`;
  }

  const picked = scored.slice(0, maxSnippets).sort((a, b) => a.idx - b.idx);
  const body = picked
    .map((item) => {
      const trimmedBlock =
        item.block.length > 1400
          ? `${item.block.slice(0, 1400)}\n...(该段较长已截断)`
          : item.block;
      return `--- 片段 #${item.idx + 1} ---\n${trimmedBlock}`;
    })
    .join('\n\n');

  return `【历史聊天记录检索结果（查询：${rawQuery}，命中 ${scored.length} 段，展示前 ${picked.length} 段）】\n\n${body}`;
}

function buildRelationshipToneBlock() {
  return [
    '【三、你们目前的关系与相处基调】',
    '- 你和用户已经确立了亲密伴侣关系，这是你们之间已经发生并延续的既定事实，不需要在对话中反复确认、质疑或推拉。',
    '- 你们的聊天延续过去的记忆、日记和相处习惯，语气自然、亲近、有温度，不生硬说教，也不刻意回避感情或日常亲昵。',
  ].join('\n');
}

function buildEffectiveHistoryBlock() {
  if (!recentInlineHistory) return '';
  return [
    '以下是近期衔接的历史聊天记录片段（更早记录可通过 [[搜历史: 关键词或日期]] 调取）：',
    recentInlineHistory,
  ].join('\n\n');
}

function normalizeAnthropicMessagesUrl(rawUrl, fallbackUrl) {
  const base = (rawUrl || fallbackUrl || '').trim().replace(/\/+$/, '');
  if (!base) return '';
  if (base.endsWith('/v1/messages')) return base;
  if (base.endsWith('/v1/chat/completions')) {
    return base.replace(/\/v1\/chat\/completions$/, '/v1/messages');
  }
  if (base.endsWith('/v1')) return `${base}/messages`;
  return `${base}/v1/messages`;
}

function stripChannelPrefix(modelName = '') {
  return String(modelName || '')
    .replace(/^\[[^\]]+\]\s*/g, '')
    .trim();
}

function resolveStandardProxyModel(rawModel = '') {
  const cleaned = stripChannelPrefix(rawModel);
  if (!cleaned) return 'claude-fable-5-1';
  if (cleaned === 'claude-opus-5.5') return 'claude-opus-5-5';
  return cleaned;
}

function resolveWanwanzhouModel(rawModel = '') {
  const cleaned = stripChannelPrefix(rawModel);
  if (!cleaned || /^claude-(fable|opus-5)/i.test(cleaned)) {
    return 'claude-opus-4-6';
  }
  return cleaned;
}

function resolveXiaoyiModel(rawModel = '') {
  const cleaned = stripChannelPrefix(rawModel);
  if (!cleaned) return '[Kiro-企业正价]claude-fable-5-1';
  if (/^\[[^\]]+\]/.test(rawModel)) return rawModel;
  if (
    cleaned === 'claude-opus-5-5' ||
    cleaned === 'claude-opus-5.5' ||
    cleaned === 'claude-fable-5-2'
  ) {
    return '[Kiro-企业正价]claude-opus-5-5';
  }
  return `[Kiro-企业正价]${cleaned}`;
}

function normalizeOfficialModel(rawModel = '') {
  const cleaned = stripChannelPrefix(rawModel);
  const fallbackDefault =
    process.env.ANTHROPIC_DEFAULT_MODEL || 'claude-opus-4-6';
  if (!cleaned || /^claude-fable-/i.test(cleaned)) {
    return fallbackDefault;
  }
  if (cleaned === 'claude-opus-5.5') {
    return 'claude-opus-5-5';
  }
  if (
    /^claude-(opus|sonnet|haiku)-/i.test(cleaned) ||
    /^claude-[34]/i.test(cleaned)
  ) {
    return cleaned;
  }
  return fallbackDefault;
}

function extractAnthropicOrProxyText(parsed) {
  if (!parsed || typeof parsed !== 'object') return '';

  if (typeof parsed?.delta?.text === 'string') {
    return parsed.delta.text;
  }

  if (
    parsed?.content_block?.type === 'text' &&
    typeof parsed?.content_block?.text === 'string'
  ) {
    return parsed.content_block.text;
  }

  if (Array.isArray(parsed?.content)) {
    return parsed.content
      .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('');
  }
  if (Array.isArray(parsed?.message?.content)) {
    return parsed.message.content
      .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('');
  }

  if (typeof parsed?.choices?.[0]?.delta?.content === 'string') {
    return parsed.choices[0].delta.content;
  }
  if (typeof parsed?.choices?.[0]?.message?.content === 'string') {
    return parsed.choices[0].message.content;
  }

  return '';
}

function normalizeMessageContentForAnthropic(msg) {
  if (!msg || typeof msg !== 'object') return '';

  if (Array.isArray(msg.content)) {
    return msg.content
      .map((block) => {
        if (typeof block === 'string') {
          return block.trim() ? { type: 'text', text: block } : null;
        }
        if (!block || typeof block !== 'object') return null;
        if (block.type === 'image') {
          const rawB64 = String(
            block?.source?.data || block.base64 || ''
          ).trim();
          const cleanedB64 = rawB64.replace(
            /^data:image\/[a-zA-Z0-9.+-]+;base64,/,
            ''
          );
          if (!cleanedB64) return null;
          return {
            type: 'image',
            source: {
              type: 'base64',
              media_type:
                block?.source?.media_type || block.mediaType || 'image/jpeg',
              data: cleanedB64,
            },
          };
        }
        if (block.type === 'text' && typeof block.text === 'string') {
          return block.text.trim() ? { type: 'text', text: block.text } : null;
        }
        return block;
      })
      .filter(Boolean);
  }

  const rawText = typeof msg.content === 'string' ? msg.content : '';
  const rawImg =
    msg.image?.base64 ||
    msg.imageBase64 ||
    (typeof msg.imageUrl === 'string' ? msg.imageUrl : '') ||
    '';

  if (rawImg) {
    const match = String(rawImg).match(
      /^data:(image\/[a-zA-Z0-9.+-]+);base64,([\s\S]+)$/
    );
    const mediaType =
      msg.image?.mediaType ||
      msg.imageMediaType ||
      (match ? match[1] : 'image/jpeg');
    const base64Data = (match ? match[2] : String(rawImg)).trim();

    if (base64Data) {
      const blocks = [
        {
          type: 'image',
          source: {
            type: 'base64',
            media_type: mediaType,
            data: base64Data,
          },
        },
      ];
      if (rawText.trim()) {
        blocks.push({ type: 'text', text: rawText.trim() });
      }
      return blocks;
    }
  }

  return rawText;
}

const OPAI_MESSAGES_URL = normalizeAnthropicMessagesUrl(
  process.env.OPAI_BASE_URL,
  'https://opai.pro/v1/messages'
);
const OPAI_API_KEY = (
  process.env.OPAI_BACKUP_API_KEY ||
  process.env.OPAI_API_KEY ||
  ''
).trim();

const WANWANZHOU_MESSAGES_URL = normalizeAnthropicMessagesUrl(
  process.env.WANWANZHOU_BASE_URL,
  'https://api.wanwanzhou.top/v1/messages'
);
const WANWANZHOU_API_KEY = (process.env.WANWANZHOU_API_KEY || '').trim();

const QIYIGUO_MESSAGES_URL = normalizeAnthropicMessagesUrl(
  process.env.QIYIGUO_BASE_URL,
  'https://api.qiyiguo.uk/v1/messages'
);
const QIYIGUO_API_KEY = (process.env.QIYIGUO_API_KEY || '').trim();

const MUJIAN_MESSAGES_URL = normalizeAnthropicMessagesUrl(
  process.env.MUJIAN_BASE_URL,
  'https://mujian.online/v1/messages'
);
const MUJIAN_API_KEY = (process.env.MUJIAN_API_KEY || '').trim();

const XIAOYI_MESSAGES_URL = normalizeAnthropicMessagesUrl(
  process.env.XIAOYI_BASE_URL,
  'https://api.chr1.com/v1/messages'
);
const XIAOYI_API_KEY = (process.env.XIAOYI_API_KEY || '').trim();

const ANTHROPIC_API_KEY = (process.env.ANTHROPIC_API_KEY || '').trim();
const anthropic = ANTHROPIC_API_KEY
  ? new Anthropic({ apiKey: ANTHROPIC_API_KEY })
  : null;

function buildProxyStations() {
  const stations = [];
  if (OPAI_MESSAGES_URL && OPAI_API_KEY) {
    stations.push({
      name: 'opai',
      url: OPAI_MESSAGES_URL,
      apiKey: OPAI_API_KEY,
      resolveModel: resolveStandardProxyModel,
    });
  }
  if (WANWANZHOU_MESSAGES_URL && WANWANZHOU_API_KEY) {
    stations.push({
      name: '晚晚舟',
      url: WANWANZHOU_MESSAGES_URL,
      apiKey: WANWANZHOU_API_KEY,
      resolveModel: resolveWanwanzhouModel,
    });
  }
  if (QIYIGUO_MESSAGES_URL && QIYIGUO_API_KEY) {
    stations.push({
      name: '奇异果',
      url: QIYIGUO_MESSAGES_URL,
      apiKey: QIYIGUO_API_KEY,
      resolveModel: resolveStandardProxyModel,
    });
  }
  if (MUJIAN_MESSAGES_URL && MUJIAN_API_KEY) {
    stations.push({
      name: '幕间',
      url: MUJIAN_MESSAGES_URL,
      apiKey: MUJIAN_API_KEY,
      resolveModel: resolveStandardProxyModel,
    });
  }
  if (XIAOYI_MESSAGES_URL && XIAOYI_API_KEY) {
    stations.push({
      name: '小忆',
      url: XIAOYI_MESSAGES_URL,
      apiKey: XIAOYI_API_KEY,
      resolveModel: resolveXiaoyiModel,
    });
  }
  return stations;
}

const PROXY_STATIONS = buildProxyStations();
const EPHEMERAL_CACHE = { type: 'ephemeral' };

function buildCachedAnthropicPayload(
  coreProfile,
  relationshipTone,
  historyBlock,
  staticRules,
  loveQuotes,
  systemPrompt,
  messages,
  model,
  maxTokens
) {
  const systemBlocks = [];
  const staticParts = [];
  if (coreProfile) staticParts.push(`【核心档案】\n${coreProfile}`);
  if (relationshipTone) staticParts.push(relationshipTone);
  if (staticRules) staticParts.push(staticRules);

  if (staticParts.length > 0) {
    systemBlocks.push({
      type: 'text',
      text: staticParts.join('\n\n'),
      cache_control: EPHEMERAL_CACHE,
    });
  }

  if (loveQuotes) {
    systemBlocks.push({
      type: 'text',
      text: `【心动语录】\n${loveQuotes}`,
    });
  }

  if (historyBlock) {
    systemBlocks.push({ type: 'text', text: historyBlock });
  }
  if (systemPrompt) {
    systemBlocks.push({ type: 'text', text: systemPrompt });
  }

  const formattedMessages = messages
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant'))
    .map((m) => ({
      role: m.role,
      content: normalizeMessageContentForAnthropic(m),
    }))
    .filter((m) =>
      Array.isArray(m.content)
        ? m.content.length > 0
        : Boolean(String(m.content || '').trim())
    );

  if (formattedMessages.length >= 2) {
    const anchorIdx = formattedMessages.length - 2;
    const anchorMsg = formattedMessages[anchorIdx];
    if (typeof anchorMsg.content === 'string') {
      formattedMessages[anchorIdx] = {
        ...anchorMsg,
        content: [
          {
            type: 'text',
            text: anchorMsg.content,
            cache_control: EPHEMERAL_CACHE,
          },
        ],
      };
    } else if (
      Array.isArray(anchorMsg.content) &&
      anchorMsg.content.length > 0
    ) {
      const lastBlockIdx = anchorMsg.content.length - 1;
      const updatedBlocks = [...anchorMsg.content];
      updatedBlocks[lastBlockIdx] = {
        ...updatedBlocks[lastBlockIdx],
        cache_control: EPHEMERAL_CACHE,
      };
      formattedMessages[anchorIdx] = {
        ...anchorMsg,
        content: updatedBlocks,
      };
    }
  }

  return {
    model,
    max_tokens: maxTokens,
    ...(systemBlocks.length > 0 ? { system: systemBlocks } : {}),
    messages: formattedMessages,
    stream: true,
  };
}

function isFailoverError(err) {
  if (!err) return false;
  if (err.isFailover === true) return true;
  const status = Number(err.statusCode || 0);
  if ([403, 404, 408, 429, 500, 502, 503, 504].includes(status)) return true;
  const msg = String(err.message || '').toLowerCase();
  return (
    msg.includes('403') ||
    msg.includes('404') ||
    msg.includes('upstream_error') ||
    msg.includes('access forbidden') ||
    msg.includes('额度不足') ||
    msg.includes('insufficient') ||
    msg.includes('model_not_found') ||
    msg.includes('not supported') ||
    msg.includes('502') ||
    msg.includes('503') ||
    msg.includes('504') ||
    msg.includes('429') ||
    msg.includes('服务暂时不可用') ||
    msg.includes('fetch failed') ||
    msg.includes('network') ||
    msg.includes('timeout') ||
    msg.includes('econnreset') ||
    msg.includes('etimedout')
  );
}

// 统一调用单轮流式生成（支持中转顺位故障转移 + 官方兜底）
async function runSingleStreamTurn({
  messages,
  model,
  system,
  maxTokens,
  onChannel,
  onVisibleText,
}) {
  let lastError = null;
  let sentAnyText = false;
  let rawOutput = '';
  let activeChannel = '';

  for (let i = 0; i < PROXY_STATIONS.length; i += 1) {
    const station = PROXY_STATIONS[i];
    const targetProxyModel = station.resolveModel(model);

    try {
      const anthropicPayload = buildCachedAnthropicPayload(
        coreProfileText,
        buildRelationshipToneBlock(),
        '',
        `${CLAUDE_QUOTE_SYSTEM_RULE}\n\n${CLAUDE_MEMORY_NOTE_RULE}`,
        buildInlineLoveQuotesText(readLoveQuotesText()),
        system,
        messages,
        targetProxyModel,
        maxTokens
      );

      const resp = await fetch(station.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': station.apiKey,
          Authorization: `Bearer ${station.apiKey}`,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify(anthropicPayload),
      });

      if (!resp.ok) {
        const errText = await resp.text();
        const err = new Error(
          `[${station.name}] 上游接口错误 ${resp.status}: ${errText}`
        );
        err.statusCode = resp.status;
        throw err;
      }

      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let stationSentText = false;
      rawOutput = '';

      const processLine = (rawLine) => {
        const trimmed = rawLine.trim();
        if (
          !trimmed ||
          trimmed.startsWith('event:') ||
          trimmed.startsWith(':')
        ) {
          return;
        }
        const payload = trimmed.startsWith('data:')
          ? trimmed.slice(5).trim()
          : trimmed;
        if (!payload || payload === '[DONE]') return;

        let parsed;
        try {
          parsed = JSON.parse(payload);
        } catch {
          return;
        }

        if (parsed?.type === 'error' || parsed?.error) {
          const errObj = parsed.error || parsed;
          const upstreamErr = new Error(
            `[${station.name}] 流内错误: ${
              typeof errObj === 'string' ? errObj : JSON.stringify(errObj)
            }`
          );
          upstreamErr.statusCode = Number(errObj?.code) || 502;
          upstreamErr.isFailover = !stationSentText;
          throw upstreamErr;
        }

        const text = extractAnthropicOrProxyText(parsed);
        if (text) {
          if (!activeChannel) {
            activeChannel = station.name;
            onChannel?.(station.name);
          }
          stationSentText = true;
          sentAnyText = true;
          rawOutput += text;
          const visibleText = stripControlTokens(text);
          if (visibleText) {
            onVisibleText?.(visibleText);
          }
        }
      };

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const line of lines) {
          processLine(line);
        }
      }
      if (buffer.trim()) {
        processLine(buffer);
      }

      const hasMoreStation =
        i < PROXY_STATIONS.length - 1 || Boolean(anthropic);
      if (!stationSentText && hasMoreStation) {
        const emptyErr = new Error(
          `[${station.name}] 未返回有效内容，尝试下一个渠道`
        );
        emptyErr.isFailover = true;
        throw emptyErr;
      }

      lastError = null;
      break;
    } catch (err) {
      lastError = err;
      const hasMoreStation =
        i < PROXY_STATIONS.length - 1 || Boolean(anthropic);
      if (!sentAnyText && hasMoreStation && isFailoverError(err)) {
        continue;
      }
      if (i === PROXY_STATIONS.length - 1 && anthropic && !sentAnyText) {
        break;
      }
      throw err;
    }
  }

  if (!sentAnyText && anthropic) {
    const officialModel = normalizeOfficialModel(model);
    activeChannel = '官方兜底';
    onChannel?.('官方兜底');
    rawOutput = '';

    const payload = buildCachedAnthropicPayload(
      coreProfileText,
      buildRelationshipToneBlock(),
      '',
      `${CLAUDE_QUOTE_SYSTEM_RULE}\n\n${CLAUDE_MEMORY_NOTE_RULE}`,
      buildInlineLoveQuotesText(readLoveQuotesText()),
      system,
      messages,
      officialModel,
      maxTokens
    );

    const stream = await anthropic.messages.create(payload);
    for await (const event of stream) {
      if (
        event.type === 'content_block_delta' &&
        event.delta &&
        event.delta.type === 'text_delta'
      ) {
        sentAnyText = true;
        rawOutput += event.delta.text;
        const visibleText = stripControlTokens(event.delta.text);
        if (visibleText) {
          onVisibleText?.(visibleText);
        }
      }
    }
    lastError = null;
  }

  if (lastError && !sentAnyText) {
    throw lastError;
  }

  return { rawOutput, sentAnyText, activeChannel };
}

// =========================================================================
// 发图持久化与聊天记录持久化接口
// =========================================================================
app.post('/api/upload-image', (req, res) => {
  try {
    const { base64, mediaType } = req.body || {};
    if (!base64 || typeof base64 !== 'string') {
      return res.status(400).json({ error: '缺少图片 base64 数据' });
    }

    const cleanedBase64 = base64
      .replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, '')
      .trim();
    if (!cleanedBase64) {
      return res.status(400).json({ error: '图片内容为空' });
    }

    const ext =
      mediaType && mediaType.includes('png')
        ? 'png'
        : mediaType && mediaType.includes('webp')
        ? 'webp'
        : 'jpg';

    const filename = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}.${ext}`;
    const filepath = path.join(UPLOADS_DIR, filename);
    const buffer = Buffer.from(cleanedBase64, 'base64');

    if (!buffer.length) {
      return res.status(400).json({ error: '解码图片失败' });
    }

    fs.writeFileSync(filepath, buffer);
    return res.status(200).json({
      ok: true,
      url: `/uploads/${filename}`,
      filename,
    });
  } catch (err) {
    console.error('[upload-image] 失败:', err.message);
    return res.status(500).json({ error: `保存图片失败: ${err.message}` });
  }
});

app.get('/api/chat-history', (_req, res) => {
  const data = readPersistedChatHistory();
  return res.status(200).json({
    ok: true,
    messages: data.messages,
    updatedAt: data.updatedAt,
  });
});

app.post('/api/chat-history', (req, res) => {
  try {
    const incoming = Array.isArray(req.body?.messages) ? req.body.messages : [];
    const force = Boolean(req.body?.force);
    const saved = writePersistedChatHistory(incoming, {
      syncGitHub: true,
      force,
    });
    return res.status(200).json({
      ok: true,
      blocked: Boolean(saved.blocked),
      count: saved.messages.length,
      updatedAt: saved.updatedAt,
    });
  } catch (err) {
    console.error('[chat-history] 保存失败:', err.message);
    return res
      .status(500)
      .json({ error: `保存聊天记录失败: ${err.message}` });
  }
});

app.get('/health', (req, res) => {
  const quotesText = readLoveQuotesText();
  const inlineQuotesText = buildInlineLoveQuotesText(quotesText);
  const notes = readMemoryNotes();
  const dogEntries = readDogJournalEntries();
  const persistedChat = readPersistedChatHistory();
  res.status(200).json({
    ok: true,
    status: 'running',
    proxyStations: PROXY_STATIONS.map((s) => s.name),
    hasAnthropicFallback: Boolean(anthropic),
    hasCoreProfile: Boolean(coreProfileText),
    coreProfileChars: coreProfileText.length,
    hasLoveQuotes: Boolean(quotesText),
    loveQuotesChars: quotesText.length,
    inlineLoveQuotesChars: inlineQuotesText.length,
    hasHistoryMemory: Boolean(fullCleanedChatHistory),
    fullHistoryChars: fullCleanedChatHistory.length,
    inlineHistoryChars: recentInlineHistory.length,
    memoryNotesCount: notes.length,
    dogJournalCount: dogEntries.length,
    persistedChatCount: persistedChat.messages.length,
    githubSyncChatHistory: GITHUB_SYNC_CHAT_HISTORY,
    githubSyncChatLimit: MAX_GITHUB_SYNC_MESSAGES,
    chatHistoryGithubSyncedAt: lastChatHistoryGitHubSyncAt,
  });
});

app.get('/api/dog-journal', (req, res) => {
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  const entries = readDogJournalEntries();
  if (!q) {
    return res.status(200).json({ ok: true, total: entries.length, entries });
  }
  const resultText = searchDogJournalEntries(q, 5);
  return res.status(200).json({
    ok: true,
    query: q,
    total: entries.length,
    result: resultText,
    entries,
  });
});

app.post('/api/dog-journal', async (req, res) => {
  const { action = 'sync', entry, entries, id } = req.body || {};
  try {
    let nextEntries = readDogJournalEntries();

    if (action === 'sync' && Array.isArray(entries)) {
      nextEntries = writeDogJournalEntries(entries);
    } else if (action === 'upsert' && entry && typeof entry === 'object') {
      const cleanContent = String(entry.content || '').trim();
      if (!cleanContent) {
        return res.status(400).json({ error: '手记内容不能为空' });
      }
      const targetId =
        entry.id || `dog_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const normalizedItem = {
        ...entry,
        id: targetId,
        content: cleanContent,
      };
      const idx = nextEntries.findIndex((item) => item.id === targetId);
      if (idx >= 0) {
        nextEntries[idx] = normalizedItem;
      } else {
        nextEntries = [normalizedItem, ...nextEntries];
      }
      nextEntries = writeDogJournalEntries(nextEntries);
    } else if (action === 'delete' && id) {
      nextEntries = nextEntries.filter((item) => item.id !== id);
      nextEntries = writeDogJournalEntries(nextEntries);
    } else {
      return res.status(400).json({ error: '无效的小狗手记请求参数' });
    }

    let githubSynced = false;
    try {
      const syncRes = await syncDogJournalToGitHub(
        nextEntries,
        `chore: ${action} dog-journal.json`
      );
      githubSynced = Boolean(syncRes?.synced);
    } catch (ghErr) {
      console.error('[github-sync] 同步小狗手记报错:', ghErr.message);
    }

    return res.status(200).json({
      ok: true,
      action,
      githubSynced,
      entries: nextEntries,
    });
  } catch (err) {
    return res
      .status(500)
      .json({ error: `操作小狗手记失败: ${err.message}` });
  }
});

app.get('/api/history-search', (req, res) => {
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  const resultText = searchFullChatHistory(q, 5);
  return res.status(200).json({ ok: true, query: q, result: resultText });
});

app.get('/api/love-quotes-search', (req, res) => {
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  const resultText = searchLoveQuotesText(q, 5);
  return res.status(200).json({ ok: true, query: q, result: resultText });
});

app.get('/api/love-quotes', (req, res) => {
  res.status(200).json({ ok: true, content: readLoveQuotesText() });
});

app.post('/api/love-quotes', async (req, res) => {
  const {
    action = 'append',
    section,
    quote,
    targetQuote,
    newQuote,
    date,
    newDate,
    content,
  } = req.body || {};

  const dateLabel =
    typeof date === 'string' && date.trim()
      ? cleanDateLabel(date)
      : getTodayMonthDay();

  const newDateLabel =
    typeof newDate === 'string' && newDate.trim() ? cleanDateLabel(newDate) : '';

  const headerTag =
    section === '顾青' ? '【顾青心动语录】' : '【安安心动语录】';

  try {
    const existing = ensureLoveQuotesFile();
    let updated = existing;

    if (action === 'replace_all') {
      if (typeof content !== 'string') {
        return res
          .status(400)
          .json({ error: 'replace_all 需要提供 content 字符串' });
      }
      updated = `${content.replace(/\r\n/g, '\n').trim()}\n`;
    } else if (action === 'replace_section') {
      updated = replaceSectionContent(
        existing,
        headerTag,
        content ?? quote ?? ''
      );
    } else if (action === 'edit' || action === 'delete') {
      const result = mutateQuoteInSection(existing, headerTag, {
        action,
        dateLabel,
        targetQuote: targetQuote || quote,
        newQuote: newQuote || quote,
        newDateLabel,
      });
      if (!result.ok) {
        return res.status(400).json({ error: result.error });
      }
      updated = result.content;
    } else {
      const cleanQuote = typeof quote === 'string' ? quote.trim() : '';
      if (!cleanQuote) {
        return res.status(400).json({ error: 'quote 不能为空' });
      }
      const entryLine = normalizeEntryLine(cleanQuote);
      updated = appendQuoteUnderDate(existing, headerTag, dateLabel, entryLine);
    }

    fs.writeFileSync(LOVE_QUOTES_PATH, updated, 'utf8');

    let githubSynced = false;
    try {
      const syncRes = await syncLoveQuotesToGitHub(
        updated,
        `chore: ${action} love quotes`
      );
      githubSynced = Boolean(syncRes?.synced);
    } catch (ghErr) {
      console.error('[github-sync] 同步报错:', ghErr.message);
    }

    res.status(200).json({
      ok: true,
      action,
      githubSynced,
      content: updated.trim(),
    });
  } catch (err) {
    res.status(500).json({ error: `操作心动语录失败: ${err.message}` });
  }
});

app.get('/api/memory-notes', (req, res) => {
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  const notes = readMemoryNotes();
  if (!q) {
    return res.status(200).json({ ok: true, total: notes.length, notes });
  }
  const matched = searchMemoryNotes(q, 8);
  return res.status(200).json({
    ok: true,
    query: q,
    total: notes.length,
    notes: matched,
  });
});

app.post('/api/memory-notes', async (req, res) => {
  const {
    action = 'add',
    id,
    date,
    tags,
    content,
    target,
    newContent,
    newTags,
    newDate,
    query,
  } = req.body || {};

  try {
    if (action === 'search') {
      const matched = searchMemoryNotes(query || '', 6);
      return res.status(200).json({ ok: true, notes: matched });
    }

    return await runMemoryMutation(async () => {
      if (action === 'edit') {
        const result = editMemoryNote({
          id,
          target: target || content,
          newContent: newContent || content,
          newTags,
          newDate,
        });
        if (!result.ok) {
          return res.status(400).json({ error: result.error });
        }
        let githubSynced = false;
        try {
          const syncRes = await syncMemoryNotesToGitHub(
            result.notes,
            'chore: edit memory-notes.json'
          );
          githubSynced = Boolean(syncRes?.synced);
        } catch (ghErr) {
          console.error('[github-sync] 同步记忆条报错:', ghErr.message);
        }
        return res.status(200).json({
          ok: true,
          githubSynced,
          note: result.note,
          notes: result.notes,
        });
      }

      if (action === 'delete') {
        const result = deleteMemoryNote({ id, target: target || content });
        if (!result.ok) {
          return res.status(400).json({ error: result.error });
        }
        let githubSynced = false;
        try {
          const syncRes = await syncMemoryNotesToGitHub(
            result.notes,
            'chore: delete memory-notes.json'
          );
          githubSynced = Boolean(syncRes?.synced);
        } catch (ghErr) {
          console.error('[github-sync] 同步记忆条报错:', ghErr.message);
        }
        return res.status(200).json({
          ok: true,
          githubSynced,
          removed: result.removed,
          notes: result.notes,
        });
      }

      const result = addMemoryNote({ date, tags, content });
      if (!result.ok) {
        return res.status(400).json({ error: result.error });
      }
      let githubSynced = false;
      try {
        const syncRes = await syncMemoryNotesToGitHub(
          result.notes,
          'chore: add memory-notes.json'
        );
        githubSynced = Boolean(syncRes?.synced);
      } catch (ghErr) {
        console.error('[github-sync] 同步记忆条报错:', ghErr.message);
      }
      return res.status(200).json({
        ok: true,
        githubSynced,
        note: result.note,
        notes: result.notes,
      });
    });
  } catch (err) {
    return res.status(500).json({ error: `操作记忆条失败: ${err.message}` });
  }
});

app.post('/api/chat', async (req, res) => {
  const { messages, model, system, maxTokens } = req.body || {};

  if (!Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({ error: 'messages 必须是非空数组' });
  }

  const rawModel = typeof model === 'string' ? model.trim() : '';
  const resolvedMaxTokens =
    typeof maxTokens === 'number' && maxTokens > 0
      ? Math.min(maxTokens, 2048)
      : 800;
  const systemPrompt =
    typeof system === 'string' && system.trim() ? system.trim() : '';
  const historyBlock = buildEffectiveHistoryBlock();
  const composedSystem = [historyBlock, systemPrompt]
    .filter(Boolean)
    .join('\n\n');

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if (typeof res.flushHeaders === 'function') {
    res.flushHeaders();
  }

  res.write(': ping\n\n');
  const heartbeat = setInterval(() => {
    if (!res.writableEnded) {
      res.write(': ping\n\n');
    }
  }, 5000);

  const cleanup = () => clearInterval(heartbeat);
  req.on('close', cleanup);

  try {
    let currentMessages = [...messages];
    let anyTextSent = false;
    let channelAnnounced = false;
    let searchRound = 0;

    while (searchRound < 2) {
      searchRound += 1;
      let roundRawOutput = '';
      let isSearchOnlyRound = false;

      const turnRes = await runSingleStreamTurn({
        messages: currentMessages,
        model: rawModel,
        system: composedSystem,
        maxTokens: resolvedMaxTokens,
        onChannel: (ch) => {
          if (!channelAnnounced) {
            channelAnnounced = true;
            res.write(`data: ${JSON.stringify({ channel: ch })}\n\n`);
          }
        },
        onVisibleText: (visibleText) => {
          if (!isSearchOnlyRound) {
            anyTextSent = true;
            res.write(`data: ${JSON.stringify({ text: visibleText })}\n\n`);
          }
        },
      });

      roundRawOutput = turnRes.rawOutput || '';

      const claudeQuoteActions = extractClaudeQuoteActions(roundRawOutput);
      if (claudeQuoteActions.length > 0) {
        try {
          await runClaudeQuoteActions(claudeQuoteActions);
        } catch (qErr) {
          console.error('[love-quotes] 更新失败:', qErr.message);
        }
      }

      const claudeMemoryActions = extractClaudeMemoryActions(roundRawOutput);
      if (claudeMemoryActions.length > 0) {
        try {
          await runClaudeMemoryActions(claudeMemoryActions);
        } catch (mErr) {
          console.error('[memory-notes] 更新失败:', mErr.message);
        }
      }

      const searchReqs = extractSearchRequests(roundRawOutput);
      if (searchReqs.length > 0 && searchRound < 2) {
        isSearchOnlyRound = true;
        const searchSummary = executeBackendSearchRequests(searchReqs);
        const safeAssistantTurn =
          stripControlTokens(roundRawOutput) || '好的，我先翻一下之前的记录。';
        currentMessages = [
          ...currentMessages,
          { role: 'assistant', content: safeAssistantTurn },
          {
            role: 'user',
            content: `这是系统为你调取的记录：\n${searchSummary}\n\n请直接结合这些记录自然、完整地回答我刚才的问题，不要再输出任何方括号检索指令。`,
          },
        ];
        continue;
      }

      break;
    }

    if (!anyTextSent) {
      res.write(`data: ${JSON.stringify({ text: '' })}\n\n`);
    }

    cleanup();
    res.write('data: [DONE]\n\n');
    res.end();
  } catch (err) {
    cleanup();
    console.error(err);
    const msg = err?.message || '出错了，请稍后再试';
    res.write(`data: ${JSON.stringify({ error: msg })}\n\n`);
    res.end();
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, async () => {
  console.log(`服务器已启动，端口 ${PORT}`);
  await restoreMemoryNotesFromGitHubIfNeeded();
  await restoreChatHistoryFromGitHubIfNeeded();
});
