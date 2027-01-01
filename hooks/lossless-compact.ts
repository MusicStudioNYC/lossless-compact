import type { On, PluginOptions, Register, SessionCompactResult, SessionMessage, TurnCompleteInput } from 'claude-code';

import { FileArchive, type TextFs } from '../src/archive/file-store.js';
import { MemoryArchive } from '../src/archive/memory-store.js';
import type { ArchiveRecord, ArchiveStore } from '../src/archive/types.js';
import type { ActionDecision } from '../src/core/actions.js';
import { RulesetClassifier } from '../src/classifiers/ruleset.js';
import { JevClassifier, type JevQuestionStyle } from '../src/classifiers/jev.js';
import type { Classifier } from '../src/classifiers/types.js';
import { reductionRatio } from '../src/compact.js';
import { buildLedger, eventTokens } from '../src/core/events.js';
import { findConstraints } from '../src/core/rules.js';
import { conversationDigest, digestIds, HOST_SUMMARY } from '../src/engine/digest.js';
import { optimize, type OptimizeReport, type OptimizeResult } from '../src/engine/optimize.js';
import { REHYDRATION_PREFACE, rehydrateForPrompt } from '../src/engine/rehydrate.js';
import { estimateTokens } from '../src/state.js';
import {
  classifierWithKeeps,
  parseReview,
  reviewCandidates,
  reviewQuestion,
  reviewQuestionWithContext,
  type ReviewVerdict,
} from '../src/engine/review.js';
import type { Message } from '../src/types.js';
import {
  decisionLogLines,
  jevAsker,
  resolveHookConfig,
  summarize,
  toSessionMessages,
  type HookConfig,
  type HookFetch,
} from './fast-jev.js';

/**
 * The Claude Code adapter for the context optimizer. Compaction goes through
 * `optimize` (rules, classifier, archive); the archive lives under the
 * project in `.lossless-compact/`; `/lossless` inspects and restores it.
 */

export type ClassifierChoice = 'auto' | 'jev' | 'ruleset';

export type LosslessCompactConfig = HookConfig & {
  classifier: ClassifierChoice;
  questionStyle: JevQuestionStyle;
  archiveDir: string;
  safetyMargin: number;
  sketches: boolean;
  redact: boolean;
  markRemovedCalls: boolean;
  /** Retrieve relevant archived content into each prompt automatically. */
  autoRetrieve: boolean;
  /** Characters of retrieved content per prompt. */
  retrieveBudgetChars: number;
  /**
   * Compact once the live context holds this many tokens (0 = off). A count,
   * not a share of the model's window: "big" does not change when the window
   * does. Default 120000.
   */
  compactAtTokens: number;
  /** Write the exact pre-compaction transcript under `.lossless-compact/snapshots/`. */
  snapshot: boolean;
  /** Tell the model, in the hidden summary message, what was removed and where the full history is. */
  noteRemoved: boolean;
  /**
   * Log the full compaction report and every per-call classifier decision to
   * the transcript. Off: one plain line per compaction or retrieval.
   */
  verbose: boolean;
};

const DEFAULTS = {
  classifier: 'auto' as ClassifierChoice,
  questionStyle: 'useful' as JevQuestionStyle,
  archiveDir: '.lossless-compact',
  safetyMargin: 0,
  sketches: true,
  redact: true,
  // Off by default: the desktop app draws each marker as an assistant
  // message, so a long session filled up with "[lossless-compact archived
  // ...]" lines. The compaction note tells the model the same thing once.
  markRemovedCalls: false,
  autoRetrieve: true,
  // 6000 until 0.7.2. The desktop app draws every block the hook attaches as
  // a "Prompt from the lossless-compact plugin" card in the chat rather than
  // as hidden context, and retrieval fires on nearly every prompt (measured
  // 2026-12-01: 184 of 188 real prompts), so this budget put a screenful of
  // old tool output above most of them. How often it fires could not be cut
  // without losing the matches worth having (see docs/follow-ups.md), so what
  // it costs when it fires is the lever: with `limit` 2, at most 2000
  // characters, which is the whole of most archived records anyway.
  retrieveBudgetChars: 2000,
  compactAtTokens: 120_000,
  /** The percent trigger is off unless set; `compactAtTokens` is the default trigger. */
  compactAtPercent: 0,
  snapshot: true,
  noteRemoved: true,
  verbose: false,
};

function optionBoolean(options: PluginOptions, key: string, fallback: boolean): boolean {
  const value = options[key];
  return typeof value === 'boolean' ? value : fallback;
}

export function resolveLosslessCompactConfig(options: PluginOptions): LosslessCompactConfig {
  const base = resolveHookConfig(options);
  const classifier = options['classifier'];
  const style = options['questionStyle'];
  const dir = options['archiveDir'];
  const margin = options['safetyMargin'];
  const config: LosslessCompactConfig = {
    ...base,
    classifier:
      classifier === 'jev' || classifier === 'ruleset' || classifier === 'auto'
        ? classifier
        : classifier === 'heuristic' // the ruleset's name up to 0.5.0
          ? 'ruleset'
          : DEFAULTS.classifier,
    questionStyle: style === 'upstream' || style === 'useful' ? style : DEFAULTS.questionStyle,
    archiveDir: typeof dir === 'string' && dir.length > 0 ? dir : DEFAULTS.archiveDir,
    safetyMargin: typeof margin === 'number' && Number.isFinite(margin) ? margin : DEFAULTS.safetyMargin,
    sketches: optionBoolean(options, 'sketches', DEFAULTS.sketches),
    redact: optionBoolean(options, 'redact', DEFAULTS.redact),
    markRemovedCalls: optionBoolean(options, 'markRemovedCalls', DEFAULTS.markRemovedCalls),
    autoRetrieve: optionBoolean(options, 'autoRetrieve', DEFAULTS.autoRetrieve),
    retrieveBudgetChars:
      typeof options['retrieveBudgetChars'] === 'number' && Number.isFinite(options['retrieveBudgetChars'])
        ? Math.max(0, Math.min(30_000, options['retrieveBudgetChars']))
        : DEFAULTS.retrieveBudgetChars,
    snapshot: optionBoolean(options, 'snapshot', DEFAULTS.snapshot),
    noteRemoved: optionBoolean(options, 'noteRemoved', DEFAULTS.noteRemoved),
    verbose: optionBoolean(options, 'verbose', DEFAULTS.verbose),
    compactAtTokens:
      typeof options['compactAtTokens'] === 'number' && Number.isFinite(options['compactAtTokens'])
        ? Math.max(0, options['compactAtTokens'])
        : DEFAULTS.compactAtTokens,
    compactAtPercent:
      typeof options['compactAtPercent'] === 'number' && Number.isFinite(options['compactAtPercent'])
        ? Math.max(0, options['compactAtPercent'])
        : DEFAULTS.compactAtPercent,
  };
  // Only an explicit threshold overrides the classifier's own calibration.
  if (typeof options['keepThreshold'] !== 'number') delete config.keepThreshold;
  return config;
}

/**
 * Whether the live context is big enough to compact: by token count (the
 * default trigger) or, when enabled, by share of the window. When the host
 * reports no absolute count, it is derived from the percent and the window.
 */
export function shouldCompact(
  context: { tokens?: number; percent?: number; window?: number },
  config: Pick<LosslessCompactConfig, 'compactAtTokens' | 'compactAtPercent'>,
): boolean {
  const percent = context.percent ?? 0;
  const tokens = contextTokens(context);
  if (config.compactAtTokens > 0 && tokens !== undefined && tokens >= config.compactAtTokens) return true;
  if (config.compactAtPercent > 0 && percent >= config.compactAtPercent) return true;
  return false;
}

/** The live context in tokens: the host's count, or its percent of the window. */
export function contextTokens(context: { tokens?: number; percent?: number; window?: number }): number | undefined {
  return context.tokens ?? (context.window && context.percent !== undefined ? (context.percent / 100) * context.window : undefined);
}

/**
 * When the auto-compaction fires. A crossing of the threshold fires once: a
 * compaction that was skipped or fell back leaves the context where it was,
 * and firing again after every turn would loop. Re-armed once the context has
 * dropped below the threshold (the compaction worked) or grown by a quarter
 * since the attempt (there is new material to remove).
 */
export class AutoCompactTrigger {
  private attemptedAt: number | undefined;

  constructor(private readonly config: Pick<LosslessCompactConfig, 'compactAtTokens' | 'compactAtPercent'>) {}

