// One table of requests and the status the lacing server answers to each (reeleehq/lacing-ui#16),
// run against the MSW mock in `tests/mock-parity.test.ts` and against a real server with
// `node scripts/parity-real.mjs <base-url>`. A difference between the mock and the server is a
// failing case on one side, never a hand-copied rule that drifts.
//
// Each case starts from its own data, created through the API under fresh names (`$A1`, `$words`
// become a new UUID and a new tier name per run), so a real server needs no reset. Plain data and
// one runner, no imports: this file runs under Node as it is (type stripping) and under Vitest.

/**
 * One request. `$X` is replaced in the path, in header values, and in the body only under the keys
 * in NAMED_KEYS (anywhere else a `$` is text the case sends); a body string that is all
 * `$annotation:A1:$tier` becomes a whole annotation.
 */
export interface ParityStep {
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  path: string;
  headers?: Record<string, string>;
  /** JSON-encoded unless `raw` is given. */
  body?: unknown;
  /** Sent as is (a malformed body). */
  raw?: string;
  expect: {
    status: number;
    /** A field of the JSON answer (dotted path, numeric parts index arrays) and its value. */
    field?: { path: string; equals: unknown };
  };
}

export interface ParityCase {
  name: string;
  /** Tiers to create first (`parent` and `name` may use `$names`). */
  tiers?: { name: string; stereotype?: string; parent?: string | null }[];
  /** Annotations to create first: `$A1` on a tier. */
  annotations?: { id: string; tier: string; confidence?: number }[];
  steps: ParityStep[];
}

const words = { name: '$words' };
const a1 = { id: '$A1', tier: '$words' };
const a2 = { id: '$A2', tier: '$words' };
const ifMatch = (value: string) => ({ 'content-type': 'application/json', 'if-match': value });
const json = { 'content-type': 'application/json' };
const patchA1 = (body: unknown, match = '*', status = 200): ParityStep => ({
  method: 'PATCH', path: '/annotations/$A1', headers: ifMatch(match), body, expect: { status },
});

const REF = '00000000-0000-4000-8000-0000000000aa';
/** POST an annotation on `$words` whose provenance is the usual one plus `extra`. */
const post = (id: string, extra: Record<string, unknown>, status: number): ParityStep => ({
  method: 'POST', path: '/annotations', headers: json,
  body: {
    id, tier: '$words', reference: MEDIA, body: {}, body_schema_uri: 'annot://schema/word/v1',
    provenance: { was_generated_by: 'user:test', was_attributed_to: 'test', was_derived_from: [], generated_at_time: { v: 0, r: 1 }, activity: 'create', ...extra },
  },
  expect: { status },
});

export const MEDIA = {
  kind: 'media',
  asset_id: 'sha256:asset',
  interval: { start: { v: 0, r: 24000 }, end: { v: 24000, r: 24000 } },
};

/** The annotation a case's `annotations` entry creates. */
export function annotationBody(id: string, tier: string, confidence?: number) {
  return {
    id,
    tier,
    reference: MEDIA,
    body: { text: 'hello' },
    body_schema_uri: 'annot://schema/word/v1',
    provenance: {
      was_generated_by: 'user:test',
      was_attributed_to: 'test',
      was_derived_from: [],
      generated_at_time: { v: 0, r: 1 },
      activity: 'create',
    },
    ...(confidence === undefined ? {} : { confidence }),
  };
}

