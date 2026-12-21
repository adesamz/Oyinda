import type { MessagingAdapter } from './types.js';
import { IntegrationError } from './types.js';

/**
 * SMS transport for a single verified Twilio trial recipient in staging.
 * Email remains on the existing demo mock outbox. This is deliberately MOCK
 * overall, so production checks cannot mistake it for a bank-approved gateway.
 */
export class TwilioDemoMessaging implements MessagingAdapter {
  readonly mode = 'MOCK' as const;

  constructor(
    private readonly fallback: MessagingAdapter,
    private readonly accountSid: string,
    private readonly authToken: string,
    private readonly sender: { from?: string; messagingServiceSid?: string },
    private readonly allowedRecipient: string,
  ) {}

  sendEmail(to: string, subject: string, body: string) {
    return this.fallback.sendEmail(to, subject, body);
  }

  async sendSms(to: string, body: string): Promise<{ providerRef: string }> {
    const normalize = (value: string) => {
      const digits = value.replace(/[\s()-]/g, '');
      if (/^0[789][01]\d{8}$/.test(digits)) return '+234' + digits.slice(1);
      if (/^234[789][01]\d{8}$/.test(digits)) return '+' + digits;
      return digits;
    };
    const recipient = normalize(to);
    if (recipient !== normalize(this.allowedRecipient) || !/^\+234[789][01]\d{8}$/.test(recipient)) {
      throw new IntegrationError('Twilio', 'SMS delivery is restricted to the registered demo test phone.', false);
    }

    const form = new URLSearchParams({ To: recipient, Body: body });
    if (this.sender.messagingServiceSid) form.set('MessagingServiceSid', this.sender.messagingServiceSid);
    else if (this.sender.from) form.set('From', this.sender.from);
    else throw new IntegrationError('Twilio', 'An SMS-capable sender has not been configured.', false);

    let response: Response;
    try {
      response = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${this.accountSid}/Messages.json`, {
        method: 'POST',
        headers: {
          Authorization: 'Basic ' + Buffer.from(`${this.accountSid}:${this.authToken}`).toString('base64'),
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: form.toString(),
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new IntegrationError('Twilio', 'SMS provider could not be reached. Try again later.');
    }
    if (!response.ok) {
      // Do not log the request, OTP body, credentials or vendor response.
      throw new IntegrationError('Twilio', 'SMS was not accepted. Check Twilio trial recipient verification, sender, geographic permissions and credentials.', response.status === 429 || response.status >= 500);
    }
    const payload = await response.json() as { sid?: unknown };
    if (typeof payload.sid !== 'string' || !/^SM[0-9a-f]{32}$/i.test(payload.sid)) {
      throw new IntegrationError('Twilio', 'SMS provider response did not contain a valid message reference.');
    }
    // Twilio acceptance is NOT proof that the carrier has delivered the message.
    return { providerRef: payload.sid };
  }
}
