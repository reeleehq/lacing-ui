// MSW handlers backed by a per-handlers-instance in-memory store.
//
// Mirrors the lacing FastAPI endpoints just well enough for offline UI
// development and unit tests:
// - GET   /api/annotations                  list (filter by tier)
// - POST  /api/annotations                  create (returns ETag)
// - GET   /api/annotations/{id}             one + ETag
// - PATCH /api/annotations/{id}             with If-Match
// - DELETE /api/annotations/{id}            204
// - GET   /api/tiers                        list
// - POST  /api/tiers                        upsert
// - GET   /api/tiers/{name}                 one
// - DELETE /api/tiers/{name}                204
// - GET   /api/health                       smoke

import { type Tier, tierSchema } from '@/domain/collections';
import { type Annotation, annotationSchema } from '@/domain/envelope';
import { http, HttpResponse } from 'msw';

interface Store {
  annotations: Map<string, Annotation>;
  tiers: Map<string, Tier>;
}

function freshStore(): Store {
  return { annotations: new Map(), tiers: new Map() };
}

function blakeishHash(s: string): string {
  // Deterministic non-cryptographic stand-in for the lacing server's BLAKE2b
  // ETag — strong enough for tests; not used in production paths.
  let h = 0xcbf29ce484222325n;
  const FNV_PRIME = 0x100000001b3n;
  for (const ch of s) {
    h = (h ^ BigInt(ch.codePointAt(0) ?? 0)) * FNV_PRIME;
    h &= 0xffffffffffffffffn;
  }
  return `"${h.toString(16)}"`;
}

function annotationEtag(ann: Annotation): string {
  return blakeishHash(JSON.stringify(ann));
}

// The fields PATCH /annotations/{id} accepts: the server's AnnotationPatch,
// which forbids any other (lacing#217). A null value means "leave it".
const PATCHABLE_FIELDS = new Set(['tier', 'reference', 'body', 'body_schema_uri', 'confidence']);

/** The patch's non-null fields, or an error message if the server would refuse it. */
function patchUpdates(patch: unknown): Partial<Annotation> | string {
  if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) {
    return 'the patch must be a JSON object';
  }
  const unknown = Object.keys(patch).filter((key) => !PATCHABLE_FIELDS.has(key));
  if (unknown.length > 0) return `fields not allowed in a patch: ${unknown.join(', ')}`;
  return Object.fromEntries(
    Object.entries(patch).filter(([, value]) => value !== null),
  ) as Partial<Annotation>;
}

