import { Request, Response, NextFunction } from "express";

// Letters (any script) plus the punctuation real names carry: "A. K. O'Neil-Das".
const NAME_RE = /^\p{L}[\p{L}\p{M}.'’ -]*$/u;
// Job titles also use "&", "/" and "," — "Sales & Marketing Executive".
const POSITION_RE = /^\p{L}[\p{L}\p{M}.&/,'’ -]*$/u;
const EMAIL_RE = /^[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/;
const PHONE_RE = /^[6-9]\d{9}$/;

export const normalizePhone = (raw: unknown): string => {
  const digits = String(raw ?? "").replace(/[\s()-]/g, "");
  // Accept the forms people paste: +91 98765 43210, 91…, 0…
  return digits.replace(/^(\+?91|0)(?=\d{10}$)/, "");
};

const collapse = (v: unknown) => String(v ?? "").replace(/\s+/g, " ").trim();

/**
 * Validates and normalises name / email / phone (and position when asked) on
 * every user-registration route, so no role can be created with junk like
 * "3e33e". Runs before the controller and rewrites req.body, so controllers
 * only ever see the cleaned values. Missing-field checks stay in the
 * controllers; this only rejects fields that are present but malformed.
 */
export const validateNewUser =
  (opts: { position?: boolean } = {}) =>
  (req: Request, res: Response, next: NextFunction) => {
    const body = req.body ?? {};
    const errors: string[] = [];

    if (body.name !== undefined) {
      const name = collapse(body.name);
      if (name.length < 2 || name.length > 60 || !NAME_RE.test(name)) {
        errors.push("Name must be 2–60 characters, letters only (no digits or symbols)");
      }
      body.name = name;
    }

    if (body.email !== undefined) {
      const email = collapse(body.email).toLowerCase();
      if (email.length > 254 || !EMAIL_RE.test(email)) {
        errors.push("Enter a valid email address");
      }
      body.email = email;
    }

    if (body.phoneNumber !== undefined) {
      const phone = normalizePhone(body.phoneNumber);
      if (!PHONE_RE.test(phone)) {
        errors.push("Phone number must be a valid 10-digit mobile number starting with 6–9");
      }
      body.phoneNumber = phone;
    }

    if (opts.position && body.position !== undefined) {
      const position = collapse(body.position);
      if (position.length < 2 || position.length > 50 || !POSITION_RE.test(position)) {
        errors.push("Position must be 2–50 characters, letters only (no digits)");
      }
      body.position = position;
    }

    if (errors.length) {
      res.status(400);
      return next(new Error(errors.join(". ")));
    }
    req.body = body;
    next();
  };
