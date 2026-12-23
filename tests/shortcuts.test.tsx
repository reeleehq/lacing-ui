// Shortcuts and the palette run the commands that act on the selected annotation with its id.

import App from '@/App';
import { registry } from '@/commands';
import type { Tier } from '@/domain/collections';
import type { Annotation } from '@/domain/envelope';
import { eventMatches } from '@/hooks/useKeyboardShortcuts';
import { makeHandlers } from '@/mocks/handlers';
import { server } from '@/mocks/server';
import { useTransportStore } from '@/stores/transport';
import { useUiStore } from '@/stores/ui';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { getUndoOffers } from 'undo-toast';
import { afterEach, describe, expect, it, vi } from 'vitest';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

const ann = (id: string, startSeconds: number, text: string): Annotation => ({
  id,
  tier: 'words',
  reference: {
    kind: 'media',
    asset_id: 'sha256:test',
    interval: {
      start: { v: startSeconds * 24000, r: 24000 },
      end: { v: (startSeconds + 1) * 24000, r: 24000 },
    },
  },
  body: { text },
  body_schema_uri: 'annot://schema/word/v1',
  confidence: 0.4,
  provenance: {
    was_generated_by: 'user:test',
    was_attributed_to: 'test',
    was_derived_from: [],
    generated_at_time: { v: 0, r: 1 },
    activity: 'create',
  },
});
const tier = (name: string): Tier => ({ name, stereotype: 'NONE', metadata: {} });

const list = async () => (await (await fetch('/api/annotations')).json()) as Annotation[];
const ids = async () => (await list()).map((a) => a.id);

async function open(selected?: string) {
  server.use(
    ...makeHandlers({
      annotations: [ann(A, 0, 'alpha'), ann(B, 1, 'beta')],
      tiers: [tier('words'), tier('empty')],
    }),
  );
  render(<App />);
  await screen.findByRole('button', { name: /words.*alpha/ });
  if (selected) useUiStore.getState().setSelection({ kind: 'annotation', id: selected });
}

afterEach(() => {
  server.resetHandlers();
  getUndoOffers().close();
  useUiStore.getState().setSelection({ kind: 'none' });
  useUiStore.getState().setPaletteOpen(false);
  useUiStore.getState().clearPicked();
  useUiStore.getState().setNotice(null);
  useTransportStore.setState({ playhead: 0, rate: 0, playing: false });
});

describe('shortcuts on the selected annotation', () => {
  it('Delete lifts it', async () => {
    await open(A);
    fireEvent.keyDown(document.body, { key: 'Delete' });
    await waitFor(async () => expect(await ids()).toEqual([B]));
  });

  it('Shift+Backspace ripples it', async () => {
    await open(A);
    fireEvent.keyDown(document.body, { key: 'Backspace', shiftKey: true });
    await waitFor(async () => expect(await ids()).toEqual([B]));
    await waitFor(async () => expect((await list())[0]?.reference.interval?.start.v).toBe(0));
  });

  it('B blades it at the playhead, once however long the key is held', async () => {
    await open(A);
    const execute = vi.spyOn(registry, 'execute');
    useTransportStore.getState().setPlayhead(500_000);
    fireEvent.keyDown(document.body, { key: 'b' });
    fireEvent.keyDown(document.body, { key: 'b', repeat: true });
    await waitFor(async () => expect(await ids()).toHaveLength(3));
    expect(execute.mock.calls.map(([id]) => id)).toEqual(['lacing.timeline.blade']);
    execute.mockRestore();
  });

  it('say why when they cannot be done', async () => {
    await open(A);
    useTransportStore.getState().setPlayhead(5_000_000);
    fireEvent.keyDown(document.body, { key: 'b' });
    expect(await screen.findByRole('alert')).toHaveTextContent(/playhead is outside/);
  });

  it('leave a key that was handled already', async () => {
    await open(A);
    const handled = (e: Event) => e.preventDefault();
    document.body.addEventListener('keydown', handled);
    fireEvent.keyDown(document.body, { key: 'Delete' });
    document.body.removeEventListener('keydown', handled);
    await new Promise((done) => setTimeout(done, 50));
    expect(await ids()).toEqual([A, B]);
  });

  it('the reason goes when the selection changes', async () => {
    await open(A);
    useTransportStore.getState().setPlayhead(5_000_000);
    fireEvent.keyDown(document.body, { key: 'b' });
    await screen.findByRole('alert');
    useUiStore.getState().setSelection({ kind: 'annotation', id: B });
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });

  it('a held Escape does not clear the selection', async () => {
    await open(A);
    fireEvent.keyDown(document.body, { key: 'Escape', repeat: true });
    await new Promise((done) => setTimeout(done, 20));
    expect(useUiStore.getState().selection.kind).toBe('annotation');
    fireEvent.keyDown(document.body, { key: 'Escape' });
    await waitFor(() => expect(useUiStore.getState().selection.kind).toBe('none'));
  });

  it('do nothing behind the open palette', async () => {
    await open(A);
    useUiStore.getState().setPaletteOpen(true);
    const button = await screen.findByRole('button', { name: /Delete annotation/ });
    expect(fireEvent.keyDown(button, { key: 'Delete' })).toBe(true);
    fireEvent.keyDown(document.body, { key: 'Backspace', shiftKey: true });
    await new Promise((done) => setTimeout(done, 50));
    expect(await ids()).toEqual([A, B]);
  });

  it('with others picked, only the one that takes the picked ones runs', async () => {
    await open(A);
    useUiStore.getState().setPicked([B]);
    fireEvent.keyDown(document.body, { key: 'Backspace', shiftKey: true });
    fireEvent.keyDown(document.body, { key: 'X', ctrlKey: true, shiftKey: true });
    await new Promise((done) => setTimeout(done, 50));
    expect(await ids()).toEqual([A, B]);
    expect(screen.getByRole('alert')).toHaveTextContent(/one annotation at a time/);
    fireEvent.keyDown(document.body, { key: 'Delete' });
    await waitFor(async () => expect(await ids()).toEqual([A]));
  });

  it('Ctrl+Shift+A accepts and Ctrl+Shift+X rejects', async () => {
    await open(A); // jsdom is not a Mac, so Mod is Ctrl
    fireEvent.keyDown(document.body, { key: 'A', ctrlKey: true, shiftKey: true });
    await waitFor(async () => expect((await list()).find((a) => a.id === A)?.confidence).toBe(1));
    fireEvent.keyDown(document.body, { key: 'X', ctrlKey: true, shiftKey: true });
    await waitFor(async () => expect(await ids()).toEqual([B]));
  });

  it('do nothing without a selected annotation', async () => {
    await open();
    expect(fireEvent.keyDown(document.body, { key: 'Delete' })).toBe(true); // left to the browser
    await new Promise((done) => setTimeout(done, 50));
    expect(await ids()).toEqual([A, B]);
  });
});

