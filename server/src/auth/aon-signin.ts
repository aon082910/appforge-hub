// Typed access to the vendored AoN Sign-In module (server/lib/aon-signin, spec 1.0.1).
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

interface SigninModule {
  hashPassword(pw: string): Promise<string>;
  verify(pw: string, stored: string): Promise<{ ok: boolean; needsRehash: boolean }>;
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
}

export const signin = mod as unknown as SigninModule;

/** The vendored module's folder. Generated apps get a copy of it in their lib/ folder. */
export const SIGNIN_MODULE_DIR = new URL("../../lib/aon-signin/", import.meta.url);