  due(context: { tokens?: number; percent?: number; window?: number }): boolean {
    if (!shouldCompact(context, this.config)) {
      this.attemptedAt = undefined;
      return false;
    }
    const tokens = contextTokens(context) ?? 0;
    if (this.attemptedAt !== undefined && tokens < this.attemptedAt * 1.25) return false;
    this.attemptedAt = tokens;
    return true;
  }
}

/** The engine's `$.fs` as the archive's file system. */
export function engineFs($: {
  fs: {
    read: (path: string) => Promise<string>;
    write: (path: string, text: string) => Promise<void>;
    exists: (path: string) => Promise<boolean>;
    list: (path?: string) => Promise<readonly { name: string }[]>;
  };
}): TextFs {
  return {
    read: (path) => $.fs.read(path),
    write: (path, text) => $.fs.write(path, text),
    exists: (path) => $.fs.exists(path),
    async list(dir) {
      if (!(await $.fs.exists(dir))) return [];
      return (await $.fs.list(dir)).map((entry) => entry.name);
    },
  };
}

/** Resolves `auto` to the classifier this session can actually use. */
export function resolvedClassifierName(
  config: Pick<LosslessCompactConfig, 'classifier'>,
  apiKey: string | undefined,
): 'jev' | 'ruleset' {
  return config.classifier === 'auto' ? (apiKey ? 'jev' : 'ruleset') : config.classifier;
}

/**
 * One line for a compaction that ran on the ruleset only because no TypeSafe
 * key was found (`classifier: auto`); a chosen `ruleset` gets none. The
 * figures are docs/evals.md's: must-keep results left in place verbatim, 3 of
 * 6 against Jev's 6 of 6, every probe recoverable either way.
 */
export function noKeyNotice(
  config: Pick<LosslessCompactConfig, 'classifier'>,
  apiKey: string | undefined,
): string | undefined {
  if (config.classifier !== 'auto' || apiKey) return undefined;
  return (
    'No TypeSafe key found (TYPESAFE_API_KEY, or the plugin\'s apiKey option), so compaction runs the local ruleset: ' +
    'same archive, everything restorable, about half as good as Jev at keeping must-keep results in place verbatim ' +
    '(3 of 6 vs 6 of 6 on the eval). Add a key to switch.'
  );
}

/**
 * One line for Jev requests that go somewhere other than TypeSafe (the
 * `baseUrl` option). That address receives the key and the conversation, so
 * it is named rather than silent; only scheme and host are shown, so a token
 * or password in the URL never lands in a log or the compaction note.
 */
export function endpointNotice(
  config: Pick<LosslessCompactConfig, 'classifier' | 'baseUrl'>,
  apiKey: string | undefined,
): string | undefined {
  if (!config.baseUrl || resolvedClassifierName(config, apiKey) !== 'jev') return undefined;
  let where: string;
  try {
    const url = new URL(config.baseUrl);
    where = `${url.protocol}//${url.host}`;
  } catch {
    where = 'an address that is not a valid URL';
  }
  return `Jev requests go to ${where} (the plugin's baseUrl option), not TypeSafe: the key and the conversation are sent there.`;
}

/** Picks the classifier from the config and whether a key is at hand. */
export function chooseClassifier(
  config: LosslessCompactConfig,
  fetchFn: HookFetch,
  apiKey: string | undefined,
): Classifier {
  if (resolvedClassifierName(config, apiKey) === 'jev') {
    if (!apiKey) throw new Error('TYPESAFE_API_KEY is not configured');
    return new JevClassifier(jevAsker(fetchFn, apiKey, config.model, config.baseUrl), {
      questionStyle: config.questionStyle,
    });
  }
  return new RulesetClassifier();
}

export interface SessionOptimization {
  result: OptimizeResult;
  messages: SessionMessage[];
}

/** Runs the optimizer over a session transcript; throws when the classifier cannot run. */
export async function optimizeSession(
  messages: readonly SessionMessage[],
  config: LosslessCompactConfig,
  classifier: Classifier,
  archive: ArchiveStore,
  sessionId: string,
): Promise<SessionOptimization> {
  const result = await optimize(messages, {
    ...config,
    sessionId,
    archive,
    classifier,
    policy: { safetyMargin: config.safetyMargin },
    sketches: config.sketches,
    redact: config.redact,
    markRemovedCalls: config.markRemovedCalls,
  });
  return { result, messages: toSessionMessages(messages, result.messages) };
}

/** The tool interactions a compaction took out of the context (each one a stub or a trimmed result now). */
function archivedUnits(report: OptimizeReport): number {
  const { actions } = report;
  return actions.ARCHIVE_ONLY + actions.KEEP_HEAD_TAIL + actions.RERUN_ON_DEMAND + actions.DROP_REDUNDANT;
}

/** One line per non-trivial protection or action count, for the verbose log. */
export function reportLines(report: OptimizeReport): string[] {
  const actions = Object.entries(report.actions)
    .filter(([, n]) => n > 0)
    .map(([action, n]) => `${action}=${n}`)
    .join(' ');
  const protections = Object.entries(report.protections)
    .map(([rule, n]) => `${rule}=${n}`)
    .join(' ');
  return [
    `lossless-compact ${report.compactionId}: ${report.classifier}; ~${report.tokens.before}→${report.tokens.after} tokens; archived ${report.tokens.archived} tokens in ${archivedUnits(report)} units`,
    `actions: ${actions || '(none)'}`,
    `protected: ${protections || '(none)'}; constraints ${report.constraints}; duplicates ${report.duplicates}; unscored ${report.unscored}; secrets redacted ${report.redactedSecrets}`,
  ];
}

/* ------------------------------------------------------------- one-liners */

/** A token count the way a person reads it: 850, 8.4k, 242k, 1.2M. */
export function shortCount(n: number): string {
  if (n < 1000) return String(Math.round(n));
  if (n < 9_950) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  if (n < 999_500) return `${Math.round(n / 1000)}k`;
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
}

/**
 * The line a finished compaction leaves in the transcript and the toast:
 * how much smaller the context got, what left it, and that nothing was
 * summarized. The full report is behind the `verbose` option and `/lossless`.
 */
export function compactedLine(report: OptimizeReport, reviewed = false): string {
  const { before, after } = report.tokens;
  const smaller = before > 0 ? Math.round((1 - after / before) * 100) : 0;
  const units = archivedUnits(report);
  return (
    `lossless-compact: ~${shortCount(before)} → ${shortCount(after)} tokens (${smaller}% smaller); ` +
    `archived ${units} old tool result${units === 1 ? '' : 's'}, nothing summarized${reviewed ? ' (reviewed)' : ''} · /lossless to browse or restore`
  );
}

/** What fell back to Claude Code's summary, and why, in one line (an error message can be long). */
export function fallbackLine(reason: string, maxReason = 160): string {
  return `lossless-compact: used Claude's built-in summary instead (${clip(reason, maxReason)})`;
}

/** Why there was too little to remove, for the skip and fallback lines. */
export function tooLittleReason(ratio: number, minimum: number): string {
  return `only ${percent(ratio)} of the context was removable, the minimum is ${percent(minimum)}`;
}

/** `text` on one line, at most `max` characters; the end gives way. */
function clip(text: string, max: number): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length <= max ? line : `${line.slice(0, max - 1)}…`;
}

/** A path short enough to read in a line: its last two segments when it is long. */
function clipPath(path: string, max = 40): string {
  const line = path.trim();
  if (line.length <= max) return line;
  const tail = line.split(/[\\/]+/).filter(Boolean).slice(-2).join('/');
  return clip(`…/${tail}`, max);
}

/** An archived record in a few words: `Read src/a.ts`, `Bash "npm test"`. */
export function describeRecord(record: Pick<ArchiveRecord, 'kind' | 'toolName' | 'metadata'>): string {
  const what =
    record.toolName ??
    (record.kind === 'user_text' ? 'user message' : record.kind === 'assistant_text' ? 'assistant message' : record.kind);
  for (const key of ['file_path', 'path', 'url', 'pattern']) {
    const value = record.metadata[key];
    if (typeof value === 'string' && value.trim()) return `${what} ${key === 'pattern' ? `"${clip(value, 30)}"` : clipPath(value)}`;
  }
  const command = record.metadata['command'];
  if (typeof command === 'string' && command.trim()) return `${what} "${clip(command, 30)}"`;
  return what;
}

