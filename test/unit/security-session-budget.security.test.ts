// bun test test/unit/security-session-budget.security.test.ts
import { expect, test } from 'bun:test';
import { chatCompletion } from '../../src/tools/chat.ts';
import { harness, json } from '../helpers.ts';

test('security: concurrent paid calls cannot exceed the session spend budget', async () => {
  const h = harness({ OPENROUTER_SESSION_BUDGET_USD: '0.01' });
  const route = 'POST /chat/completions';
  const reply = (cost: number) =>
    json({
      id: 'gen-1',
      model: 'acme/m',
      usage: { cost },
      choices: [{ message: { content: 'ok' } }],
    });

  // Control: one paid call under the cap succeeds and counts its reported cost.
  h.fake.on(route, reply(0.001));
  const control = await h.call(chatCompletion, {
    messages: [{ role: 'user', content: 'hi' }],
  });
  expect(control.isError).toBeUndefined();
  expect(h.fake.count(route)).toBe(1);

  // Attack: two paid calls start before either response reports cost over the cap.
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const slow = async () => {
    await gate;
    return reply(0.02);
  };
  h.fake.on(route, slow, slow);
  const attack = [
    h.call(chatCompletion, { messages: [{ role: 'user', content: 'a' }] }),
    h.call(chatCompletion, { messages: [{ role: 'user', content: 'b' }] }),
  ];
  await Bun.sleep(25);
  release();
  const results = await Promise.all(attack);

  expect(h.fake.count(route)).toBe(2);
  expect(results.filter((r) => r.isError === true).length).toBe(1);
});
