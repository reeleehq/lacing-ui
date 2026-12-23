// Phase 3.6 — Timeline + blade/lift/ripple command tests.
//
// Focus on the wiring (rows render, clicks dispatch, commands rewrite the
// store correctly through the provider), not on dnd-kit's drag mechanics
// which need full pointer events.

import { registerAllCommands, registry } from '@/commands';
import type { Tier } from '@/domain/collections';
import type { Annotation } from '@/domain/envelope';
import { makeHandlers } from '@/mocks/handlers';
import { server } from '@/mocks/server';
import { useTransportStore } from '@/stores/transport';
import { useUiStore } from '@/stores/ui';
import { Timeline } from '@/ui/timeline';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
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
  useUiStore.getState().setSelection({ kind: 'none' });
  useTransportStore.setState({ playhead: 0, rate: 0, playing: false });
});

// --- Timeline rendering ---------------------------------------------------

describe('Timeline', () => {
  it('renders one sidebar label per tier', () => {
    server.use(...makeHandlers());
    const tiers = [tier('words'), tier('phonemes', 'words'), tier('visemes')];
    render(<Timeline annotations={[]} tiers={tiers} />);
    expect(screen.getByText('words')).toBeInTheDocument();
    expect(screen.getByText('phonemes')).toBeInTheDocument();
    expect(screen.getByText('visemes')).toBeInTheDocument();
  });

  it('renders rows when the tier count exceeds the virtualize threshold', () => {
    server.use(...makeHandlers());
    // 50 > VIRTUALIZE_THRESHOLD (30) — exercises the virtualizer branch.
    const tiers = Array.from({ length: 50 }, (_, i) => tier(`tier-${i}`));
    render(<Timeline annotations={[]} tiers={tiers} />);
    // We don't assert all 50 — virtualization will only render visible ones —
    // but at least the first one should always be in view.
    expect(screen.getByText('tier-0')).toBeInTheDocument();
  });

  it('renders an item per annotation; click dispatches selection', async () => {
    server.use(...makeHandlers());
    const a = ann('11111111-1111-4111-8111-111111111111', 'words', 0, 500_000, 'hello');
    const user = userEvent.setup();
    render(<Timeline annotations={[a]} tiers={[tier('words')]} />);
    const item = await screen.findByText('hello');
    await user.click(item);
    await waitFor(() =>
      expect(useUiStore.getState().selection).toEqual({
        kind: 'annotation',
        id: a.id,
      }),
    );
  });
});

// --- drag and resize ------------------------------------------------------

// jsdom measures nothing, so the item gets a made-up box (200 wide, from where it is drawn). The grid is 1200 wide
// (tests/setup.ts) less the 140 sidebar and shows 30 s, so 106 pixels are 3 s.
// The real gestures run in a browser in e2e/timeline-drag.e2e.ts.
describe('dragging on the timeline', () => {
  const ID = '77777777-7777-4777-8777-777777777777';
  const LEFT = 352; // where 6 s is drawn: 140 + 212
  const MIDDLE = 452;
  const RIGHT = 552;
  const rect = {
    left: LEFT,
    right: RIGHT,
    x: LEFT,
    width: 200,
    top: 10,
    bottom: 40,
    y: 10,
    height: 30,
  };

  async function setup(startMicros = 6_000_000) {
    const a = ann(ID, 'words', startMicros, startMicros + 1_000_000, 'drag-me');
    server.use(...makeHandlers({ annotations: [a], tiers: [tier('words')] }));
    render(<Timeline annotations={[a]} tiers={[tier('words')]} />);
    const item = document.querySelector<HTMLElement>(`[data-annotation-id="${ID}"]`);
    if (!item) throw new Error('the item is not drawn');
    vi.spyOn(item, 'getBoundingClientRect').mockReturnValue(rect as DOMRect);
    await waitFor(() => expect(Number.parseFloat(item.style.width)).toBeGreaterThan(0));
    return item;
  }

  async function gesture(item: HTMLElement, fromX: number, dx: number) {
    // jsdom has no PointerEvent, and testing-library's stand-in drops the coordinates.
    const pointer = (type: string, clientX: number) =>
      Object.assign(
        new MouseEvent(type, { clientX, clientY: 20, button: 0, bubbles: true, cancelable: true }),
        { isPrimary: true, pointerId: 1 },
      );
    fireEvent(item, pointer('pointerdown', fromX));
    // Two moves: the first only starts the drag, the second is measured from there.
    for (const x of [fromX + dx / 2, fromX + dx]) {
      await act(async () => {
        fireEvent(document, pointer('pointermove', x));
        await new Promise((done) => setTimeout(done, 20));
      });
    }
    await act(async () => {
      fireEvent(document, pointer('pointerup', fromX + dx));
    });
  }

  const saved = async () => {
    const items = (await (await fetch('/api/annotations')).json()) as Annotation[];
    const interval = items.find((x) => x.id === ID)?.reference.interval;
    return { start: interval?.start.v, end: interval?.end.v };
  };

  it('saves the span an edge was dragged to, not the one it was drawn with', async () => {
    const item = await setup();
    await gesture(item, RIGHT, 106); // the right edge
    await waitFor(async () => expect(await saved()).toEqual({ start: 144_000, end: 240_000 }));
    // Nothing was selected: the resized annotation is now in focus.
    expect(useUiStore.getState().selection).toEqual({ kind: 'annotation', id: ID });
  });

  it('saves the span an item was dropped at, with its length kept', async () => {
    const item = await setup();
    await gesture(item, MIDDLE, 106); // the middle
    await waitFor(async () => expect(await saved()).toEqual({ start: 216_000, end: 240_000 }));
  });

  it('two resizes in a row both hold, though the list was not read again between them', async () => {
    const item = await setup();
    await gesture(item, RIGHT, 106);
    await gesture(item, LEFT, -106);
    await waitFor(async () => expect(await saved()).toEqual({ start: 72_000, end: 240_000 }));
  });

  it('a resize right after a drag starts from where the drag put it', async () => {
    const item = await setup(); // 6 s to 7 s
    await gesture(item, MIDDLE, 106);
    await gesture(item, RIGHT, 106);
    await waitFor(async () => expect(await saved()).toEqual({ start: 216_000, end: 312_000 }));
  });

  it('leaves Space to play/pause: Enter picks an item up', async () => {
    const item = await setup();
    item.focus();
    expect(fireEvent.keyDown(item, { key: ' ', code: 'Space' })).toBe(true);
    expect(fireEvent.keyDown(item, { key: 'Enter', code: 'Enter' })).toBe(false);
    await act(async () => {
      await new Promise((done) => setTimeout(done, 20));
      fireEvent.keyDown(item, { key: 'Escape', code: 'Escape' });
    });
  });

  it('leaves the focus on the annotation that has it', async () => {
    const item = await setup();
    const other = { kind: 'annotation', id: '88888888-8888-4888-8888-888888888888' } as const;
    useUiStore.getState().setSelection(other);
    await gesture(item, RIGHT, 106);
    await waitFor(async () => expect((await saved()).end).toBe(240_000));
    expect(useUiStore.getState().selection).toEqual(other);
  });

  it('says so when the move is refused', async () => {
    const item = await setup();
    server.use(http.patch('/api/annotations/:id', () => new HttpResponse('no', { status: 500 })));
    await gesture(item, RIGHT, 106);
    expect(await screen.findByRole('alert')).toHaveTextContent(/not moved.*500/i);
  });

  it('writes nothing for a press that does not move', async () => {
    const item = await setup();
    const before = useUiStore.getState().dataVersion;
    await gesture(item, RIGHT, 0);
    await gesture(item, RIGHT, 2); // a click that shakes
    await gesture(item, MIDDLE, 0);
    expect(await saved()).toEqual({ start: 144_000, end: 168_000 });
    expect(useUiStore.getState().dataVersion).toBe(before);
  });
});

