// MSW handlers backed by a per-handlers-instance in-memory store.
//
// Mirrors the lacing FastAPI endpoints just well enough for offline UI
// development and unit tests:
// - GET   /api/annotations                  list (filter by tier)
// - POST  /api/annotations                  create (returns ETag)
// - GET   /api/annotations/{id}             one + ETag
// - PATCH /api/annotations/{id}             with If-Match
// - PATCH /api/annotations                  several, all or none
// - DELETE /api/annotations/{id}            204
// - GET   /api/tiers                        list
// - POST  /api/tiers                        create (the same tier again is fine)
// - GET   /api/tiers/{name}                 one
// - DELETE /api/tiers/{name}                204
// - GET   /api/health                       smoke

// What it answers is checked against the real server by one shared table of cases
// (tests/parity/parity.ts): `tests/mock-parity.test.ts` runs it here, and
// `node scripts/parity-real.mjs <url>` against a server. Add a case there before
// changing an answer here.

import { type Tier, tierSchema } from '@/domain/collections';
import { type Annotation, annotationSchema } from '@/domain/envelope';
import { http, HttpResponse } from 'msw';
import { z } from 'zod';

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

/**
 * As the server's `annotation_etag`: the whole record, keys sorted, a field the
 * server always holds (`confidence`, the newer provenance fields, an annotation
 * reference's `interval`) the same absent as null, so the same annotation has one
 * tag however it was written (a seed, a POST, an Undo re-creating it).
 */
function annotationEtag(ann: Annotation): string {
  const canonical = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(canonical)
      : v && typeof v === 'object'
        ? Object.fromEntries(
            Object.entries(v as Record<string, unknown>)
              .filter(([, x]) => x !== undefined)
              .sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))
              .map(([k, x]) => [k, canonical(x)]),
          )
        : v;
  // The server's model has every field, null when not given; hash the record that way.
  const provenance = {
    made_at_time: null,
    parameters_digest: null,
    was_derived_from_roles: null,
    ...(ann.provenance as Record<string, unknown>),
  };
  const reference =
    ann.reference.kind === 'annotation' ? { interval: null, ...ann.reference } : ann.reference;
  return blakeishHash(
    JSON.stringify(
      canonical({ ...ann, confidence: ann.confidence ?? null, provenance, reference }),
    ),
  );
}

// What PATCH /annotations/{id} accepts before anything else: the server's
// AnnotationPatch, its fields and their JSON types, no other field (lacing#217).
// A null value means "leave it". The VALUES (a confidence in [0, 1], a schema
// URI's form, a reference's shape) are checked later, after If-Match, on the
// merged annotation, as the server's `_patched` does.
/**
 * A float as pydantic reads one in lax mode: a number, a boolean (1 or 0), or a
 * string holding a decimal number ("0.5", " 1e-1 ") or nan/inf. Not hex or binary,
 * which JS `Number` would take. NaN and infinity pass here and are refused later,
 * as values, as the server does.
 *
 * Underscores follow pydantic's own rule, which is looser than Python's `float()`
 * in where they may sit ("1_e5", "+_1", "i_nf" are numbers to it) and stricter
 * about the text around them: none doubled, none first or last, and none at all
 * in a string with surrounding blanks (" 1_0 " is refused). It strips them and
 * parses the rest (pinned by tests/fixtures/pydantic-float-strings.json).
 */