describe('eventMatches', () => {
  const press = (key: string, init: KeyboardEventInit = {}) =>
    new KeyboardEvent('keydown', { key, ...init });

  it('takes Mod as Cmd on a Mac and Ctrl elsewhere, and only that one', () => {
    const k = { key: 'A', meta: true, shift: true };
    const cmd = press('A', { metaKey: true, shiftKey: true });
    const ctrl = press('A', { ctrlKey: true, shiftKey: true });
    expect([eventMatches(cmd, k, true), eventMatches(ctrl, k, true)]).toEqual([true, false]);
    expect([eventMatches(cmd, k, false), eventMatches(ctrl, k, false)]).toEqual([false, true]);
  });

  it('leaves a plain key alone when a modifier is held', () => {
    for (const mac of [true, false]) {
      expect(eventMatches(press('b'), { key: 'B' }, mac)).toBe(true);
      for (const init of [
        { ctrlKey: true },
        { metaKey: true },
        { altKey: true },
        { shiftKey: true },
      ])
        expect(eventMatches(press('b', init), { key: 'B' }, mac)).toBe(false);
    }
  });
});

describe('the palette', () => {
  const openPalette = async () => {
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: /commands/i }));
    const palette = within(await screen.findByRole('dialog', { name: /palette/i }));
    const find = async (query: string, name: RegExp) => {
      const box = palette.getByPlaceholderText(/search commands/i);
      await user.clear(box);
      await user.type(box, query);
      return palette.getByRole('button', { name });
    };
    return { user, palette, find };
  };

  it('runs a command that needs only the selected id, and greys out one that needs more', async () => {
    await open(A);
    const { user, palette, find } = await openPalette();
    // Listed as soon as it opens, before anything is typed.
    expect(palette.getByRole('button', { name: /Delete annotation/ })).toBeEnabled();
    expect(await find('update', /Update annotation/)).toBeDisabled();
    expect(await find('create', /Create annotation/)).toBeDisabled();
    expect(await find('select', /Select annotation/)).toBeDisabled();
    await user.click(await find('lift', /Lift/));
    await waitFor(async () => expect(await ids()).toEqual([B]));
  });

  it('says why when a command fails', async () => {
    await open();
    useUiStore.getState().setSelection({ kind: 'tier', name: 'words' }); // in use
    const { user, find } = await openPalette();
    await user.click(await find('tier', /Delete tier/));
    expect(await screen.findByRole('alert')).toHaveTextContent(/Delete tier: .+/);
  });

  it('does the same for the selected tier', async () => {
    await open();
    useUiStore.getState().setSelection({ kind: 'tier', name: 'empty' });
    const { find } = await openPalette();
    expect(await find('tier', /Delete tier/)).toBeEnabled();
    expect(await find('tier', /Rename tier/)).toBeDisabled();
  });
});
