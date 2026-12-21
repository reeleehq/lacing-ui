// Annotation envelope, Reference union, Provenance, Tier — hand-written
// mirrors of lacing.model and lacing.tier.
//
// Hand-written rather than codegened (see scripts/codegen.mjs comment): the
// envelope evolves rarely and we want explicit control over the wire shape.
// The `body: Record<string, unknown>` field is validated separately by the
// Zod schema looked up from `body_schema_uri` in src/types/generated/.

import { z } from 'zod';
import { rationalTimeSchema, timeIntervalSchema } from './time';

// --- References ------------------------------------------------------------

export const mediaRefSchema = z
  .object({
    kind: z.literal('media'),
    // The server's MediaRef takes any string, the empty one too: a mirror that
    // refused it could not read what the server stores (reeleehq/lacing-ui#16).
    asset_id: z.string(),
    interval: timeIntervalSchema,
  })
  .strict();

export const nodeRefSchema = z
  .object({
    kind: z.literal('node'),
    // Any string, as the server's NodeRef (see asset_id above).
    scene_path: z.string(),
    interval: timeIntervalSchema,
  })
  .strict();

export const annotationRefSchema = z
  .object({
    kind: z.literal('annotation'),
    target_id: z.guid(),
    interval: timeIntervalSchema.nullable().optional(),
  })
  .strict();

export const referenceSchema = z.discriminatedUnion('kind', [
  mediaRefSchema,
  nodeRefSchema,
  annotationRefSchema,
]);

export type Reference = z.infer<typeof referenceSchema>;
export type MediaRef = z.infer<typeof mediaRefSchema>;
export type NodeRef = z.infer<typeof nodeRefSchema>;
export type AnnotationRef = z.infer<typeof annotationRefSchema>;

// --- Provenance ------------------------------------------------------------

/** The activities lacing names; the server takes any string, so a record read from it may carry another. */
export const provenanceActivity = z.enum(['create', 'import', 'derive', 'migrate', 'infer']);

/**
 * One upstream reference in `was_derived_from`: an annotation id (UUID) or an
 * artifact asset_id (64-hex sha256) — mirrors the backend's widened
 * `ProvenanceRef` union (lacing#14, defect D5). The formats are disjoint
 * (36-char hyphenated vs 64 hex), so no discrimination ambiguity. The server also
 * reads a UUID as 32 bare hex digits or `{…}`; the UI never sends those forms.
 */
export const provenanceRefSchema = z.union([z.guid(), z.string().regex(/^[0-9a-f]{64}$/)]);

/** An asset id: 64 lower-case hex digits (the server's `AssetId`). */
const assetIdSchema = z.string().regex(/^[0-9a-f]{64}$/);

/**
 * Provenance as lacing main has it (lacing#105, #111, #112): the optional
 * `made_at_time`, `parameters_digest` and `was_derived_from_roles`, and a free
 * `activity` string (`provenanceActivity` lists the ones lacing names). The server
 * always answers the optional fields, null when not given.
 */
export const provenanceSchema = z
  .object({
    was_generated_by: z.string(),
    was_attributed_to: z.string(),
    was_derived_from: z.array(provenanceRefSchema).default([]),
    generated_at_time: rationalTimeSchema,
    activity: z.string().default('create'),
    parameters_digest: assetIdSchema.nullable().optional(),
    was_derived_from_roles: z.record(z.string(), z.string()).nullable().optional(),
    made_at_time: rationalTimeSchema.nullable().optional(),
  })
  .strict()
  .superRefine((p, ctx) => {
    // Keys of the roles map must appear in was_derived_from (compared lower-case).
    const known = new Set((p.was_derived_from ?? []).map((ref) => ref.toLowerCase()));
    const stray = Object.keys(p.was_derived_from_roles ?? {}).filter(
      (key) => !known.has(key.toLowerCase()),
    );
    if (stray.length) {
      ctx.addIssue({
        code: 'custom',
        path: ['was_derived_from_roles'],
        message: `keys not in was_derived_from: ${stray.sort().join(', ')}`,
      });
    }
  });

export type ProvenanceRef = z.infer<typeof provenanceRefSchema>;

export type Provenance = z.infer<typeof provenanceSchema>;

// --- Tier stereotypes ------------------------------------------------------

export const tierStereotype = z.enum([
  'NONE',
  'TIME_SUBDIVISION',
  'INCLUDED_IN',
  'SYMBOLIC_SUBDIVISION',
  'SYMBOLIC_ASSOCIATION',
]);

export type TierStereotype = z.infer<typeof tierStereotype>;

// --- Annotation envelope ---------------------------------------------------

const bodySchemaUri = z.string().regex(/^annot:\/\/schema\/[a-z0-9-]+\/v\d+$/, {
  message: 'must look like "annot://schema/<name>/v<major>"',
});

export const annotationSchema = z
  .object({
    id: z.guid(),
    tier: z.string().min(1),
    reference: referenceSchema,
    body: z.record(z.string(), z.unknown()),
    body_schema_uri: bodySchemaUri,
    provenance: provenanceSchema,
    confidence: z.number().min(0).max(1).nullable().optional(),
  })
  .strict();

export type Annotation = z.infer<typeof annotationSchema>;
