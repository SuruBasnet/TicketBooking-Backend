/** Anything the client can fix or should be told about plainly. */
export class ApiError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export const notFound = (what: string) =>
  new ApiError(404, 'not_found', `${what} not found`);

export const badRequest = (message: string, details?: unknown) =>
  new ApiError(400, 'bad_request', message, details);

/** Lost the race for a seat, or the tier ran out. Not a fault on our side. */
export const soldOut = (message: string, details?: unknown) =>
  new ApiError(409, 'unavailable', message, details);
