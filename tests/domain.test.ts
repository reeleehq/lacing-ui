import { annotationCollection, tierCollection } from '@/domain/collections';
import { annotationSchema, mediaRefSchema, provenanceSchema } from '@/domain/envelope';
import { fromMicros, intervalToMicros, moveInterval, resizeInterval, toMicros } from '@/domain/time';
import { wordV1Schema } from '@/types/generated';
import { describe, expect, it } from 'vitest';

describe('time wire conversions', () => {
  it('round-trips microseconds at the default rate', () => {
    const wire = fromMicros(1_500_000);
    expect(wire).toEqual({ v: 36000, r: 24000 });
    expect(toMicros(wire)).toBe(1_500_000);
  });

  it('projects an interval to micro bounds', () => {
    const interval = { start: { v: 0, r: 24000 }, end: { v: 12000, r: 24000 } };
    expect(intervalToMicros(interval)).toEqual({ start: 0, end: 500_000 });
  });
});

describe('moving and resizing an interval', () => {
  const at = (start: number, end: number, r = 24000, endRate = r) => ({
    start: { v: start, r },
    end: { v: end, r: endRate },
  });

  it('moves both edges by the same ticks, at a rate microseconds do not divide into', () => {
    expect(moveInterval(at(1, 8), 1_000_000)).toEqual(at(24001, 24008));
    expect(moveInterval(at(24001, 24008), -500_000)).toEqual(at(12001, 12008));
  });

  it('stops at zero with the length kept', () => {
    expect(moveInterval(at(100, 300), -9_000_000)).toEqual(at(0, 200));
  });

  it('keeps each edge at its own rate', () => {
    expect(moveInterval(at(1000, 48000, 1000, 24000), 1_000_000)).toEqual(
      at(2000, 72000, 1000, 24000),
    );
  });

  it('puts one edge and leaves the other exactly as it was', () => {
    expect(resizeInterval(at(1, 24000), 'end', 2_000_000)).toEqual(at(1, 48000));
    expect(resizeInterval(at(24000, 48001), 'start', 500_000)).toEqual(at(12000, 48001));
    expect(resizeInterval(at(24000, 48000), 'start', -5)).toEqual(at(0, 48000));
  });

  it('never empties or turns round the interval', () => {
    expect(resizeInterval(at(100, 300), 'end', 0)).toEqual(at(100, 101));
    expect(resizeInterval(at(100, 300), 'start', 9_000_000)).toEqual(at(299, 300));
    expect(resizeInterval(at(1000, 48000, 1000, 24000), 'end', 0)).toEqual(
      at(1000, 24001, 1000, 24000),
    );
  });

  it('returns the interval itself when nothing moved', () => {
    const i = at(24000, 48000);
    expect(moveInterval(i, 10)).toBe(i);
    expect(resizeInterval(i, 'end', 2_000_000)).toBe(i);
  });
});

describe('envelope schemas', () => {
  it('accepts a well-formed annotation with a media reference', () => {
    const ok = annotationSchema.safeParse({
      id: '11111111-2222-3333-4444-555555555555',
      tier: 'words',
      reference: {
        kind: 'media',
        asset_id: 'sha256:abc',
        interval: { start: { v: 0, r: 24000 }, end: { v: 24000, r: 24000 } },
      },
      body: { text: 'hello' },
      body_schema_uri: 'annot://schema/word/v1',
      provenance: {
        was_generated_by: 'user:alice',
        was_attributed_to: 'alice',
        generated_at_time: { v: 0, r: 1 },
      },
    });
    expect(ok.success).toBe(true);
  });

  it('rejects malformed body_schema_uri', () => {
    const result = annotationSchema.safeParse({
      id: '11111111-2222-3333-4444-555555555555',
      tier: 'words',
      reference: mediaRefSchema.parse({
        kind: 'media',
        asset_id: 'sha256:abc',
        interval: { start: { v: 0, r: 24000 }, end: { v: 24000, r: 24000 } },
      }),
      body: {},
      body_schema_uri: 'oops/not/a/uri',
      provenance: provenanceSchema.parse({
        was_generated_by: 'user:alice',
        was_attributed_to: 'alice',
        generated_at_time: { v: 0, r: 1 },
      }),
    });
    expect(result.success).toBe(false);
  });
});

describe('codegened body schemas', () => {
  it('parses a valid word body', () => {
    expect(wordV1Schema.parse({ text: 'banana' })).toMatchObject({ text: 'banana' });
  });
});

describe('zodal collections', () => {
  it('expose a sensible idField for each collection', () => {
    expect(annotationCollection.idField).toBe('id');
    expect(tierCollection.idField).toBe('name');
  });
});

describe('provenance refs (lacing#14 / D5)', () => {
  const base = {
    was_generated_by: 'transform:x@1',
    was_attributed_to: 'agent:x',
    generated_at_time: { v: 0, r: 1 },
  };

  it('accepts annotation UUIDs and 64-hex artifact asset_ids together', () => {
    const parsed = provenanceSchema.parse({
      ...base,
      was_derived_from: ['3b241101-e2bb-4255-8caf-4136c566a962', 'a'.repeat(64)],
    });
    expect(parsed.was_derived_from).toHaveLength(2);
  });

  it('rejects strings that are neither', () => {
    for (const bad of ['not-a-ref', 'A'.repeat(64), 'c'.repeat(63)]) {
      expect(provenanceSchema.safeParse({ ...base, was_derived_from: [bad] }).success).toBe(false);
    }
  });
});