// --- blade/lift/ripple commands ------------------------------------------

describe('lacing.timeline.blade', () => {
  it('shrinks the original to [start, playhead) and creates a new annotation [playhead, end)', async () => {
    const a = ann('22222222-2222-4222-8222-222222222222', 'words', 0, 1_000_000, 'split-me');
    server.use(...makeHandlers({ annotations: [a] }));

    useTransportStore.getState().setPlayhead(400_000);
    useUiStore.getState().setSelection({ kind: 'annotation', id: a.id });

    const result = await registry.execute(
      'lacing.timeline.blade',
      { id: a.id },
      { source: 'test' },
    );
    expect(result.success).toBe(true);

    // Validate the resulting list.
    const response = await fetch('/api/annotations');
    const items = (await response.json()) as Annotation[];
    expect(items).toHaveLength(2);
    const left = items.find((x) => x.id === a.id)!;
    const right = items.find((x) => x.id !== a.id)!;
    expect(left.reference.interval?.end.v).toBe((400_000 / 1_000_000) * 24000);
    expect(right.reference.interval?.start.v).toBe((400_000 / 1_000_000) * 24000);
    expect(right.reference.interval?.end.v).toBe((1_000_000 / 1_000_000) * 24000);
    expect(right.body).toEqual({ text: 'split-me' });
  });

  it('refuses when the playhead is outside the annotation', async () => {
    const a = ann('33333333-3333-4333-8333-333333333333', 'words', 100_000, 500_000);
    server.use(...makeHandlers({ annotations: [a] }));

    useTransportStore.getState().setPlayhead(900_000);
    useUiStore.getState().setSelection({ kind: 'annotation', id: a.id });

    const result = await registry.execute(
      'lacing.timeline.blade',
      { id: a.id },
      { source: 'test' },
    );
    expect(result.success).toBe(false);
    expect(result.message).toMatch(/outside/i);
  });
});

describe('lacing.timeline.ripple', () => {
  it('deletes the annotation and shifts later siblings on the same tier', async () => {
    const a = ann('44444444-4444-4444-8444-444444444444', 'words', 0, 500_000, 'a');
    const b = ann('55555555-5555-4555-8555-555555555555', 'words', 600_000, 1_000_000, 'b');
    const c = ann('66666666-6666-4666-8666-666666666666', 'phonemes', 600_000, 1_000_000, 'c');
    server.use(...makeHandlers({ annotations: [a, b, c] }));

    useUiStore.getState().setSelection({ kind: 'annotation', id: a.id });

    const result = await registry.execute(
      'lacing.timeline.ripple',
      { id: a.id },
      { source: 'test' },
    );
    expect(result.success).toBe(true);

    const response = await fetch('/api/annotations');
    const items = (await response.json()) as Annotation[];
    // a is gone; b is shifted by -500ms; c (different tier) is unchanged.
    expect(items.find((x) => x.id === a.id)).toBeUndefined();
    const bAfter = items.find((x) => x.id === b.id)!;
    const cAfter = items.find((x) => x.id === c.id)!;
    const expectedV = (100_000 / 1_000_000) * 24000;
    expect(bAfter.reference.interval?.start.v).toBe(expectedV);
    expect(cAfter.reference.interval?.start.v).toBe((600_000 / 1_000_000) * 24000);
  });
});
