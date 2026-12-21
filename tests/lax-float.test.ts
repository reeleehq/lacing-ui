// The mock's confidence parser against pydantic's float-from-string rule (lacing-ui#18).
// The fixture lists every string over a small alphabet (up to 4 characters), plus a
// few longer ones, that pydantic 2 reads as a float; anything else it refuses.
// Regenerate it with a pydantic TypeAdapter(float) over the same alphabet.

import { laxFloat } from '@/mocks/handlers';
import { describe, expect, it } from 'vitest';
import fixture from './fixtures/pydantic-float-strings.json';

const accepted = new Set<string>(fixture.accepted);

function* strings(alphabet: string[], maxLen: number): Generator<string> {
  let layer = [''];
  for (let n = 1; n <= maxLen; n++) {
    layer = layer.flatMap((prefix) => alphabet.map((c) => prefix + c));
    yield* layer;
  }
}

describe('the mock reads confidence strings as pydantic does', () => {
  it('agrees on every short string over the alphabet', () => {
    const wrong: string[] = [];
    for (const s of strings(fixture.alphabet, fixture.max_len)) {
      if (laxFloat.safeParse(s).success !== accepted.has(s)) wrong.push(JSON.stringify(s));
    }
    expect(wrong).toEqual([]);
  });

  it.each(fixture.extra)('agrees on %j', (s) => {
    expect(laxFloat.safeParse(s).success).toBe(accepted.has(s));
  });

  it.each(['1_e5', '1._5', '1e_5', '+_1', '._5', 'i_nf'])('takes %j, as pydantic does', (s) => {
    expect(laxFloat.safeParse(s).success).toBe(true);
  });

  it('refuses blanks around underscores', () => {
    expect(laxFloat.safeParse(' 1_0 ').success).toBe(false);
  });
});
