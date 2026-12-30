import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { defaultCwd } from "./paths.mjs";
import * as store from "./store.mjs";
import { projectContext } from "./brain.mjs";
import { sessionCwd } from "./sessions.mjs";
import { allProjects, descendantIds, launchRootFor } from "./projects.mjs";
import { agentScope, pathInScope, recordGuestSession, writeSessionDigest } from "./guest.mjs";

const HOME = os.homedir();

/** Folders typed by hand in the picker may start with `~`. */
export const expandHome = (dir) => (dir === "~" || dir.startsWith("~/") ? path.join(HOME, dir.slice(1)) : dir);
const IDLE_CLOSE_MS = 20 * 60_000;
/** Full access by default (like T3 Code); the other modes stay selectable per session. */
const DEFAULT_PERMISSION_MODE = "bypassPermissions";
const PERMISSION_MODES = new Set(["bypassPermissions", "acceptEdits", "default", "plan"]);
const modeOrDefault = (mode) => (PERMISSION_MODES.has(mode) ? mode : DEFAULT_PERMISSION_MODE);
const versionOf = (bin) => {
  try {
    return execFileSync(bin, ["--version"], { encoding: "utf8", timeout: 5000 }).trim().split(" ")[0];
  } catch {
    return null;
  }
};
const newer = (a, b) => {
  const [x, y] = [a, b].map((v) => v.split(".").map(Number));
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  return false;
};

/**
 * Machines often have more than one Claude Code (npm, the native installer, Homebrew) and an app
 * opened from the Dock doesn't see the shell's PATH, so look everywhere and drive the newest one.
 */
function findClaude() {
  const candidates = new Set([path.join(HOME, ".npm-global/bin/claude"), "/opt/homebrew/bin/claude", "/usr/local/bin/claude", path.join(HOME, ".local/bin/claude"), path.join(HOME, ".claude/local/claude")]);
  try {
    const found = execFileSync(process.env.SHELL || "/bin/zsh", ["-lc", "command -v claude"], { encoding: "utf8", timeout: 5000 }).trim();
    if (found) candidates.add(found);
  } catch {}
  let best = null;
  for (const bin of candidates) {
    if (!fs.existsSync(bin)) continue;
    const version = versionOf(bin);
    if (version && (!best || newer(version, best.version))) best = { bin, version };
  }
  claudeVersion = best?.version ?? null;
  return best?.bin;
}
let claudeVersion = null;
const CLAUDE_BIN = findClaude();

/** Which Claude Code Mono drives, for the user widget; null when it isn't installed. */
export function claudeInfo() {
  return CLAUDE_BIN ? { path: CLAUDE_BIN, version: claudeVersion } : null;
}
const PATH = [path.join(HOME, ".local/bin"), path.join(HOME, ".npm-global/bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", process.env.PATH].join(":");

/** Chats this server is driving, keyed by Claude session id. */
const chats = new Map();
const listeners = new Set();
const notify = (sessionId) => {
  for (const fn of listeners) fn(sessionId);
};

export function onChatChange(fn) {
  listeners.add(fn);
}

class InputQueue {
  constructor() {
    this.items = [];
    this.waiters = [];
    this.closed = false;
  }
  push(item) {
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value: item, done: false });
    else this.items.push(item);
  }
  close() {
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) waiter({ value: undefined, done: true });
  }
  [Symbol.asyncIterator]() {
    return {
      next: () => {
        if (this.items.length) return Promise.resolve({ value: this.items.shift(), done: false });
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => this.waiters.push(resolve));
      },
    };
  }
}

export const UPLOADS_DIR = path.join(store.DATA_DIR, "uploads");
const INLINE_IMAGE = /^image\/(png|jpeg|gif|webp)$/;
const MAX_INLINE_IMAGE_BYTES = 5 * 1024 * 1024;

/** Only files the workspace itself stored can be attached, so a request can't smuggle arbitrary paths. */
function resolveAttachment(file) {
  const real = path.resolve(file.path);
  if (!real.startsWith(UPLOADS_DIR + path.sep) || !fs.existsSync(real)) throw new Error(`Invalid attachment: ${file.name}`);
  return { ...file, path: real, size: fs.statSync(real).size };
}

/**
 * Images go inline so the model sees them; every attachment is also listed by path so
 * Claude can open non-image files (PDFs, CSVs, code) with its own tools.
 */
