import { exportJWK, generateKeyPair, SignJWT, type CryptoKey, type JWK } from "jose";

/**
 * A local stand-in for the shared auth's OIDC provider. It signs ID tokens with keys generated in
 * the test isolate; tests never reach the production auth.
 */
export const MOCK_ISSUER = "https://auth.aranlucas.workers.dev/api/auth";

// Match AUTH_CLIENT_ID and AUTH_CLIENT_SECRET in fixtures/room-cloudflare.config.ts.
export const MOCK_CLIENT_ID = "relay-test-client";

export const MOCK_CLIENT_SECRET = "relay-test-client-secret";

const KEY_ID = "mock-signing-key";

export interface MockUser {
  sub: string;
  name: string;
  email?: string;
}

/** Ways a test can spoil the ID token the provider returns. */
export interface IdTokenOverrides {
  userInfoSub?: string;
  noEmail?: boolean;
  missingToken?: boolean;
  scope?: string;
  iss?: string;
  aud?: string;
  /** Seconds since the epoch. */
  exp?: number;
  /** Replaces the nonce from the authorization request; `null` leaves it out. */
  nonce?: string | null;
  /** Signs with a key the provider never published, under the published key ID. */
  untrustedKey?: boolean;
}

interface Grant {
  user: MockUser;
  nonce: string;
  codeChallenge: string;
  redirectURI: string;
  overrides: IdTokenOverrides;
}

interface SigningKeys {
  trusted: CryptoKey;
  untrusted: CryptoKey;
  jwks: { keys: JWK[] };
}

export interface AuthorizationRequest {
  clientID: string | null;
  redirectURI: string | null;
  responseType: string | null;
  scope: string[];
  codeChallengeMethod: string | null;
  nonce: string | null;
  state: string | null;
}

const signingKeys = new Map<string, Promise<SigningKeys>>();

/** One key set per isolate, so a Better Auth instance's cached JWKS always matches. */
function keys(algorithm: string): Promise<SigningKeys> {
  const cached = signingKeys.get(algorithm);

  if (cached) {
    return cached;
  }

  const generated = (async () => {
    const trusted = await generateKeyPair(algorithm, { extractable: true });
    const untrusted = await generateKeyPair(algorithm);
    const publicJWK = await exportJWK(trusted.publicKey);

    return {
      trusted: trusted.privateKey,
      untrusted: untrusted.privateKey,
      jwks: { keys: [{ ...publicJWK, kid: KEY_ID, alg: algorithm, use: "sig" }] },
    };
  })();

  signingKeys.set(algorithm, generated);

  return generated;
}

