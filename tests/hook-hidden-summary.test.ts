import type { SessionMessage } from 'claude-code';
import { describe, expect, it } from 'vitest';
import { raisesAppend } from '../hooks/lossless-compact.ts';
import { digestIds } from '../src/engine/digest.js';
import { plugin, transcript } from './plugin-host.js';

/** Enough new work after a compaction for another one to be worth it. */
function moreReads(from: number): SessionMessage[] {
  return transcript()
    .slice(1)
    .map((message) => ({
      ...message,
      toolUses: message.toolUses.map((use) => ({ ...use, tool_use_id: `${use.tool_use_id}-${from}` })),
      ...(message.toolResults ? { toolResults: message.toolResults.map((r) => ({ ...r, tool_use_id: `${r.tool_use_id}-${from}` })) } : {}),
    }));
}

/** A session whose every tool result is too recent to remove. */
const small = (): SessionMessage[] => [
  { role: 'user', text: 'Say hi.', toolUses: [] },
  { role: 'assistant', text: 'hi', toolUses: [] },
  { role: 'user', text: 'Again.', toolUses: [] },
  { role: 'assistant', text: 'hi again', toolUses: [] },
];

describe('a compaction adds nothing to the chat', () => {
  it('returns Claude Code’s own result untouched, and puts the conversation in its hidden summary', async () => {
    const host = plugin({});
    const { result, built, after, shown } = await host.compact(transcript());
    // The same object: any rebuilt message is stored, sent and drawn again.
    expect(result).toBe(built);
    expect(after).toHaveLength(3);
    expect(digestIds(after[0]!.text)?.sessionId).toBe('sess-1');
    expect(after[0]!.text).toContain('Tidy up the docs folder.');
    expect(after[0]!.text).toContain('12 tool interactions');
    expect(after[0]!.text).not.toContain('core wrote this');
    // What the host kept in place is not said twice.
    expect(after.slice(1).map((m) => m.text)).toEqual(['next step 3', 'done 3']);
    expect(after[0]!.text).toContain('done 2');
    expect(after[0]!.text).not.toContain('next step 3');
    // The one line the person does see stays what it was.
    expect(shown).toBe('<local-command-stdout>Compacted </local-command-stdout>');
  });

  it('asks for no summary, and names the snapshot in case the text never arrives', async () => {
    const host = plugin({});
    await host.compact(transcript());
    expect(host.asked).toHaveLength(1);
    expect(host.asked[0]!.messages).toHaveLength(6);
    expect(host.asked[0]!.instructions).toMatch(/^Do not summarize\..*\/proj\/\.lossless-compact\/snapshots\/sess-1\/c_\w+\.json/);
  });

  it('after a fallback the note goes under the summary, in the same hidden message', async () => {
    const host = plugin({ minReductionRatio: 1 });
    const { result, built, after } = await host.compact(transcript());
    expect(result).toBe(built);
    expect(after).toHaveLength(3);
    expect(after[0]!.text).toMatch(/core wrote this\.\n\n\[lossless-compact\] This conversation was compacted/);
    expect(host.logs.at(-1)).toContain("used Claude's built-in summary instead");
  });

  it('leaves the summary alone when nothing was archived or notes are off', async () => {
    const nothing = await plugin({}).compact(small());
    expect(nothing.after[0]!.text).not.toContain('[lossless-compact]');
    const off = await plugin({ minReductionRatio: 1, noteRemoved: false }).compact(transcript());
    expect(off.after[0]!.text).not.toContain('[lossless-compact]');
  });

  it('falls back to a full summary, with the note, when the quick one is refused', async () => {
    const host = plugin({}, { version: '2.1.358', refusesStandIn: true });
    const { after } = await host.compact(transcript());
    expect(host.asked).toHaveLength(2);
    expect(host.asked[1]!.messages.length).toBeGreaterThan(20);
    expect(after[0]!.text).toMatch(/core wrote this\.\n\n\[lossless-compact\] This conversation was compacted/);
  });
});

