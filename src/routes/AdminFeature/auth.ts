import express from "express";
import rateLimit from "express-rate-limit";
import seedAdmin from "../../AdminPrivilege/seeder";
import { protect, authorize } from "../../middleware/authmiddleware";
import {
  loginSuperAdmin,
  logoutSuperAdmin,
  loginBranchAdmin,
  loginServiceAdmin,
  loginPartAdmin,
  loginDeveloper,
  loginStaff,
  loginFinance,
  logout,
  checkOtpPhone,
  otpLogin,
} from "../../controllers/AdminFeature/auth.controller";

const router = express.Router();

// Seed route (development only)
if (process.env.NODE_ENV === "development") {
  router.post("/seed", seedAdmin);
}

// ===== LOGIN (Public) =====
router.post("/super-admin/login", loginSuperAdmin);
router.post("/branch-admin/login", loginBranchAdmin);
router.post("/service-admin/login", loginServiceAdmin);
router.post("/part-admin/login", loginPartAdmin);
router.post("/developer/login", loginDeveloper);
router.post("/sales/login", loginStaff);
router.post("/staff/login", loginStaff); // legacy path
router.post("/finance/login", loginFinance);
// check-phone tells an unauthenticated caller whether a number is a staff
// account, so every request counts against a per-IP cap to stop bulk lookups.
// Hitting it never blocks a login: the OTP form then lets the user request a
// code anyway, and /otp-login still rejects unregistered numbers.
const phoneCheckLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 50,
  message: {
    success: false,
    message: "Too many phone lookups. Please try again in 15 minutes.",
  },
});

router.post("/check-phone", phoneCheckLimiter, checkOtpPhone);
router.post("/otp-login", otpLogin);

// ===== LOGOUT (Protected — any authenticated role) =====
router.post(
  "/super-admin/logout",
  protect,
  authorize("Super-Admin"),
  logoutSuperAdmin,
);

router.post(
  "/logout",
  protect,
  // Developer was missed when the role was added, so DeveloperHeader's logout
  // got a 403 that its catch block swallowed. Super-Admin has its own
  // /super-admin/logout route above.
  authorize(
    "Branch-Admin",
    "Service-Admin",
    "Part-Admin",
    "Sales",
    "Finance",
    "Developer",
  ),
  logout,
);

export default router;
