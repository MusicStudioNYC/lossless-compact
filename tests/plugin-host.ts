import type { On, SessionMessage } from 'claude-code';
import { register } from '../hooks/lossless-compact.ts';

type Handler = (...args: unknown[]) => Promise<unknown>;

/** The words Claude Code opens its summary row with, and puts back when a hook replaces the row's text. */
export const PREFACE =
  'This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\n<system-reminder>\n<tools-used-before-summary>Read</tools-used-before-summary>\n</system-reminder>\n';

/** A row as `session.append` raises it. */
type Row = { door: string; agentId?: string; message: { type: string; content: { type: string; text: string }[] } };

type Compacted = { skip?: string; messages?: SessionMessage[] };

export interface HostOptions {
  /** Claude Code's version; undefined for a release without `$.session.version` or `session.append` (2.1.268). */
  version?: string | undefined;
  /** Makes core's compaction of a stand-in (a lossless compaction) fail. */
  refusesStandIn?: boolean;
  /** Live context in tokens, for the `turn.complete` trigger. */
  tokens?: number;
}

/**
 * Registers the plugin against a recorder and a fake host; what it logs and
 * toasts is collected. `compact` plays Claude Code: core's summary and the last
 * two messages in place, then the rows a compaction stores, each through
 * `session.append`.
 */
export function plugin(options: Record<string, unknown>, host: HostOptions = { version: '2.1.358' }) {
  const handlers = new Map<string, Handler>();
  const on = ((name: string, a: unknown, b?: unknown) => {
    handlers.set(name, (b ?? a) as Handler);
  }) as unknown as On;
  register(on, { classifier: 'ruleset', ...options });
  const files = new Map<string, string>();
  const logs: string[] = [];
  const toasts: string[] = [];
  const commands: string[] = [];
  let live: readonly SessionMessage[] = [];
  const $ = {
    // repo() as well: without it the archive root logs "git root unknown", a line the real host never draws.
    session: {
      id: async () => 'sess-1',
      cwd: async () => '/proj',
      repo: async () => ({ root: '/proj' }),
      messages: async () => live.map(({ handle: _handle, ...message }) => message),
      usage: async () => ({ context: { tokens: host.tokens ?? 0 } }),
      // The app and SDK path: the host only compacts from a /compact prompt.
      compact: async () => {
        throw new Error('not available in a headless session');
      },
      ...(host.version ? { version: async () => ({ version: host.version }) } : {}),
    },
    command: {
      register: async () => {},
      run: async ({ command }: { command: string }) => {
        commands.push(command);
      },
    },
    env: { get: async () => undefined },
    settings: { read: async () => ({}) },
    http: {
      fetch: async () => {
        throw new Error('no network in tests');
      },
    },
    fs: {
      read: async (path: string) => {
        const text = files.get(path);
        if (text === undefined) throw new Error(`ENOENT ${path}`);
        return text;
      },
      write: async (path: string, text: string) => {
        files.set(path, text);
      },
      exists: async (path: string) => files.has(path) || [...files.keys()].some((key) => key.startsWith(`${path}/`)),
      list: async (dir: string) => {
        const names = new Set<string>();
        for (const key of files.keys()) if (key.startsWith(`${dir}/`)) names.add(key.slice(dir.length + 1).split('/')[0]!);
        return [...names].map((name) => ({ name }));
      },
    },
    // Trusted for the session, so a keep-nothing run does not stop to ask.
    store: { get: async (key: string) => key.startsWith('lossless-compact:trust:'), set: async () => {} },
    ui: {
      log: (text: string) => logs.push(text),
      toast: (text: string) => toasts.push(text),
      ask: async () => {
        throw new Error('headless');
      },
    },
    model: {
      fork: async () => null,
      complete: async () => {
        throw new Error('no model');
      },
    },
  };
  const run = (name: string, event: unknown, next: (e: unknown) => Promise<unknown>) => handlers.get(name)!($, event, next);
  /** What core was asked to compact, per call. */
  const asked: { messages: SessionMessage[]; instructions?: string }[] = [];
  const core = async (event: unknown): Promise<Compacted> => {
    const { messages, instructions } = event as { messages: SessionMessage[]; instructions?: string };
    asked.push({ messages, ...(instructions ? { instructions } : {}) });
    if (host.refusesStandIn && instructions?.startsWith('Do not summarize')) throw new Error('Not enough messages to compact.');
    return { messages: [{ role: 'user', text: `${PREFACE}Summary: core wrote this.`, toolUses: [], handle: `s${asked.length}` }, ...messages.slice(-2)] };
  };
  /** Stores one row; resolves to its text as kept. */
  const append = async (row: Row): Promise<string> => {
    const kept = host.version ? ((await run('session.*', row, async (stored) => stored)) as Row) : row;
    const text = kept.message.content[0]!.text;
    return kept !== row && row.door === 'compaction' && !text.startsWith(PREFACE.slice(0, 40)) ? PREFACE + text : text;
  };
  const user = (door: string, text: string, agentId?: string): Row => ({
    door,
    ...(agentId ? { agentId } : {}),
    message: { type: 'user', content: [{ type: 'text', text }] },
  });
  /**
   * One compaction, as the host runs it. `result` is what the hook answered,
   * `after` the conversation from then on, `shown` the text of the "Compacted"
   * line the person sees.
   */
  const compact = async (messages: readonly SessionMessage[], event: { trigger?: string; agentId?: string; instructions?: string } = {}) => {
    const given = messages.map((message, i) => ({ ...message, handle: message.handle ?? `h${i}` }));
    live = given;
    let built: Compacted | undefined;
    const result = (await run('session.compact', { trigger: 'manual', ...event, messages: given }, async (e) => (built = await core(e)))) as Compacted;
    if (!result.messages) return { result, built, after: given, shown: '' };
    const summary = await append(user('compaction', result.messages[0]!.text, event.agentId));
    const shown = await append(user('compaction', '<local-command-stdout>Compacted </local-command-stdout>', event.agentId));
    const after: SessionMessage[] = [{ role: 'user', text: summary, toolUses: [] }, ...result.messages.slice(1)];
    return { result, built, after, shown };
  };
  const setLive = (messages: readonly SessionMessage[]): void => void (live = messages);
  return { run, compact, append, user, setLive, logs, toasts, commands, asked, files, handlers };
}

/** A session that read many big, unrelated files long ago: plenty to archive. */
export function transcript(): SessionMessage[] {
  const messages: SessionMessage[] = [{ role: 'user', text: 'Tidy up the docs folder.', toolUses: [] }];
  for (let i = 0; i < 12; i++) {
    const id = `r${i}`;
    messages.push({ role: 'assistant', text: '', toolUses: [{ tool_use_id: id, tool: 'Read', input: { file_path: `docs/page-${i}.md` } }] });
    messages.push({
      role: 'user',
      text: '',
      toolUses: [],
      toolResults: [{ tool_use_id: id, text: `# Page ${i}\n${`lorem ipsum dolor sit amet ${i} `.repeat(400)}`, isError: false }],
    });
  }
  for (let i = 0; i < 4; i++) {
    messages.push({ role: 'user', text: `next step ${i}`, toolUses: [] });
    messages.push({ role: 'assistant', text: `done ${i}`, toolUses: [] });
  }
  return messages;
}
