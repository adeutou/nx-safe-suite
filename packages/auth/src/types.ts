/**
 * The user, in the same form for every provider. A type rather than an interface, so
 * that it can be given to `@nx-safe-suite/route-guard`.
 */
export type AuthUser = {
  id: string;
  /** Empty if the provider does not know any. */
  roles: string[];
  /** `resource:action` pairs. */
  permissions?: string[];
  email?: string;
  /** Undefined if the provider does not say. Check it before trusting `email`. */
  emailVerified?: boolean;
  name?: string;
  image?: string;
  /** Organization in which the user is working at the moment. */
  organizationId?: string;
  /** ID of the member of your staff who is acting as this user. */
  impersonatedBy?: string;
};

export interface AuthSession<Raw = unknown, User extends AuthUser = AuthUser> {
  user: User;
  /** Name of the adapter that found it. */
  provider: string;
  sessionId?: string;
  expiresAt?: Date;
  /** What the provider returned. */
  raw: Raw;
}

/** What an adapter returns. `createAuth` adds the name of the provider. */
export type ProviderSession<Raw = unknown> = Omit<AuthSession<Raw>, "provider"> & {
  provider?: string;
};

/** Connects a provider. Implement it for one that has no adapter. */
export interface AuthProvider<Raw = unknown> {
  readonly name: string;
  /**
   * True if the provider finds the current request by itself, as Auth.js and Clerk do.
   * It then gets empty headers when there are none.
   */
  readonly ambient?: boolean;
  /**
   * Returns null if nobody is signed in. Throws if it cannot tell, so that an outage is
   * not taken for a visitor.
   */
  authenticate(request: { headers: Headers }): Promise<ProviderSession<Raw> | null>;
}
