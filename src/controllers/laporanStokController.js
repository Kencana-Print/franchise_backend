const laporanStokService = require("../services/laporanStokService");

const getLaporanStok = async (req, res) => {
  try {
    const { tanggal, tampilKosong } = req.query;

    // Validasi parameter wajib
    if (!tanggal) {
      return res.status(400).json({ message: "Tanggal harus diisi" });
    }

    // Panggil service dengan menambahkan req.db
    const data = await laporanStokService.getLaporanStokData(
      req.db,
      tanggal,
      tampilKosong,
    );
    res.json(data);
  } catch (error) {
    console.error("Error getLaporanStok:", error);
    res.status(500).json({ message: "Gagal memuat laporan stok." });
  }
};

module.exports = {
  getLaporanStok,
};
