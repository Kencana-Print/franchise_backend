const express = require("express");
const router = express.Router();
const laporanParetoController = require("../controllers/laporanParetoController");
const {
  verifyToken,
  checkPermission,
} = require("../middlewares/authMiddleware");
const { injectBranchDb } = require("../middlewares/branchMiddleware");

const MENU_ID = "53"; // Laporan > Pareto

router.get(
  "/",
  [verifyToken, injectBranchDb, checkPermission(MENU_ID, "view")],
  laporanParetoController.getLaporanPareto,
);

module.exports = router;
