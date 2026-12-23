// What a command writes shows everywhere without a reload: in the lists, the timeline and the Inspector.

import App from '@/App';
import { registry } from '@/commands';
import type { Tier } from '@/domain/collections';
import type { Annotation } from '@/domain/envelope';
import { makeHandlers } from '@/mocks/handlers';
import { server } from '@/mocks/server';
import { useTransportStore } from '@/stores/transport';
import { useUiStore } from '@/stores/ui';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse, delay } from 'msw';
import { getUndoOffers } from 'undo-toast';
import { afterEach, describe, expect, it } from 'vitest';

const A = '55555555-5555-4555-8555-555555555555';
const tier = (name: string): Tier => ({ name, stereotype: 'NONE', metadata: {} });
const ann = (id: string, text: string): Annotation => ({
  id,
  tier: 'words',
  reference: {
    kind: 'media',
    asset_id: 'sha256:test',
    interval: { start: { v: 0, r: 24000 }, end: { v: 24000, r: 24000 } },
  },
  body: { text },
  body_schema_uri: 'annot://schema/word/v1',
  provenance: {
    was_generated_by: 'user:test',
    was_attributed_to: 'test',
    was_derived_from: [],
    generated_at_time: { v: 0, r: 1 },
    activity: 'create',
  },
});

afterEach(() => {
  server.resetHandlers();
  getUndoOffers().close();
  useUiStore.getState().setSelection({ kind: 'none' });
  useTransportStore.setState({ playhead: 0, rate: 0, playing: false });
});

async function open() {
  server.use(...makeHandlers({ annotations: [ann(A, 'alpha')], tiers: [tier('words')] }));
  render(<App />);
  const list = within(await screen.findByRole('list', { name: 'Annotation list' }));
  await list.findByRole('button', { name: /alpha/ });
  const tiers = within(screen.getByRole('list', { name: 'Tier list' }));
  const run = (id: string, params?: unknown) => registry.execute(id, params, { source: 'test' });
  return { list, tiers, run };
}

describe('after a command that writes', () => {
  it('a new tier shows in the tier list and as a timeline row', async () => {
    const { tiers, run } = await open();
    await run('lacing.tiers.create', { name: 'phonemes', stereotype: 'NONE' });
    expect(await tiers.findByRole('button', { name: /phonemes/ })).toBeInTheDocument();
    expect(screen.getAllByRole('row')).toHaveLength(2);
  });

  it('a blade shows both halves', async () => {
    const { list, run } = await open();
    useUiStore.getState().setSelection({ kind: 'annotation', id: A });
    useTransportStore.getState().setPlayhead(500_000);
    await run('lacing.timeline.blade', { id: A });
    await waitFor(() => expect(list.getAllByRole('button', { name: /alpha/ })).toHaveLength(2));
  });

  it('an accepted suggestion shows in the Inspector, and an edit being typed stays', async () => {
    const { run } = await open();
    const user = userEvent.setup();
    useUiStore.getState().setSelection({ kind: 'annotation', id: A });
    const inspector = within(screen.getByRole('complementary', { name: 'Inspector' }));
    await inspector.findByText(A);
    const text = inspector.getAllByRole('textbox')[1] as HTMLInputElement;
    await user.type(text, '!');
    await run('lacing.annotations.acceptAi', { id: A });
    await waitFor(() => expect(inspector.getByRole('spinbutton')).toHaveValue(1));
    expect(text).toBeInTheDocument();
    expect(text.value).toBe('alpha!');
  });

  it('a list that was asked for earlier and comes later is not shown', async () => {
    const { list, run } = await open();
    let first = true;
    server.use(
      http.get('/api/annotations', async () => {
        if (!first) return undefined;
        first = false;
        await delay(150);
        return HttpResponse.json([ann(A, 'outdated')]);
      }),
    );
    useUiStore.getState().bumpData();
    useUiStore.getState().setSelection({ kind: 'annotation', id: A });
    await run('lacing.annotations.update', { id: A, patch: { body: { text: 'new' } } });
    await list.findByRole('button', { name: /new/ });
    await new Promise((done) => setTimeout(done, 250));
    expect(list.getByRole('button', { name: /new/ })).toBeInTheDocument();
  });
});

it('every command is known to write or not', () => {
  const reads = registry
    .list()
    .filter((c) => !c.tags?.includes('writes'))
    .map((c) => c.id);
  expect(reads.filter((id) => !id.startsWith('lacing.transport.')).sort()).toEqual([
    'lacing.annotations.list',
    'lacing.history.undo', // an Undo has the data read again itself
    'lacing.io.export',
    'lacing.selection.annotation',
    'lacing.selection.clear',
    'lacing.selection.clearPicked',
    'lacing.selection.tier',
    'lacing.tiers.list',
  ]);
});
