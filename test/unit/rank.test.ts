import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { ErrorCode } from '../../src/errors.ts';
import { decide, rerankDocuments } from '../../src/tools/rank.ts';
import { codeOf, harness, json, textOf } from '../helpers.ts';

describe('rerank_documents', () => {
  const route = 'POST /rerank';
  const docs = ['apples are red', 'the sky is blue', 'bananas are yellow'];

  test('sends the documented body and returns indexes best first', async () => {
    const h = harness({ OPENROUTER_PROVIDER_ONLY: 'cohere' });
    h.fake.on(
      route,
      json({
        id: 'r1',
        model: 'cohere/rerank-v3.5',
        results: [
          { index: 0, relevance_score: 0.2, document: { text: 'x' } },
          { index: 2, relevance_score: 0.9 },
        ],
        usage: { search_units: 1, cost: 0.002 },
      }),
    );
    const res = await h.call(rerankDocuments, { query: 'yellow fruit', documents: docs, top_n: 2 });
    expect(h.fake.last(route).body).toEqual({
      model: 'cohere/rerank-v3.5',
      query: 'yellow fruit',
      documents: docs,
      top_n: 2,
      provider: { only: ['cohere'] },
    });
    expect(res.structuredContent).toEqual({
      model: 'cohere/rerank-v3.5',
      results: [
        { index: 2, score: 0.9 },
        { index: 0, score: 0.2 },
      ],
    });
    expect(textOf(res).split('\n')[0]).toBe('1. [2] 0.9000  bananas are yellow');
    expect(res._meta).toMatchObject({ id: 'r1', usage: { search_units: 1, cost: 0.002 } });
    expect(h.services.or.spentUsd).toBeCloseTo(0.002);
  });

  test('indexes or scores outside what was sent are an error, not data', async () => {
    const bad = [
      { index: 3, relevance_score: 0.5 },
      { index: -1, relevance_score: 0.5 },
      { index: 1.5, relevance_score: 0.5 },
      { index: 0, relevance_score: null },
      { index: 0 },
    ];
    for (const result of bad) {
      const h = harness();
      h.fake.on(route, json({ results: [result] }));
      const res = await h.call(rerankDocuments, { query: 'q', documents: docs });
      expect(codeOf(res)).toBe(ErrorCode.UPSTREAM_HTTP);
    }
  });

  test('an empty result list is an error', async () => {
    const h = harness();
    h.fake.on(route, json({ results: [] }));
    expect(codeOf(await h.call(rerankDocuments, { query: 'q', documents: docs }))).toBe(
      ErrorCode.UPSTREAM_HTTP,
    );
  });

  test('a reply with more results than documents is cut to the documents sent', async () => {
    const h = harness();
    h.fake.on(
      route,
      json({
        results: Array.from({ length: 500 }, (_, i) => ({ index: i % 3, relevance_score: 0.1 })),
      }),
    );
    const res = await h.call(rerankDocuments, { query: 'q', documents: docs });
    expect((res.structuredContent?.results as unknown[]).length).toBe(3);
  });

  test('caps hold before anything is sent', async () => {
    const h = harness();
    const half = 'x'.repeat(100_000);
    const cases: unknown[] = [
      { query: '', documents: docs },
      { query: 'q', documents: [] },
      { query: 'q', documents: ['ok', '  '] },
      { query: 'q', documents: Array.from({ length: 1001 }, () => 'a') },
      { query: 'q', documents: ['x'.repeat(100_001)] },
      { query: 'q', documents: Array.from({ length: 101 }, () => half) },
      { query: 'q', documents: docs, top_n: 0 },
    ];
    for (const args of cases) {
      expect(codeOf(await h.call(rerankDocuments, args))).toBe(ErrorCode.INVALID_INPUT);
    }
    expect(h.fake.requests).toHaveLength(0);
  });

  test('a failed paid call is not retried', async () => {
    const h = harness();
    h.fake.on(route, json({ error: { message: 'down' } }, 500));
    await h.call(rerankDocuments, { query: 'q', documents: docs });
    expect(h.fake.count(route)).toBe(1);
  });
});

