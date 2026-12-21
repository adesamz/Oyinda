import type { MessagingAdapter } from './types.js';
import { IntegrationError } from './types.js';

/**
 * DEMO-only Resend email delivery with the existing mock SMS transport.
 *
 * Email is delivered to a single allowlisted test inbox. This class intentionally
 * reports mode MOCK: it is not a production-grade replacement for the bank's
 * messaging gateway, and production cannot silently treat mock SMS as live.
 */
export class ResendDemoMessaging implements MessagingAdapter {
  readonly mode = 'MOCK' as const;

  constructor(
    private readonly sms: MessagingAdapter,
    private readonly apiKey: string,
    private readonly from: string,
    private readonly allowedRecipient: string,
  ) {}

  sendSms(to: string, body: string) {
    return this.sms.sendSms(to, body);
  }

  async sendEmail(to: string, subject: string, body: string): Promise<{ providerRef: string }> {
    if (to.trim().toLowerCase() !== this.allowedRecipient.trim().toLowerCase()) {
      throw new IntegrationError('Resend', 'This demo can email only its configured test recipient.', false);
    }

    let response: Response;
    try {
      response = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ from: this.from, to: [to], subject, text: body }),
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new IntegrationError('Resend', 'Email delivery unavailable. Please retry after checking the provider connection.');
    }

    if (!response.ok) {
      // Do not expose provider response bodies or OTP content in application errors or logs.
      throw new IntegrationError('Resend', 'Email was not accepted by the provider. Check verified sender, recipient and API key.', response.status >= 500 || response.status === 429);
    }

    const payload = await response.json() as { id?: unknown };
    if (typeof payload.id !== 'string' || !payload.id) {
      throw new IntegrationError('Resend', 'Provider did not confirm an email reference.');
    }
    return { providerRef: payload.id };
  }
}
