/**
 * SeedFi / Periculum integration preflight.
 *
 * IMPORTANT: presence of an API key is NOT proof that a provider connection works.
 * This module makes no network requests and never returns secret values.
 * Do not activate provider calls until the vendor-specific API contract is verified.
 */
export type ProviderReadiness = {
  provider: 'SeedFi' | 'Periculum';
  credentialPresent: boolean;
  endpointConfigured: boolean;
  status: 'MISSING_CREDENTIAL' | 'AWAITING_CONTRACT' | 'READY_FOR_AUTH_TEST';
  authentication: 'UNCONFIRMED' | 'OAUTH_CLIENT_CREDENTIALS_EXPECTED';
  blockers: string[];
};

/** Return non-sensitive setup diagnostics suitable for internal deployment checks. */
export function providerReadiness(source: NodeJS.ProcessEnv = process.env): ProviderReadiness[] {
  const present = (key: string) => Boolean(source[key]?.trim());
  const validHttps = (key: string) => {
    const value = source[key];
    if (!value) return false;
    try {
      const url = new URL(value);
      return url.protocol === 'https:' && Boolean(url.hostname) && !url.username && !url.password;
    } catch { return false; }
  };
  const seedKey = present('SEEDFI_API_KEY');
  const seedUrl = validHttps('SEEDFI_BASE_URL');
  // Periculum Insights documentation specifies OAuth client_credentials.
  // A single PERICULUM_API_KEY must not be assumed to be a bearer token or client secret.
  const periculumOAuth = present('PERICULUM_CLIENT_ID') && present('PERICULUM_CLIENT_SECRET');
  const periculumAny = present('PERICULUM_API_KEY') || periculumOAuth;
  const periculumUrl = validHttps('PERICULUM_BASE_URL') && validHttps('PERICULUM_AUTH_URL');

  return [
    {
      provider: 'SeedFi',
      credentialPresent: seedKey,
      endpointConfigured: seedUrl,
      authentication: 'UNCONFIRMED',
      status: !seedKey ? 'MISSING_CREDENTIAL' : 'AWAITING_CONTRACT',
      blockers: [
        ...(!seedKey ? ['SEEDFI_API_KEY is missing'] : []),
        ...(!seedUrl ? ['Confirmed HTTPS SEEDFI_BASE_URL is missing'] : []),
        'SeedFi endpoint paths, authorization header and response schema must be confirmed with SeedFi',
      ],
    },
    {
      provider: 'Periculum',
      credentialPresent: periculumAny,
      endpointConfigured: periculumUrl,
      authentication: 'OAUTH_CLIENT_CREDENTIALS_EXPECTED',
      status: !periculumAny ? 'MISSING_CREDENTIAL' : periculumOAuth && periculumUrl ? 'READY_FOR_AUTH_TEST' : 'AWAITING_CONTRACT',
      blockers: [
        ...(!periculumAny ? ['Periculum credentials are missing'] : []),
        ...(!periculumOAuth ? ['Confirm whether the supplied PERICULUM_API_KEY maps to OAuth client ID/secret or obtain the two OAuth credentials'] : []),
        ...(!periculumUrl ? ['Confirmed HTTPS PERICULUM_BASE_URL and PERICULUM_AUTH_URL are required'] : []),
        'Verify the staging tenant, authorization scopes and permitted analytics endpoints before sending any customer data',
      ],
    },
  ];
}
