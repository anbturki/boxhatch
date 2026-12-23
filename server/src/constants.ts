export const WORKSPACE = "/workspace";
export const TEMP = "/tmp";
/** `/tmp` is a quarter of the size of `/workspace`. */
export const TEMP_SHARE = 4;
export const BACKGROUND_LOGS = `${TEMP}/commands`;

/** The user every sandbox runs as. */
export const SANDBOX_UID = 1000;

export const PROXY_PORT = 3128;

export const SECOND_MS = 1_000;
export const MEBIBYTE = 1_048_576;

export const HTTP_STATUS = {
  ok: 200,
  created: 201,
  accepted: 202,
  noContent: 204,
  seeOther: 303,
  badRequest: 400,
  unauthorized: 401,
  forbidden: 403,
  notFound: 404,
  conflict: 409,
  lengthRequired: 411,
  tooLarge: 413,
  tooMany: 429,
  serverError: 500,
  badGateway: 502,
  unavailable: 503,
  insufficientStorage: 507,
} as const;