describe('compacting a compacted conversation', () => {
  it('starts from the messages again, so nothing nests and what was kept can still go', async () => {
    const host = plugin({});
    const first = await host.compact(transcript());
    const second = await host.compact([...first.after, ...moreReads(1)]);
    const text = second.after[0]!.text;
    expect(text.split('[lossless-compact] Conversation so far')).toHaveLength(2);
    expect(digestIds(text)?.compactionId).toMatch(/^c_/);
    expect(text.split('Tidy up the docs folder.')).toHaveLength(2);
    expect(text).toMatch(/#1\] user ---\nTidy up the docs folder\./);
  });

  it('keeps the earlier text whole when its copy on disk is gone', async () => {
    const host = plugin({});
    const first = await host.compact(transcript());
    for (const path of host.files.keys()) if (path.includes('.kept')) host.files.delete(path);
    const second = await host.compact([...first.after, ...moreReads(1)]);
    expect(second.after[0]!.text).toContain('earlier conversation, word for word ---');
    expect(second.after[0]!.text).toContain('Tidy up the docs folder.');
  });
});

describe('whose compaction it is', () => {
  it('a subagent’s text goes to the subagent, never to the main conversation', async () => {
    const host = plugin({});
    const main = host.user('compaction', 'This session is being continued from a previous conversation: main');
    const pendingFor = await host.run('session.compact', { trigger: 'auto', agentId: 'a1', messages: transcript() }, async (e) => ({
      messages: [{ role: 'user', text: 'This session is being continued from a previous conversation: sub', toolUses: [] }, ...(e as { messages: SessionMessage[] }).messages.slice(-2)],
    }));
    expect(pendingFor).toBeTruthy();
    expect(await host.append(main)).toBe(main.message.content[0]!.text);
    expect(await host.append(host.user('compaction', 'This session is being continued from a previous conversation: sub', 'a1'))).toContain('Tidy up the docs folder.');
  });

  it('waits for the summary itself: a line the person sees is never replaced', async () => {
    const host = plugin({});
    const summary = 'This session is being continued from a previous conversation: it';
    await host.run('session.compact', { trigger: 'manual', messages: transcript() }, async (e) => ({
      messages: [{ role: 'user', text: summary, toolUses: [] }, ...(e as { messages: SessionMessage[] }).messages.slice(-2)],
    }));
    expect(await host.append(host.user('compaction', '<local-command-stdout>Compacted </local-command-stdout>'))).toBe(
      '<local-command-stdout>Compacted </local-command-stdout>',
    );
    expect(await host.append(host.user('prompt', summary))).toBe(summary);
    expect(await host.append(host.user('compaction', summary))).toContain('Tidy up the docs folder.');
    // Once only: a later summary is somebody else's.
    expect(await host.append(host.user('compaction', summary))).toBe(summary);
  });

  it('a subagent finishing never compacts the conversation that waits for it', async () => {
    const host = plugin({}, { version: '2.1.358', tokens: 500_000 });
    host.setLive(transcript());
    await host.run('turn.complete', { agentId: 'a1' }, async () => ({}));
    expect(host.commands).toEqual([]);
    await host.run('turn.complete', {}, async () => ({}));
    expect(host.commands).toEqual(['compact']);
  });

  it('does not start a compaction that could remove too little', async () => {
    const host = plugin({}, { version: '2.1.358', tokens: 500_000 });
    host.setLive(small());
    await host.run('turn.complete', {}, async () => ({}));
    expect(host.commands).toEqual([]);
  });

  it('its own queued /compact skips rather than summarize; one the person types does not', async () => {
    const host = plugin({ minReductionRatio: 0.5 }, { version: '2.1.358', tokens: 500_000 });
    host.setLive(transcript());
    await host.run('turn.complete', {}, async () => ({}));
    expect(host.commands).toEqual(['compact']);
    // By the time it runs the turn is long over, and the host calls it `manual`.
    expect((await host.compact(small())).result.skip).toContain('removable');
    expect((await host.compact(small())).result.messages).toBeDefined();
  });

  it('takes no summary ahead of time unless it would be used', async () => {
    const host = plugin({});
    expect((await host.compact(transcript(), { trigger: 'precompute' })).result.skip).toBeTruthy();
    expect((await host.compact(small(), { trigger: 'precompute' })).result.messages).toBeDefined();
    expect(host.logs).toEqual([]);
  });
});

describe('a Claude Code without session.append (2.1.268)', () => {
  it('uses the built-in summary, asks it to name the files, and repeats nothing', async () => {
    const host = plugin({}, {});
    const { result, built, after } = await host.compact(transcript(), { instructions: 'Keep the plan.' });
    expect(result).toBe(built);
    expect(after).toHaveLength(3);
    expect(host.asked[0]!.messages.length).toBeGreaterThan(20);
    expect(host.asked[0]!.instructions).toMatch(/^Keep the plan\.\n\nEnd the summary with this, copied exactly:\n\[lossless-compact\]/);
    expect(host.logs[0]).toContain('update it to compact word for word');
  });

  it('leaves the moment to Claude Code, since only a summary would come of it', async () => {
    const host = plugin({}, { tokens: 500_000 });
    host.setLive(transcript());
    await host.run('turn.complete', {}, async () => ({}));
    expect(host.commands).toEqual([]);
  });

  it('is told apart by the version, or by the event itself on a release in between', async () => {
    expect(raisesAppend('2.1.358')).toBe(true);
    expect(raisesAppend('2.1.354')).toBe(true);
    expect(raisesAppend('2.2.0')).toBe(true);
    expect(raisesAppend('2.1.360-dev.20260920')).toBe(true);
    expect(raisesAppend('2.1.300')).toBe(false);
    expect(raisesAppend('')).toBe(false);
    const between = plugin({}, { version: '2.1.300' });
    await between.append(between.user('prompt', 'hello'));
    expect(digestIds((await between.compact(transcript())).after[0]!.text)).toBeDefined();
  });

  it('never names the event, which would stop the whole module loading there', () => {
    const { handlers } = plugin({});
    expect([...handlers.keys()]).toContain('session.*');
    expect([...handlers.keys()]).not.toContain('session.append');
  });
});