export function makeHandlers(seed: { annotations?: Annotation[]; tiers?: Tier[] } = {}) {
  const store = freshStore();
  for (const a of seed.annotations ?? []) store.annotations.set(a.id, a);
  for (const t of seed.tiers ?? []) store.tiers.set(t.name, t);

  return [
    http.get('/api/health', () => HttpResponse.json({ ok: true, backend: 'msw' })),

    // --- annotations ----------------------------------------------------
    http.get('/api/annotations', ({ request }) => {
      const url = new URL(request.url);
      const tier = url.searchParams.get('tier');
      let items = Array.from(store.annotations.values());
      if (tier) items = items.filter((a) => a.tier === tier);
      return HttpResponse.json(items);
    }),

    http.post('/api/annotations', async ({ request }) => {
      const incoming = (await request.json()) as Partial<Annotation>;
      const id = incoming.id ?? crypto.randomUUID();
      if (store.annotations.has(id)) {
        return HttpResponse.json({ detail: `annotation ${id} already exists` }, { status: 409 });
      }
      const candidate = { ...incoming, id } as Annotation;
      const parsed = annotationSchema.safeParse(candidate);
      if (!parsed.success) {
        return HttpResponse.json({ detail: parsed.error.message }, { status: 422 });
      }
      store.annotations.set(parsed.data.id, parsed.data);
      return HttpResponse.json(parsed.data, {
        status: 201,
        headers: { ETag: annotationEtag(parsed.data) },
      });
    }),

    http.get('/api/annotations/:id', ({ params }) => {
      const ann = store.annotations.get(String(params.id));
      if (!ann) return HttpResponse.json({ detail: 'not found' }, { status: 404 });
      return HttpResponse.json(ann, { headers: { ETag: annotationEtag(ann) } });
    }),

    http.patch('/api/annotations/:id', async ({ params, request }) => {
      // The server validates the body before anything else, so a bad patch is a
      // 422 even for an id that does not exist.
      const updates = patchUpdates(await request.json());
      if (typeof updates === 'string') {
        return HttpResponse.json({ detail: updates }, { status: 422 });
      }
      const id = String(params.id);
      const ann = store.annotations.get(id);
      if (!ann) return HttpResponse.json({ detail: 'not found' }, { status: 404 });
      const ifMatch = request.headers.get('if-match');
      if (!ifMatch) {
        return HttpResponse.json({ detail: 'If-Match required' }, { status: 428 });
      }
      const currentEtag = annotationEtag(ann);
      if (ifMatch !== '*' && ifMatch !== currentEtag) {
        return HttpResponse.json(
          { detail: `ETag mismatch: have ${currentEtag}, requested ${ifMatch}` },
          { status: 412 },
        );
      }
      const merged = { ...ann, ...updates, id } as Annotation;
      const parsed = annotationSchema.safeParse(merged);
      if (!parsed.success) {
        return HttpResponse.json({ detail: parsed.error.message }, { status: 422 });
      }
      store.annotations.set(id, parsed.data);
      return HttpResponse.json(parsed.data, {
        headers: { ETag: annotationEtag(parsed.data) },
      });
    }),

    http.delete('/api/annotations/:id', ({ params }) => {
      const id = String(params.id);
      if (!store.annotations.delete(id)) {
        return HttpResponse.json({ detail: 'not found' }, { status: 404 });
      }
      return new HttpResponse(null, { status: 204 });
    }),

    // --- tiers ----------------------------------------------------------
    http.get('/api/tiers', () => HttpResponse.json(Array.from(store.tiers.values()))),

    http.post('/api/tiers', async ({ request }) => {
      const body = (await request.json()) as Partial<Tier>;
      const parsed = tierSchema.safeParse(body);
      if (!parsed.success) {
        return HttpResponse.json({ detail: parsed.error.message }, { status: 422 });
      }
      store.tiers.set(parsed.data.name, parsed.data);
      return HttpResponse.json(parsed.data, { status: 201 });
    }),

    http.get('/api/tiers/:name', ({ params }) => {
      const tier = store.tiers.get(String(params.name));
      if (!tier) return HttpResponse.json({ detail: 'not found' }, { status: 404 });
      return HttpResponse.json(tier);
    }),

    http.delete('/api/tiers/:name', ({ params }) => {
      // As the server: a tier still in use is refused, an absent one is "deleted".
      const name = String(params.name);
      const inUse =
        Array.from(store.annotations.values()).some((a) => a.tier === name) ||
        Array.from(store.tiers.values()).some((t) => t.parent === name);
      if (inUse) {
        return HttpResponse.json({ detail: `tier ${name} is in use` }, { status: 409 });
      }
      store.tiers.delete(name);
      return new HttpResponse(null, { status: 204 });
    }),

    // --- import / export -------------------------------------------------
    // Stub: dev mode echoes the in-memory store as JSON regardless of
    // requested format so the import/export UX is clickable offline.
    http.get('/api/export', ({ request }) => {
      const format = new URL(request.url).searchParams.get('format') ?? 'web-annotation';
      const payload = {
        format,
        annotations: Array.from(store.annotations.values()),
        tiers: Array.from(store.tiers.values()),
      };
      return new HttpResponse(JSON.stringify(payload, null, 2), {
        headers: { 'content-type': 'application/json' },
      });
    }),

    http.post('/api/import', async ({ request }) => {
      // Try JSON first; fall back to noop (dev stub doesn't really merge).
      try {
        const text = await request.text();
        const payload = JSON.parse(text) as { annotations?: Annotation[]; tiers?: Tier[] };
        for (const a of payload.annotations ?? []) store.annotations.set(a.id, a);
        for (const t of payload.tiers ?? []) store.tiers.set(t.name, t);
        return HttpResponse.json({ imported: payload.annotations?.length ?? 0 });
      } catch {
        return HttpResponse.json({ imported: 0, note: 'binary import accepted (stub)' });
      }
    }),
  ];
}

// Default handlers (empty store). Tests that need seed data should call
// `server.use(...makeHandlers({ annotations: [...] }))` to swap in their own.
export const handlers = makeHandlers();
