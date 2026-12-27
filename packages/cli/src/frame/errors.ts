/** Why gyll could not do what it was asked, and what the reader can do about it. */
export class GyllError extends Error {
  /** The GyShell it happened at, when that is not the default one. */
  instance?: string;

  constructor(
    readonly code: string,
    message: string,
    readonly hint?: string,
  ) {
    super(message);
    this.name = "GyllError";
  }

  at(instance: string | undefined): this {
    this.instance = instance;
    return this;
  }
}

export const usageError = (message: string, hint?: string): GyllError =>
  new GyllError("USAGE", message, hint);

export const toGyllError = (error: unknown): GyllError =>
  error instanceof GyllError
    ? error
    : new GyllError(
        "FAILED",
        error instanceof Error ? error.message : String(error),
      );