/** The line automatic retrieval leaves: what came back into this prompt, and its size. */
export function retrievedLine(
  records: readonly Pick<ArchiveRecord, 'id' | 'kind' | 'toolName' | 'metadata'>[],
  tokens: number,
  withIds = false,
): string {
  const n = records.length;
  const what = records.map((record) => describeRecord(record) + (withIds ? ` [${record.id}]` : '')).join(', ');
  return `lossless-compact: recalled ${n} archived result${n === 1 ? '' : 's'} into this prompt: ${what} (~${shortCount(tokens)} tokens)`;
}

/* ------------------------------------------------------------- snapshot & note */

const SNAPSHOT_MAX_CHARS = 3.5 * 1024 * 1024;

/** A session message without its engine handle, as plain library data. */
function plainMessage(message: SessionMessage): Message {
  const copy: Message = {
    role: message.role,
    text: message.text,
    toolUses: message.toolUses.map((tool) => {
      const use: Message['toolUses'][number] = { tool_use_id: tool.tool_use_id, tool: tool.tool, input: tool.input };
      if (tool.text !== undefined) use.text = tool.text;
      if (tool.isError) use.isError = true;
      return use;
    }),
  };
  if (message.toolResults && message.toolResults.length > 0) {
    copy.toolResults = message.toolResults.map((result) => ({
      tool_use_id: result.tool_use_id,
      text: result.text,
      isError: result.isError,
    }));
  }
  return copy;
}

/**
 * Writes the exact transcript that was about to be compacted:
 * `<root>/snapshots/<session>/<compaction>.json`, split into
 * `<compaction>-<n>.json` parts when it would exceed the host's 4 MiB write
 * cap. Returns the paths written, the manifest first.
 */
export async function writeSnapshot(
  fs: TextFs,
  root: string,
  sessionId: string,
  compactionId: string,
  messages: readonly SessionMessage[],
  at: string,
): Promise<string[]> {
  const dir = `${root.replace(/[\\/]+$/, '')}/snapshots/${encodeURIComponent(sessionId)}`;
  const serialised = messages.map((message) => JSON.stringify(plainMessage(message)));
  const parts: string[][] = [[]];
  let chars = 0;
  for (const item of serialised) {
    if (parts[parts.length - 1]!.length > 0 && chars + item.length + 2 > SNAPSHOT_MAX_CHARS) {
      parts.push([]);
      chars = 0;
    }
    parts[parts.length - 1]!.push(item);
    chars += item.length + 2;
  }
  const manifest = `${dir}/${compactionId}.json`;
  if (parts.length === 1) {
    await fs.write(
      manifest,
      `{"version":1,"sessionId":${JSON.stringify(sessionId)},"compactionId":${JSON.stringify(compactionId)},"at":${JSON.stringify(at)},"messages":[${parts[0]!.join(',')}]}`,
    );
    return [manifest];
  }
  const written: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const path = `${dir}/${compactionId}-${i + 1}.json`;
    await fs.write(path, `{"version":1,"part":${i + 1},"of":${parts.length},"messages":[${parts[i]!.join(',')}]}`);
    written.push(path);
  }
  await fs.write(
    manifest,
    JSON.stringify({
      version: 1,
      sessionId,
      compactionId,
      at,
      messages: messages.length,
      parts: written.map((p) => p.slice(dir.length + 1)),
    }),
  );
  return [manifest, ...written];
}

/** The messages `writeSnapshot` stored, or undefined when they are not all there. */
export async function readSnapshot(
  fs: TextFs,
  root: string,
  sessionId: string,
  compactionId: string,
): Promise<Message[] | undefined> {
  const dir = `${root.replace(/[\\/]+$/, '')}/snapshots/${encodeURIComponent(sessionId)}`;
  type Stored = { messages?: Message[] | number; parts?: string[] };
  try {
    const manifest = JSON.parse(await fs.read(`${dir}/${compactionId}.json`)) as Stored;
    if (Array.isArray(manifest.messages)) return manifest.messages;
    const messages: Message[] = [];
    for (const part of manifest.parts ?? []) {
      messages.push(...((JSON.parse(await fs.read(`${dir}/${part}`)) as Stored).messages as Message[]));
    }
    return messages.length > 0 && messages.length === manifest.messages ? messages : undefined;
  } catch {
    return undefined;
  }
}

/** What a lossless compaction kept is stored beside its snapshot, under this id. */
const keptId = (compactionId: string): string => `${compactionId}.kept`;

/**
 * The transcript with an earlier compaction's digest turned back into the
 * messages it was written from. Read as text it would be one enormous user
 * message: nothing in it could be evicted any more, and each compaction would
 * wrap the last one's digest in its own. When the copy is gone the digest
 * stays as it is, so nothing is ever lost here.
 */
export async function unpackDigest(
  fs: TextFs,
  root: string,
  messages: readonly SessionMessage[],
): Promise<SessionMessage[]> {
  const first = messages[0];
  const ids = first?.role === 'user' ? digestIds(first.text) : undefined;
  const kept = ids && (await readSnapshot(fs, root, ids.sessionId, keptId(ids.compactionId)));
  return kept ? [...(kept as SessionMessage[]), ...messages.slice(1)] : [...messages];
}

/**
 * Where Claude Code keeps this session's raw log, if it can be found from the
 * sandbox. Its folder is named after the directory the session *started* in,
 * which neither a later `cd` nor the desktop app's folder switch leaves in
 * `cwd`; so after the likely directories comes one pass over every project
 * folder (a session id is unique). Only a compaction asks, so the pass is rare.
 */
export async function rawSessionLogPath(
  fs: Pick<TextFs, 'exists' | 'list'>,
  home: string | undefined,
  dirs: readonly string[],
  sessionId: string,
): Promise<string | undefined> {
  if (!home) return undefined;
  const base = `${home.replace(/[\\/]+$/, '')}/.claude/projects`;
  const encoded = (dir: string): string => dir.replace(/[^A-Za-z0-9]/g, '-');
  const find = async (names: Iterable<string>): Promise<string | undefined> => {
    for (const name of names) {
      const path = `${base}/${name}/${sessionId}.jsonl`;
      try {
        if (await fs.exists(path)) return path;
      } catch {
        // not findable from here
      }
    }
    return undefined;
  };
  const likely = new Set(
    dirs.flatMap((dir) => [dir, dir.toLowerCase(), dir.replace(/^([A-Za-z]):/, (m) => m.toLowerCase())].map(encoded)),
  );
  try {
    return (await find(likely)) ?? (await find((await fs.list(base)).filter((name) => !likely.has(name))));
  } catch {
    return undefined;
  }
}

/* ---------------------------------------------------------- archive root */

/**
 * Folder names a web server serves by convention. An archive holds verbatim
 * chat (keys, customer data), so it must never land under one: on 2026-09-23 a
 * stray `.lossless-compact/` in aigalaxy.app's `public_html/themes` was one
 * upload away from being public. `www` and `public` are left out on purpose:
 * `/var/www/<site>` and a repo's `public/` are too often the parent of, or a
 * sibling to, the project for the name alone to say.
 */
const WEB_ROOT_DIR = /^(public_html|htdocs|wwwroot)$/i;

/** `dir`, or the folder just above the first web-root folder in it. */
export function outsideWebRoot(dir: string): string {
  const parts = dir.split(/[\\/]/);
  const at = parts.findIndex((part) => WEB_ROOT_DIR.test(part));
  return at < 0 ? dir : parts.slice(0, at).join('/') || '/';
}

type RootHost = {
  session: { cwd: () => Promise<string>; repo: () => Promise<{ root: string } | null> };
  ui: { log: (text: string) => void };
};

/**
 * The directory the archive hangs off, absolute. `$.fs` resolves a relative
 * path against the session's working directory *now*, and a Bash `cd` inside
 * the project moves that: the archive, the snapshot and `/lossless` all
 * followed a session into a served folder (the incident above). The git
 * repository's root does not move with a `cd` inside the project; outside a
 * repo the working directory is all there is. A switch to another project
 * (the desktop app's folder change) does move it, which is right: the folder
 * a session started in can be a scratch workspace the app deletes.
 * `roots` caches the answer per working directory, since `repo()` reads git
 * on every call and retrieval asks before every prompt.
 */
