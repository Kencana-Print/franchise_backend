const express = require("express");
const router = express.Router();
const perusahaanController = require("../controllers/perusahaanController");
const {
  verifyToken,
  checkPermission,
} = require("../middlewares/authMiddleware");
const { injectBranchDb } = require("../middlewares/branchMiddleware");

const PERUSAHAAN_MENU_ID = "3"; // Tools > Perusahaan (Identitas Perusahaan)

// Endpoint: GET /api/perusahaan
router.get("/", [verifyToken], perusahaanController.getPerusahaan);

router.post("/save", [verifyToken], perusahaanController.saveData);

// Identitas Perusahaan (DB cabang user yang login)
router.get(
  "/identitas",
  [verifyToken, injectBranchDb, checkPermission(PERUSAHAAN_MENU_ID, "view")],
  perusahaanController.getIdentitas,
);
router.put(
  "/identitas",
  [verifyToken, injectBranchDb, checkPermission(PERUSAHAAN_MENU_ID, "edit")],
  perusahaanController.saveIdentitas,
);

module.exports = router;