export const CASES: ParityCase[] = [
  // --- PATCH /annotations/{id}: the body's fields and types first -----------------------------
  {
    name: 'a patch with a field the server does not accept is a 422',
    tiers: [words], annotations: [a1],
    steps: [patchA1({ provenance: {} }, '*', 422), patchA1({ id: 'other' }, '*', 422), patchA1({ colour: 'red' }, '*', 422), patchA1([1], '*', 422)],
  },
  {
    name: 'a patch of the wrong type is a 422, before the lookup',
    steps: [
      { method: 'PATCH', path: '/annotations/$MISSING', headers: ifMatch('*'), body: { tier: 5 }, expect: { status: 422 } },
      { method: 'PATCH', path: '/annotations/$MISSING', headers: ifMatch('*'), body: { colour: 'red' }, expect: { status: 422 } },
    ],
  },
  {
    name: 'a value is checked after the lookup: a missing id is a 404',
    steps: [{ method: 'PATCH', path: '/annotations/$MISSING', headers: ifMatch('*'), body: { confidence: 2 }, expect: { status: 404 } }],
  },
  {
    name: 'a confidence the server reads as a number is accepted',
    tiers: [words], annotations: [a1],
    steps: [
      { ...patchA1({ confidence: '0.5' }), expect: { status: 200, field: { path: 'confidence', equals: 0.5 } } },
      { ...patchA1({ confidence: true }), expect: { status: 200, field: { path: 'confidence', equals: 1 } } },
      patchA1({ confidence: 'high' }, '*', 422),
      patchA1({ confidence: 2 }, '*', 422),
    ],
  },
  {
    name: 'a null field means "leave it"',
    tiers: [words], annotations: [{ ...a1, confidence: 0.25 }],
    steps: [{ ...patchA1({ confidence: null, body: { text: 'hi' } }), expect: { status: 200, field: { path: 'confidence', equals: 0.25 } } }],
  },
  {
    name: 'a reference of an unknown kind is a 400; an invalid one a 422',
    tiers: [words], annotations: [a1],
    steps: [
      patchA1({ reference: { kind: 'bogus' } }, '*', 400),
      patchA1({ reference: { ...MEDIA, interval: { start: { v: 2, r: 1 }, end: { v: 1, r: 1 } } } }, '*', 422),
    ],
  },
  {
    name: 'an empty asset id is accepted',
    tiers: [words], annotations: [a1],
    steps: [patchA1({ reference: { ...MEDIA, asset_id: '' } }, '*', 200)],
  },
  {
    name: 'a patch onto a tier the store lacks is a 422',
    tiers: [words], annotations: [a1],
    steps: [patchA1({ tier: '$nowhere' }, '*', 422)],
  },
  // --- If-Match --------------------------------------------------------------------------------
  {
    name: 'If-Match: missing 428, unquoted 400, stale 412, current, weak and * pass',
    tiers: [words], annotations: [a1],
    steps: [
      { method: 'PATCH', path: '/annotations/$A1', headers: json, body: { confidence: 0.5 }, expect: { status: 428 } },
      patchA1({ confidence: 0.5 }, 'unquoted', 400),
      patchA1({ confidence: 0.5 }, '"stale"', 412),
      patchA1({ confidence: 0.5 }, '$etag:A1', 200),
      patchA1({ confidence: 0.6 }, 'W/$etag:A1', 200),
      patchA1({ confidence: 0.7 }, '*', 200),
    ],
  },
  {
    name: 'If-Match with a list: the first tag is the one compared',
    tiers: [words], annotations: [a1],
    steps: [patchA1({ confidence: 0.5 }, '$etag:A1, "other"', 200), patchA1({ confidence: 0.6 }, '"other", $etag:A1', 412)],
  },
  {
    name: 'If-Match is checked before the patched values',
    tiers: [words], annotations: [a1],
    steps: [patchA1({ confidence: 2 }, '"stale"', 412)],
  },
  // --- ids and bodies ---------------------------------------------------------------------------
  {
    name: 'an id that is not a UUID is a 422',
    steps: [
      { method: 'GET', path: '/annotations/not-a-uuid', expect: { status: 422 } },
      { method: 'PATCH', path: '/annotations/not-a-uuid', headers: ifMatch('*'), body: { confidence: 0.5 }, expect: { status: 422 } },
      { method: 'DELETE', path: '/annotations/not-a-uuid', expect: { status: 422 } },
    ],
  },
  {
    name: 'a body that is not JSON is a 422',
    tiers: [words], annotations: [a1],
    steps: [
      { method: 'PATCH', path: '/annotations/$A1', headers: ifMatch('*'), raw: '{not json', expect: { status: 422 } },
      { method: 'POST', path: '/annotations', headers: json, raw: '{not json', expect: { status: 422 } },
      { method: 'POST', path: '/tiers', headers: json, raw: '{not json', expect: { status: 422 } },
    ],
  },
  {
    name: 'an absent annotation: GET and DELETE are 404',
    steps: [
      { method: 'GET', path: '/annotations/$MISSING', expect: { status: 404 } },
      { method: 'DELETE', path: '/annotations/$MISSING', expect: { status: 404 } },
    ],
  },
  // --- POST /annotations ------------------------------------------------------------------------
  {
    name: 'creating: a taken id is a 409, an unknown tier a 422, an unknown reference kind a 400',
    tiers: [words], annotations: [a1],
    steps: [
      { method: 'POST', path: '/annotations', headers: json, body: '$annotation:A1:$words', expect: { status: 409 } },
      { method: 'POST', path: '/annotations', headers: json, body: '$annotation:A2:$nowhere', expect: { status: 422 } },
      { method: 'POST', path: '/annotations', headers: json, body: { ...annotationBody('$A2', '$words'), reference: { kind: 'bogus' } }, expect: { status: 400 } },
      { method: 'POST', path: '/annotations', headers: json, body: { ...annotationBody('$A2', '$words'), colour: 'red' }, expect: { status: 422 } },
      { method: 'POST', path: '/annotations', headers: json, body: '$annotation:A2:$words', expect: { status: 201 } },
    ],
  },
  // --- tiers ------------------------------------------------------------------------------------
  {
    name: "a tier's own rules: NONE takes no parent, the others need one, and the parent must exist",
    tiers: [words],
    steps: [
      { method: 'POST', path: '/tiers', headers: json, body: { name: '$child', stereotype: 'NONE', parent: '$words' }, expect: { status: 422 } },
      { method: 'POST', path: '/tiers', headers: json, body: { name: '$child', stereotype: 'TIME_SUBDIVISION' }, expect: { status: 422 } },
      { method: 'POST', path: '/tiers', headers: json, body: { name: '$child', stereotype: 'TIME_SUBDIVISION', parent: '$nowhere' }, expect: { status: 422 } },
      { method: 'POST', path: '/tiers', headers: json, body: { name: '$child', stereotype: 'BOGUS' }, expect: { status: 422 } },
      { method: 'POST', path: '/tiers', headers: json, body: { name: '$child', stereotype: 'TIME_SUBDIVISION', parent: '$words' }, expect: { status: 201 } },
    ],
  },
  {
    name: 'posting a tier again: the same definition is fine, another one a 409',
    tiers: [words],
    steps: [
      { method: 'POST', path: '/tiers', headers: json, body: { name: '$words' }, expect: { status: 201 } },
      { method: 'POST', path: '/tiers', headers: json, body: { name: '$words', metadata: { colour: 'red' } }, expect: { status: 409 } },
      { method: 'GET', path: '/tiers/$words', expect: { status: 200, field: { path: 'metadata', equals: {} } } },
    ],
  },
  {
    name: 'deleting a tier: in use is a 409, absent is a 204',
    tiers: [words, { name: '$child', stereotype: 'INCLUDED_IN', parent: '$words' }], annotations: [{ id: '$A1', tier: '$child' }],
    steps: [
      { method: 'DELETE', path: '/tiers/$words', expect: { status: 409 } }, // a parent
      { method: 'DELETE', path: '/tiers/$child', expect: { status: 409 } }, // annotated
      { method: 'DELETE', path: '/tiers/$nowhere', expect: { status: 204 } },
      { method: 'GET', path: '/tiers/$nowhere', expect: { status: 404 } },
    ],
  },
  // --- PATCH /annotations (several, all or none) ------------------------------------------------
  {
    name: 'a batch patch applies every entry, in order, with their ETags',
    tiers: [words], annotations: [a1, a2],
    steps: [
      { method: 'PATCH', path: '/annotations', headers: json, body: [{ id: '$A1', patch: { confidence: 0.5 }, if_match: '*' }, { id: '$A2', patch: { confidence: 0.6 }, if_match: '$etag:A2' }], expect: { status: 200, field: { path: '1.annotation.confidence', equals: 0.6 } } },
      { method: 'GET', path: '/annotations/$A1', expect: { status: 200, field: { path: 'confidence', equals: 0.5 } } },
    ],
  },
  {
    name: 'a batch patch with one failing entry writes nothing and answers its status',
    tiers: [words], annotations: [a1, a2],
    steps: [
      { method: 'PATCH', path: '/annotations', headers: json, body: [{ id: '$A1', patch: { confidence: 0.5 }, if_match: '*' }, { id: '$A2', patch: { confidence: 0.6 }, if_match: '"stale"' }], expect: { status: 412, field: { path: 'detail.0.status', equals: 412 } } },
      { method: 'GET', path: '/annotations/$A1', expect: { status: 200, field: { path: 'confidence', equals: null } } },
      { method: 'PATCH', path: '/annotations', headers: json, body: [{ id: '$A1', patch: { confidence: 0.5 }, if_match: '*' }, { id: '$MISSING', patch: { confidence: 0.6 }, if_match: '*' }], expect: { status: 404 } },
      { method: 'PATCH', path: '/annotations', headers: json, body: [{ id: '$A1', patch: { confidence: 0.5 } }], expect: { status: 428 } },
      { method: 'PATCH', path: '/annotations', headers: json, body: [{ id: '$A1', patch: { tier: '$nowhere' }, if_match: '*' }], expect: { status: 422 } },
      { method: 'GET', path: '/annotations/$A1', expect: { status: 200, field: { path: 'confidence', equals: null } } },
    ],
  },
  {
    name: 'a batch patch must be 1 to 1000 distinct, well-formed entries',
    tiers: [words], annotations: [a1],
    steps: [
      { method: 'PATCH', path: '/annotations', headers: json, body: [], expect: { status: 422 } },
      { method: 'PATCH', path: '/annotations', headers: json, body: [{ id: '$A1', patch: {}, if_match: '*' }, { id: '$A1', patch: {}, if_match: '*' }], expect: { status: 422 } },
      { method: 'PATCH', path: '/annotations', headers: json, body: [{ id: '$A1', patch: { colour: 'red' }, if_match: '*' }], expect: { status: 422 } },
      { method: 'PATCH', path: '/annotations', headers: json, body: [{ id: 'not-a-uuid', patch: {}, if_match: '*' }], expect: { status: 422 } },
      { method: 'PATCH', path: '/annotations', headers: json, body: { id: '$A1' }, expect: { status: 422 } },
    ],
  },
  // --- added after review: POST's order, lax floats, id case, tier metadata, a `$` in a body -------
  {
    name: 'POST checks the body shape before the reference kind (an extra field with a bogus kind is a 422)',
    tiers: [words],
    steps: [
      { method: 'POST', path: '/annotations', headers: json, body: { tier: '$words', reference: { kind: 'bogus' }, body: {}, body_schema_uri: 'annot://x/v1', colour: 'red' }, expect: { status: 422 } },
      { method: 'POST', path: '/annotations', headers: json, body: { tier: 5, reference: { kind: 'bogus' }, body: {}, body_schema_uri: 'annot://x/v1' }, expect: { status: 422 } },
      { method: 'POST', path: '/annotations', headers: json, body: { tier: '$words', reference: 'x', body: {}, body_schema_uri: 'annot://x/v1' }, expect: { status: 422 } },
    ],
  },
  {
    name: 'POST without provenance is filled by the server; a body text keeps its $',
    tiers: [words],
    steps: [
      { method: 'POST', path: '/annotations', headers: json, body: { id: '$A3', tier: '$words', reference: MEDIA, body: { text: 'costs $Total' }, body_schema_uri: 'annot://schema/word/v1' }, expect: { status: 201, field: { path: 'body.text', equals: 'costs $Total' } } },
    ],
  },
  {
    name: 'confidence as hex or binary text is a 422 before the lookup; nan is refused later, as a value',
    tiers: [words], annotations: [a1],
    steps: [
      patchA1({ confidence: '0x1' }, '*', 422),
      patchA1({ confidence: '0b1' }, '*', 422),
      { method: 'PATCH', path: '/annotations/$MISSING', headers: ifMatch('*'), body: { confidence: '0x10' }, expect: { status: 422 } },
      { method: 'PATCH', path: '/annotations/$MISSING', headers: ifMatch('*'), body: { confidence: 'nan' }, expect: { status: 404 } },
      patchA1({ confidence: 'nan' }, '*', 422),
      patchA1({ confidence: ' 1e-1 ' }, '*', 200),
    ],
  },
  {
    name: 'an id in upper case names the same annotation',
    tiers: [words], annotations: [a1],
    steps: [
      { method: 'GET', path: '/annotations/$A1_UPPER', expect: { status: 200 } },
      patchA1({ confidence: 0.25 }, '*', 200),
      { method: 'PATCH', path: '/annotations/$A1_UPPER', headers: ifMatch('*'), body: { confidence: 0.5 }, expect: { status: 200, field: { path: 'confidence', equals: 0.5 } } },
      { method: 'PATCH', path: '/annotations', headers: json, body: [{ id: '$A1_UPPER', patch: { confidence: 0.75 }, if_match: '*' }], expect: { status: 200, field: { path: '0.annotation.confidence', equals: 0.75 } } },
      { method: 'POST', path: '/annotations', headers: json, body: { id: '$A1_UPPER', tier: '$words', reference: MEDIA, body: {}, body_schema_uri: 'annot://schema/word/v1' }, expect: { status: 409 } },
      { method: 'DELETE', path: '/annotations/$A1_UPPER', expect: { status: 204 } },
    ],
  },
  {
    name: 'a tier posted again with its metadata in another key order is the same tier',
    steps: [
      { method: 'POST', path: '/tiers', headers: json, body: { name: '$meta', stereotype: 'NONE', parent: null, metadata: { x: { b: 1, a: 2 } } }, expect: { status: 201 } },
      { method: 'POST', path: '/tiers', headers: json, body: { name: '$meta', stereotype: 'NONE', parent: null, metadata: { x: { a: 2, b: 1 } } }, expect: { status: 201 } },
    ],
  },
  // --- added after the second review: provenance as the server stores it, grouped digits, True == 1 --
  {
    name: 'POST takes a provenance as the server returns it (undo re-posts a record it read)',
    tiers: [words],
    steps: [
      {
        method: 'POST', path: '/annotations', headers: json,
        body: {
          id: '$A4', tier: '$words', reference: MEDIA, body: {}, body_schema_uri: 'annot://schema/word/v1',
          provenance: {
            was_generated_by: 'user:test', was_attributed_to: '', was_derived_from: [], generated_at_time: { v: 0, r: 1 },
            activity: 'edit', made_at_time: null, parameters_digest: null, was_derived_from_roles: null,
          },
          confidence: null,
        },
        expect: { status: 201, field: { path: 'confidence', equals: null } },
      },
    ],
  },
  {
    name: 'confidence digits may be grouped by single underscores',
    tiers: [words], annotations: [a1],
    steps: [
      // On a missing id a parseable value gets past the body check (404), an unparseable one does not (422).
      { method: 'PATCH', path: '/annotations/$MISSING', headers: ifMatch('*'), body: { confidence: '0_5' }, expect: { status: 404 } },
      { method: 'PATCH', path: '/annotations/$MISSING', headers: ifMatch('*'), body: { confidence: '1__0' }, expect: { status: 422 } },
      patchA1({ confidence: '0.2_5' }, '*', 200),
    ],
  },
  // --- provenance fields lacing main has (lacing#105, #111, #112), and the nulls it answers (lacing-ui#18) --
  {
    name: 'provenance: a parameters_digest is 64 lower-case hex, and a roles key names a was_derived_from ref',
    tiers: [words],
    steps: [
      post('$A5', { parameters_digest: 'abc' }, 422),
      post('$A5', { parameters_digest: 'A'.repeat(64) }, 422),
      post('$A5', { parameters_digest: 'a'.repeat(64) }, 201),
      post('$A6', { was_derived_from: [REF], was_derived_from_roles: { other: 'x' } }, 422),
      post('$A6', { was_derived_from: [REF], was_derived_from_roles: { [REF.toUpperCase()]: 'input' } }, 201),
    ],
  },
  {
    name: 'a was_derived_from UUID may be 32 hex, braced or a urn, and is answered hyphenated; a roles key may not',
    tiers: [words],
    steps: [
      ...[REF.toUpperCase(), REF.replaceAll('-', ''), `{${REF}}`, `urn:uuid:${REF}`].map((ref, i): ParityStep => ({
        ...post(`$B${i}`, { was_derived_from: [ref], was_derived_from_roles: { [REF]: 'input' } }, 201),
        expect: { status: 201, field: { path: 'provenance.was_derived_from.0', equals: REF } },
      })),
      post('$B4', { was_derived_from: [`{${REF.replaceAll('-', '')}}`] }, 422),
      post('$B5', { was_derived_from: [`urn:uuid:${REF.replaceAll('-', '')}`] }, 422),
      post('$B6', { was_derived_from: [REF.replaceAll('-', '')], was_derived_from_roles: { [REF.replaceAll('-', '')]: 'input' } }, 422),
      post('$B7', { was_derived_from: [`URN:UUID:${REF}`] }, 422),
      {
        method: 'POST', path: '/annotations', headers: json,
        body: { id: '$B9', tier: '$words', reference: { kind: 'annotation', target_id: REF.replaceAll('-', '').toUpperCase() }, body: {}, body_schema_uri: 'annot://schema/word/v1' },
        expect: { status: 201, field: { path: 'reference.target_id', equals: REF } },
      },
      // Every ref of a list, and in the stored record, not only in the answer to the POST.
      post('$B8', { was_derived_from: [REF, REF.replaceAll('-', '').toUpperCase()] }, 201),
      { method: 'GET', path: '/annotations/$B8', expect: { status: 200, field: { path: 'provenance.was_derived_from.1', equals: REF } } },
    ],
  },
  {
    name: 'POST of an invalid annotation is a 422 (lacing#252)',
    tiers: [words],
    steps: [
      // The control: unchanged, the same body is taken.
      { method: 'POST', path: '/annotations', headers: json, body: '$annotation:A0:$words', expect: { status: 201 } },
      ...[
      { reference: { kind: 'media', asset_id: 'sha256:asset' } },
      { reference: { kind: 'annotation', target_id: 'x' } },
      { body_schema_uri: '' },
      { confidence: 2 },
      { provenance: {} },
    ].map((wrong): ParityStep => ({
      method: 'POST', path: '/annotations', headers: json,
      body: { ...annotationBody('$A9', '$words'), ...wrong },
      expect: { status: 422 },
    })),
    ],
  },
  {
    name: 'an answer carries the fields the server always sends, null when not given',
    tiers: [words],
    steps: [
      { ...post('$A7', {}, 201), expect: { status: 201, field: { path: 'provenance.made_at_time', equals: null } } },
      { method: 'GET', path: '/annotations/$A7', expect: { status: 200, field: { path: 'provenance.parameters_digest', equals: null } } },
      { method: 'GET', path: '/annotations/$A7', expect: { status: 200, field: { path: 'provenance.was_derived_from_roles', equals: null } } },
      {
        method: 'POST', path: '/annotations', headers: json,
        body: { id: '$A8', tier: '$words', reference: { kind: 'annotation', target_id: REF }, body: {}, body_schema_uri: 'annot://schema/word/v1' },
        expect: { status: 201, field: { path: 'reference.interval', equals: null } },
      },
    ],
  },
  {
    name: 'a tier posted again with true where it had 1 is the same tier',
    steps: [
      { method: 'POST', path: '/tiers', headers: json, body: { name: '$flag', stereotype: 'NONE', parent: null, metadata: { x: true } }, expect: { status: 201 } },
      { method: 'POST', path: '/tiers', headers: json, body: { name: '$flag', stereotype: 'NONE', parent: null, metadata: { x: 1 } }, expect: { status: 201 } },
    ],
  },
];

