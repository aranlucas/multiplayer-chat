import { textOrFallback } from "../shared/text-fallback";
import { decodeJwt } from "jose";
import { z } from "zod";
import { betterAuth } from "better-auth";
import { genericOAuth } from "better-auth/plugins/generic-oauth";
import { safeParticipantName } from "../shared/protocol";

/**
 * Relay signs people in only through the shared auth (sidequest-labs/auth), with a local Better
 * Auth instance that keeps the session in Relay's own D1 database.
 */
export const SHARED_AUTH_PROVIDER = "sidequest";

/** Better Auth serves the provider callback here. The shared-auth client registers it exactly. */
export const SHARED_AUTH_CALLBACK_PATH = `/api/auth/callback/${SHARED_AUTH_PROVIDER}`;

export interface SharedAuthEnv {
  /** Relay's own D1 database for Better Auth users, accounts and sessions. */
  AUTH_DB?: D1Database;
  AUTH_CLIENT_ID?: string;
  AUTH_CLIENT_SECRET?: string;
  /** Signs Relay's session cookies and encrypts stored tokens. */
  BETTER_AUTH_SECRET?: string;
  /** Relay's public origin, which the callback URL is built from. */
  BETTER_AUTH_URL?: string;
}

type ConfiguredSharedAuthEnv = Required<SharedAuthEnv>;

/** A person signed in through the shared auth. `sub` is their stable shared-auth user ID. */
export interface SignedInViewer {
  sessionId: string;
  sub: string;
  name: string;
}

const REQUIRED_SETTINGS = [
  "AUTH_DB",
  "AUTH_CLIENT_ID",
  "AUTH_CLIENT_SECRET",
  "BETTER_AUTH_SECRET",
  "BETTER_AUTH_URL",
] as const satisfies readonly (keyof SharedAuthEnv)[];

const instances = new WeakMap<SharedAuthEnv, SharedAuth>();

export type SharedAuth = ReturnType<typeof createSharedAuth>;

export function missingSignInSettings(env: SharedAuthEnv): string[] {
  return REQUIRED_SETTINGS.filter((name) => !env[name]);
}

export function signInConfigured(env: SharedAuthEnv): env is ConfiguredSharedAuthEnv {
  return missingSignInSettings(env).length === 0;
}

export function signInConfigurationError(env: SharedAuthEnv): string | undefined {
  const missing = missingSignInSettings(env);

  return missing.length > 0
    ? `Sign-in through the shared auth is not configured. Set ${missing.join(", ")}.`
    : undefined;
}

/**
 * One Better Auth instance per Worker environment: provider discovery runs when it is created.
 * A failed start is forgotten so the next request tries again.
 */
export function sharedAuth(env: ConfiguredSharedAuthEnv): SharedAuth {
  const existing = instances.get(env);

  if (existing) {
    return existing;
  }

  const auth = createSharedAuth(env);
  instances.set(env, auth);
  auth.$context.catch(() => instances.delete(env));

  return auth;
}

const issuer = "https://auth.aranlucas.workers.dev/api/auth";

function createSharedAuth(env: ConfiguredSharedAuthEnv) {
  const auth = betterAuth({
    appName: "Relay",
    baseURL: env.BETTER_AUTH_URL,
    basePath: "/api/auth",
    secret: env.BETTER_AUTH_SECRET,
    database: env.AUTH_DB,
    emailAndPassword: { enabled: false },
    account: {
      encryptOAuthTokens: true,
      // Sign-in attempts write nothing to D1; the encrypted state cookie binds the callback.
      storeStateStrategy: "cookie",
      // Each local user is exactly one shared-auth subject: an email match never links another.
      accountLinking: { enabled: false },
    },
    // A session lasts 30 days from sign-in. Checks stay read-only, so sockets never write to D1.
    session: { expiresIn: 60 * 60 * 24 * 30, disableSessionRefresh: true },
    advanced: {
      // Verified previews use credentialed requests and WebSockets across sites.
      cookies: { session_token: { attributes: { sameSite: "none", secure: true } } },
      ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
    },
    plugins: [
      genericOAuth({
        config: [
          {
            providerId: SHARED_AUTH_PROVIDER,
            clientId: env.AUTH_CLIENT_ID,
            clientSecret: env.AUTH_CLIENT_SECRET,
            // Clients made with Create client authenticate with HTTP Basic, and Auth enforces it.
            authentication: "basic",
            discoveryUrl: `${issuer}/.well-known/openid-configuration`,
            scopes: ["openid", "profile", "email"],
            pkce: true,
            // Skip the provider unless discovery yields an issuer and JWKS to verify ID tokens.
            requireIdTokenVerification: true,
            // genericOAuth verifies the ID token before invoking this hook, but
            // also invokes it when the provider omitted the token. Fail closed.
            async getUserInfo(tokens) {
              if (
                !tokens.idToken ||
                !tokens.accessToken ||
                !["openid", "profile", "email"].every((scope) => tokens.scopes?.includes(scope))
              ) {
                return null;
              }

              const { sub } = decodeJwt(tokens.idToken);

              if (!sub) {
                return null;
              }

              const response = await fetch(`${issuer}/oauth2/userinfo`, {
                headers: { Authorization: `Bearer ${tokens.accessToken}` },
                redirect: "manual",
              });

              if (!response.ok) {
                return null;
              }

              const profile = z
                .object({
                  sub: z.literal(sub),
                  name: z.string().nullish(),
                  email: z.string().nullish(),
                  email_verified: z.boolean().optional(),
                  picture: z.string().nullish(),
                })
                .safeParse(await response.json());

              if (!profile.success) {
                return null;
              }

              const user = profile.data;

              return {
                id: sub,
                sub,
                name: textOrFallback(user.name, "Member"),
                email: textOrFallback(user.email, `${sub}@users.sidequest.invalid`),
                emailVerified: Boolean(user.email && user.email_verified),
                image: user.picture ?? undefined,
              };
            },
            disableProviderLogout: true,
            // Keep names in rooms current with the shared-auth profile.
            overrideUserInfo: true,
          },
        ],
      }),
    ],
  });

  return auth;
}

