import { expect, spyOn, test } from 'bun:test';
import { resendMailer } from '../src/crypto';
import { decisionEmail, reviewLoginEmail } from '../src/emails';

const hotkey = '5' + 'A'.repeat(47);
const login = 'https://provider.example/admin#login=example_single-use_token';

test('rejection preserves the plain-text message and escapes multiline reviewer input in HTML', () => {
  const note = 'Check A & B.\r\n<img src="invalid">';
  const { subject, text, html } = decisionEmail('reject', hotkey, note);
  expect(subject).toBe('Your Kitani ZDR application');
  expect(text).toBe(`Your ZDR provider application for hotkey ${hotkey} was not approved.\n\nReviewer's note: ${note}\n\nQuestions: zdrp@kitani.ai`);
  expect(html).toContain(hotkey);
  expect(html).toContain('Check A &amp; B.<br>&lt;img src=&quot;invalid&quot;&gt;');
  expect(html).toContain('zdrp@kitani.ai');
  expect(html).not.toMatch(/<(img|script|a)\b/i);
});

test('revocation omits hotkey and empty reason and includes a reason when provided', () => {
  const { text, html } = decisionEmail('revoke', hotkey, '');
  expect(text).toBe('Your ZDR approval has been revoked.\n\nQuestions: zdrp@kitani.ai');
  expect(html).not.toContain('Reason:');
  expect(html).not.toContain(hotkey);
  const withNote = decisionEmail('revoke', hotkey, 'A & B');
  expect(withNote.text).toContain('Reason: A & B');
  expect(withNote.html).toContain('Reason: A &amp; B');
});

test('review sign-in keeps the exact one-use fragment, expiration and source in both versions', () => {
  const { subject, text, html } = reviewLoginEmail(login, '192.0.2.45');
  expect(subject).toBe('Sign in to Kitani provider review');
  expect(text).toBe(`Sign in to the Kitani provider review page:\n\n${login}\n\nThe link works once and expires in 15 minutes. Requested from IP 192.0.2.45. If this wasn't you, ignore this email.`);
  expect(html).toContain(`href="${login}"`);
  expect(html.match(/#login=/g)).toHaveLength(1);
  expect(html).toContain('works once and expires in 15 minutes.');
  expect(html).toContain('Requested from IP 192.0.2.45.');
  expect(html).toContain('ignore this email.');
  expect(html).not.toMatch(/<(img|script)\b/i);
  expect(() => reviewLoginEmail('javascript:void(0)', 'unknown')).toThrow();
});

test('Resend receives both versions in a single request to the original recipient', async () => {
  const message = reviewLoginEmail(login, 'unknown');
  const request = spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'));
  try {
    await resendMailer('fixture', 'sender@example.com')('reviewer@example.com', message);
    expect(request).toHaveBeenCalledTimes(1);
    const [url, init] = request.mock.calls[0];
    expect(url).toBe('https://api.resend.com/emails');
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual({
      from: 'sender@example.com', to: ['reviewer@example.com'], ...message,
    });
  } finally {
    request.mockRestore();
  }
});