function userMessage(text, attachments = []) {
  if (!attachments.length) return { type: "user", message: { role: "user", content: text }, parent_tool_use_id: null, origin: { kind: "human" } };
  const files = attachments.map(resolveAttachment);
  const listing = `${text}\n\nAttached files:\n${files.map((f) => `- ${f.path}`).join("\n")}`;
  const images = files
    .filter((f) => INLINE_IMAGE.test(f.type) && f.size <= MAX_INLINE_IMAGE_BYTES)
    .map((f) => ({ type: "image", source: { type: "base64", media_type: f.type, data: fs.readFileSync(f.path).toString("base64") } }));
  return { type: "user", message: { role: "user", content: [{ type: "text", text: listing }, ...images] }, parent_tool_use_id: null, origin: { kind: "human" } };
}

export function saveUpload({ name, type, data }) {
  if (!name || !data) throw new Error("Missing file");
  const dir = path.join(UPLOADS_DIR, `${new Date().toISOString().slice(0, 10)}-${Math.random().toString(36).slice(2, 8)}`);
  fs.mkdirSync(dir, { recursive: true });
  const safe = path.basename(name).replace(/[^\w.-]+/g, "-").slice(0, 120) || "file";
  const file = path.join(dir, safe);
  fs.writeFileSync(file, Buffer.from(data, "base64"));
  return { path: file, name, type: type || "application/octet-stream", size: fs.statSync(file).size };
}

const T3_MODELS = path.join(HOME, ".t3", "caches", "claudeAgent.json");
const EFFORTS = ["low", "medium", "high", "xhigh", "max", "ultracode"];

/** Models the Agent SDK supports that the T3 cache may not list yet. Each borrows the efforts of `like`. Listed first, so the newest is the default. */
const NEWER_MODELS = [{ id: "claude-opus-5-6", name: "Claude Opus 5.6", like: "claude-opus-5-5" }];
const FALLBACK_EFFORTS = ["low", "medium", "high", "xhigh", "max"].map((id) => ({ id, label: id, isDefault: id === "medium" }));

/** Same model list T3 Code shows for this account, with each model's effort levels. */
export function listModels() {
  let models;
  try {
    const cache = JSON.parse(fs.readFileSync(T3_MODELS, "utf8"));
    models = cache.models.map((m) => {
      const effort = m.capabilities?.optionDescriptors?.find((d) => d.id === "effort");
      return {
        id: m.slug,
        name: m.name,
        efforts: (effort?.options ?? []).filter((o) => EFFORTS.includes(o.id)).map((o) => ({ id: o.id, label: o.label, isDefault: Boolean(o.isDefault) })),
      };
    });
  } catch {
    models = [{ id: "claude-opus-5-5", name: "Claude Opus 5.5", efforts: FALLBACK_EFFORTS }];
  }
  const missing = NEWER_MODELS.filter((n) => !models.some((m) => m.id === n.id)).map(({ id, name, like }) => ({
    id,
    name,
    efforts: models.find((m) => m.id === like)?.efforts ?? FALLBACK_EFFORTS,
  }));
  return [...missing, ...models];
}

const effortOptions = (effort) =>
  !effort ? {} : effort === "ultracode" ? { effort: "xhigh", settings: { ultracode: true } } : { effort };

function focusContext(launchCwd, focusCwd) {
  if (!focusCwd || focusCwd === launchCwd) return null;
  return `Working folder for this session: ${focusCwd}\nThe session starts in ${launchCwd} to load its skills and CLAUDE.md, but make changes, builds and tests in the working folder (use absolute paths or \`cd\` into it in every command).`;
}


/** The project's own folder plus every git worktree of it, for sessions started without a task. */
function gitWorktrees(root) {
  const found = [{ path: root, repo: path.basename(root), branch: null, root: true }];
  try {
    const out = execFileSync("git", ["-C", root, "worktree", "list", "--porcelain"], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] });
    for (const block of out.split("\n\n")) {
      const wtPath = block.match(/^worktree (.+)$/m)?.[1];
      const branch = block.match(/^branch refs\/heads\/(.+)$/m)?.[1];
      if (wtPath && fs.realpathSync(wtPath) !== root) found.push({ path: wtPath, repo: path.basename(root), branch: branch ?? null });
    }
  } catch {}
  return found;
}

