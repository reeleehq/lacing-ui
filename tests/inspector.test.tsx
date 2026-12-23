// Phase 3.4 — Inspector + tier list integration tests.
//
// Drives the full chain: MSW seed → tier list renders → click annotation →
// Inspector loads → edit confidence → Save → MSW receives PATCH → re-fetch
// shows the new value.

import App from '@/App';
import { registry } from '@/commands';
import type { Tier } from '@/domain/collections';
import type { Annotation } from '@/domain/envelope';
import { makeHandlers } from '@/mocks/handlers';
import { server } from '@/mocks/server';
import { annotationsProvider } from '@/store/factories';
import { useTransportStore } from '@/stores/transport';
import { useUiStore } from '@/stores/ui';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, delay } from 'msw';
import { StrictMode } from 'react';
import { afterEach, describe, expect, it } from 'vitest';

afterEach(() => {
  server.resetHandlers();
  useUiStore.getState().setSelection({ kind: 'none' });
  useUiStore.getState().setPaletteOpen(false);
  useTransportStore.setState({ playhead: 0, rate: 0, playing: false });
});

const tier = (name: string, parent: string | null = null): Tier => ({
  name,
  stereotype: parent ? 'TIME_SUBDIVISION' : 'NONE',
  parent: parent ?? undefined,
  metadata: {},
});

const ann = (id: string, tierName = 'words', text = 'hello'): Annotation => ({
  id,
  tier: tierName,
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

describe('TierList', () => {
  it('renders seeded tiers from MSW', async () => {
    server.use(...makeHandlers({ tiers: [tier('words'), tier('phonemes', 'words')] }));
    render(<App />);
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /^words/i })).toBeInTheDocument(),
    );
    expect(screen.getByRole('button', { name: /^phonemes/i })).toBeInTheDocument();
  });

  it('clicking a tier dispatches selection.tier', async () => {
    server.use(...makeHandlers({ tiers: [tier('words')] }));
    const user = userEvent.setup();
    render(<App />);
    const button = await screen.findByRole('button', { name: /^words/i });
    await user.click(button);
    await waitFor(() =>
      expect(useUiStore.getState().selection).toEqual({ kind: 'tier', name: 'words' }),
    );
  });
});

describe('Inspector', () => {
  it('shows the placeholder when no annotation is selected', async () => {
    server.use(...makeHandlers());
    render(<App />);
    expect(await screen.findByText(/Inspector — select an annotation/i)).toBeInTheDocument();
  });

  it('loads the selected annotation and exposes a body editor', async () => {
    const a = ann('11111111-1111-4111-8111-111111111111');
    server.use(...makeHandlers({ annotations: [a] }));
    const user = userEvent.setup();
    render(<App />);

    // Find and click the annotation row.
    const row = await screen.findByRole('button', { name: /words.*hello/i });
    await user.click(row);

    // Inspector heading + body section appear.
    await waitFor(() => expect(screen.getByText('Inspector')).toBeInTheDocument());
    expect(screen.getByText(/annot:\/\/schema\/word\/v1/)).toBeInTheDocument();
  });

  it('Save is disabled until the form is dirty; an edit + Save round-trips', async () => {
    const a = ann('22222222-2222-4222-8222-222222222222');
    server.use(
      ...makeHandlers({
        annotations: [a],
        tiers: [{ name: 'phonemes', stereotype: 'NONE', parent: null, metadata: {} }],
      }),
    );
    const user = userEvent.setup();
    render(<App />);

    await user.click(await screen.findByRole('button', { name: /words.*hello/i }));
    await waitFor(() => expect(screen.getByText('Inspector')).toBeInTheDocument());

    // Scope queries to the Inspector aside — `/tier/i` would otherwise also
    // match the Tier list sidebar's `aria-label="Tier list"`.
    const inspector = within(screen.getByRole('complementary', { name: 'Inspector' }));

    // Initially clean — Save is disabled.
    expect(inspector.getByRole('button', { name: /^save$/i })).toBeDisabled();

    // Edit the tier field; Save activates.
    const tierInput = inspector.getByLabelText(/tier/i);
    await user.clear(tierInput);
    await user.type(tierInput, 'phonemes');
    await waitFor(() => expect(inspector.getByRole('button', { name: /^save$/i })).toBeEnabled());

    await user.click(inspector.getByRole('button', { name: /^save$/i }));
    await waitFor(() =>
      // After commit, dirty clears and Save becomes disabled again.
      expect(inspector.getByRole('button', { name: /^save$/i })).toBeDisabled(),
    );
    expect(screen.queryByText(/^error:/)).not.toBeInTheDocument();
  });
});