export async function projectRoot($: RootHost, roots: Map<string, string>): Promise<string> {
  const cwd = await $.session.cwd();
  const cached = roots.get(cwd);
  if (cached !== undefined) return cached;
  let repo: string | undefined;
  try {
    repo = (await $.session.repo())?.root;
  } catch (error) {
    $.ui.log(`lossless-compact: git root unknown, archiving under the working directory (${error instanceof Error ? error.message : String(error)})`);
  }
  const anchored = (repo ?? cwd).replace(/[\\/]+$/, '');
  const root = outsideWebRoot(anchored);
  if (root !== anchored) $.ui.log(`lossless-compact: ${anchored} is inside a web root; the archive goes under ${root} instead`);
  roots.set(cwd, root);
  return root;
}

/** The archive's directory, absolute: `archiveDir` under the project root, or as given when absolute. */
export async function archiveRoot($: RootHost, archiveDir: string, roots: Map<string, string>): Promise<string> {
  const dir = archiveDir.replace(/[\\/]+$/, '');
  return /^([A-Za-z]:)?[\\/]/.test(dir) ? dir : `${await projectRoot($, roots)}/${dir}`;
}

export interface NoteDetails {
  at: string;
  compactionId: string;
  report: OptimizeReport;
  snapshotPath?: string;
  archiveDir: string;
  rawLogPath?: string;
  /** `noKeyNotice`: why the ruleset ran, when it ran for want of a key. */
  classifierNote?: string;
}

function removedUnits({ report }: NoteDetails): string {
  const removed = archivedUnits(report);
  return `${removed} tool interaction${removed === 1 ? '' : 's'} (~${report.tokens.archived.toLocaleString('en-US')} tokens)`;
}

/** Where everything a compaction took out can be read back, one line each. */
function historyLines(details: NoteDetails): string[] {
  const lines: string[] = [];
  if (details.classifierNote) lines.push(details.classifierNote);
  if (details.snapshotPath) {
    lines.push(
      `- Exact pre-compaction transcript (JSON array of messages): ${details.snapshotPath} — grep it, or read a slice. Earlier compactions' are in the same folder.`,
    );
  }
  lines.push(
    `- Every archived item, with the reason it was removed: ${details.archiveDir}/archive/ — grep for a file path, an error line, a value or an id (e_…) there to find the record.`,
  );
  if (details.rawLogPath) {
    lines.push(`- Raw Claude Code session log, never modified by compaction: ${details.rawLogPath}`);
  }
  lines.push('The user can also run /lossless why <id>, /lossless show <id> or /lossless restore <id>.');
  return lines;
}

/** What the digest of a lossless compaction says besides the conversation: what left it, and where that is. */
export function digestNotes(details: NoteDetails): string[] {
  const { tokens, classifier, ms } = details.report;
  const fewer = tokens.before > 0 ? Math.round((1 - tokens.after / tokens.before) * 100) : 0;
  return [
    `Compacted at ${details.at}: ${removedUnits(details)} were taken out and archived verbatim. If you need any of it, the full history is on disk:`,
    `Classifier: ${classifier} · ~${tokens.before.toLocaleString('en-US')}→${tokens.after.toLocaleString('en-US')} tokens (${fewer}% fewer) · ${ms} ms.`,
    ...historyLines(details),
  ];
}

/**
 * The opening of the note under a built-in summary. Up to 0.7.2 the note was a
 * message of its own, which the app drew as something the user had said; those
 * are recognised by it and left behind when a session they are in is compacted.
 */
const NOTE_PREFIX = '[lossless-compact] This conversation was compacted';

/** What goes under Claude Code's built-in summary, in the same hidden message, after a fallback. */
export function compactionNote(details: NoteDetails): string {
  return [
    `${NOTE_PREFIX} at ${details.at} by Claude Code's built-in summary; the text above is a paraphrase, not the original. Before it was written, lossless-compact (compaction ${details.compactionId}) archived ${removedUnits(details)} verbatim${
      details.snapshotPath ? ' and saved the exact pre-compaction transcript' : ''
    }. If you need anything the summary lost, the full history is on disk:`,
    ...historyLines(details),
  ].join('\n');
}

/** A note an earlier version left in the transcript as a message of its own. */
export function isCompactionNote(message: Pick<Message, 'role' | 'text' | 'toolUses' | 'toolResults'>): boolean {
  return (
    message.role === 'user' &&
    message.text.startsWith(NOTE_PREFIX) &&
    message.toolUses.length === 0 &&
    (message.toolResults ?? []).length === 0
  );
}

/** The messages without any earlier compaction's note: its own message, or the end of a built-in summary. */
export function withoutNotes(messages: readonly SessionMessage[]): SessionMessage[] {
  return messages
    .filter((message) => !isCompactionNote(message))
    .map((message) => {
      const at = message.text.startsWith(HOST_SUMMARY) ? message.text.lastIndexOf(`\n\n${NOTE_PREFIX}`) : -1;
      return at < 0 ? message : { ...message, text: message.text.slice(0, at) };
    });
}

/* ---------------------------------------------- the hidden summary message */

/**
 * The rows `session.append` reports, as far as this module reads them. The
 * event is newer than the checked-in declarations (Claude Code 2.1.274).
 */
interface AppendedRow {
  door: string;
  agentId?: string;
  message: { type: string; content: readonly { type: string; text?: string }[] };
}

/** The doors heard: the summary's own, and the two every prompt comes through, which prove the event exists here. */
const HEARD_DOORS = ['compaction', 'prompt', 'queue'];

/** The oldest release `session.append` was checked on; an older one proves it by raising the event. */
const APPEND_VERSION = [2, 1, 354] as const;

/** Whether `version` (`2.1.358`) is a release known to raise `session.append`. */
export function raisesAppend(version: string): boolean {
  const parts = version.split(/[.-]/).map(Number);
  for (const [i, wanted] of APPEND_VERSION.entries()) {
    const part = parts[i];
    if (part === undefined || Number.isNaN(part)) return false;
    if (part !== wanted) return part > wanted;
  }
  return true;
}

/** Claude Code's version, or '' on a release too old to say (2.1.268). */
async function hostVersion($: { session: { id: () => Promise<string>; version?: () => Promise<{ version: string }> } }): Promise<string> {
  try {
    return (await $.session.version!()).version;
  } catch {
    return '';
  }
}

/**
 * Where the newest messages start that Claude Code is left to keep as they
 * are: the last `wanted`, or further back when that would part a tool's result
 * from its call. Never the first message, which may be a digest.
 */
export function tailStart(messages: readonly Message[], wanted = 4): number {
  let start = Math.max(1, messages.length - wanted);
  for (; start > 1; start--) {
    const tail = messages.slice(start);
    const calls = new Set(tail.flatMap((message) => message.toolUses.map((use) => use.tool_use_id)));
    if (tail.every((message) => (message.toolResults ?? []).every((result) => calls.has(result.tool_use_id)))) break;
  }
  return start;
}

/**
 * What Claude Code is asked to compact in a lossless compaction: a stand-in for
 * the history and the newest messages. Its summary is thrown away, so there is
 * nothing to spend a minute summarizing (0.6 s instead of 60 s measured), and
 * a result returned untouched is the only one it stores without repeating the
 * kept messages in the chat.
 */
const STAND_IN: readonly SessionMessage[] = [
  { role: 'user', text: '(The conversation so far is stored separately.)', toolUses: [] },
  { role: 'assistant', text: 'Understood.', toolUses: [] },
];

/** Read only if the digest never reaches the summary message, so it says where the conversation is. */
function standInSummary(snapshotPath: string | undefined): string {
  const where = snapshotPath
    ? `The conversation so far is stored word for word in ${snapshotPath}. Read it before continuing.`
    : 'The conversation so far is stored separately.';
  return `Do not summarize. Reply with exactly this and nothing else: <summary>${where}</summary>`;
}

/** Drops every result it may, so its outcome is the most a compaction could remove. */
const DROPS_ALL: Classifier = {
  name: 'ceiling',
  score: async (candidates) => ({
    scores: new Map(candidates.map((call) => [call.id, { keepCall: 0, keepResult: 0 }])),
    stats: { requests: 0, stateTokens: 0, stateStage: '', ms: 0, unscored: [] },
  }),
};

/**
 * The largest share of the context any classifier could remove, worked out
 * locally. The plugin's own `/compact` shows in the chat, so it is not worth
 * sending one that can only end in "nothing to compact yet".
 */
export async function mostRemovable(messages: readonly SessionMessage[], config: LosslessCompactConfig): Promise<number> {
  const { result } = await optimizeSession(messages, config, DROPS_ALL, new MemoryArchive(), 'estimate');
  return reductionRatio(result);
}

