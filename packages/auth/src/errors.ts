/** Thrown by `requireUser` when nobody is signed in. */
export class UnauthenticatedError extends Error {
  override name = "UnauthenticatedError";
  readonly status = 401;

  constructor(message = "Nobody is signed in.") {
    super(message);
  }
}

/**
 * The provider could not tell who the user is, e.g. because it is not reachable or
 * not well configured. Not the same as nobody being signed in.
 */
export class AuthProviderError extends Error {
  override name = "AuthProviderError";
  readonly status = 503;

  constructor(
    readonly provider: string,
    message: string,
    options?: ErrorOptions,
  ) {
    super(`${provider}: ${message}`, options);
  }
}
