const laporanParetoService = require("../services/laporanParetoService");

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const getLaporanPareto = async (req, res) => {
  try {
    const { startDate, endDate } = req.query;
    if (!DATE_RE.test(startDate || "") || !DATE_RE.test(endDate || "")) {
      return res.status(400).json({
        message: "Parameter startDate dan endDate wajib (format YYYY-MM-DD).",
      });
    }
    if (startDate > endDate) {
      return res
        .status(400)
        .json({ message: "Tanggal awal tidak boleh melebihi tanggal akhir." });
    }

    // Jumlah item teratas; kosong/tidak valid -> 20 (default Delphi)
    let limit = parseInt(req.query.limit, 10);
    if (!Number.isInteger(limit) || limit < 1) limit = 20;
    limit = Math.min(limit, 1000);

    const data = await laporanParetoService.getLaporanPareto(
      req.db,
      startDate,
      endDate,
      limit,
    );
    res.json(data);
  } catch (error) {
    console.error("Error getLaporanPareto:", error);
    res.status(500).json({ message: "Gagal memuat laporan pareto." });
  }
};

module.exports = { getLaporanPareto };