/**
 * Upstream #53: a classifier that keeps none of the results it scored is
 * either miscalibrated (that issue: everything under 0.3 with a 0.5
 * threshold, on 16 real sessions) or right about a stretch whose tool output
 * was all disposable (a session that only read files nobody referred to
 * again). The scores cannot tell the two apart; `reviewKeepNothing` asks a
 * model that can see the conversation, and failing that the user. Fewer than
 * five scored results is too few to judge. The best result score comes back
 * so the log can say how far off it was.
 */
export function suspectCalibration(
  actions: readonly ActionDecision[],
  classified: number,
): { suspect: boolean; best: number } {
  let best = 0;
  let kept = 0;
  for (const decision of actions) {
    if (!decision.scores) continue;
    if (decision.action === 'KEEP_VERBATIM') kept += 1;
    best = Math.max(best, decision.scores.keepResult);
  }
  return { suspect: classified >= 5 && kept === 0, best };
}

export type KeepNothingReview = {
  decision: 'proceed' | 'keep' | 'fallback';
  /** Classifier call ids (`t3`) to keep verbatim on the re-run; only with `keep`. */
  keep: string[];
  /** One sentence for the log and the toast: what was found, who reviewed it, what was decided. */
  why: string;
};

const trustKey = (sessionId: string): string => `lossless-compact:trust:${sessionId}`;

/** Whether the user already said "remove and don't ask again" this session. */
export async function trustedForSession(
  $: { store: { get: (key: string) => Promise<unknown> } },
  sessionId: string,
): Promise<boolean> {
  try {
    return (await $.store.get(trustKey(sessionId))) === true;
  } catch {
    return false;
  }
}

export const REVIEW_ANSWERS = {
  remove: 'Remove them (archived, restorable)',
  trust: "Remove, and don't ask again this session",
  summary: "Use Claude's summary instead",
} as const;

type ReviewHost = {
  model: {
    fork: (request: { prompt: string }) => Promise<{ text: string; usage: { input_tokens: number; output_tokens: number } } | null>;
    complete: (request: { model: string; prompt: string; maxTokens?: number }) => Promise<string>;
  };
  ui: {
    ask: (question: string, options?: { options?: readonly string[]; header?: string }) => Promise<string>;
    log: (text: string) => void;
  };
  store: { get: (key: string) => Promise<unknown>; set: (key: string, value: unknown) => Promise<void> };
};

/**
 * The second opinion when a classifier kept nothing. In order: the session's
 * own model over its own transcript (`$.model.fork`, cache-shared, so it has
 * read the conversation), then a small model with the user's turns quoted
 * (`$.model.complete`), then the user (`$.ui.ask`). Only a "drop_all" from a
 * model proceeds without asking; "keep_some" re-runs with those kept; anything
 * else asks. With no one to ask (headless) the built-in summary — with the
 * note — is the safe answer.
 */
export async function reviewKeepNothing(
  $: ReviewHost,
  sessionId: string,
  messages: readonly Message[],
  config: Pick<LosslessCompactConfig, 'preserveRecentMessages'>,
  result: OptimizeResult,
  threshold: number,
  best: number,
): Promise<KeepNothingReview> {
  const candidates = reviewCandidates(messages, result.decisions, config.preserveRecentMessages ?? 6);
  const ids = new Set(candidates.map((c) => c.id));
  const facts = `the classifier kept none of the ${candidates.length} results it scored (best ${best.toFixed(2)}, threshold ${threshold})`;
  let verdict: ReviewVerdict | undefined;
  let reviewer = '';
  try {
    const forked = await $.model.fork({ prompt: reviewQuestion(candidates, threshold) });
    if (forked) {
      verdict = parseReview(forked.text, ids);
      reviewer = `the session's model (${forked.usage.input_tokens + forked.usage.output_tokens} tokens)`;
    }
  } catch (error) {
    $.ui.log(`lossless-compact review: fork unavailable (${error instanceof Error ? error.message : String(error)})`);
  }
  if (!verdict) {
    try {
      const text = await $.model.complete({
        model: 'haiku',
        prompt: reviewQuestionWithContext(messages, candidates, threshold),
        maxTokens: 400,
      });
      verdict = parseReview(text, ids);
      reviewer = 'haiku (user turns only)';
    } catch (error) {
      $.ui.log(`lossless-compact review: completion unavailable (${error instanceof Error ? error.message : String(error)})`);
    }
  }
  if (verdict?.verdict === 'drop_all') {
    return { decision: 'proceed', keep: [], why: `${facts}; ${reviewer} read the conversation and agreed they are disposable${verdict.reason ? `: ${verdict.reason}` : ''}` };
  }
  if (verdict?.verdict === 'keep_some') {
    return { decision: 'keep', keep: verdict.keep, why: `${facts}; ${reviewer} asked to keep ${verdict.keep.join(', ')}${verdict.reason ? `: ${verdict.reason}` : ''}` };
  }
  const doubt = verdict ? `${reviewer} could not confirm that is right${verdict.reason ? ` (${verdict.reason})` : ''}` : 'no model could review it';
  try {
    const answer = await $.ui.ask(
      `lossless-compact: ${facts}, and ${doubt}. Every removed result stays in the archive and can be restored by id. Remove them, or use Claude's summary instead?`,
      { header: 'lossless-compact', options: [REVIEW_ANSWERS.remove, REVIEW_ANSWERS.trust, REVIEW_ANSWERS.summary] },
    );
    if (answer === REVIEW_ANSWERS.trust) {
      try {
        await $.store.set(trustKey(sessionId), true);
      } catch {
        // then it asks again next time; harmless
      }
      return { decision: 'proceed', keep: [], why: `${facts}; ${doubt}; the user chose to remove them and not be asked again this session` };
    }
    if (answer === REVIEW_ANSWERS.remove) return { decision: 'proceed', keep: [], why: `${facts}; ${doubt}; the user chose to remove them` };
    return { decision: 'fallback', keep: [], why: `${facts}; ${doubt}; the user chose the built-in summary` };
  } catch {
    return { decision: 'fallback', keep: [], why: `${facts}; ${doubt}; no one to ask (headless), so the built-in summary with the note` };
  }
}

/* ------------------------------------------------------------ /lossless */

/** The plugin's slash command; every subcommand hangs off it. */
export const COMMAND = 'lossless';

export interface LastCompaction {
  at: string;
  report: OptimizeReport;
  summary: string;
}

function lastKey(sessionId: string): string {
  return `lossless-compact:last:${sessionId}`;
}

function formatTokens(n: number): string {
  return n.toLocaleString('en-US');
}

export async function statusText(
  sessionId: string,
  messages: readonly Message[],
  archive: ArchiveStore,
  last: LastCompaction | undefined,
  classifier: string,
  classifierNote?: string,
): Promise<string> {
  const ledger = buildLedger(messages);
  const active = eventTokens(ledger.events);
  const stats = await archive.stats(sessionId);
  const constraints = findConstraints(messages, ledger);
  const lines = [
    `lossless-compact — session ${sessionId}`,
    `Active context:        ~${formatTokens(active)} tokens (est.), ${messages.length} messages, ${ledger.interactions.size} tool interactions`,
    `Archived this session: ~${formatTokens(stats.tokens)} tokens in ${stats.records} records`,
    `Classifier:            ${last?.report.classifier ?? classifier}${last ? '' : ' (configured)'}`,
    ...(classifierNote ? [`                       ${classifierNote}`] : []),
    last
      ? `Last compaction:       ${last.at} — ${last.summary}`
      : 'Last compaction:       none yet',
    '',
    'Protection:',
    `  ${constraints.length > 0 ? '✓' : '·'} ${constraints.length} explicit user constraint${constraints.length === 1 ? '' : 's'} found (never evicted)`,
  ];
  if (last) {
    for (const [rule, n] of Object.entries(last.report.protections)) {
      lines.push(`  ✓ ${n} result${n === 1 ? '' : 's'} kept by rule ${rule}`);
    }
  }
  lines.push('', 'Commands: /lossless list [n] · /lossless why <id> · /lossless show <id> · /lossless restore <id> · /lossless retrieve <query>');
  return lines.join('\n');
}