const DECIMAL = /^\s*[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?\s*$/;
const NAN_OR_INF = /^\s*[+-]?(nan|inf|infinity)\s*$/i;
const pydanticFloatText = (t: string): string | undefined => {
  if (!t.includes('_')) return t;
  if (/^\s|\s$/.test(t) || /__/.test(t) || t.startsWith('_') || t.endsWith('_')) return undefined;
  return t.replace(/_/g, '');
};
export const laxFloat = z.union([
  z.number(),
  z.boolean().transform((b) => (b ? 1 : 0)),
  z
    .string()
    .transform((raw) => pydanticFloatText(raw) ?? '')
    .refine((t) => DECIMAL.test(t) || NAN_OR_INF.test(t), 'not a number')
    .transform((t) =>
      NAN_OR_INF.test(t)
        ? /nan/i.test(t)
          ? Number.NaN
          : t.trim().startsWith('-')
            ? Number.NEGATIVE_INFINITY
            : Number.POSITIVE_INFINITY
        : Number(t),
    ),
]);

/** An annotation as the server validates it before storing it. */
/** The record as the server stores it: fields it always answers are null, not absent. */
function withServerNulls(ann: Annotation): Annotation {
  return {
    ...ann,
    provenance: {
      made_at_time: null,
      parameters_digest: null,
      was_derived_from_roles: null,
      ...ann.provenance,
    },
    reference:
      ann.reference.kind === 'annotation' ? { interval: null, ...ann.reference } : ann.reference,
  };
}

/** Validate a record as the server does before storing it; the parsed record carries the server's nulls. */
function parseStored(value: unknown) {
  const { reference } = value as { reference?: { kind?: unknown; target_id?: unknown } };
  // The server reads a `target_id` in the same forms as any UUID, and stores it hyphenated.
  const stored =
    reference?.kind === 'annotation'
      ? {
          ...(value as object),
          reference: { ...reference, target_id: canonicalRef(reference.target_id) },
        }
      : value;
  const parsed = annotationSchema.safeParse(stored);
  return parsed.success ? { success: true as const, data: withServerNulls(parsed.data) } : parsed;
}

// The text forms the server's UUID type reads: hyphenated (bare, in braces or after a lower-case `urn:uuid:`) and 32 hex.
const HEX = '[0-9a-fA-F]';
const HYPHENATED = `${HEX}{8}-${HEX}{4}-${HEX}{4}-${HEX}{4}-${HEX}{12}`;
const UUID_FORMS = new RegExp(
  `^(?:${HYPHENATED}|${HEX}{32}|\\{${HYPHENATED}\\}|urn:uuid:${HYPHENATED})$`,
);

/** A `was_derived_from` ref as the server stores it: a UUID in any form, hyphenated and lower-case; anything else as is. */
function canonicalRef(ref: unknown): unknown {
  if (typeof ref !== 'string' || !UUID_FORMS.test(ref)) return ref;
  const hex = ref.replace(/^urn:uuid:|[{}-]/g, '').toLowerCase();
  return hex.replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-');
}

/** A posted provenance with its refs as stored. The roles keys stay as written: the server takes only hyphenated ones. */
function canonicalProvenance(provenance: Record<string, unknown>) {
  const refs = provenance.was_derived_from;
  return Array.isArray(refs)
    ? { ...provenance, was_derived_from: refs.map(canonicalRef) }
    : provenance;
}

/** A POST body as the server's `AnnotationIn` reads it, before anything else is checked. */
const annotationInSchema = z
  .object({
    id: z
      .string()
      .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
      .nullable()
      .optional(),
    tier: z.string(),
    reference: z.record(z.string(), z.unknown()),
    body: z.record(z.string(), z.unknown()),
    body_schema_uri: z.string(),
    provenance: z.record(z.string(), z.unknown()).nullable().optional(),
    confidence: laxFloat.nullable().optional(),
  })
  .strict();

const annotationPatchSchema = z
  .object({
    tier: z.string().nullable().optional(),
    reference: z.record(z.string(), z.unknown()).nullable().optional(),
    body: z.record(z.string(), z.unknown()).nullable().optional(),
    body_schema_uri: z.string().nullable().optional(),
    confidence: laxFloat.nullable().optional(),
  })
  .strict();

/** The patch's non-null fields, or the server's 422 message for it. */
function patchUpdates(patch: unknown): Partial<Annotation> | string {
  const parsed = annotationPatchSchema.safeParse(patch);
  if (!parsed.success) return parsed.error.message;
  return Object.fromEntries(
    Object.entries(parsed.data).filter(([, value]) => value !== null),
  ) as Partial<Annotation>;
}

// The hyphenated form only: the server also reads 32 bare hex digits, `{…}` and
// `urn:uuid:…`, which the UI never sends.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const unprocessable = (detail: unknown) => HttpResponse.json({ detail }, { status: 422 });

/** The request's JSON body, or the server's 422 for one that does not parse. */
async function readJson(request: Request): Promise<{ value: unknown } | { refused: Response }> {
  try {
    return { value: JSON.parse(await request.text()) };
  } catch (error) {
    return { refused: unprocessable(`body is not JSON: ${String(error)}`) };
  }
}

/** A path id the server's UUID parameter refuses (FastAPI answers 422). */
function badId(id: string) {
  return UUID.test(id) ? undefined : unprocessable(`${id} is not a UUID`);
}

/** The store's key for an id: the server reads ids as UUIDs, so case does not matter. */
const keyOf = (id: string) => id.toLowerCase();

/**
 * `If-Match` as the server reads it: the first tag of a list, `W/` dropped, `*`
 * as is; null when absent; an unquoted tag is a 400.
 */
function parseIfMatch(header: string | null | undefined): string | null | Response {
  if (!header) return null;
  let first = (header.split(',', 1)[0] ?? '').trim();
  if (first === '*') return '*';
  if (first.startsWith('W/')) first = first.slice(2);
  if (!(first.startsWith('"') && first.endsWith('"') && first.length >= 2)) {
    return HttpResponse.json(
      { detail: `malformed If-Match header value: ${header}` },
      { status: 400 },
    );
  }
  return first;
}

const REFERENCE_KINDS = new Set(['media', 'node', 'annotation']);
const timeOf = (t: { v: number; r: number }) => t.v / t.r;

/**
 * The server's checks of a reference: an unknown kind is a 400; an interval that
 * ends before it starts a 422. Its shape is checked with the annotation.
 */
function referenceRefusal(reference: unknown): Response | undefined {
  const kind = (reference as { kind?: unknown } | null)?.kind;
  if (!REFERENCE_KINDS.has(kind as string)) {
    return HttpResponse.json(
      { detail: `reference.kind must be media|node|annotation, got ${JSON.stringify(kind)}` },
      { status: 400 },
    );
  }
  const interval = (reference as { interval?: { start?: unknown; end?: unknown } }).interval;
  const t = (x: unknown) => x as { v: number; r: number };
  if (
    interval?.start &&
    interval.end &&
    typeof t(interval.start).v === 'number' &&
    typeof t(interval.end).v === 'number' &&
    timeOf(t(interval.end)) < timeOf(t(interval.start))
  ) {
    return unprocessable('interval ends before it starts');
  }
  return undefined;
}

/** `ann` with `patch` applied as the server's `_patched` does, or its refusal. */
function patched(
  ann: Annotation,
  updates: Partial<Annotation>,
  ifMatchHeader: string | null | undefined,
): Annotation | Response {
  const target = parseIfMatch(ifMatchHeader);
  if (target instanceof Response) return target;
  if (target === null) {
    return HttpResponse.json({ detail: 'If-Match header is required for PATCH' }, { status: 428 });
  }
  const currentEtag = annotationEtag(ann);
  if (target !== '*' && target !== currentEtag) {
    return HttpResponse.json(
      { detail: `ETag mismatch: have ${currentEtag}, requested If-Match ${target}` },
      { status: 412 },
    );
  }
  if (updates.reference !== undefined) {
    const refused = referenceRefusal(updates.reference);
    if (refused) return refused;
  }
  const parsed = parseStored({ ...ann, ...updates, id: ann.id });
  if (!parsed.success) return unprocessable(parsed.error.message);
  return parsed.data as Annotation;
}

/** One entry of `PATCH /annotations`: the server's `BatchPatchItem`. */
const batchSchema = z.array(
  z
    .object({
      id: z.string().regex(UUID, 'not a UUID'),
      patch: annotationPatchSchema,
      if_match: z.string().nullable().optional(),
    })
    .strict(),
);

/** Entries one `PATCH /annotations` may carry (the server's MAX_BATCH_PATCH). */
const MAX_BATCH_PATCH = 1000;

/** A tier as the server compares two: name, stereotype, parent and metadata, key order aside. */
function sameShape(t: Tier) {
  // Python dict equality: key order does not count, at any depth, and True == 1.
  const sorted = (v: unknown): unknown =>
    typeof v === 'boolean'
      ? Number(v)
      : Array.isArray(v)
        ? v.map(sorted)
        : v && typeof v === 'object'
          ? Object.fromEntries(
              Object.entries(v as Record<string, unknown>)
                .sort(([a], [b]) => a.localeCompare(b))
                .map(([k, x]) => [k, sorted(x)]),
            )
          : v;
  return [t.name, t.stereotype, t.parent ?? null, sorted(t.metadata ?? {})];
}

/** The server's refusal of an annotation on a tier it does not hold (a foreign key). */
function unknownTier(store: Store, tier: string | undefined) {
  if (tier === undefined || store.tiers.has(tier)) return undefined;
  return HttpResponse.json({ detail: `store refused: no tier ${tier}` }, { status: 422 });
}

export function makeHandlers(seed: { annotations?: Annotation[]; tiers?: Tier[] } = {}) {
  const store = freshStore();
  for (const a of seed.annotations ?? [])
    store.annotations.set(keyOf(a.id), { ...a, id: keyOf(a.id) });
  for (const t of seed.tiers ?? []) store.tiers.set(t.name, t);
  // A server holds no annotation on a tier it lacks: a seed's tiers are registered.
  for (const a of seed.annotations ?? []) {
    if (!store.tiers.has(a.tier)) {
      store.tiers.set(a.tier, { name: a.tier, stereotype: 'NONE', parent: null, metadata: {} });
    }
  }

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
      const read = await readJson(request);
      if ('refused' in read) return read.refused;
      // As the server: the body's shape (AnnotationIn), then the reference's kind,
      // then the annotation, then a taken id, then the tier.
      const shape = annotationInSchema.safeParse(read.value);
      if (!shape.success) return unprocessable(shape.error.message);
      const refusedKind = referenceRefusal(shape.data.reference);
      if (refusedKind) return refusedKind;
      const { confidence, provenance, ...rest } = shape.data;
      const id = keyOf(shape.data.id ?? crypto.randomUUID());
      const candidate = {
        ...rest,
        id,
        // The server fills a missing provenance (its `default_provenance`).
        provenance: provenance
          ? canonicalProvenance(provenance)
          : {
              was_generated_by: 'server:lacing',
              was_attributed_to: 'anonymous',
              was_derived_from: [],
              generated_at_time: { v: Math.round(Date.now() * 24), r: 24000 }, // RationalTime.now()
              activity: 'create',
            },
        confidence: confidence ?? null, // the server always answers the field
      };
      const parsed = parseStored(candidate);
      if (!parsed.success) {
        return HttpResponse.json({ detail: parsed.error.message }, { status: 422 });
      }
      if (store.annotations.has(id)) {
        return HttpResponse.json({ detail: `annotation ${id} already exists` }, { status: 409 });
      }
      const refused = unknownTier(store, parsed.data.tier);
      if (refused) return refused;
      const created = parsed.data as Annotation;
      store.annotations.set(id, created);
      return HttpResponse.json(created, {
        status: 201,
        headers: { ETag: annotationEtag(created) },
      });
    }),

    http.get('/api/annotations/:id', ({ params }) => {
      const bad = badId(String(params.id));
      if (bad) return bad;
      const ann = store.annotations.get(keyOf(String(params.id)));
      if (!ann) return HttpResponse.json({ detail: 'not found' }, { status: 404 });
      return HttpResponse.json(ann, { headers: { ETag: annotationEtag(ann) } });
    }),

    http.patch('/api/annotations/:id', async ({ params, request }) => {
      // The server validates the path id and the body before anything else, so a
      // bad patch is a 422 even for an id that does not exist.
      const id = String(params.id);
      const read = await readJson(request);
      if ('refused' in read) return read.refused;
      const updates = patchUpdates(read.value);
      if (typeof updates === 'string') return unprocessable(updates);
      const bad = badId(id);
      if (bad) return bad;
      const ann = store.annotations.get(keyOf(id));
      if (!ann) return HttpResponse.json({ detail: `annotation ${id} not found` }, { status: 404 });
      const next = patched(ann, updates, request.headers.get('if-match'));
      if (next instanceof Response) return next;
      const refused = unknownTier(store, next.tier);
      if (refused) return refused;
      store.annotations.set(keyOf(id), next);
      return HttpResponse.json(next, { headers: { ETag: annotationEtag(next) } });
    }),

    // Several patches, all of them or none, each checked as the single PATCH checks
    // it; the first failure's status, with every failing entry in `detail`.
    http.patch('/api/annotations', async ({ request }) => {
      const read = await readJson(request);
      if ('refused' in read) return read.refused;
      const items = batchSchema.safeParse(read.value);
      if (!items.success) return unprocessable(items.error.message);
      const entries = items.data;
      if (entries.length < 1 || entries.length > MAX_BATCH_PATCH) {
        return unprocessable(`give 1 to ${MAX_BATCH_PATCH} entries`);
      }
      if (new Set(entries.map((e) => e.id.toLowerCase())).size !== entries.length) {
        return unprocessable('an id appears more than once');
      }
      const updated: Annotation[] = [];
      const failures: { id: string; status: number; detail: unknown }[] = [];
      for (const entry of entries) {
        const ann = store.annotations.get(keyOf(entry.id));
        const updates = patchUpdates(entry.patch) as Partial<Annotation>;
        const next = ann
          ? patched(ann, updates, entry.if_match)
          : HttpResponse.json({ detail: `annotation ${entry.id} not found` }, { status: 404 });
        if (next instanceof Response) {
          const body = (await next.clone().json()) as { detail: unknown };
          failures.push({ id: keyOf(entry.id), status: next.status, detail: body.detail });
        } else {
          updated.push(next);
        }
      }
      if (failures.length) {
        return HttpResponse.json({ detail: failures }, { status: failures[0]?.status ?? 422 });
      }
      for (const next of updated) {
        const refused = unknownTier(store, next.tier);
        if (refused) return refused; // the store refuses the whole write
      }
      for (const next of updated) store.annotations.set(next.id, next);
      return HttpResponse.json(updated.map((a) => ({ annotation: a, etag: annotationEtag(a) })));
    }),

    http.delete('/api/annotations/:id', ({ params }) => {
      const id = String(params.id);
      const bad = badId(id);
      if (bad) return bad;
      if (!store.annotations.delete(keyOf(id))) {
        return HttpResponse.json({ detail: 'not found' }, { status: 404 });
      }
      return new HttpResponse(null, { status: 204 });
    }),

    // --- tiers ----------------------------------------------------------
    http.get('/api/tiers', () => HttpResponse.json(Array.from(store.tiers.values()))),

    http.post('/api/tiers', async ({ request }) => {
      const read = await readJson(request);
      if ('refused' in read) return read.refused;
      const parsed = tierSchema.safeParse(read.value);
      if (!parsed.success) return unprocessable(parsed.error.message);
      // As the server: the tier's own rules, then another definition under the
      // name (409; the same one again is fine), then a parent the store lacks.
      const tier = { ...parsed.data, parent: parsed.data.parent ?? null };
      if (tier.stereotype === 'NONE' && tier.parent !== null) {
        return unprocessable('tier refused: stereotype NONE cannot have a parent tier');
      }
      if (tier.stereotype !== 'NONE' && tier.parent === null) {
        return unprocessable(`tier refused: stereotype ${tier.stereotype} requires a parent tier`);
      }
      const existing = store.tiers.get(tier.name);
      if (existing) {
        const same = JSON.stringify(sameShape(existing)) === JSON.stringify(sameShape(tier));
        if (!same) {
          return HttpResponse.json(
            {
              detail: `tier '${tier.name}' already exists with another definition; delete it first to replace it`,
            },
            { status: 409 },
          );
        }
        return HttpResponse.json(existing, { status: 201 });
      }
      if (tier.parent !== null && !store.tiers.has(tier.parent)) {
        return unprocessable(`tier refused: no parent tier ${tier.parent}`);
      }
      store.tiers.set(tier.name, tier);
      return HttpResponse.json(tier, { status: 201 });
    }),

    http.get('/api/tiers/:name', ({ params }) => {
      const tier = store.tiers.get(String(params.name));
      if (!tier) return HttpResponse.json({ detail: 'not found' }, { status: 404 });
      return HttpResponse.json(tier);
    }),

    http.delete('/api/tiers/:name', ({ params }) => {
      // As the server: a tier still in use is refused, an absent one is "deleted".
      const name = String(params.name);
      if (!store.tiers.has(name)) return new HttpResponse(null, { status: 204 });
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
        for (const a of payload.annotations ?? [])
          store.annotations.set(keyOf(a.id), { ...a, id: keyOf(a.id) });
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
