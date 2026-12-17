import type { NextFunction, Request, Response } from "express";

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /** Anonymous device ID from the x-client-id header. Set by requireClientId. */
      clientId: string;
    }
  }
}

// A UUID fits; so does any other opaque token of 8-128 URL-safe characters.
// The placeholder owner of pre-existing rows ("legacy") is deliberately too short to be claimed.
const CLIENT_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;

/** Rejects requests without a valid x-client-id header and attaches it as req.clientId. */
export function requireClientId(req: Request, res: Response, next: NextFunction): void {
  const clientId = req.get("x-client-id")?.trim();

  if (!clientId || !CLIENT_ID_PATTERN.test(clientId)) {
    res.status(400).json({
      success: false,
      message: "Validation failed",
      errors: [
        {
          field: "x-client-id",
          message: clientId
            ? "x-client-id header must be a UUID (or 8-128 letters, digits, - or _)"
            : "x-client-id header is required",
        },
      ],
    });
    return;
  }

  req.clientId = clientId;
  next();
}