/** A project's folder and worktrees, followed by those of the projects nested in it (a monorepo → its apps). */
export function worktreesForProject(projectId) {
  const ids = descendantIds(projectId);
  const projects = allProjects();
  const top = projects.find((p) => p.id === projectId);
  if (!top) return [];
  const roots = [top.root, ...projects.filter((p) => p.id !== projectId && ids.has(p.id)).map((p) => p.root)];
  for (const entry of fs.readdirSync(top.root, { withFileTypes: true })) {
    const dir = path.join(top.root, entry.name);
    if (entry.isDirectory() && !entry.name.startsWith(".") && fs.existsSync(path.join(dir, ".git")) && !roots.includes(dir)) roots.push(dir);
  }
  const all = roots.flatMap((root) => gitWorktrees(root));
  return [...all.filter((w) => w.root), ...all.filter((w) => !w.root)];
}

/** Git repos a task can touch: its projects, the repos nested in them, and projects named like its repos. */
function taskRepoDirs(task, projectRoots) {
  const names = new Set((task?.repos ?? []).map((r) => r.name));
  const dirs = new Set(projectRoots);
  for (const root of projectRoots) {
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (entry.isDirectory() && !entry.name.startsWith(".") && fs.existsSync(path.join(root, entry.name, ".git"))) dirs.add(path.join(root, entry.name));
    }
  }
  for (const p of allProjects()) if (names.has(path.basename(p.root))) dirs.add(p.root);
  return [...dirs].filter((dir) => fs.existsSync(path.join(dir, ".git")));
}

export function worktreesForTask(task, projectRoots = []) {
  const branches = new Set((task?.repos ?? []).map((r) => r.branch).filter(Boolean));
  const found = [];
  for (const dir of taskRepoDirs(task, projectRoots)) {
    const repo = path.basename(dir);
    let out = "";
    try {
      out = execFileSync("git", ["-C", dir, "worktree", "list", "--porcelain"], { encoding: "utf8", timeout: 5000 });
    } catch {
      continue;
    }
    for (const block of out.split("\n\n")) {
      const wtPath = block.match(/^worktree (.+)$/m)?.[1];
      const branch = block.match(/^branch refs\/heads\/(.+)$/m)?.[1];
      if (!wtPath || wtPath === dir) continue;
      if ((branch && branches.has(branch)) || (task && wtPath.includes(`/.worktrees/${task.id}/`))) found.push({ path: wtPath, repo, branch });
    }
  }
  for (const root of projectRoots) {
    if (!found.some((f) => f.path === root)) found.push({ path: root, repo: path.basename(root), branch: null, root: true });
  }
  // The folder the task was created in goes first: new sessions for the task start there.
  if (task?.cwd && isDir(task.cwd)) {
    const at = found.findIndex((f) => f.path === task.cwd);
    const [own] = at >= 0 ? found.splice(at, 1) : [{ path: task.cwd, repo: path.basename(task.cwd), branch: null, root: true }];
    found.unshift(own);
  }
  const fallback = defaultCwd();
  if (!found.length) found.push({ path: fallback, repo: path.basename(fallback), branch: null, root: true });
  return found;
}

function publicState(chat) {
  return {
    sessionId: chat.sessionId,
    live: !chat.closed,
    state: chat.state,
    permissionMode: chat.permissionMode,
    model: chat.model,
    effort: chat.effort,
    cwd: chat.cwd,
    taskId: chat.taskId,
    pending: [...chat.pending.values()].map(({ resolve, ...p }) => p),
    error: chat.error,
    ...(chat.guest ? { guest: { email: chat.guest.email, name: chat.guest.name ?? null } } : {}),
  };
}

/** Who may follow a chat's live state through the relay: guests of its project, or of the share that launched it. */
export function chatAudience(sessionId) {
  const chat = chats.get(sessionId);
  return chat ? { projectId: chat.guest?.projectId ?? chat.taskId ?? null, shareId: chat.guest?.shareId ?? null } : {};
}

// ---------- agents launched by guests ----------

/** Files only: no shell, no web, no MCPs. Every path is checked against the share before it runs. */
const GUEST_TOOLS = ["Read", "Write", "Edit", "Glob", "Grep", "TodoWrite"];
const GUEST_PATH_KEYS = { Read: "file_path", Write: "file_path", Edit: "file_path", Glob: "path", Grep: "path" };
/** What a guest's agent inherits from this Mac's environment: enough to run Claude Code, none of the owner's tokens. */
const GUEST_ENV_KEYS = ["HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "TMPDIR", "SHELL", "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CONFIG_DIR"];

const guestEnv = () => ({ ...Object.fromEntries(GUEST_ENV_KEYS.filter((k) => process.env[k]).map((k) => [k, process.env[k]])), PATH });

function guestDecision(scope, cwd, toolName, toolInput) {
  const deny = (reason) => ({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } });
  if (toolName === "TodoWrite") return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } };
  const key = GUEST_PATH_KEYS[toolName];
  if (!key) return deny(`${toolName} isn't available in a shared project`);
  const given = toolInput?.[key];
  if (!given && !scope.cwd) return deny(`Pass an explicit ${key} inside ${scope.roots[0]}`);
  const target = path.resolve(cwd, String(given ?? cwd));
  if (!pathInScope(scope, target)) return deny(`Only ${scope.roots[0]} is shared with you`);
  return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } };
}