// Check the actual provider Better Auth built, including its verification configuration.
// Never let a failed discovery fall through to the plugin's unchecked retry path.
const aliasEnvironments = new WeakMap<ConfiguredSharedAuthEnv, ConfiguredSharedAuthEnv>();

function loginEnvironment(request: Request, env: ConfiguredSharedAuthEnv) {
  const origin = new URL(request.url).origin;

  if (
    env.BETTER_AUTH_URL !== "https://relay-multiplayer-agent.aranlucas.workers.dev" ||
    origin !== "https://relay.lucasarango.space"
  ) {
    return env;
  }

  const cached = aliasEnvironments.get(env);

  if (cached) {
    return cached;
  }

  const custom = { ...env, BETTER_AUTH_URL: origin };
  aliasEnvironments.set(env, custom);

  return custom;
}

async function pinnedAuth(env: ConfiguredSharedAuthEnv) {
  const auth = sharedAuth(env);
  const context = await auth.$context;
  const provider = context.socialProviders.find((p) => p.id === SHARED_AUTH_PROVIDER);
  const config = provider?.idToken;

  if (
    !provider ||
    provider.issuer !== issuer ||
    !config ||
    !("issuer" in config) ||
    config.issuer !== issuer ||
    config.algorithms?.length !== 1 ||
    config.algorithms[0] !== "RS256"
  ) {
    instances.delete(env);
    throw new Error("Unexpected Sidequest issuer or signing algorithm");
  }

  return auth;
}

/**
 * Starts sign-in with the shared auth and returns the redirect to its authorization page.
 * `returnTo` must already be a same-origin path.
 */
export async function beginSignIn(
  request: Request,
  env: ConfiguredSharedAuthEnv,
  returnTo: string,
): Promise<Response> {
  const { headers, response } = await (
    await pinnedAuth(loginEnvironment(request, env))
  ).api.signInSocial({
    body: { provider: SHARED_AUTH_PROVIDER, callbackURL: returnTo, disableRedirect: true },
    headers: request.headers,
    returnHeaders: true,
  });

  if (!response.url) {
    throw new Error("The shared auth did not return an authorization URL");
  }

  const redirect = new Headers({ Location: response.url, "Cache-Control": "no-store" });

  for (const cookie of headers.getSetCookie()) {
    redirect.append("Set-Cookie", cookie);
  }

  return new Response(null, { status: 302, headers: redirect });
}

/** Completes the shared-auth callback, or serves Better Auth's error page. */
export async function handleAuthRequest(
  request: Request,
  env: ConfiguredSharedAuthEnv,
): Promise<Response> {
  return (await pinnedAuth(loginEnvironment(request, env))).handler(request);
}

/**
 * Resolves the request's Relay session to the shared-auth subject it was created for. Anything
 * short of one valid session bound to exactly one shared-auth account counts as signed out.
 */
export async function readSignedInViewer(
  request: Request,
  env: SharedAuthEnv,
): Promise<SignedInViewer | undefined> {
  if (!signInConfigured(env) || !request.headers.get("Cookie")) {
    return undefined;
  }

  const auth = sharedAuth(env);
  const session = await auth.api.getSession({ headers: request.headers });

  if (!session) {
    return undefined;
  }

  const context = await auth.$context;

  const accounts = (await context.internalAdapter.findAccounts(session.user.id)).filter(
    (account) => account.providerId === SHARED_AUTH_PROVIDER,
  );

  const [account] = accounts;

  if (accounts.length !== 1 || !account?.accountId) {
    return undefined;
  }

  return {
    sessionId: session.session.id,
    sub: account.accountId,
    name: safeParticipantName(session.user.name || "Member"),
  };
}
