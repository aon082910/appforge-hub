// Typed access to the vendored AoN Sign-In module (server/lib/aon-signin, spec 2.0.1).
// The module is plain JavaScript with JSDoc types; tsc does not read it (it lives outside rootDir),
// so the parts the hub uses are typed here. The relative path is the same from src/ and dist/.
// @ts-ignore: vendored JavaScript without a .d.ts, typed by SigninModule below
import * as mod from "../../lib/aon-signin/index.js";

export type HeadersLike = Record<string, string | string[] | undefined>;

export interface RequestInfo {
  remoteAddr: string;
  headers: HeadersLike;
  method?: string;
  host?: string;
  tls?: boolean;
}

export interface Proxies {
  trusted(ip: string): boolean;
  client(remoteAddr: string | undefined | null, headers: HeadersLike): { client: string; local: boolean };
  clientOf(req: RequestInfo): { client: string; local: boolean };
  isHttps(req: RequestInfo): boolean;
  checkOrigin(req: RequestInfo, allowed?: string[]): boolean;
  checkWrite(req: RequestInfo, allowed?: string[]): boolean;
}

export interface SetupCode {
  ensure(): void;
  use(input: string, fn?: () => unknown | Promise<unknown>): Promise<boolean>;
  readonly active: boolean;
}

export interface Limiter {
  blocked(key: string): boolean;
  fail(key: string): void;
  success(key: string): void;
}

export interface SecondStep {
  begin(user: string): string;
  peek(token: string): string | null;
  check(token: string, fn: (user: string) => boolean | Promise<boolean>): Promise<{ user: string; ok: boolean }>;
  end(token: string): void;
}

export interface OIDCCallback {
  code: string;
  verifier: string;
  nonce: string;
  redirectUrl: string;
  /** The account a link round-trip (startLink) was started for; "" for a sign-in. */
  link: string;
}

export interface OIDCClaims {
  issuer: string;
  subject: string;
  key: string;
  claims: Record<string, unknown>;
}

export interface OIDC {
  authorizationEndpoint: string;
  start(): { url: string; binding: string };
  startLink(account: string): { url: string; binding: string };
  callback(query: Record<string, unknown>, binding: string): OIDCCallback;
  tokenForm(cb: OIDCCallback): URLSearchParams;
  checkIDToken(idToken: string, cb: OIDCCallback): OIDCClaims;
}

interface SigninModule {
  hashPassword(pw: string): Promise<string>;
  /** S-PASS-7: with maxCost, only argon2id within those costs is checked. */
  verify(
    pw: string,
    stored: string,
    options?: { maxCost?: { memory: number; time: number; threads: number } }
  ): Promise<{ ok: boolean; needsRehash: boolean }>;
  verifyDummy(pw: string): Promise<void>;
  checkPolicy(pw: string): (Error & { code?: string }) | null;
  MAX_PASSWORD_LEN: number;
  SetupCode: new (announce?: (display: string) => void, options?: { start?: boolean }) => SetupCode;
  SetupBusyError: new () => Error;
  Proxies: { parse(list: string | undefined | null): { proxies: Proxies; bad: string[] } };
  FORWARDING_HEADERS: string[];
  fromNode(req: import("node:http").IncomingMessage): RequestInfo;
  newToken(prefix?: string): string;
  hashToken(token: string): string;
  sessionCookie(name: string, token: string, secure: boolean, maxAge: number): string;
  SESSION_MAX_AGE: number;
  Limiter: new (opts?: { max?: number; windowMs?: number; now?: () => number }) => Limiter;
  limitKey(client: string, username: string): string;
  // Second step (section 12)
  newTOTPSecret(): string;
  totpCode(secret: string, atSeconds: number): string;
  totpVerify(secret: string, code: string, lastStep: number, now: number): number | null;
  totpURI(issuer: string, account: string, secret: string): string;
  newBackupCodes(): { codes: string[]; hashes: string[] };
  useBackupCode(code: string, hashes: string[]): { ok: boolean; rest: string[] };
  SecondStep: new () => SecondStep;
  StepEndedError: new () => Error;
  StepBusyError: new () => Error;
  PendingFullError: new () => Error;
  SECOND_STEP_TTL: number;
  // Single sign-on (section 11)
  OIDC: new (opts: { issuer: string; clientId: string; redirectUrl: string; authorizationEndpoint: string }) => OIDC;
  OIDCError: new (kind: string) => Error & { kind: string };
  checkDiscovery(issuer: string, doc: unknown): void;
  idTokenFrom(body: unknown): string;
  ssoNeedsSecondStep(admin: boolean, providerTwoFactor: boolean): boolean;
  OIDC_STATE_TTL: number;
  SSO_LIMIT_NAME: string;
}

export const signin = mod as unknown as SigninModule;

/** The vendored module's folder. Generated apps get a copy of it in their lib/ folder. */
export const SIGNIN_MODULE_DIR = new URL("../../lib/aon-signin/", import.meta.url);
