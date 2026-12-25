import { expect, it } from 'vitest';
import { waitForContent } from '../src/api/content-wait.js';
import { ariaDiff } from '../src/api/diff.js';
import { REDACTED, redactText, redactValue } from '../src/shared/redact.js';

it('masks browser form encoding including punctuation', () => {
  const secret = "pass !'()~";
  expect(redactText(new URLSearchParams({ pw: secret }).toString(), [secret])).toBe(`pw=${REDACTED}`);
});

it('masks malformed UTF-16 and still filters other secrets', () => {
  const secrets = ['abc\ud800', 'hunter2'];
  expect(redactText(JSON.stringify(secrets), secrets)).toBe(JSON.stringify([REDACTED, REDACTED]));
});

it('keeps structured events valid when an OTP matches a numeric field', () => {
  const event = { tabId: 123456, message: 'code 123456' };
  expect(redactValue(event, ['123456'])).toEqual({ tabId: 123456, message: `code ${REDACTED}` });
});

it('reports text-only removals on a 20,000-line page', () => {
  const next = Array.from({ length: 19_999 }, (_, i) => `- button [ref=e${i + 1}]`).join('\n');
  const diff = ariaDiff(next + '\n- text: Offline', next);
  expect(diff.removed).toBe(1);
  expect(diff.text).toContain('1 text line removed');
});

it('never reports an internal error document as ready when the budget expires', async () => {
  const state = await waitForContent(async () => ({
    href: 'chrome-error://chromewebdata/', ready: 'complete', chars: 2000, head: 'Page unavailable',
  }), 0);
  expect(state).toBe('unknown');
});
