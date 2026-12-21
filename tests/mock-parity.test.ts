// The MSW mock refuses what the lacing server refuses (lacing#217), so the UI
// cannot rely in tests on something production would reject.

import type { Annotation } from '@/domain/envelope';
import { makeHandlers } from '@/mocks/handlers';
import { server } from '@/mocks/server';
import { afterEach, describe, expect, it } from 'vitest';
import { CASES, runParity } from './parity/parity';

const ORIGIN = 'http://localhost';
const A1 = '00000000-0000-4000-8000-000000000001';
const MISSING = '00000000-0000-4000-8000-000000000002';

const seed = (id: string, tier = 'words'): Annotation => ({
  id,
  tier,
  reference: {
    kind: 'media',
    asset_id: 'sha256:asset',
    interval: { start: { v: 0, r: 24000 }, end: { v: 24000, r: 24000 } },
  },
  body: { text: 'hello' },
  body_schema_uri: 'annot://schema/word/v1',
  provenance: {
    was_generated_by: 'user:test',
    was_attributed_to: 'test',
    was_derived_from: [],
    generated_at_time: { v: 0, r: 1 },
    activity: 'create',
  },
});

const patch = (id: string, body: unknown) =>
  fetch(`${ORIGIN}/api/annotations/${id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', 'if-match': '*' },
    body: JSON.stringify(body),
  });

afterEach(() => server.resetHandlers());

describe('the mock refuses what the server refuses', () => {
  it('refuses a patch with a field the server does not accept', async () => {
    server.use(...makeHandlers({ annotations: [seed(A1)] }));
    for (const body of [{ provenance: {} }, { id: 'other' }, { colour: 'red' }, [1]]) {
      expect((await patch(A1, body)).status).toBe(422);
    }
    expect((await patch(MISSING, { colour: 'red' })).status).toBe(422); // body first
    expect((await patch(MISSING, { tier: 5 })).status).toBe(422); // types too
    // Values are checked after the lookup and If-Match, as the server does.
    expect((await patch(MISSING, { confidence: 2 })).status).toBe(404);
    const stale = await fetch(`${ORIGIN}/api/annotations/${A1}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'if-match': '"stale"' },
      body: JSON.stringify({ confidence: 2 }),
    });
    expect(stale.status).toBe(412);
    expect((await patch(A1, { confidence: 2 })).status).toBe(422);
  });

  it('applies the accepted fields and ignores nulls', async () => {
    server.use(...makeHandlers({ annotations: [seed(A1)] }));
    const response = await patch(A1, { confidence: 0.5, body: null });
    expect(response.status).toBe(200);
    const updated = (await response.json()) as Annotation;
    expect(updated.confidence).toBe(0.5);
    expect(updated.body).toEqual({ text: 'hello' });
  });

  it('refuses to create an annotation whose id exists', async () => {
    server.use(...makeHandlers({ annotations: [seed(A1)] }));
    const response = await fetch(`${ORIGIN}/api/annotations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(seed(A1)),
    });
    expect(response.status).toBe(409);
  });

  it('refuses to delete a tier in use, and deletes an absent one', async () => {
    server.use(
      ...makeHandlers({
        annotations: [seed(A1, 'words')],
        tiers: [
          { name: 'words', stereotype: 'NONE', parent: null, metadata: {} },
          { name: 'utterances', stereotype: 'NONE', parent: null, metadata: {} },
          {
            name: 'phones',
            stereotype: 'SYMBOLIC_ASSOCIATION',
            parent: 'utterances',
            metadata: {},
          },
        ],
      }),
    );
    const remove = (name: string) =>
      fetch(`${ORIGIN}/api/tiers/${name}`, { method: 'DELETE' }).then((r) => r.status);
    expect(await remove('words')).toBe(409); // an annotation is on it
    expect(await remove('utterances')).toBe(409); // a child tier names it
    expect(await remove('never-was')).toBe(204);
  });

  it('refuses an annotation on a tier the server does not hold', async () => {
    const words = { name: 'words', stereotype: 'NONE' as const, parent: null, metadata: {} };
    server.use(...makeHandlers({ annotations: [seed(A1)], tiers: [words] }));
    expect((await patch(A1, { tier: 'nowhere' })).status).toBe(422);
    const create = (tier: string) =>
      fetch(`${ORIGIN}/api/annotations`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(seed(MISSING, tier)),
      }).then((r) => r.status);
    expect(await create('nowhere')).toBe(422);
    expect(await create('words')).toBe(201);
  });

  it('checks the optional provenance fields as the server does (lacing#111, #112)', async () => {
    const words = { name: 'words', stereotype: 'NONE' as const, parent: null, metadata: {} };
    server.use(...makeHandlers({ annotations: [], tiers: [words] }));
    const DIGEST = 'a'.repeat(64);
    const create = (id: string, provenance: Record<string, unknown>) =>
      fetch(`${ORIGIN}/api/annotations`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ...seed(id),
          provenance: { ...seed(id).provenance, ...provenance },
        }),
      });
    const ids = (n: number) => `00000000-0000-4000-8000-0000000001${String(n).padStart(2, '0')}`;
    expect((await create(ids(1), { parameters_digest: 'abc' })).status).toBe(422);
    expect((await create(ids(2), { parameters_digest: 'A'.repeat(64) })).status).toBe(422);
    const ok = await create(ids(3), { parameters_digest: DIGEST });
    expect(ok.status).toBe(201);
    const ref = '00000000-0000-4000-8000-0000000000aa';
    expect(
      (await create(ids(4), { was_derived_from: [ref], was_derived_from_roles: { other: 'x' } }))
        .status,
    ).toBe(422);
    expect(
      (
        await create(ids(5), {
          was_derived_from: [ref],
          was_derived_from_roles: { [ref.toUpperCase()]: 'input' },
        })
      ).status,
    ).toBe(201);
  });

  it('answers the fields the server always sends as null, not absent', async () => {
    const words = { name: 'words', stereotype: 'NONE' as const, parent: null, metadata: {} };
    server.use(...makeHandlers({ annotations: [], tiers: [words] }));
    const target = '00000000-0000-4000-8000-0000000000bb';
    const response = await fetch(`${ORIGIN}/api/annotations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...seed(A1), reference: { kind: 'annotation', target_id: target } }),
    });
    expect(response.status).toBe(201);
    const stored = (await response.json()) as Annotation;
    expect(stored.provenance).toMatchObject({
      made_at_time: null,
      parameters_digest: null,
      was_derived_from_roles: null,
    });
    expect(stored.reference).toMatchObject({ kind: 'annotation', interval: null });
  });
});

// The shared table (tests/parity/parity.ts), checked against the real server by
// `node scripts/parity-real.mjs <url>`: every case answers here as it does there.
describe('the mock answers the shared parity table as the server does', () => {
  for (const c of CASES) {
    it(c.name, async () => {
      server.use(...makeHandlers());
      const [result] = await runParity(`${ORIGIN}/api`, { cases: [c] });
      expect(result!.failures).toEqual([]);
    });
  }
});
