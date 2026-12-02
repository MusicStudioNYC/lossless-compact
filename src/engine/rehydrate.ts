import { queryTerms } from '../archive/memory-store.js';
import type { ArchiveRecord, ArchiveStore } from '../archive/types.js';

/**
 * Automatic retrieval: before a turn, the archive is searched with the
 * prompt and the best exact records are handed to the model as
 * `<retrieved_context>` blocks. Nothing pretends the content was there all
 * along; every block names its archive id and when it was archived.
 */
export interface RehydrateOptions {
  /** Characters of retrieved content per turn. Default 2000. */
  budgetChars?: number;
  /** Least lexical relevance to consider (share of query terms found). Default 0.5. */
  minScore?: number;
  /** Most records per turn. Default 2. */
  limit?: number;
  /** Prompts shorter than this (in characters) are not searched. Default 12. */
  minPromptChars?: number;
}

/**
 * A prompt the person never wrote. Claude Code hands a slash command to the
 * model as `<command-name>/compact</command-name>` with its message and args,
 * and the plugin submits one itself when the host refuses `$.session.compact()`
 * (see `startCompaction`). The envelope's own words — command, name, compact,
 * message, args — are generic enough to score against almost anything, so
 * searching with it returns whatever the archive happens to hold. Measured
 * 2026-12-01 against this machine's archive: the `/compact` envelope pulled
 * ~5,800 characters of unrelated content into 28 of 64 sessions tried.
 */
const COMMAND_ENVELOPE = /^<command-(?:name|message|args)>/;

export interface Rehydration {
  records: ArchiveRecord[];
  blocks: string[];
  chars: number;
}

/**
 * The `maxChars` slice of `content` with the most query-term hits, aligned to
 * line boundaries: a 40k-char file read whose relevant type sits 12k in must
 * not be handed over as its first 6k chars. Distinct terms count more than
 * repeats of one term. Without terms, or when it all fits, the head.
 */
export function bestWindow(
  content: string,
  terms: ReadonlySet<string>,
  maxChars: number,
): { start: number; end: number } {
  if (content.length <= maxChars) return { start: 0, end: content.length };
  const lower = content.toLowerCase();
  const hits: { at: number; term: string }[] = [];
  for (const term of terms) {
    if (term.length < 3) continue;
    let at = lower.indexOf(term);
    for (let n = 0; at !== -1 && n < 200; n++) {
      hits.push({ at, term });
      at = lower.indexOf(term, at + term.length);
    }
  }
  if (hits.length === 0) return alignToLines(content, 0, maxChars);
  hits.sort((a, b) => a.at - b.at);
  const lead = Math.floor(maxChars * 0.25);
  let best = { start: 0, score: -1 };
  for (const hit of hits) {
    const start = Math.max(0, Math.min(hit.at - lead, content.length - maxChars));
    const end = start + maxChars;
    const seen = new Set<string>();
    let count = 0;
    for (const other of hits) {
      if (other.at < start) continue;
      if (other.at >= end) break;
      seen.add(other.term);
      count++;
    }
    const score = seen.size * 10 + Math.min(count, 50);
    if (score > best.score) best = { start, score };
  }
  return alignToLines(content, best.start, best.start + maxChars);
}

function alignToLines(content: string, start: number, end: number): { start: number; end: number } {
  // Both edges move inward, so the window never grows past what was asked.
  let from = start;
  if (from > 0 && content[from - 1] !== '\n') {
    const newline = content.indexOf('\n', from);
    if (newline !== -1 && newline - from < 200) from = newline + 1;
  }
  let to = Math.min(end, content.length);
  if (to < content.length) {
    const newline = content.lastIndexOf('\n', to);
    if (newline > from && to - newline < 200) to = newline;
  }
  return { start: from, end: to };
}

export function retrievedBlock(record: ArchiveRecord, maxChars?: number, terms?: ReadonlySet<string>): string {
  let content = record.content;
  if (maxChars !== undefined && record.content.length > maxChars) {
    const { start, end } = bestWindow(record.content, terms ?? new Set(), maxChars);
    const before = start > 0 ? `[… ${start} chars before this excerpt; /lossless show ${record.id} for all of it]\n` : '';
    const after =
      end < record.content.length
        ? `\n[… ${record.content.length - end} more chars; /lossless show ${record.id} for all of it]`
        : '';
    content = `${before}${record.content.slice(start, end)}${after}`;
  }
  const attrs = [
    `id="${record.id}"`,
    `kind="${record.kind}"`,
    record.toolName ? `tool="${record.toolName}"` : '',
    `seq="${record.seq}"`,
    `archived="${record.archivedAt}"`,
  ]
    .filter(Boolean)
    .join(' ');
  return `<retrieved_context ${attrs}>\n${content}\n</retrieved_context>`;
}

export const REHYDRATION_PREFACE =
  'lossless-compact retrieved the following exact archived content because it looks relevant to this prompt. It was removed from the active context earlier and was not continuously present; /lossless why <id> explains why, /lossless restore <id> brings back the whole record.';

/** Picks archived records for a prompt within the budget; empty when nothing is relevant enough. */
export async function rehydrateForPrompt(
  archive: ArchiveStore,
  sessionId: string,
  prompt: string,
  options: RehydrateOptions = {},
): Promise<Rehydration> {
  const budget = options.budgetChars ?? 2000;
  // 0.5 is the floor `rankRecords` gives a record that matched one of the
  // prompt's own rare words whole, and that is the whole rule: below it the
  // match is prose and coincidence. It is deliberately not higher. Measured
  // on 188 real prompts from 40 archived sessions (2026-12-01), 131 of the
  // top hits sat exactly on that floor — and so does the case this feature
  // exists for, "can't reach Postgres" finding POSTGRES_PORT=54329. Raising
  // the bar to 0.55 cut firing from 98% to 21% but took that case with it,
  // and so did requiring two rare words. Lexical score cannot tell a small
  // env dump matched on one word from a 7 KB tool result matched on one word;
  // `budgetChars` is what keeps the second from costing much.
  const minScore = options.minScore ?? 0.5;
  const limit = options.limit ?? 2;
  const text = prompt.trim();
  if (text.length < (options.minPromptChars ?? 12) || text.startsWith('/') || COMMAND_ENVELOPE.test(text)) {
    return { records: [], blocks: [], chars: 0 };
  }
  const found = await archive.search(text, { sessionId, limit: limit * 3 });
  const terms = queryTerms(text);
  const chosen: ArchiveRecord[] = [];
  const blocks: string[] = [];
  let chars = 0;
  for (const summary of found) {
    if ((summary.score ?? 0) < minScore) continue;
    if (chosen.length >= limit) break;
    const record = await archive.get(summary.id);
    if (!record) continue;
    const room = budget - chars;
    // The wrapper and the excerpt markers cost ~320 characters, so below this
    // a second record arrives as a stub of a hundred-odd characters: all
    // provenance, no content, and still a block in the prompt. Stop instead.
    if (room < 800) break;
    const block = retrievedBlock(record, Math.min(Math.max(100, room - 320), record.content.length), terms);
    chosen.push(record);
    blocks.push(block);
    chars += block.length;
  }
  return { records: chosen, blocks, chars };
}