export function createMockSharedAuth(issuer = MOCK_ISSUER, algorithm = "RS256") {
  const grants = new Map<string, Grant>();
  const accessTokens = new Map<string, MockUser>();
  let tokenRequests = 0;

  async function idToken(grant: Grant): Promise<string> {
    const { trusted, untrusted } = await keys(algorithm);
    const now = Math.floor(Date.now() / 1_000);
    const { overrides } = grant;
    const nonce = overrides.nonce === undefined ? grant.nonce : overrides.nonce;

    return new SignJWT({
      auth_time: now - 60,
      nonce: nonce ?? undefined,
    })
      .setProtectedHeader({ alg: algorithm, kid: KEY_ID })
      .setIssuer(overrides.iss ?? issuer)
      .setAudience(overrides.aud ?? MOCK_CLIENT_ID)
      .setSubject(grant.user.sub)
      .setIssuedAt(now - 60)
      .setExpirationTime(overrides.exp ?? now + 300)
      .sign(overrides.untrustedKey ? untrusted : trusted);
  }

  async function token(request: Request): Promise<Response> {
    tokenRequests += 1;

    // The shared auth enforces the method a client registered with: Create client uses Basic.
    if (basicCredentials(request.headers.get("Authorization")) !== MOCK_CLIENT_SECRET) {
      return Response.json({ error: "invalid_client" }, { status: 401 });
    }

    const form = new URLSearchParams(await request.text());
    const code = form.get("code") ?? "";
    const grant = grants.get(code);
    grants.delete(code);

    if (
      form.has("client_secret") ||
      form.get("grant_type") !== "authorization_code" ||
      !grant ||
      form.get("redirect_uri") !== grant.redirectURI ||
      (await s256(form.get("code_verifier") ?? "")) !== grant.codeChallenge
    ) {
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }

    const accessToken = crypto.randomUUID();
    accessTokens.set(accessToken, {
      ...grant.user,
      sub: grant.overrides.userInfoSub ?? grant.user.sub,
      email: grant.overrides.noEmail ? undefined : grant.user.email,
    });

    return Response.json({
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: 3_600,
      scope: grant.overrides.scope ?? "openid profile email",
      id_token: grant.overrides.missingToken ? undefined : await idToken(grant),
    });
  }

  return {
    get tokenRequests() {
      return tokenRequests;
    },

    /** True for the provider's own URLs, which `respond` answers. */
    owns(url: string): boolean {
      return url.startsWith(`${MOCK_ISSUER}/`);
    },

    /** Answers a request to the provider's discovery, JWKS, token or UserInfo endpoint. */
    async respond(request: Request): Promise<Response> {
      switch (new URL(request.url).pathname) {
        case "/api/auth/.well-known/openid-configuration":
          return Response.json({
            issuer,
            authorization_endpoint: `${MOCK_ISSUER}/oauth2/authorize`,
            token_endpoint: `${MOCK_ISSUER}/oauth2/token`,
            userinfo_endpoint: `${MOCK_ISSUER}/oauth2/userinfo`,
            jwks_uri: `${MOCK_ISSUER}/jwks`,
            response_types_supported: ["code"],
            subject_types_supported: ["public"],
            id_token_signing_alg_values_supported: [algorithm],
            token_endpoint_auth_methods_supported: ["client_secret_basic"],
            code_challenge_methods_supported: ["S256"],
            scopes_supported: ["openid", "profile", "email"],
          });
        case "/api/auth/jwks":
          return Response.json((await keys(algorithm)).jwks);
        case "/api/auth/oauth2/token":
          return token(request);
        case "/api/auth/oauth2/userinfo": {
          const user = accessTokens.get(
            request.headers.get("Authorization")?.replace(/^Bearer /, "") ?? "",
          );

          return user
            ? Response.json({ ...user, email_verified: true })
            : Response.json({ error: "invalid_token" }, { status: 401 });
        }

        default:
          return Response.json({ error: "not_found" }, { status: 404 });
      }
    },

    /** Reads the authorization request Relay redirected the browser to. */
    inspect(authorizationURL: string): AuthorizationRequest {
      const url = new URL(authorizationURL);

      return {
        clientID: url.searchParams.get("client_id"),
        redirectURI: url.searchParams.get("redirect_uri"),
        responseType: url.searchParams.get("response_type"),
        scope: (url.searchParams.get("scope") ?? "").split(" ").filter(Boolean),
        codeChallengeMethod: url.searchParams.get("code_challenge_method"),
        nonce: url.searchParams.get("nonce"),
        state: url.searchParams.get("state"),
      };
    },

    /** Signs the user in at the provider and returns the callback URL the browser follows. */
    authorize(authorizationURL: string, user: MockUser, overrides: IdTokenOverrides = {}): string {
      const url = new URL(authorizationURL);
      const redirectURI = url.searchParams.get("redirect_uri");
      const state = url.searchParams.get("state");
      const nonce = url.searchParams.get("nonce");
      const codeChallenge = url.searchParams.get("code_challenge");

      if (
        url.origin + url.pathname !== `${MOCK_ISSUER}/oauth2/authorize` ||
        url.searchParams.get("client_id") !== MOCK_CLIENT_ID ||
        url.searchParams.get("response_type") !== "code" ||
        url.searchParams.get("code_challenge_method") !== "S256" ||
        redirectURI !== "https://relay.example/api/auth/callback/sidequest" ||
        !validWebRedirect(redirectURI) ||
        !state ||
        !nonce ||
        !codeChallenge
      ) {
        throw new Error(`Unexpected authorization request: ${authorizationURL}`);
      }

      const code = crypto.randomUUID();
      grants.set(code, { user, nonce, codeChallenge, redirectURI, overrides });
      const callback = new URL(redirectURI);
      callback.searchParams.set("code", code);
      callback.searchParams.set("state", state);
      callback.searchParams.set("iss", MOCK_ISSUER);

      return callback.toString();
    },
  };
}

export type MockSharedAuth = ReturnType<typeof createMockSharedAuth>;

function basicCredentials(header: string | null): string | undefined {
  const encoded = header?.match(/^Basic (.+)$/)?.[1];

  if (!encoded) {
    return undefined;
  }

  const [clientID, clientSecret] = atob(encoded)
    .split(":")
    .map((part) => decodeURIComponent(part.replaceAll("+", " ")));

  return clientID === MOCK_CLIENT_ID ? clientSecret : undefined;
}

async function s256(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));

  return btoa(String.fromCodePoint(...new Uint8Array(digest)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

export function validWebRedirect(uri: string) {
  const url = new URL(uri);

  return (
    url.protocol === "https:" &&
    !["localhost", "[::1]"].includes(url.hostname) &&
    !url.hostname.endsWith(".localhost") &&
    !url.hostname.startsWith("127.") &&
    !url.hash
  );
}
