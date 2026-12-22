const { format } = require("date-fns");
const { getTargetOmset } = require("./perusahaanService");

// Nilai penjualan satu invoice = jumlah item - diskon faktur + biaya kirim
// (sama dengan Laporan Penjualan, supaya angka dashboard dan laporan cocok).

const getStats = async (db, cabang, tanggal) => {
  // Menghitung total penjualan hari ini dengan join ke detail
  const [sales] = await db.query(
    `SELECT 
        IFNULL(SUM(d.subtotal - IFNULL(h.inv_disc, 0) + IFNULL(h.inv_bkrm, 0)), 0) as total,
        COUNT(DISTINCT h.inv_nomor) as count
     FROM tinv_hdr h
     LEFT JOIN (
        SELECT invd_inv_nomor, SUM(invd_jumlah * (invd_harga - invd_diskon)) as subtotal
        FROM tinv_dtl
        GROUP BY invd_inv_nomor
     ) d ON h.inv_nomor = d.invd_inv_nomor
     WHERE LEFT(h.inv_nomor, 3) = ? AND h.inv_tanggal = ?`,
    [cabang, tanggal],
  );

  // Under Stock: jumlah barang+ukuran yang stok aktifnya di bawah batas minimumnya
  // (tbarang_dtl.brgd_min, diatur di Standar Stok). Barang tanpa batas minimum (0) diabaikan.
  const [underStock] = await db.query(
    `SELECT COUNT(*) AS understock FROM (
       SELECT b.brgd_min,
              (SELECT IFNULL(SUM(m.mst_stok_in - m.mst_stok_out), 0)
                 FROM tmasterstok m
                WHERE m.mst_aktif = 'Y'
                  AND m.mst_brg_kode = b.brgd_kode
                  AND b.brgd_ukuran = m.mst_ukuran) AS stk
         FROM tbarang_dtl b
        WHERE b.brgd_min <> 0
     ) x
     WHERE x.stk < x.brgd_min`,
  );

  const [products] = await db.query("SELECT COUNT(*) as count FROM tbarang");

  return {
    todaySales: parseFloat(sales[0].total),
    todayTransactions: sales[0].count,
    underStock: underStock[0].understock,
    totalProducts: products[0].count,
  };
};

const getChartData = async (db, cabang, start, end, groupBy = "day") => {
  // Tambah param groupBy
  const startDate = start + " 00:00:00";
  const endDate = end + " 23:59:59";

  // Tentukan format grouping berdasarkan klik user
  let dateFormat = "%Y-%m-%d";
  if (groupBy === "week") dateFormat = "%Y-%u"; // Berdasarkan Minggu ke-berapa
  if (groupBy === "month") dateFormat = "%Y-%m";

  const [rows] = await db.query(
    `SELECT 
        DATE_FORMAT(h.inv_tanggal, '${dateFormat}') as tanggal, 
        IFNULL(SUM(d.subtotal - IFNULL(h.inv_disc, 0) + IFNULL(h.inv_bkrm, 0)), 0) as total 
     FROM tinv_hdr h
     LEFT JOIN (
        SELECT invd_inv_nomor, SUM(invd_jumlah * (invd_harga - invd_diskon)) as subtotal
        FROM tinv_dtl
        GROUP BY invd_inv_nomor
     ) d ON h.inv_nomor = d.invd_inv_nomor
     WHERE LEFT(h.inv_nomor, 3) = ? 
       AND h.inv_tanggal >= ? 
       AND h.inv_tanggal <= ?
     GROUP BY tanggal 
     ORDER BY tanggal ASC`,
    [cabang, startDate, endDate],
  );

  return rows;
};

const getPendingActions = async (db, cabang) => {
  // Menghitung jumlah invoice yang sisa piutangnya > 0
  const [piutang] = await db.query(
    `SELECT COUNT(*) as count FROM (
       SELECT SUM(d.pd_debet - d.pd_kredit) as sisa
       FROM tpiutang_hdr h
       JOIN tpiutang_dtl d ON h.ph_nomor = d.pd_ph_nomor
       WHERE LEFT(h.ph_inv_nomor, 3) = ?
       GROUP BY h.ph_inv_nomor
       HAVING sisa > 0
     ) as t`,
    [cabang],
  );

  return [
    {
      key: "piutang_pending",
      title: "Tagihan Belum Lunas",
      icon: "mdi-alert-decagram-outline",
      to: "/transaksi/setoran-pembayaran",
      count: piutang[0].count,
    },
  ];
};

const getRecentTransactions = async (db, cabang) => {
  const [rows] = await db.query(
    `SELECT h.inv_nomor as id, 
            c.cus_nama as customer, 
            DATE_FORMAT(h.date_create, "%H:%i") as time, 
            IFNULL(d.total, 0) as amount,
            CASE 
              WHEN h.inv_rpcard > 0 THEN 'Transfer'
              WHEN h.inv_rptunai > 0 THEN 'Tunai'
              ELSE 'Piutang'
            END as payment_type
     FROM tinv_hdr h
     LEFT JOIN tcustomer c ON h.inv_cus_kode = c.cus_kode
     LEFT JOIN (
        SELECT invd_inv_nomor, SUM(invd_jumlah * (invd_harga - invd_diskon)) as total
        FROM tinv_dtl GROUP BY invd_inv_nomor
     ) d ON h.inv_nomor = d.invd_inv_nomor
     WHERE LEFT(h.inv_nomor, 3) = ?
     ORDER BY h.date_create DESC LIMIT 5`,
    [cabang],
  );
  return rows;
};

const getSalesTarget = async (db, cabang) => {
  // Contoh: Target statis 150jt, realisasi bulan berjalan
  const currentMonth = format(new Date(), "yyyy-MM"); // bulan LOKAL, mis. "2026-12"
  const [rows] = await db.query(
    `SELECT IFNULL(SUM(n.subtotal - IFNULL(h.inv_disc, 0) + IFNULL(h.inv_bkrm, 0)), 0) as nominal
     FROM tinv_hdr h
     JOIN (
        SELECT invd_inv_nomor, SUM(invd_jumlah * (invd_harga - invd_diskon)) as subtotal
        FROM tinv_dtl GROUP BY invd_inv_nomor
     ) n ON n.invd_inv_nomor = h.inv_nomor
     WHERE LEFT(h.inv_nomor, 3) = ? AND DATE_FORMAT(h.inv_tanggal, '%Y-%m') = ?`,
    [cabang, currentMonth],
  );
  return {
    nominal: parseFloat(rows[0].nominal),
    target: await getTargetOmset(db), // tperusahaan.perush_target (bawaan 150 juta bila kosong)
  };
};

module.exports = {
  getStats,
  getChartData,
  getRecentTransactions,
  getSalesTarget,
  getPendingActions,
};