/** The outcome of one case: the steps that answered otherwise. */
export interface ParityResult {
  name: string;
  failures: string[];
}

/**
 * Run the cases against `base` (`http://localhost/api` for the mock, a server's root for the real
 * one) with `fetch`. Fresh names per run: `$A1`..`$MISSING` are new UUIDs, other `$names` are tier
 * names with a run suffix; `$etag:A1` is the annotation's current ETag (read first);
 * `'$annotation:A1:$tier'` as a body is {@link annotationBody}.
 */
/** Body keys whose string values name the case's data (`$A1`, `$words`, `$etag:A1`). */
const NAMED_KEYS = new Set(['id', 'tier', 'parent', 'name', 'target_id', 'if_match']);

export async function runParity(base: string, { cases = CASES, fetchImpl = fetch }: { cases?: ParityCase[]; fetchImpl?: typeof fetch } = {}): Promise<ParityResult[]> {
  const results: ParityResult[] = [];
  for (const c of cases) {
    const run = Math.random().toString(36).slice(2, 8);
    const ids = new Map<string, string>();
    const name = (token: string): string => {
      // `$A1_UPPER` is `$A1`'s UUID in upper case.
      const upper = /^([A-Z][A-Z0-9]*)_UPPER$/.exec(token);
      if (upper) return name(upper[1]!).toUpperCase();
      if (/^[A-Z][A-Z0-9]*$/.test(token)) {
        if (!ids.has(token)) ids.set(token, crypto.randomUUID());
        return ids.get(token)!;
      }
      return `${token}-${run}`;
    };
    const failures: string[] = [];
    // A step whose `$etag:X` could not be read would send a made-up tag and pass a 412 either way.
    const etagOf = async (token: string) => {
      const res = await fetchImpl(`${base}/annotations/${name(token)}`);
      const etag = res.headers.get('etag');
      if (!etag) throw new Error(`could not read the ETag of $${token} (GET answered ${res.status})`);
      return etag;
    };
    const substitute = async (value: unknown, named: boolean): Promise<unknown> => {
      if (typeof value === 'string') {
        const whole = /^\$annotation:([A-Z0-9]+):\$([\w-]+)$/.exec(value);
        if (whole) return annotationBody(name(whole[1]!), name(whole[2]!));
        if (!named) return value;
        let out = value;
        for (const m of value.matchAll(/\$etag:([A-Z0-9]+)/g)) out = out.replace(m[0], await etagOf(m[1]!));
        return out.replace(/\$([A-Za-z][\w]*)/g, (_, token: string) => name(token));
      }
      if (Array.isArray(value)) return Promise.all(value.map((v) => substitute(v, named)));
      if (value && typeof value === 'object') {
        const entries = await Promise.all(
          Object.entries(value).map(async ([k, v]) => [k, await substitute(v, NAMED_KEYS.has(k))] as const),
        );
        return Object.fromEntries(entries);
      }
      return value;
    };
    const send = async (step: Omit<ParityStep, 'expect'>) => {
      const headers = Object.fromEntries(
        await Promise.all(Object.entries(step.headers ?? {}).map(async ([k, v]) => [k, (await substitute(v, true)) as string])),
      );
      const body = step.raw ?? (step.body === undefined ? undefined : JSON.stringify(await substitute(step.body, false)));
      return fetchImpl(`${base}${(await substitute(step.path, true)) as string}`, { method: step.method, headers, body });
    };
    for (const t of c.tiers ?? []) {
      const res = await send({ method: 'POST', path: '/tiers', headers: json, body: { metadata: {}, stereotype: 'NONE', ...t } });
      if (res.status !== 201) failures.push(`setup: tier ${t.name} answered ${res.status}`);
    }
    for (const a of c.annotations ?? []) {
      const res = await send({ method: 'POST', path: '/annotations', headers: json, body: annotationBody(a.id, a.tier, a.confidence) });
      if (res.status !== 201) failures.push(`setup: annotation ${a.id} answered ${res.status}`);
    }
    for (const [i, step] of c.steps.entries()) {
      let res: Response;
      try {
        res = await send(step);
      } catch (error) {
        failures.push(`step ${i + 1} ${step.method} ${step.path}: ${String(error)}`);
        continue;
      }
      const text = await res.text();
      if (res.status !== step.expect.status) {
        failures.push(`step ${i + 1} ${step.method} ${step.path}: ${res.status}, expected ${step.expect.status} (${text.slice(0, 160)})`);
        continue;
      }
      if (step.expect.field) {
        let got: unknown;
        try {
          got = step.expect.field.path.split('.').reduce<unknown>((v, k) => (v as Record<string, unknown> | undefined)?.[k], JSON.parse(text));
        } catch {
          got = undefined;
        }
        // A missing field is not a null one: `equals: null` asks that the field be there.
        const shown = got === undefined ? '<missing>' : got;
        if (JSON.stringify(shown) !== JSON.stringify(step.expect.field.equals)) {
          failures.push(`step ${i + 1} ${step.method} ${step.path}: ${step.expect.field.path} is ${JSON.stringify(got)}, expected ${JSON.stringify(step.expect.field.equals)}`);
        }
      }
    }
    results.push({ name: c.name, failures });
  }
  return results;
}