describe('Inspector: an edit left before it was saved', () => {
  const A = '33333333-3333-4333-8333-333333333333';
  const B = '44444444-4444-4444-8444-444444444444';

  /** The app with annotations "alpha" and "beta"; `writes` collects what each PATCH sent. */
  async function open({ patchDelay = 0, strict = false } = {}) {
    const writes: { id: string; body?: { text?: string }; tier?: string }[] = [];
    server.use(
      http.patch('/api/annotations/:id', async ({ request, params }) => {
        const patch = (await request.clone().json()) as { body?: { text?: string }; tier?: string };
        writes.push({ id: String(params.id), ...patch });
        await delay(patchDelay);
        return undefined; // on to the mock store
      }),
      ...makeHandlers({
        annotations: [ann(A, 'words', 'alpha'), ann(B, 'words', 'beta')],
        tiers: [tier('words')],
      }),
    );
    const user = userEvent.setup();
    render(
      strict ? (
        <StrictMode>
          <App />
        </StrictMode>
      ) : (
        <App />
      ),
    );
    const list = within(await screen.findByRole('list', { name: 'Annotation list' }));
    const select = async (text: RegExp) =>
      user.click(await list.findByRole('button', { name: text }));
    const inspector = within(screen.getByRole('complementary', { name: 'Inspector' }));
    const fields = async (id: string) => {
      await inspector.findByText(id);
      const [tierField, textField] = inspector.getAllByRole('textbox');
      return { tierField: tierField as HTMLInputElement, textField: textField as HTMLInputElement };
    };
    const stored = async (id: string) =>
      (await (await fetch(`/api/annotations/${id}`)).json()) as Annotation;
    return { user, select, inspector, fields, stored, writes };
  }

  it('is saved when another annotation is selected', async () => {
    const { user, select, fields, stored, writes } = await open();
    await select(/alpha/);
    await user.type((await fields(A)).textField, '!');
    await select(/beta/);
    expect((await fields(B)).textField.value).toBe('beta');
    await waitFor(async () => expect((await stored(A)).body.text).toBe('alpha!'));
    expect((await stored(B)).body.text).toBe('beta');
    expect(writes.map((w) => w.id)).toEqual([A]);
  });

  it('is saved when nothing is selected any more', async () => {
    const { user, select, fields, stored } = await open();
    await select(/alpha/);
    await user.type((await fields(A)).textField, '!');
    useUiStore.getState().setSelection({ kind: 'none' });
    await waitFor(async () => expect((await stored(A)).body.text).toBe('alpha!'));
  });

  it('a save that ends after the next annotation was loaded leaves that one alone', async () => {
    const { user, select, inspector, fields, stored, writes } = await open({ patchDelay: 150 });
    await select(/alpha/);
    await user.type((await fields(A)).textField, '!');
    await user.click(inspector.getByRole('button', { name: /^save$/i }));
    await select(/beta/);
    expect((await fields(B)).textField.value).toBe('beta');
    await new Promise((done) => setTimeout(done, 500));
    expect((await fields(B)).textField.value).toBe('beta');
    expect(inspector.getByRole('button', { name: /^save$/i })).toBeDisabled();
    expect((await stored(A)).body.text).toBe('alpha!');
    expect((await stored(B)).body.text).toBe('beta');
    expect(writes.every((w) => w.id === A && w.body?.text === 'alpha!')).toBe(true);
    expect(inspector.queryByRole('alert')).toBeNull();
  });

  it('coming back at once shows the saved edit, not the old text', async () => {
    const { user, select, fields } = await open({ patchDelay: 100 });
    await select(/alpha/);
    await user.type((await fields(A)).textField, '!');
    await select(/beta/);
    await select(/alpha/);
    expect((await fields(A)).textField.value).toBe('alpha!');
  });

  it.each([false, true])(
    'is kept and said to be unsaved when the server refuses it (strict mode: %s)',
    async (strict) => {
      const { user, select, inspector, fields, stored } = await open({ strict });
      await select(/alpha/);
      const { tierField, textField } = await fields(A);
      await user.type(textField, '!');
      await user.type(tierField, 'x'); // no such tier
      await select(/beta/);
      await fields(B);
      expect(await inspector.findByRole('alert')).toHaveTextContent(/alpha!.*was not saved/);
      expect((await stored(A)).body.text).toBe('alpha');

      await user.click(inspector.getByRole('button', { name: /go back to it/i }));
      const back = await fields(A);
      expect(back.textField.value).toBe('alpha!');
      expect(back.tierField.value).toBe('wordsx');
      expect(inspector.queryByRole('alert')).toBeNull();
      await user.type(back.tierField, '{Backspace}');
      await user.click(inspector.getByRole('button', { name: /^save$/i }));
      await waitFor(async () => expect((await stored(A)).body.text).toBe('alpha!'));
      await select(/beta/);
      await fields(B);
      expect(inspector.queryByRole('alert')).toBeNull();
    },
  );

  it('is not put over a change made elsewhere', async () => {
    const { user, select, inspector, fields, stored } = await open();
    await select(/alpha/);
    const { textField } = await fields(A);
    await fetch(`/api/annotations/${A}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'if-match': '*' },
      body: JSON.stringify({ body: { text: 'theirs' } }),
    });
    await user.type(textField, '!');
    await user.click(inspector.getByRole('button', { name: /^save$/i }));
    await inspector.findByText(/text changed elsewhere/);
    await select(/beta/);
    await fields(B);
    expect(await inspector.findByRole('alert')).toHaveTextContent(
      /alpha!.*was not saved.*changed elsewhere/,
    );
    expect((await stored(A)).body.text).toBe('theirs');
  });

  it('leaves the fields it did not touch as they are now', async () => {
    const { user, select, fields, stored } = await open();
    await select(/alpha/);
    await user.type((await fields(A)).textField, '!');
    await registry.execute('lacing.annotations.acceptAi', { id: A }, { source: 'test' });
    await select(/beta/);
    await waitFor(async () => expect((await stored(A)).body.text).toBe('alpha!'));
    expect((await stored(A)).confidence).toBe(1);
  });

  it('stays in the form when the annotation is read again', async () => {
    const { user, select, inspector, fields } = await open();
    await select(/alpha/);
    const { textField } = await fields(A);
    await user.type(textField, '!');
    await registry.execute('lacing.annotations.acceptAi', { id: A }, { source: 'test' });
    useUiStore.getState().bumpData();
    await waitFor(() => expect(inspector.getByRole('spinbutton')).toHaveValue(1));
    expect(textField).toBeInTheDocument(); // the same field, still in focus
    expect(textField).toHaveFocus();
    expect(textField.value).toBe('alpha!');
  });

  it('typed while the last one is being saved is saved too', async () => {
    const { user, select, inspector, fields, stored } = await open({ patchDelay: 100 });
    await select(/alpha/);
    const { textField } = await fields(A);
    await user.type(textField, '!');
    await user.click(inspector.getByRole('button', { name: /^save$/i }));
    await user.type(textField, '?');
    await select(/beta/);
    await fields(B);
    await waitFor(async () => expect((await stored(A)).body.text).toBe('alpha!?'));
    expect(inspector.queryByRole('alert')).toBeNull();
  });

  it('waits for the person when the same field was changed elsewhere, also after a new read', async () => {
    const { user, select, inspector, fields, stored } = await open();
    await select(/alpha/);
    await user.type((await fields(A)).textField, '!');
    await registry.execute(
      'lacing.annotations.update',
      { id: A, patch: { body: { text: 'theirs' } } },
      { source: 'test' },
    );
    useUiStore.getState().bumpData();
    expect(await inspector.findByText(/text changed elsewhere/)).toBeInTheDocument();
    await select(/beta/);
    await fields(B);
    expect(await inspector.findByRole('alert')).toHaveTextContent(/alpha!.*was not saved/);
    expect((await stored(A)).body.text).toBe('theirs');

    await user.click(inspector.getByRole('button', { name: /go back to it/i }));
    await fields(A);
    await inspector.findByText(/text changed elsewhere/);
    await user.click(inspector.getByRole('button', { name: /^save$/i }));
    await waitFor(async () => expect((await stored(A)).body.text).toBe('alpha!'));
    expect(inspector.queryByText(/changed elsewhere/)).toBeNull();
  });

  it('is not put over a change that another command read but the form did not', async () => {
    const { user, select, inspector, fields, stored } = await open();
    await select(/alpha/);
    await user.type((await fields(A)).textField, '!');
    await fetch(`/api/annotations/${A}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'if-match': '*' },
      body: JSON.stringify({ body: { text: 'theirs' } }),
    });
    await annotationsProvider.getOne(A); // the ETag is current, the form is not
    await select(/beta/);
    expect(await inspector.findByRole('alert')).toHaveTextContent(/alpha!.*text changed elsewhere/);
    expect((await stored(A)).body.text).toBe('theirs');
  });

  it('typed and taken back is no edit', async () => {
    const { user, select, inspector, fields } = await open();
    await select(/alpha/);
    const { textField } = await fields(A);
    await user.type(textField, '!{Backspace}');
    await registry.execute(
      'lacing.annotations.update',
      { id: A, patch: { body: { text: 'theirs' } } },
      { source: 'test' },
    );
    useUiStore.getState().bumpData();
    await waitFor(() => expect(textField.value).toBe('theirs'));
    expect(inspector.getByRole('button', { name: /^save$/i })).toBeDisabled();
  });

  it('taken back while it is being saved is taken back in the store too', async () => {
    const { user, select, inspector, fields, stored, writes } = await open({ patchDelay: 100 });
    await select(/alpha/);
    const { textField } = await fields(A);
    await user.type(textField, '!');
    await user.click(inspector.getByRole('button', { name: /^save$/i }));
    await user.type(textField, '{Backspace}');
    await select(/beta/);
    await fields(B);
    await waitFor(() => expect(writes).toHaveLength(2));
    await waitFor(async () => expect((await stored(A)).body.text).toBe('alpha'));
  });

  it('comes back saved when the annotation is left for nothing and selected again', async () => {
    const { user, select, fields, stored } = await open({ patchDelay: 100 });
    await select(/alpha/);
    await user.type((await fields(A)).textField, '!');
    useUiStore.getState().setSelection({ kind: 'none' });
    await new Promise((done) => setTimeout(done, 20));
    await select(/alpha/);
    const { textField } = await fields(A);
    expect(textField.value).toBe('alpha!');
    await user.type(textField, '?');
    await select(/beta/);
    await waitFor(async () => expect((await stored(A)).body.text).toBe('alpha!?'));
  });
});