function guestContext(guest, scope) {
  if (guest.sessionId) {
    const { file, title } = writeSessionDigest(guest, scope.cwd);
    return [
      `${guest.name ?? guest.email} is continuing an idea from "${title}", a Claude Code session ${guest.owner} shared with them to watch. You are a separate agent on ${guest.owner}'s Mac: you can't message that session or touch its repos.`,
      `The whole conversation so far is in ${file} (newest at the end). Read it before answering, and read it again when they say it moved on.`,
      `You can only read and write inside ${scope.roots[0]}, a folder of your own. There's no shell, web access or other files here.`,
    ].join("\n");
  }
  const where = guest.pageId ? `the page "${guest.pageId}" of the Mono project ${guest.projectId}` : `the Mono project ${guest.projectId}`;
  return [
    `${guest.name ?? guest.email} is working with you on ${where} (shared with them by its owner, ${guest.owner}).`,
    `You can only read and write inside ${scope.roots[0]}${scope.files.length ? ` (and ${scope.files.map((f) => path.basename(f)).join(", ")})` : ""}: docs are .md files and canvases are .board.json files (nodes and edges).`,
    "There's no shell, web access or other projects here. Keep the owner's notes unless asked to change them.",
  ].join("\n");
}

/** Options for a session a guest drives: confined to their share and isolated from the owner's settings. */
function guestOptions(guest) {
  const scope = agentScope(guest);
  const cwd = scope.cwd ?? scope.parent;
  return {
    cwd,
    focus: cwd,
    append: guestContext(guest, scope),
    options: {
      permissionMode: "default",
      tools: GUEST_TOOLS,
      settingSources: [],
      strictMcpConfig: true,
      mcpServers: {},
      env: guestEnv(),
      hooks: { PreToolUse: [{ hooks: [async (input) => guestDecision(scope, cwd, input.tool_name, input.tool_input)] }] },
    },
  };
}

function scheduleIdleClose(chat) {
  clearTimeout(chat.idleTimer);
  if (chat.state !== "idle") return;
  chat.idleTimer = setTimeout(() => chat.input.close(), IDLE_CLOSE_MS);
}

function setState(chat, state) {
  chat.state = state;
  scheduleIdleClose(chat);
  notify(chat.sessionId);
}

const FOCUS_FILE = path.join(store.DATA_DIR, "session-focus.json");

export function readSessionFocus() {
  try {
    return JSON.parse(fs.readFileSync(FOCUS_FILE, "utf8"));
  } catch {
    return {};
  }
}

const TRIAGE_FILE = path.join(store.DATA_DIR, "session-triage.json");
const TRIAGE = new Set(["ongoing", "on-hold", "finished"]);

/** What the user filed each session under; sessions without an entry are ongoing, or previous once idle a while. */
export function readSessionTriage() {
  try {
    return JSON.parse(fs.readFileSync(TRIAGE_FILE, "utf8"));
  } catch {
    return {};
  }
}

export function setSessionTriage(sessionId, triage) {
  const all = readSessionTriage();
  if (TRIAGE.has(triage)) all[sessionId] = triage;
  else if (sessionId in all) delete all[sessionId];
  else return;
  fs.writeFileSync(TRIAGE_FILE, JSON.stringify(all, null, 2));
}

const isDir = (dir) => path.isAbsolute(dir) && Boolean(fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory());

function saveSessionFocus(sessionId, focus) {
  const all = readSessionFocus();
  all[sessionId] = focus;
  fs.writeFileSync(FOCUS_FILE, JSON.stringify(all, null, 2));
}

function linkSessionToTask(taskId, sessionId) {
  if (!taskId) return;
  const task = store.getTask(taskId);
  if (!task) return;
  const ids = new Set(task.sessionIds ?? []);
  if (ids.has(sessionId)) return;
  store.saveTask(taskId, { sessionIds: [...ids, sessionId] });
}

/**
 * Starts (or resumes) a Claude Code session driven from the workspace. Resolves with the session id
 * once the CLI reports it, so the UI can navigate to the live feed straight away.
 */
