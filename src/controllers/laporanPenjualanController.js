const laporanPenjualanService = require("../services/laporanPenjualanService");

const getLaporanPenjualan = async (req, res) => {
  try {
    const { startDate, endDate, groupBy } = req.query;

    if (!startDate || !endDate || !groupBy) {
      return res.status(400).json({
        message:
          "Parameter startDate, endDate, dan groupBy wajib diisi.",
      });
    }

    // Kirim req.db ke service
    const data = await laporanPenjualanService.getLaporanPenjualanData(
      req.db,
      startDate,
      endDate,
      groupBy,
    );
    res.json(data);
  } catch (error) {
    console.error("Error getLaporanPenjualan:", error);
    res.status(500).json({ message: "Gagal memuat laporan penjualan." });
  }
};

module.exports = {
  getLaporanPenjualan,
};
