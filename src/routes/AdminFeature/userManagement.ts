import express from "express";
import rateLimit from "express-rate-limit";
import { protect, authorize } from "../../middleware/authmiddleware";
import {
  getMe,
  updateMe,
  changeMyPassword,
} from "../../controllers/AdminFeature/profile.controller";
import {
  createBranchAdmin,
  getAllBranchAdmins,
  deleteBranchAdmin,
  createServiceAdmin,
  getAllServiceAdmins,
  deleteServiceAdmin,
  createPartAdmin,
  getAllPartAdmins,
  deletePartAdmin,
  createDeveloper,
  getAllDevelopers,
  deleteDeveloper,
  createStaff,
  getAllStaff,
  deleteStaff,
  createFinance,
  getAllFinance,
  deleteFinance,
} from "../../controllers/AdminFeature/usermanagement.controller";

import { validateNewUser } from "../../utils/userValidation";
const router = express.Router();

// All routes require authentication
router.use(protect);

// Password changes are gated on a shared security code, so they are worth
// rate limiting on their own — the global 100-per-15-min API limiter leaves far
// too much room to guess it. Keyed by user id rather than IP: every branch
// shares one office connection, so an IP key would let one user's failed
// attempts lock out their colleagues.
const passwordChangeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  keyGenerator: (req) => String((req as any).user?._id ?? "anonymous"),
  message: {
    success: false,
    message:
      "Too many password change attempts. Please try again in 15 minutes.",
  },
});

// ===== CURRENT USER PROFILE (any authenticated role — own profile only) =====
router.get("/me", getMe);
router.patch("/me", updateMe);
router.patch("/me/password", passwordChangeLimiter, changeMyPassword);

// ===== BRANCH-ADMIN (Super-Admin only) =====
router.post("/branch-admin", authorize("Super-Admin"), validateNewUser(), createBranchAdmin);
router.get("/branch-admins", authorize("Super-Admin"), getAllBranchAdmins);
router.delete("/branch-admin/:id", authorize("Super-Admin"), deleteBranchAdmin);

// ===== SERVICE-ADMIN (Super-Admin any branch; Branch-Admin own branch) =====
router.post(
  "/service-admin",
  authorize("Super-Admin", "Branch-Admin"),
  validateNewUser(),
  createServiceAdmin,
);
router.get(
  "/service-admins",
  authorize("Super-Admin", "Branch-Admin"),
  getAllServiceAdmins,
);
router.delete(
  "/service-admin/:id",
  authorize("Super-Admin", "Branch-Admin"),
  deleteServiceAdmin,
);

// ===== PART-ADMIN (Super-Admin any branch; Branch-Admin own branch) =====
router.post(
  "/part-admin",
  authorize("Super-Admin", "Branch-Admin"),
  validateNewUser(),
  createPartAdmin,
);
router.get(
  "/part-admins",
  authorize("Super-Admin", "Branch-Admin"),
  getAllPartAdmins,
);
// Developer — project-wide maintenance role, Super-Admin only (no branch,
// so Branch-Admin has nothing to scope a creation to).
router.post("/developer", authorize("Super-Admin"), validateNewUser(), createDeveloper);
router.get("/developers", authorize("Super-Admin"), getAllDevelopers);
router.delete("/developer/:id", authorize("Super-Admin"), deleteDeveloper);

router.delete(
  "/part-admin/:id",
  authorize("Super-Admin", "Branch-Admin"),
  deletePartAdmin,
);

// ===== SALES (Branch-Admin creates; Super-Admin + Branch-Admin can list/delete) =====
// Sales accounts live in the legacy Staff collection; `/staff` is kept as an
// alias so an older client build keeps working.
router.post(["/sales", "/staff"], authorize("Branch-Admin"), validateNewUser({ position: true }), createStaff);
router.get(["/sales", "/staff"], authorize("Super-Admin", "Branch-Admin"), getAllStaff);
router.delete(
  ["/sales/:id", "/staff/:id"],
  authorize("Super-Admin", "Branch-Admin"),
  deleteStaff,
);

// ===== FINANCE (same rules as Sales) =====
router.post("/finance", authorize("Branch-Admin"), validateNewUser({ position: true }), createFinance);
router.get("/finance", authorize("Super-Admin", "Branch-Admin"), getAllFinance);
router.delete(
  "/finance/:id",
  authorize("Super-Admin", "Branch-Admin"),
  deleteFinance,
);

export default router;