describe('decide', () => {
  const route = 'POST /decisions';
  const questions = {
    urgent: {
      type: 'noul',
      instructions: 'Is it urgent?',
      criteria: { yes: 'needs action today', no: 'can wait' },
    },
    team: {
      type: 'choice',
      instructions: 'Which team?',
      criteria: { billing: 'money', infra: 'servers' },
    },
    tone: { type: 'score', instructions: 'How angry?', criteria: ['calm', 'annoyed', 'furious'] },
    amount: {
      type: 'extract_number',
      instructions: 'Refund amount',
      criteria: { null_threshold: 0.5 },
    },
  };

  test('posts to the v1 decisions path and renders each answer type', async () => {
    const h = harness();
    const answers = {
      urgent: { type: 'noul', noul: 0.91 },
      team: { type: 'choice', choice: { billing: 0.2, infra: 0.8 } },
      tone: { type: 'score', score: [0.1, 0.2, 0.7] },
      amount: { type: 'extract_number', value: 42.5 },
    };
    h.fake.on(
      route,
      json({
        id: 'd1',
        model: 'typesafe/jev-1.13',
        answers,
        usage: { input_tokens: 9, output_tokens: 1 },
      }),
    );
    const res = await h.call(decide, { questions, state: 'Server is down, refund me $42.50!' });

    expect(h.fake.last(route).body).toEqual({
      model: 'typesafe/jev-1.13',
      questions,
      state: 'Server is down, refund me $42.50!',
    });
    expect(textOf(res).split('\n')).toEqual([
      'urgent: YES (P(yes)=91.0%)',
      'team: infra (P=80.0%)',
      'tone: level 3 of 3 (P=70.0%)',
      'amount: 42.5',
    ]);
    expect(res.structuredContent).toEqual({ answers });
    expect(res._meta).toMatchObject({ id: 'd1', usage: { input_tokens: 9, output_tokens: 1 } });
  });

  test('question types are not a closed set and state may be structured', async () => {
    const h = harness();
    h.fake.on(
      route,
      json({ answers: { q: { type: 'extract_date_future', value: '2027-01-01' } } }),
    );
    const res = await h.call(decide, {
      questions: { q: { type: 'extract_date_future' } },
      state: { ticket: { body: 'ship by New Year' } },
    });
    expect(res.isError).toBeUndefined();
    expect(textOf(res)).toBe('q: "2027-01-01"');
  });

  test('state is optional and left out of the body when absent', async () => {
    const h = harness();
    h.fake.on(route, json({ answers: { q: { noul: 0.1 } } }));
    await h.call(decide, { questions: { q: { type: 'noul' } } });
    expect(h.fake.last(route).body).not.toHaveProperty('state');
  });

  test('prototype-pollution keys are rejected anywhere, even where zod would drop them', async () => {
    const h = harness();
    const parse = (s: string) => JSON.parse(s) as unknown;
    const cases: unknown[] = [
      parse('{"questions":{"__proto__":{"type":"noul"}}}'),
      parse('{"questions":{"q":{"type":"noul","__proto__":{"x":1}}}}'),
      parse('{"questions":{"q":{"type":"noul","criteria":{"constructor":"a","b":"c"}}}}'),
      parse('{"questions":{"constructor":{"type":"noul"}}}'),
      parse('{"questions":{"q":{"type":"noul"}},"state":{"a":[{"b":{"prototype":1}}]}}'),
      parse('{"questions":{"q":{"type":"noul"}},"state":[{"__proto__":{"polluted":true}}]}'),
    ];
    for (const args of cases) {
      const res = await h.call(decide, args);
      expect(codeOf(res)).toBe(ErrorCode.INVALID_INPUT);
      expect(textOf(res)).toContain('unsafe');
    }
    expect(h.fake.requests).toHaveLength(0);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  test('state nested deeper than the limit is refused, not scanned half way', async () => {
    const h = harness();
    let deep: unknown = { leaf: 1 };
    for (let i = 0; i < 40; i++) deep = { n: deep };
    const res = await h.call(decide, { questions: { q: { type: 'noul' } }, state: deep });
    expect(codeOf(res)).toBe(ErrorCode.INVALID_INPUT);
    expect(textOf(res)).toContain('nesting');
  });

  test('size and count caps hold before anything is sent', async () => {
    const h = harness();
    const q = { type: 'noul' };
    const many = Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`q${i}`, q]));
    const wide = Object.fromEntries(
      Array.from({ length: 100 }, (_, i) => [`k${i}`, 'x'.repeat(10_000)]),
    );
    const cases: unknown[] = [
      {},
      { questions: {} },
      { questions: many },
      { questions: { q: { type: '' } } },
      { questions: { q: { type: 'x'.repeat(65) } } },
      { questions: { q: { type: 'noul', instructions: 'x'.repeat(10_001) } } },
      { questions: { q: { type: 'noul', criteria: ['a'] } }, state: 'x'.repeat(100_001) },
      { questions: { q: { type: 'noul' } }, state: wide },
      {
        questions: Object.fromEntries(
          Array.from({ length: 50 }, (_, i) => [`q${i}`, { type: 'noul', criteria: wide }]),
        ),
      },
    ];
    for (const args of cases) {
      expect(codeOf(await h.call(decide, args))).toBe(ErrorCode.INVALID_INPUT);
    }
    expect(h.fake.requests).toHaveLength(0);
  });

  test('a reply without answers is an error', async () => {
    for (const body of [{ id: 'x' }, { answers: {} }, { answers: [] }]) {
      const h = harness();
      h.fake.on(route, json(body));
      expect(codeOf(await h.call(decide, { questions: { q: { type: 'noul' } } }))).toBe(
        ErrorCode.UPSTREAM_HTTP,
      );
    }
  });

  test('state stays optional in the published JSON schema', () => {
    const schema = z.toJSONSchema(decide.input, { io: 'input' }) as { required?: string[] };
    expect(schema.required).toEqual(['questions']);
  });
});
