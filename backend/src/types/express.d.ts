// Set only by requireAuth. Read it through getUserId(req), never directly.
declare global {
  namespace Express {
    interface Request {
      userId?: string;
    }
  }
}

export {};