/**
 * `context` is extra system prompt and `onResult` sees each finished turn, for sessions Mono drives itself
 * (a group's planner and the sessions it launches).
 */
/**
 * `guest` (from guest.mjs) makes it a guest's agent: it starts in their share, can't touch anything
 * outside it, and gets none of the owner's settings, MCPs or environment.
 */
export function startChat({ taskId, cwd, focusCwd, prompt, resume, model, effort, permissionMode, hooks, attachments = [], context, onResult, guest, extraDirs = [] }) {
  const mode = guest ? "default" : modeOrDefault(permissionMode);
  if (!CLAUDE_BIN) throw new Error("Claude Code not found on this Mac. Install it (https://docs.claude.com/en/docs/claude-code/setup) and restart Mono.");
  if (resume && chats.get(resume) && !chats.get(resume).closed) throw new Error("Session is already open in the workspace");
  if (guest && attachments.length) throw new Error("Attachments aren't available in a shared project");
  const confined = guest ? guestOptions(guest) : null;
  const task = taskId ? store.getTask(taskId) : null;
  const launch = confined ? (resume && cwd ? cwd : confined.cwd) : cwd ? expandHome(cwd) : defaultCwd();
  if (!isDir(launch)) throw new Error(`Folder not found: ${launch}`);
  // A resumed session keeps launching from its original folder (that's where Claude Code stores the transcript);
  // a reassigned folder only changes where it works.
  const focus = confined ? launch : resume && focusCwd && isDir(focusCwd) ? focusCwd : launch;
  const workdir = confined || resume ? launch : launchRootFor(focus);
  const append = confined ? confined.append : [task && projectContext(task), focusContext(workdir, focus), context].filter(Boolean).join("\n\n");

  const input = new InputQueue();
  input.push(userMessage(prompt, attachments));
  const chat = { sessionId: resume ?? null, taskId, cwd: focus, launchCwd: workdir, model, effort, permissionMode: mode, state: "running", pending: new Map(), input, closed: false, q: null, guest: guest ?? null };
  let reqCounter = 0;

  const q = query({
    prompt: input,
    options: {
      ...(workdir ? { cwd: workdir } : {}),
      ...(focus !== workdir || extraDirs.length ? { additionalDirectories: [...(focus !== workdir ? [focus] : []), ...extraDirs] } : {}),
      ...(resume ? { resume } : {}),
      permissionMode: mode,
      allowDangerouslySkipPermissions: !guest,
      ...(model ? { model } : {}),
      ...effortOptions(effort),
      settingSources: ["user", "project", "local"],
      ...(hooks ? { hooks } : {}),
      systemPrompt: { type: "preset", preset: "claude_code", ...(append ? { append } : {}) },
      ...(CLAUDE_BIN ? { pathToClaudeCodeExecutable: CLAUDE_BIN } : {}),
      env: { ...process.env, PATH },
      ...(confined ? confined.options : {}),
      canUseTool: (toolName, toolInput, { signal, suggestions, decisionReason, blockedPath }) =>
        new Promise((resolve) => {
          if (guest) return resolve({ behavior: "deny", message: `${toolName} isn't available in a shared project` });
          const id = `req-${++reqCounter}`;
          chat.pending.set(id, { id, toolName, input: toolInput, decisionReason, blockedPath, canAlwaysAllow: Boolean(suggestions?.length), suggestions, resolve });
          setState(chat, "requires_action");
          signal.addEventListener("abort", () => {
            if (!chat.pending.delete(id)) return;
            resolve({ behavior: "deny", message: "Cancelled" });
            notify(chat.sessionId);
          });
        }),
    },
  });
  chat.q = q;

  return new Promise((resolveStart, rejectStart) => {
    let started = Boolean(resume);
    if (resume) {
      chats.set(resume, chat);
      resolveStart(publicState(chat));
    }
    (async () => {
      try {
        for await (const msg of q) {
          if (msg.session_id && !chat.sessionId) chat.sessionId = msg.session_id;
          if (msg.type === "system" && msg.subtype === "init") {
            chats.set(chat.sessionId, chat);
            if (!resume) saveSessionFocus(chat.sessionId, focus);
            if (guest && !resume) recordGuestSession(chat.sessionId, guest);
            linkSessionToTask(taskId, chat.sessionId);
            if (!started) {
              started = true;
              resolveStart(publicState(chat));
            }
            notify(chat.sessionId);
          } else if (msg.type === "system" && msg.subtype === "session_state_changed") {
            setState(chat, msg.state);
          } else if (msg.type === "result") {
            if (chat.pending.size === 0) setState(chat, "idle");
            if (msg.subtype !== "success") chat.error = msg.subtype;
            onResult?.(msg);
          }
        }
      } catch (error) {
        chat.error = String(error?.message ?? error);
        if (!started) rejectStart(error);
      } finally {
        chat.closed = true;
        chat.state = "idle";
        clearTimeout(chat.idleTimer);
        for (const p of chat.pending.values()) p.resolve({ behavior: "deny", message: "Session closed" });
        chat.pending.clear();
        notify(chat.sessionId);
      }
    })();
  });
}

