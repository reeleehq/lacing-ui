// Multi-selection and selection actions: one step and one Undo for the whole selection, and
// the single edits (lift, ripple, tier, blade, accept) taken back exactly.

import { registerAllCommands, registry } from '@/commands';
import type { Tier } from '@/domain/collections';
import type { Annotation } from '@/domain/envelope';
import { makeHandlers } from '@/mocks/handlers';
import { server } from '@/mocks/server';
import { useTransportStore } from '@/stores/transport';
import { useUiStore } from '@/stores/ui';
import { http, HttpResponse } from 'msw';
import { getUndoOffers } from 'undo-toast';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

beforeAll(() => {
  registerAllCommands();
});

const tier = (name: string, parent: string | null = null): Tier => ({
  name,
  stereotype: parent ? 'TIME_SUBDIVISION' : 'NONE',
  parent: parent ?? undefined,
  metadata: {},
});

const ann = (
  id: string,
  tierName: string,
  startMicros: number,
  endMicros: number,
  text = 'x',
): Annotation => ({
  id,
  tier: tierName,
  reference: {
    kind: 'media',
    asset_id: 'sha256:test',
    interval: {
      start: { v: Math.round((startMicros / 1_000_000) * 24000), r: 24000 },
      end: { v: Math.round((endMicros / 1_000_000) * 24000), r: 24000 },
    },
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
  useUiStore.getState().clearPicked();
  useUiStore.getState().setSelection({ kind: 'none' });
});

const list = async () => (await (await fetch('/api/annotations')).json()) as Annotation[];
/** Every field that is not empty: a patch also has the server write out the empty ones of a provenance. */
const contents = async () =>
  JSON.parse(JSON.stringify(await list(), (_, value) => value ?? undefined)) as Annotation[];
/** The list as a server gives it that has more records than it answers with at once. */
const cutList = () => {
  let isCut = true;
  server.use(http.get('/api/annotations', () => (isCut ? HttpResponse.json([]) : undefined)));
  return () => {
    isCut = false;
  };
};
const byId = async (id: string) => (await list()).find((x) => x.id === id);

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';
const seed = () => ({
  annotations: [
    ann(A, 'words', 0, 500_000, 'a'),
    ann(B, 'words', 600_000, 1_000_000, 'b'),
    ann(C, 'phonemes', 700_000, 900_000, 'c'),
  ],
  tiers: [tier('words'), tier('phonemes')],
});

describe('picking', () => {
  it('toggles one, and shift picks the range from the anchor in the given order', () => {
    const { pick } = useUiStore.getState();
    pick(A);
    pick(C, { order: [A, B, C] });
    expect(useUiStore.getState().picked).toEqual([A, B, C]);
    pick(B);
    expect(useUiStore.getState().picked).toEqual([A, C]);
  });
});

describe('selection actions', () => {
  it('delete removes every picked annotation, and one Undo re-creates them with their ids', async () => {
    server.use(...makeHandlers(seed()));
    useUiStore.getState().setPicked([A, C]);
    expect(
      (await registry.execute('lacing.selection.delete', undefined, { source: 'test' })).success,
    ).toBe(true);
    expect((await list()).map((x) => x.id)).toEqual([B]);
    expect(useUiStore.getState().picked).toEqual([]);
    expect(getUndoOffers().current()?.message).toBe('2 annotations deleted');
    expect(await getUndoOffers().undo()).toBe(true);
    expect((await list()).map((x) => x.id).sort()).toEqual([A, B, C].sort());
    expect((await byId(C))?.body.text).toBe('c');
  });

  it('move to tier, and Undo puts each back on its own tier', async () => {
    server.use(...makeHandlers(seed()));
    useUiStore.getState().setPicked([A, C]);
    await registry.execute('lacing.selection.moveToTier', { tier: 'words' }, { source: 'test' });
    expect((await byId(C))?.tier).toBe('words');
    expect(getUndoOffers().current()?.message).toBe('1 annotation moved to words'); // A was already there
    await getUndoOffers().undo();
    expect((await byId(C))?.tier).toBe('phonemes');
  });

  it('a delete that fails part-way still offers Undo for what it did', async () => {
    server.use(...makeHandlers(seed()));
    useUiStore.getState().setPicked([A, C]);
    // C vanishes between the read and the delete (another client): A is deleted, then C's delete fails.
    const { annotationsProvider } = await import('@/store/factories');
    const real = annotationsProvider.delete.bind(annotationsProvider);
    const spy = vi.spyOn(annotationsProvider, 'delete').mockImplementation(async (id) => {
      if (id === C) throw new Error('404 not found');
      return real(id);
    });
    const result = await registry.execute('lacing.selection.delete', undefined, { source: 'test' });
    spy.mockRestore();
    expect(result.success).toBe(false);
    expect(await byId(A)).toBeUndefined();
    expect(getUndoOffers().current()?.message).toMatch(/^1 annotation deleted \(stopped part-way/);
    expect(await getUndoOffers().undo()).toBe(true);
    expect(await byId(A)).toBeDefined();
  });

  it('an Undo replaced by a newer toast is still reachable from the history', async () => {
    server.use(...makeHandlers(seed()));
    useUiStore.getState().setPicked([A, B]);
    await registry.execute('lacing.selection.delete', undefined, { source: 'test' });
    useUiStore.getState().setPicked([C]);
    await registry.execute('lacing.selection.moveToTier', { tier: 'words' }, { source: 'test' }); // replaces the toast
    await registry.execute('lacing.history.undo', undefined, { source: 'test' }); // the move
    await registry.execute('lacing.history.undo', undefined, { source: 'test' }); // the delete
    expect((await list()).map((x) => x.id).sort()).toEqual([A, B, C].sort());
    expect((await byId(C))?.tier).toBe('phonemes');
  });

  it('re-creating is skipped for an annotation already back (Try again after a half-done Undo)', async () => {
    server.use(...makeHandlers(seed()));
    useUiStore.getState().setPicked([A]);
    await registry.execute('lacing.selection.delete', undefined, { source: 'test' });
    await fetch('/api/annotations', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(seed().annotations[0]),
    });
    expect(await getUndoOffers().undo()).toBe(true);
    expect((await list()).filter((x) => x.id === A)).toHaveLength(1);
  });

  it('Esc clears the multi-selection too, and Delete acts on the picked ones', async () => {
    server.use(...makeHandlers(seed()));
    useUiStore.getState().setPicked([A, C]);
    useUiStore.getState().setSelection({ kind: 'annotation', id: B });
    await registry.execute('lacing.timeline.lift', { id: B }, { source: 'test' });
    expect((await list()).map((x) => x.id)).toEqual([B]);
    useUiStore.getState().setPicked([B]);
    await registry.execute('lacing.selection.clear', undefined, { source: 'test' });
    expect(useUiStore.getState().picked).toEqual([]);
  });
});

describe('single deletes are undoable', () => {
  it('ripple delete: Undo re-creates it and moves the later siblings back', async () => {
    server.use(...makeHandlers(seed()));
    useUiStore.getState().setSelection({ kind: 'annotation', id: A });
    expect(
      (await registry.execute('lacing.timeline.ripple', { id: A }, { source: 'test' })).success,
    ).toBe(true);
    expect(await byId(A)).toBeUndefined();
    expect((await byId(B))?.reference.interval?.start.v).toBe((100_000 / 1_000_000) * 24000);
    expect(await getUndoOffers().undo()).toBe(true);
    expect((await byId(A))?.body.text).toBe('a');
    expect((await byId(B))?.reference.interval?.start.v).toBe((600_000 / 1_000_000) * 24000);
  });

  it('blade: Undo removes the right half and gives the left one its interval back', async () => {
    server.use(...makeHandlers(seed()));
    const before = await contents();
    useUiStore.getState().setSelection({ kind: 'annotation', id: A });
    useTransportStore.getState().setPlayhead(200_000);
    expect(
      (await registry.execute('lacing.timeline.blade', { id: A }, { source: 'test' })).success,
    ).toBe(true);
    expect(await list()).toHaveLength(4);
    expect(await getUndoOffers().undo()).toBe(true);
    expect(await contents()).toEqual(before);
  });

  it('blade: one whose right half is refused offers to give the left one its interval back', async () => {
    server.use(...makeHandlers(seed()));
    const before = await contents();
    server.use(http.post('/api/annotations', () => new HttpResponse('no', { status: 500 })));
    useUiStore.getState().setSelection({ kind: 'annotation', id: A });
    useTransportStore.getState().setPlayhead(200_000);
    const out = await registry.execute('lacing.timeline.blade', { id: A }, { source: 'test' });
    expect(out.success).toBe(false);
    expect(await contents()).not.toEqual(before);
    expect(await getUndoOffers().undo()).toBe(true);
    expect(await contents()).toEqual(before);
  });

  it('blade: Undo finds the right half when the list does not hold it, or its answer was lost', async () => {
    for (const isLost of [false, true]) {
      server.use(...makeHandlers(seed()));
      const before = await contents();
      const { annotationsProvider } = await import('@/store/factories');
      const real = annotationsProvider.create.bind(annotationsProvider);
      const spy = vi.spyOn(annotationsProvider, 'create').mockImplementation(async (data) => {
        const made = await real(data);
        if (isLost) throw new Error('the answer was lost');
        return made;
      });
      useUiStore.getState().setSelection({ kind: 'annotation', id: A });
      useTransportStore.getState().setPlayhead(200_000);
      const out = await registry.execute('lacing.timeline.blade', { id: A }, { source: 'test' });
      spy.mockRestore();
      expect(out.success).toBe(!isLost);
      expect(await list()).toHaveLength(4);
      const showAll = cutList();
      expect(await getUndoOffers().undo()).toBe(true);
      showAll();
      expect(await contents()).toEqual(before);
    }
  });

  it('blade: an Undo that fails half-way can be tried again', async () => {
    server.use(...makeHandlers(seed()));
    const before = await contents();
    useUiStore.getState().setSelection({ kind: 'annotation', id: A });
    useTransportStore.getState().setPlayhead(200_000);
    await registry.execute('lacing.timeline.blade', { id: A }, { source: 'test' });
    server.use(
      http.patch('/api/annotations/:id', () => new HttpResponse('no', { status: 500 }), {
        once: true,
      }),
    );
    expect(await getUndoOffers().undo()).toBe(false);
    expect((await list()).map((x) => x.id)).toEqual([A, B, C]);
    expect(await getUndoOffers().undo()).toBe(true);
    expect(await contents()).toEqual(before);
  });

  it.each([0.4, 0, null])('accept: Undo restores the confidence it had: %s', async (confidence) => {
    const { tiers } = seed();
    server.use(
      ...makeHandlers({
        annotations: [{ ...ann(A, 'words', 0, 500_000, 'a'), confidence }],
        tiers,
      }),
    );
    useUiStore.getState().setSelection({ kind: 'annotation', id: A });
    await registry.execute('lacing.annotations.acceptAi', { id: A }, { source: 'test' });
    expect((await byId(A))?.confidence).toBe(1);
    // An edit made since stays.
    await registry.execute(
      'lacing.annotations.update',
      { id: A, patch: { body: { text: 'edited' } } },
      { source: 'test' },
    );
    expect(await getUndoOffers().undo()).toBe(true);
    expect((await byId(A))?.confidence).toBe(confidence);
    expect((await byId(A))?.body.text).toBe('edited');
  });

  it('accept: the Undo of one that had no confidence keeps the record when it fails half-way', async () => {
    const { tiers } = seed();
    server.use(
      ...makeHandlers({
        annotations: [{ ...ann(A, 'words', 0, 500_000, 'a'), confidence: null }],
        tiers,
      }),
    );
    useUiStore.getState().setSelection({ kind: 'annotation', id: A });
    await registry.execute('lacing.annotations.acceptAi', { id: A }, { source: 'test' });
    server.use(
      http.post('/api/annotations', () => new HttpResponse('no', { status: 500 }), { once: true }),
    );
    expect(await getUndoOffers().undo()).toBe(false);
    expect(await getUndoOffers().undo()).toBe(true);
    expect(await byId(A)).toMatchObject({ confidence: null, body: { text: 'a' } });
  });

  it('accept: what was edited after an Undo that failed, or that the palette did, stays', async () => {
    const { tiers } = seed();
    const edit = (patch: object) =>
      registry.execute('lacing.annotations.update', { id: A, patch }, { source: 'test' });
    const start = async () => {
      server.use(
        ...makeHandlers({
          annotations: [{ ...ann(A, 'words', 0, 500_000, 'a'), confidence: null }],
          tiers,
        }),
      );
      useUiStore.getState().setSelection({ kind: 'annotation', id: A });
      await registry.execute('lacing.annotations.acceptAi', { id: A }, { source: 'test' });
    };
    await start();
    server.use(
      http.delete('/api/annotations/:id', () => new HttpResponse('no', { status: 500 }), {
        once: true,
      }),
    );
    expect(await getUndoOffers().undo()).toBe(false);
    await edit({ body: { text: 'edited' } });
    expect(await getUndoOffers().undo()).toBe(true);
    expect(await byId(A)).toMatchObject({ confidence: null, body: { text: 'edited' } });

    await start();
    const toast = getUndoOffers();
    await registry.execute('lacing.history.undo', undefined, { source: 'test' });
    await edit({ confidence: 0.7, body: { text: 'edited' } });
    await toast.undo();
    expect(await byId(A)).toMatchObject({ confidence: 0.7, body: { text: 'edited' } });
  });

  it('accept: two Undos at once take back one action, and the older one can still be taken back', async () => {
    const { tiers } = seed();
    const annotations = [A, B].map((id) => ({
      ...ann(id, 'words', 0, 500_000, 'a'),
      confidence: 0.4,
    }));
    server.use(...makeHandlers({ annotations, tiers }));
    const undo = () => registry.execute('lacing.history.undo', undefined, { source: 'test' });
    for (const id of [A, B]) {
      useUiStore.getState().setSelection({ kind: 'annotation', id });
      await registry.execute('lacing.annotations.acceptAi', { id }, { source: 'test' });
    }
    await Promise.all([undo(), undo()]);
    expect([(await byId(A))?.confidence, (await byId(B))?.confidence]).toEqual([1, 0.4]);
    expect((await undo()).success).toBe(true);
    expect((await byId(A))?.confidence).toBe(0.4);
  });

  it.each([0.4, null])(
    'accept: one that was deleted elsewhere does not keep older actions from being taken back: %s',
    async (confidence) => {
      const { tiers } = seed();
      const annotations = [
        { ...ann(A, 'words', 0, 500_000, 'a'), confidence: 0.4 },
        { ...ann(B, 'words', 0, 500_000, 'b'), confidence },
      ];
      server.use(...makeHandlers({ annotations, tiers }));
      for (const id of [A, B]) {
        useUiStore.getState().setSelection({ kind: 'annotation', id });
        await registry.execute('lacing.annotations.acceptAi', { id }, { source: 'test' });
      }
      const { annotationsProvider } = await import('@/store/factories');
      await annotationsProvider.delete(B);
      const undo = () => registry.execute('lacing.history.undo', undefined, { source: 'test' });
      await undo();
      expect(await byId(B)).toBeUndefined();
      expect((await undo()).success).toBe(true);
      expect((await byId(A))?.confidence).toBe(0.4);
    },
  );

  it('accept: one accepted already offers no Undo', async () => {
    const { tiers } = seed();
    server.use(
      ...makeHandlers({
        annotations: [{ ...ann(A, 'words', 0, 500_000, 'a'), confidence: 1 }],
        tiers,
      }),
    );
    useUiStore.getState().setSelection({ kind: 'annotation', id: A });
    const out = await registry.execute(
      'lacing.annotations.acceptAi',
      { id: A },
      { source: 'test' },
    );
    expect(out.success).toBe(true);
    expect(getUndoOffers().current()).toBeFalsy();
  });

  it('lift and tier delete offer Undo instead of deleting for good', async () => {
    server.use(...makeHandlers({ ...seed(), tiers: [...seed().tiers, tier('notes')] }));
    useUiStore.getState().setSelection({ kind: 'annotation', id: B });
    expect(
      (await registry.execute('lacing.timeline.lift', { id: B }, { source: 'test' })).success,
    ).toBe(true);
    expect(await byId(B)).toBeUndefined();
    await getUndoOffers().undo();
    expect(await byId(B)).toBeDefined();
    // Only a tier nothing uses can go: the server refuses one with annotations.
    const deleteTier = async (name: string) =>
      (await registry.execute('lacing.tiers.delete', { name }, { source: 'test' })).success;
    useUiStore.getState().setSelection({ kind: 'tier', name: 'phonemes' });
    const refused = await registry.execute(
      'lacing.tiers.delete',
      { name: 'phonemes' },
      { source: 'test' },
    );
    expect(refused.success).toBe(false);
    expect(String(refused.message)).toMatch(/409|in use/);
    const kept = (await (await fetch('/api/tiers')).json()) as Tier[];
    expect(kept.map((t) => t.name)).toContain('phonemes');
    useUiStore.getState().setSelection({ kind: 'tier', name: 'notes' });
    expect(await deleteTier('notes')).toBe(true);
    expect(getUndoOffers().current()?.message).toBe('Tier notes deleted');
    await getUndoOffers().undo();
    const tiers = (await (await fetch('/api/tiers')).json()) as Tier[];
    expect(tiers.map((t) => t.name)).toContain('notes');
  });
});
