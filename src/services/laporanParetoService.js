// Laporan Pareto Barang Terjual (padanan Delphi urptPareto).
// Delphi memakai tabel temporer + UPDATE per baris; di sini cukup satu query
// dengan agregasi bersyarat (tanpa tabel sementara, aman dipanggil bersamaan).

const SIZE_COLS = ["ALLSIZE", "XS", "S", "M", "L", "XL", "2XL", "3XL", "4XL", "5XL"];

const getLaporanPareto = async (db, startDate, endDate, limit) => {
  // Kolom ukuran yang tampil; ukuran lain (OVERSIZE/JUMBO/OTHER) hanya masuk TOTAL,
  // sama seperti Delphi.
  const sizeSelect = SIZE_COLS.map(
    (s) =>
      `SUM(IF(d.invd_ukuran = '${s}', d.invd_jumlah, 0)) AS \`${s}\``,
  ).join(",\n      ");

  const query = `
    SELECT
      x.Kode, x.Nama,
      ${SIZE_COLS.map((s) => `x.\`${s}\``).join(", ")},
      x.Total, x.NominalSales,
      IFNULL((SELECT SUM(m.mst_stok_in - m.mst_stok_out)
              FROM tmasterstok m
              WHERE m.mst_aktif = 'Y' AND m.mst_tanggal <= ?
                AND m.mst_brg_kode = x.Kode), 0) AS StokPareto,
      IFNULL((SELECT SUM(m.mst_stok_in - m.mst_stok_out)
              FROM tmasterstok m
              WHERE m.mst_aktif = 'Y'
                AND m.mst_brg_kode = x.Kode), 0) AS StokReal
    FROM (
      SELECT
        d.invd_kode AS Kode,
        TRIM(CONCAT(a.brg_jeniskaos, ' ', a.brg_tipe, ' ', a.brg_lengan, ' ',
                    a.brg_jeniskain, ' ', a.brg_warna)) AS Nama,
        ${sizeSelect},
        SUM(d.invd_jumlah) AS Total,
        SUM((d.invd_harga - d.invd_diskon) * d.invd_jumlah
            - h.inv_disc / c.item) AS NominalSales
      FROM tinv_dtl d
      INNER JOIN tinv_hdr h ON h.inv_nomor = d.invd_inv_nomor
      INNER JOIN tbarang a ON a.brg_kode = d.invd_kode
      INNER JOIN (
        SELECT invd_inv_nomor, COUNT(*) AS item
        FROM tinv_dtl GROUP BY invd_inv_nomor
      ) c ON c.invd_inv_nomor = d.invd_inv_nomor
      WHERE h.inv_tanggal >= ? AND h.inv_tanggal <= ?
      GROUP BY d.invd_kode
      ORDER BY Total DESC, d.invd_kode ASC
      LIMIT ?
    ) x
    ORDER BY x.Total DESC, x.Kode ASC
  `;

  const [rows] = await db.query(query, [endDate, startDate, endDate, limit]);
  return rows;
};

module.exports = { getLaporanPareto };
