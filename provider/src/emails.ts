import { renderEmail } from './email-layout';

export interface ProviderEmail {
  subject: string;
  text: string;
  html: string;
}

export function decisionEmail(decision: 'reject' | 'revoke', hotkey: string, note: string): ProviderEmail {
  const rejected = decision === 'reject';
  const subject = 'Your Kitani ZDR application';
  const status = rejected
    ? `Your ZDR provider application for hotkey ${hotkey} was not approved.`
    : 'Your ZDR approval has been revoked.';
  const review = note ? `${rejected ? "Reviewer's note" : 'Reason'}: ${note}` : undefined;
  const contact = 'Questions: zdrp@kitani.ai';
  return {
    subject,
    text: [status, review, contact].filter(Boolean).join('\n\n'),
    html: renderEmail({ section: 'Provider application', title: subject, message: status, note: review, footer: contact }),
  };
}

export function reviewLoginEmail(link: string, ip: string): ProviderEmail {
  const subject = 'Sign in to Kitani provider review';
  const message = 'The link works once and expires in 15 minutes.';
  const source = `Requested from IP ${ip}.`;
  const note = "If this wasn't you, ignore this email.";
  return {
    subject,
    text: `Sign in to the Kitani provider review page:\n\n${link}\n\n${message} ${source} ${note}`,
    html: renderEmail({
      section: 'Account security', title: subject, message,
      action: { label: 'Sign in', url: link }, note: `${source} ${note}`,
    }),
  };
}