export async function whyText(archive: ArchiveStore, id: string): Promise<string> {
  const record = await archive.get(id);
  if (!record) return `No archive record ${id}.`;
  const lines = [
    `${record.id} — ${record.kind}${record.toolName ? ` (${record.toolName})` : ''}, seq ${record.seq}, ~${record.tokenEstimate} tokens`,
    `Action: ${record.action} (compaction ${record.compactionId}, ${record.archivedAt})`,
    '',
    'Reasons:',
    ...record.reasons.map((reason) => `- ${reason.detail}${reason.refs?.length ? ` [${reason.refs.join(', ')}]` : ''}`),
  ];
  if (record.related.length > 0) {
    lines.push('', 'Related:', ...record.related.map((rel) => `- ${rel.relation}: ${rel.id}`));
  }
  lines.push('', 'The original content is still stored; /lossless restore ' + record.id + ' brings it back.');
  return lines.join('\n');
}

export function restoreBlock(record: ArchiveRecord): string {
  const head = `<retrieved_context id="${record.id}" kind="${record.kind}"${
    record.toolName ? ` tool="${record.toolName}"` : ''
  } seq="${record.seq}" archived="${record.archivedAt}">`;
  return `${head}\n${record.content}\n</retrieved_context>`;
}

export async function listText(archive: ArchiveStore, sessionId: string, limit: number): Promise<string> {
  const summaries = await archive.list({ sessionId });
  if (summaries.length === 0) return 'Nothing archived in this session yet.';
  const shown = summaries.slice(-limit);
  return [
    `${summaries.length} archived record${summaries.length === 1 ? '' : 's'}${
      shown.length < summaries.length ? ` (newest ${shown.length})` : ''
    }:`,
    ...shown.map(
      (s) =>
        `${s.id}  ${s.kind}${s.toolName ? `/${s.toolName}` : ''}  ~${s.tokenEstimate}t  ${s.action}  ${s.preview}`,
    ),
  ].join('\n');
}

export async function retrieveText(archive: ArchiveStore, sessionId: string, query: string): Promise<string> {
  const found = await archive.search(query, { sessionId, limit: 10 });
  if (found.length === 0) return `Nothing in the archive matches "${query}".`;
  return [
    `Best matches for "${query}":`,
    ...found.map(
      (s) =>
        `${s.id}  ${s.kind}${s.toolName ? `/${s.toolName}` : ''}  ~${s.tokenEstimate}t  ${s.preview}`,
    ),
    '',
    '/lossless restore <id> to bring one back verbatim.',
  ].join('\n');
}

/** Dispatches `/lossless <sub> ...`; `context` carries what the model should read. */
export async function runContextCommand(
  args: string,
  deps: {
    sessionId: string;
    messages: () => Promise<readonly Message[]>;
    archive: ArchiveStore;
    last: () => Promise<LastCompaction | undefined>;
    classifier: string;
    classifierNote?: string;
  },
): Promise<{ text: string; context?: string[] }> {
  const [sub = 'status', ...rest] = args.trim().split(/\s+/).filter(Boolean);
  const arg = rest.join(' ');
  switch (sub) {
    case 'status':
      return {
        text: await statusText(deps.sessionId, await deps.messages(), deps.archive, await deps.last(), deps.classifier, deps.classifierNote),
      };
    case 'list':
      return { text: await listText(deps.archive, deps.sessionId, Math.max(1, Number.parseInt(arg, 10) || 20)) };
    case 'why':
      if (!arg) return { text: 'Usage: /lossless why <id>' };
      return { text: await whyText(deps.archive, arg) };
    case 'show':
    case 'restore': {
      if (!arg) return { text: `Usage: /lossless ${sub} <id>` };
      const record = await deps.archive.get(arg);
      if (!record) return { text: `No archive record ${arg}.` };
      const block = restoreBlock(record);
      if (sub === 'show') return { text: block };
      return {
        text: `Restored ${record.id} (${record.kind}${record.toolName ? `/${record.toolName}` : ''}, ~${record.tokenEstimate} tokens) into the model's context for this turn.`,
        context: [block],
      };
    }
    case 'retrieve':
    case 'search':
      if (!arg) return { text: `Usage: /lossless ${sub} <query>` };
      return { text: await retrieveText(deps.archive, deps.sessionId, arg) };
    default:
      return {
        text: [
          `Unknown subcommand "${sub}".`,
          'Usage: /lossless [status] · list [n] · why <id> · show <id> · restore <id> · retrieve <query>',
        ].join('\n'),
      };
  }
}

/* ------------------------------------------------------ slash-menu entry */

/**
 * The VS Code and Cursor extensions fill their slash menu once at startup
 * from the markdown commands on disk, so `$.command.register`'s `/lossless`
 * is never in it; `commands/lossless.md` is, as `/lossless-compact:lossless`.
 * Picking it is a prompt, not a command: `command.run` never fires and the
 * model reads the file. `skill.prompt` fires as the engine expands it, and
 * that is where the hook puts the command's real answer in the model's hands.
 * Typing `/lossless` in full still runs the command directly, no model turn.
 */
export const MENU_SKILL = `lossless-compact:${COMMAND}`;

/** Whether a `skill.prompt` is the static menu entry (plugin-qualified, or bare where a host folds the prefix). */
export function isMenuSkill(skill: string): boolean {
  return skill === MENU_SKILL || skill === COMMAND;
}

/**
 * The arguments the menu entry carried: its body opens with
 * `/lossless $ARGUMENTS`, which the host substitutes ("" when nothing was
 * typed; the marker itself on a host that does not substitute).
 */
export function menuArgs(text: string): string {
  const first = (text.split('\n', 1)[0] ?? '').trim();
  const match = new RegExp(`^/${COMMAND}\\b\\s*(.*)$`).exec(first);
  const args = (match?.[1] ?? '').trim();
  return args === '$ARGUMENTS' ? '' : args;
}

/**
 * What the model reads in the menu entry's place: the command's answer, to
 * show verbatim, and after it whatever the command put in the model's context
 * (a restored record).
 */
export function menuPrompt(args: string, answer: { text: string; context?: readonly string[] }): string {
  const command = `/${COMMAND}${args ? ` ${args}` : ''}`;
  const lines = [
    `lossless-compact answered \`${command}\` for this prompt. Show the user the answer between the markers exactly as it is, in one code block, and add nothing else: no tools, no commentary. Anything after the markers is context for you, not for the reply.`,
    '',
    '<lossless_answer>',
    answer.text,
    '</lossless_answer>',
  ];
  if (answer.context && answer.context.length > 0) lines.push('', ...answer.context);
  return lines.join('\n');
}

/* ------------------------------------------------------------- register */

/** What `/lossless` needs from the session beyond the engine: where the archive is and the classifier as resolved so far. */
type CommandState = { archiveDir: string; roots: Map<string, string>; classifier: string; classifierNote?: string };

/**
 * `/lossless <args>` answered, for the typed command and for the menu entry
 * alike. A top-level function: the engine admits `$` only into one of those.
 */
async function answerCommand(
  $: {
    session: { id: () => Promise<string>; messages: () => Promise<readonly Message[]> };
    store: { get: (key: string) => Promise<unknown> };
  } & RootHost &
    Parameters<typeof engineFs>[0],
  args: string,
  state: CommandState,
): Promise<{ text: string; context?: string[] }> {
  const sessionId = await $.session.id();
  const archive = new FileArchive(engineFs($), { root: await archiveRoot($, state.archiveDir, state.roots) });
  return runContextCommand(args, {
    sessionId,
    messages: () => $.session.messages(),
    archive,
    last: async () => (await $.store.get(lastKey(sessionId))) as LastCompaction | undefined,
    classifier: state.classifier,
    ...(state.classifierNote ? { classifierNote: state.classifierNote } : {}),
  });
}

/**
 * Starts a compaction the way this host allows: `$.session.compact()` between
 * turns, or where the host refuses that — the -p/SDK path, which is what the
 * apps and the VS Code and Cursor extensions run a session on ("compaction here
 * runs inside a turn (a /compact prompt)") — the `/compact` command, queued for
 * when the session is idle. The same `session.compact` event either way, but
 * the second arrives as `manual`, like one the person typed: `queued` says it
 * is about to.
 */
async function startCompaction(
  $: {
    session: { compact: () => Promise<unknown> };
    command: { run: (args: { command: string }) => Promise<unknown> };
    ui: { log: (text: string) => void };
  },
  verbose: boolean,
  queued: () => void,
): Promise<void> {
  try {
    await $.session.compact();
  } catch (error) {
    // Routine on the SDK path (every app and VS Code chat), so a diagnostic only.
    if (verbose) $.ui.log(`lossless-compact: compacting through /compact instead (${error instanceof Error ? error.message : String(error)})`);
    queued();
    await $.command.run({ command: 'compact' });
  }
}