export function sendMessage(sessionId, text, { workingSessions = [], model, effort, permissionMode, hooks, attachments = [], guest, context, extraDirs } = {}) {
  const chat = chats.get(sessionId);
  if (chat && !chat.closed) {
    chat.input.push(userMessage(text, attachments));
    setState(chat, "running");
    return Promise.resolve(publicState(chat));
  }
  if (workingSessions.includes(sessionId)) {
    throw new Error("This session is running in another app. Wait until it pauses to message it from here.");
  }
  const cwd = sessionCwd(sessionId);
  if (!cwd) throw new Error("Original folder for this session not found");
  return startChat({ resume: sessionId, cwd, focusCwd: readSessionFocus()[sessionId], prompt: text, hooks, taskId: chat?.taskId ?? guest?.projectId, model, effort, permissionMode, attachments, guest, context, extraDirs });
}

export function chatState(sessionId) {
  const chat = chats.get(sessionId);
  return chat ? publicState(chat) : { sessionId, live: false, state: "idle", pending: [] };
}

export async function interrupt(sessionId) {
  const chat = chats.get(sessionId);
  if (!chat || chat.closed) throw new Error("Session is not open in the workspace");
  for (const p of chat.pending.values()) p.resolve({ behavior: "deny", message: "Interrupted by the user", interrupt: true });
  chat.pending.clear();
  await chat.q.interrupt();
  setState(chat, "idle");
  return publicState(chat);
}

/** `answers` (question text → chosen label(s)) is how AskUserQuestion gets the user's choices back. */
export function answerPermission(sessionId, requestId, { allow, always, message, answers }) {
  const chat = chats.get(sessionId);
  const req = chat?.pending.get(requestId);
  if (!req) throw new Error("Permission request is no longer pending");
  chat.pending.delete(requestId);
  req.resolve(
    allow
      ? { behavior: "allow", updatedInput: answers ? { ...req.input, answers } : req.input, ...(always && req.suggestions ? { updatedPermissions: req.suggestions } : {}) }
      : { behavior: "deny", message: message || "The user rejected this step" },
  );
  setState(chat, chat.pending.size ? "requires_action" : "running");
  return publicState(chat);
}


export async function configure(sessionId, { model, effort, permissionMode }) {
  const chat = chats.get(sessionId);
  if (!chat || chat.closed) return { sessionId, live: false, state: "idle", pending: [], model, effort, permissionMode };
  if (permissionMode && PERMISSION_MODES.has(permissionMode) && permissionMode !== chat.permissionMode) {
    await chat.q.setPermissionMode(permissionMode);
    chat.permissionMode = permissionMode;
  }
  if (model && model !== chat.model) {
    await chat.q.setModel(model);
    chat.model = model;
  }
  if (effort && effort !== chat.effort) {
    await chat.q.applyFlagSettings(effort === "ultracode" ? { effortLevel: "xhigh", ultracode: true } : { effortLevel: effort, ultracode: false });
    chat.effort = effort;
  }
  notify(sessionId);
  return publicState(chat);
}

/** Reassigns the folder an existing session works in. Takes effect on the next message (a live idle chat is closed and resumed). */
export function setSessionCwd(sessionId, cwd) {
  const focus = expandHome(String(cwd ?? "").trim());
  if (!isDir(focus)) throw new Error(`Folder not found: ${focus}`);
  const chat = chats.get(sessionId);
  if (chat && !chat.closed) {
    if (chat.state !== "idle") throw new Error("Wait for the session to finish before changing its folder");
    chat.input.close();
    chat.closed = true;
  }
  saveSessionFocus(sessionId, focus);
  notify(sessionId);
  return { sessionId, cwd: focus };
}

export function liveChatIds() {
  return [...chats.values()].filter((c) => !c.closed).map((c) => c.sessionId);
}
