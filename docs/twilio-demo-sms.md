# Credit360 — Twilio trial SMS verification (DEMO ONLY)

This integration sends actual SMS OTPs only to one approved synthetic-customer test recipient. The core-banking account and SMS destination are still validated by Credit360's existing onboarding flow; it does not allow choosing an arbitrary receiver for an account. Email continues to use the local `mock_outbox`.

## Configure Twilio

1. Create a [Twilio trial](https://www.twilio.com/try-twilio) using your own Nigerian phone number and verify the destination in the Twilio Console. Trial restrictions vary by account. Check [trial documentation](https://www.twilio.com/docs/usage/trials), **Messaging Geographic Permissions**, sender eligibility and available free units. A trial cannot generally send to unverified recipients.
2. In the Twilio Console get **Account SID** (`AC...`), **Auth Token**, and an SMS-enabled **From number** (`+...`) or Messaging Service SID (`MG...`) authorized for sending. Never commit tokens to GitHub or paste them into support chats.
3. In the existing Credit360 **Render staging service**, add these environment variables **privately**:

```dotenv
APP_ENV=staging
MESSAGING_MODE=mock
DEMO_SMS_PROVIDER=twilio
TWILIO_ACCOUNT_SID=<your AC... SID>
TWILIO_AUTH_TOKEN=<your secret auth token>
TWILIO_FROM_NUMBER=<Twilio SMS-enabled +E.164 sender>
# OR use TWILIO_MESSAGING_SERVICE_SID=<MG...> instead of TWILIO_FROM_NUMBER
TWILIO_TEST_RECIPIENT=<your verified test +234 phone>
DEMO_ONBOARDING_TEST_PHONE=<same phone, in local 0... format>
```

The exact **same** recipient must be verified on Twilio and selected as the demo core-banking contact. `DEMO_ONBOARDING_TEST_PHONE` modifies only synthetic account `0100000001` in non-production environments.

4. Redeploy staging and open `/onboarding`. Enter account `0100000001`, choose SMS, enter the phone registered for this demo account and verify the OTP received. Do not reuse OTPs; current OTP expiration and attempt limits still apply.

## Safeguards and troubleshooting

- SMS is **not real** until the Twilio settings are present and `DEMO_SMS_PROVIDER=twilio`. Never set `DEMO_SMS_PROVIDER=twilio` without credentials; the app intentionally refuses to start on an incomplete config.
- The integration refuses to start in `APP_ENV=production` and restricts outbound SMS to one allowlisted recipient.
- A successful Twilio API result means **accepted by Twilio**, **not necessarily delivered to the handset**. Use the Twilio Console message logs to check subsequent carrier status.
- Twilio may reject trial sends because the recipient is not verified, the sender cannot message Nigeria, the destination country is disabled under Messaging Geographic Permissions, or trial limits are exhausted. The application returns a generic error without exposing the OTP or provider credentials.
- SMS delivery failures do **not** fall back to a fake successful mock SMS. Email still uses the mock outbox.
- This is a demo integration, not a bank-approved production SMS gateway. Production integration requires dedicated service infrastructure, provider approvals, delivery callbacks, monitoring, audit and reconciliation.