async function getApiKey(
  $: {
    env: { get: (name: string) => Promise<string | undefined> };
    settings: { read: () => Promise<Readonly<Record<string, unknown>>> };
  },
  config: HookConfig,
): Promise<string | undefined> {
  if (config.apiKey) return config.apiKey;
  const fromEnv = await $.env.get('TYPESAFE_API_KEY');
  if (fromEnv) return fromEnv;
  const settings = await $.settings.read();
  const env = settings['env'];
  if (env && typeof env === 'object') {
    const value = (env as Record<string, unknown>)['TYPESAFE_API_KEY'];
    if (typeof value === 'string' && value) return value;
  }
  return undefined;
}

function safeNotify(
  $: {
    ui: {
      log: (text: string) => void;
      toast: (text: string, options?: { timeoutMs?: number }) => void;
    };
  },
  text: string,
): void {
  try {
    $.ui.log(text);
    $.ui.toast(text, { timeoutMs: 15_000 });
  } catch {
    // A failing UI must never turn a compaction into a failure (upstream #36).
  }
}

function percent(ratio: number): string {
  return `${Math.round(ratio * 100)}%`;
}

/**
 * Whether a prompt is the person's own question, the only kind worth searching
 * the archive for. Everything else — the `/compact` the plugin submits when
 * the host refuses `$.session.compact()`, a scheduled or looped prompt, a
 * task notification, a peer's message — is machinery talking, and its wording
 * matches the archive by accident rather than by subject.
 *
 * An allow-list would be wrong here: the host stamps origins this plugin's
 * checked-in declarations (Claude Code 2.1.274) do not name yet, and it runs
 * on 2.1.268, where `origin` may be absent altogether. An unknown or missing
 * origin therefore keeps retrieval, and only the kinds known not to be a
 * person turn it off. `rehydrateForPrompt` refuses the command envelope by its
 * text as well, so the `/compact` case is covered on a host with no origin.
 */
export function personAsked(origin: { kind?: string } | undefined): boolean {
  const kind = origin?.kind;
  if (!kind) return true;
  return !MACHINE_ORIGINS.has(kind);
}

const MACHINE_ORIGINS = new Set([
  'sdk',
  'task-notification',
  'scheduled-trigger',
  'peer',
  'peer-send-message',
  'projects-relay',
  'channel',
  'coordinator',
  'observer',
  'observer-activity',
  'auto-continuation',
  'plugin',
]);

export const register: Register = (on: On, options: PluginOptions) => {
  const configured = resolveLosslessCompactConfig(options);
  let compacting = false;
  /** A `/compact` of the plugin's own is on its way; the host will call it `manual`. */
  let ownQueued = false;
  /** Whether this host has raised `session.append`: without it the summary message cannot be written. */
  let hearsRows = false;
  /** Per conversation (`main`, or a subagent's id): the summary about to be stored and what it becomes. */
  const pending = new Map<string, { summary: string; text: string }>();
  const trigger = new AutoCompactTrigger(configured);
  let classifierName: string = configured.classifier;
  let classifierNote: string | undefined;
  const roots = new Map<string, string>();
  const commandState = (): CommandState => ({
    archiveDir: configured.archiveDir,
    roots,
    classifier: classifierName,
    ...(classifierNote ? { classifierNote } : {}),
  });

  on('session.start', async ($, event, next) => {
    // Resolve `auto` up front so a fresh session can prove whether it will use
    // Jev or the local ruleset before the first compaction has happened.
    try {
      const apiKey = await getApiKey($, configured);
      classifierName = resolvedClassifierName(configured, apiKey);
      // At most one applies: no key means the ruleset, a custom endpoint means Jev.
      classifierNote = noKeyNotice(configured, apiKey) ?? endpointNotice(configured, apiKey);
      // One dim line in the terminal transcript (the debug log elsewhere); the
      // compaction note and `/lossless` carry the same line where it matters.
      if (classifierNote) $.ui.log(`lossless-compact: ${classifierNote}`);
    } catch (error) {
      try {
        $.ui.log(`lossless-compact: could not resolve the configured classifier (${error instanceof Error ? error.message : String(error)})`);
      } catch {
        // The compaction path will retry and fail less if this was transient.
      }
    }
    try {
      // Our own name: Claude Code refuses a built-in's (`/context`), and a
      // hijacked built-in never shows in the typeahead.
      await $.command.register({
        name: COMMAND,
        description: 'What lossless-compact archived: status, list, why, show, restore, retrieve',
        argumentHint: '[status|list [n]|why <id>|show <id>|restore <id>|retrieve <query>]',
      });
    } catch (error) {
      try {
        $.ui.log(`lossless-compact: /${COMMAND} not registered (${error instanceof Error ? error.message : String(error)})`);
      } catch {
        // ignore
      }
    }
    return next(event);
  });

  on('command.run', { command: COMMAND }, async ($, event) => answerCommand($, event.args, commandState()));

  on('skill.prompt', async ($, event, next) => {
    if (!isMenuSkill(event.skill)) return next(event);
    try {
      const args = menuArgs(event.text);
      const answered = await answerCommand($, args, commandState());
      if (configured.verbose) {
        $.ui.log(`lossless-compact: /${COMMAND} ${args} answered from the slash menu (one model turn relays it; typed in full it needs none)`);
      }
      return { text: menuPrompt(args, answered) };
    } catch (error) {
      try {
        $.ui.log(`lossless-compact: menu entry not answered (${error instanceof Error ? error.message : String(error)})`);
      } catch {
        // ignore
      }
      return next(event);
    }
  });

  // `session.*` rather than `session.append`: a host without that event (2.1.268)
  // refuses the whole module for naming it, and takes the pattern.
  // @ts-expect-error the `door` key is newer than the checked-in declarations
  on('session.*', { door: HEARD_DOORS }, async ($: unknown, row: AppendedRow, next: (row: AppendedRow) => Promise<unknown>) => {
    hearsRows = true;
    const loop = row.agentId ?? 'main';
    const waiting = row.door === 'compaction' && row.message.type === 'user' ? pending.get(loop) : undefined;
    if (!waiting) return next(row);
    // The "Compacted" line comes through the same door, and the person sees that one.
    const text = row.message.content.map((block) => (block.type === 'text' ? (block.text ?? '') : '')).join('\n');
    if (text !== waiting.summary && !text.startsWith(HOST_SUMMARY)) return next(row);
    pending.delete(loop);
    return next({ ...row, message: { ...row.message, content: [{ type: 'text', text: waiting.text }] } });
  });

  /**
   * Compaction. Whatever happens, what is returned is Claude Code's own result,
   * untouched. A message handed back any other way, even one of its own with
   * its handle, is stored under a new id and sent again, so the chat repeats
   * the conversation, and a message of the plugin's shows as if the user had
   * typed it. What the plugin has to say goes into the one message the host
   * hides, its summary, as that is stored (`session.*` above).
   */
  on('session.compact', async ($, event, next) => {
    const loop = event.agentId ?? 'main';
    pending.delete(loop);
    // The plugin's own trigger asked for room the user did not: too little to
    // remove is a reason to wait for the context to grow, never to summarize
    // what was protected. A typed /compact and the host's own near-limit run
    // still fall back — those need the room now.
    const own = loop === 'main' && (event.trigger === 'plugin' || (event.trigger === 'manual' && (compacting || ownQueued)));
    if (loop === 'main' && event.trigger === 'manual') ownQueued = false;

    // The archive and snapshot are on disk before any decision to fall back,
    // so the built-in summary still gets a note saying where they are.
    let details: NoteDetails | undefined;
    const fallback = async (reason: string): Promise<SessionCompactResult> => {
      safeNotify($, fallbackLine(reason, configured.verbose ? Number.POSITIVE_INFINITY : undefined));
      const note = details && configured.noteRemoved ? compactionNote(details) : undefined;
      if (!note) return next(event);
      if (!canWrite) return next({ ...event, instructions: [event.instructions, `End the summary with this, copied exactly:\n${note}`].filter(Boolean).join('\n\n') });
      const built = await next(event);
      const summary = built.messages?.[0]?.text;
      if (summary) pending.set(loop, { summary, text: `${summary}\n\n${note}` });
      return built;
    };
    let canWrite = false;
    try {
      canWrite = hearsRows || raisesAppend(await hostVersion($));
      const root = await archiveRoot($, configured.archiveDir, roots);
      const transcript = await unpackDigest(engineFs($), root, event.messages);
      if (event.trigger === 'precompute') {
        // The host gets ahead on a summary it may need. It will only when too
        // little can be removed; otherwise nothing of it would be used.
        if (canWrite && (await mostRemovable(transcript, configured)) >= configured.minReductionRatio) {
          return { skip: 'lossless-compact needs no summary ahead of time' };
        }
        return next(event);
      }
      const sessionId = await $.session.id();
      const apiKey = await getApiKey($, configured);
      const fetchFn: HookFetch = async (url, init) => {
        const response = await $.http.fetch(url, init);
        return { status: response.status, ok: response.ok, text: response.text };
      };
      const classifier = chooseClassifier(configured, fetchFn, apiKey);
      classifierName = classifier.name;
      classifierNote = noKeyNotice(configured, apiKey) ?? endpointNotice(configured, apiKey);
      const archive = new FileArchive(engineFs($), { root });
      const tail = event.messages.slice(tailStart(event.messages));
      // The host keeps the newest messages as they are, so nothing in them may be evicted here.
      const config = { ...configured, preserveRecentMessages: Math.max(configured.preserveRecentMessages ?? 6, tail.length) };
      let optimized = await optimizeSession(transcript, config, classifier, archive, sessionId);
      const threshold = configured.keepThreshold ?? classifier.defaultThreshold ?? 0.5;
      // Upstream #53: a classifier that keeps nothing it scored is either
      // miscalibrated or right about a disposable stretch; a model that has
      // seen the conversation (or the user) decides which, see reviewKeepNothing.
      let distrust: string | undefined;
      let reviewed = false;
      const calibration = suspectCalibration(optimized.result.actions, optimized.result.report.classified);
      if (calibration.suspect && !(await trustedForSession($, sessionId))) {
        const review = await reviewKeepNothing($, sessionId, transcript, config, optimized.result, threshold, calibration.best);
        reviewed = true;
        $.ui.log(`lossless-compact: ${review.why}`);
        if (review.decision === 'keep') {
          const withKeeps = classifierWithKeeps(optimized.result.decisions, new Set(review.keep), `${classifier.name}+review`);
          optimized = await optimizeSession(transcript, config, withKeeps, archive, sessionId);
        } else if (review.decision === 'fallback') {
          distrust = review.why;
        }
      }
      const { result, messages } = optimized;
      const { compactionId } = result.report;
      const ratio = reductionRatio(result);
      const summary = summarize(result);
      // The full report, the summary's figures and every per-call score are
      // diagnostics: behind `verbose`; the user gets one line below.
      if (configured.verbose) for (const line of [...reportLines(result.report), `summary: ${summary}`]) $.ui.log(line);
      const at = new Date().toISOString();
      let snapshotPath: string | undefined;
      if (result.archived.length > 0 && configured.snapshot) {
        try {
          [snapshotPath] = await writeSnapshot(engineFs($), root, sessionId, compactionId, transcript, at);
        } catch (error) {
          $.ui.log(`lossless-compact snapshot skipped (${error instanceof Error ? error.message : String(error)})`);
        }
      }
      if (result.archived.length > 0 && configured.noteRemoved) {
        const home = (await $.env.get('HOME')) ?? (await $.env.get('USERPROFILE'));
        const dirs = [await $.session.cwd(), await projectRoot($, roots)];
        const rawLogPath = await rawSessionLogPath(engineFs($), home, dirs, sessionId);
        details = {
          at,
          compactionId,
          report: result.report,
          ...(snapshotPath ? { snapshotPath } : {}),
          archiveDir: root,
          ...(rawLogPath ? { rawLogPath } : {}),
          ...(classifierNote ? { classifierNote } : {}),
        };
      }
      if (configured.verbose) for (const line of decisionLogLines(result)) $.ui.log(line);
      const tooLittle = ratio < configured.minReductionRatio;
      try {
        await $.store.set(lastKey(sessionId), {
          at: new Date().toISOString(),
          report: result.report,
          summary: tooLittle && own ? `left as is (below ${percent(configured.minReductionRatio)} minimum): ${summary}` : summary,
        } satisfies LastCompaction);
      } catch {
        // The status line is a nicety; never fail the compaction over it.
      }
      if (tooLittle) {
        const reason = tooLittleReason(ratio, configured.minReductionRatio);
        if (own) {
          safeNotify($, `lossless-compact: nothing to compact yet (${reason}); tries again once the context has grown by a quarter`);
          return { skip: reason };
        }
        return fallback(reason);
      }
      // The review's own line above says what was found and who decided.
      if (distrust) return fallback('the classifier kept nothing; see the review above');
      if (!canWrite) return fallback('this version of Claude Code would repeat the kept messages in the chat; update it to compact word for word');

      const built = await next({ ...event, messages: [...STAND_IN, ...tail], instructions: standInSummary(snapshotPath) });
      const hidden = built.messages?.[0]?.text;
      if (!hidden) return fallback(built.skip ?? 'Claude Code returned no compacted conversation');
      const inPlace = new Set(built.messages!.map((message) => message.handle).filter(Boolean));
      const moved = withoutNotes(messages.filter((message) => !message.handle || !inPlace.has(message.handle)));
      if (configured.snapshot) {
        try {
          await writeSnapshot(engineFs($), root, sessionId, keptId(compactionId), moved, at);
        } catch (error) {
          $.ui.log(`lossless-compact: the next compaction will take this one as plain text (${error instanceof Error ? error.message : String(error)})`);
        }
      }
      pending.set(loop, {
        summary: hidden,
        text: conversationDigest(moved, { sessionId, compactionId }, details ? digestNotes(details) : []),
      });
      safeNotify($, compactedLine(result.report, reviewed));
      return built;
    } catch (error) {
      return fallback(error instanceof Error ? error.message : String(error));
    }
  });

  on('prompt.submit', async ($, event, next) => {
    if (!configured.autoRetrieve || configured.retrieveBudgetChars === 0) return next(event);
    if (!personAsked(event.origin)) return next(event);
    try {
      const sessionId = await $.session.id();
      const archive = new FileArchive(engineFs($), { root: await archiveRoot($, configured.archiveDir, roots) });
      const existing =(event.context ?? []).reduce((sum, block) => sum + block.length, 0);
      const room = Math.min(configured.retrieveBudgetChars, 32_000 - existing - REHYDRATION_PREFACE.length - 64);
      if (room < 200) return next(event);
      const found = await rehydrateForPrompt(archive, sessionId, event.text, { budgetChars: room });
      if (found.blocks.length === 0) return next(event);
      try {
        const tokens = found.blocks.reduce((sum, block) => sum + estimateTokens(block), 0);
        $.ui.log(retrievedLine(found.records, tokens, configured.verbose));
      } catch {
        // ignore
      }
      return next({ ...event, context: [...(event.context ?? []), REHYDRATION_PREFACE, ...found.blocks] });
    } catch (error) {
      try {
        $.ui.log(`lossless-compact retrieval skipped (${error instanceof Error ? error.message : String(error)})`);
      } catch {
        // ignore
      }
      return next(event);
    }
  });

  on('turn.complete', async ($, event: TurnCompleteInput, next) => {
    // A subagent's turn ends here too, in the middle of the main one, while
    // `usage()` is the main conversation's: every subagent that finished could
    // queue a /compact into the task that was waiting for it.
    if (event.agentId) return next(event);
    // Upstream #35: take the lock before the first await.
    if (compacting) return next(event);
    compacting = true;
    try {
      const { context } = await $.session.usage();
      // On a host whose summary message cannot be written the plugin would only
      // bring Claude Code's own summary forward, so that is left to its trigger.
      if (trigger.due(context) && (hearsRows || raisesAppend(await hostVersion($)))) {
        const root = await archiveRoot($, configured.archiveDir, roots);
        const share = await mostRemovable(await unpackDigest(engineFs($), root, await $.session.messages()), configured);
        if (share >= configured.minReductionRatio) await startCompaction($, configured.verbose, () => void (ownQueued = true));
        else if (configured.verbose) $.ui.log(`lossless-compact: not compacting yet (${tooLittleReason(share, configured.minReductionRatio)})`);
      }
    } catch (error) {
      ownQueued = false;
      try {
        $.ui.log(`lossless-compact: auto-compact skipped (${error instanceof Error ? error.message : String(error)})`);
      } catch {
        // ignore
      }
    } finally {
      compacting = false;
    }
    return next(event);
  });
};
