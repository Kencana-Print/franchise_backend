const { format } = require("date-fns");
const terbilang = require("../utils/terbilang");
const { masterPool } = require("../config/database");

/**
 * Batas Pundi Amal per perusahaan (tperusahaan.perush_pundiamal) = zMaxPundi di Delphi.
 */
const getMaxPundi = async (db) => {
  const [rows] = await db.query("SELECT perush_pundiamal FROM tperusahaan LIMIT 1");
  return Number(rows[0]?.perush_pundiamal) || 0;
};

/**
 * Pundi Amal dari uang kembali (gross) - sama dengan procedure kembali() di Delphi:
 *  kembali <= 0           -> 0
 *  kembali <  maxPundi    -> seluruh kembali
 *  kembali >= maxPundi    -> r = 3 digit terakhir kembali;
 *                            r >= maxPundi ? r - maxPundi : r
 */
const hitungPundi = (kembali, maxPundi) => {
  if (!(kembali > 0)) return 0;
  if (kembali < maxPundi) return kembali;
  const r = Number(String(Math.trunc(kembali)).slice(-3));
  return r >= maxPundi ? r - maxPundi : r;
};

/**
 * Hak "Ganti Harga di Kasir": master_franchise_db.users.gantiharga = 'Y'.
 * Dibaca langsung dari master setiap kali (bukan dari token) agar perubahan
 * hak langsung berlaku tanpa user harus login ulang.
 */
const canChangePrice = async (username) => {
  const [rows] = await masterPool.query(
    "SELECT gantiharga FROM users WHERE username = ?",
    [username],
  );
  return rows.length > 0 && rows[0].gantiharga === "Y";
};

/**
 * User tanpa hak ganti harga: harga tiap item harus sama dengan harga master
 * (tbarang_dtl.brgd_harga). Pada mode ubah, harga yang sudah tersimpan di
 * invoice itu juga dianggap sah (harga master mungkin sudah berubah sejak itu).
 */
const assertPricesAllowed = async (connection, items, nomorInv, isNew) => {
  const saved = new Map();
  if (!isNew && nomorInv) {
    const [old] = await connection.query(
      "SELECT invd_kode, invd_ukuran, invd_harga FROM tinv_dtl WHERE invd_inv_nomor = ?",
      [nomorInv],
    );
    for (const r of old)
      saved.set(`${r.invd_kode}|${r.invd_ukuran}`, Number(r.invd_harga));
  }

  for (const item of items) {
    const [m] = await connection.query(
      "SELECT brgd_harga FROM tbarang_dtl WHERE brgd_kode = ? AND brgd_ukuran = ?",
      [item.kode, item.ukuran],
    );
    if (m.length === 0)
      throw new Error(`Barang ${item.kode} (${item.ukuran}) tidak ditemukan.`);
    const harga = Number(item.harga);
    const ok =
      harga === Number(m[0].brgd_harga) ||
      saved.get(`${item.kode}|${item.ukuran}`) === harga;
    if (!ok)
      throw new Error(
        `Anda tidak berhak mengubah harga (${item.kode} ${item.ukuran}). Harga harus Rp ${Number(m[0].brgd_harga).toLocaleString("id-ID")}.`,
      );
  }
};

/**
 * Menghasilkan Nomor Invoice Otomatis
 * Format: [KDCAB].INV.[YYMM].[NOMOR_URUT]
 * Contoh: ADM.INV.2602.0001
 */
const generateNomorInvoice = async (connection, branchCode, date) => {
  const yyMm = format(new Date(date), "yyMM");
  const prefix = `${branchCode}.INV.${yyMm}`;

  // Mengunci baris (SELECT FOR UPDATE) agar tidak ada double nomor saat traffic tinggi
  const [rows] = await connection.query(
    `SELECT MAX(RIGHT(inv_nomor, 4)) AS counter 
     FROM tinv_hdr 
     WHERE inv_nomor LIKE ?`,
    [`${prefix}%`],
  );

  const nextNum = parseInt(rows[0].counter || 0) + 1;
  return `${prefix}.${String(nextNum).padStart(4, "0")}`;
};

/**
 * Menghasilkan Nomor Setoran Otomatis (Bank)
 * Format: [KDCAB].STR.[YYMM].[NOMOR_URUT]
 * Contoh: ADM.STR.2602.0001
 */
const generateNoSetor = async (connection, branchCode) => {
  const yyMm = format(new Date(), "yyMM");
  const prefix = `${branchCode}.STR.${yyMm}`;

  const [rows] = await connection.query(
    `SELECT MAX(RIGHT(sh_nomor, 4)) AS counter 
     FROM tsetor_hdr 
     WHERE sh_nomor LIKE ?`,
    [`${prefix}%`],
  );

  const nextNum = parseInt(rows[0].counter || 0) + 1;
  return `${prefix}.${String(nextNum).padStart(4, "0")}`;
};

/**
 * Mengambil data header invoice dengan perhitungan nominal dan status piutang
 */
const fetchHeaders = async (db, startDate, endDate) => {
  const query = `
    SELECT 
      h.Inv_nomor AS Nomor,
      h.Inv_tanggal AS Tanggal,
      COALESCE(h.inv_disc, 0) AS Diskon,
      COALESCE(h.inv_bkrm, 0) AS BiayaKirim, 
      COALESCE(n.Nominal, 0) AS Nominal,
      /* Piutang adalah total tagihan yang harus dibayar */
      COALESCE(u.ph_nominal, 0) AS Piutang,
      /* Bayar adalah total kredit yang bukan diskon */
      IFNULL(v.kredit_bayar, 0) AS Bayar,
      /* Sisa = Piutang - Bayar Murni */
      (COALESCE(u.ph_nominal, 0) - IFNULL(v.kredit_bayar, 0)) AS SisaPiutang,
      h.Inv_cus_kode AS KdCus,
      s.cus_nama AS Nama,
      s.cus_alamat AS Alamat,
      h.inv_hp AS Telp,
      h.inv_rptunai AS RpTunai,
      h.inv_rpcard AS RpCard,
      h.inv_nosetor AS NoSetoran,
      h.inv_norek AS NoRekening,
      r.rek_namabank AS NamaBank,
      h.user_create AS Created,
      /* teks waktu lokal (tanpa zona) agar jam tidak bergeser di browser */
      DATE_FORMAT(h.date_create, '%Y-%m-%dT%H:%i:%s') AS Date_Create
    FROM tinv_hdr h
    LEFT JOIN (
      SELECT dd.invd_inv_nomor, 
             ROUND(SUM(dd.invd_jumlah * (dd.invd_harga - dd.invd_diskon)) - hh.inv_disc + hh.inv_bkrm) AS Nominal
      FROM tinv_dtl dd 
      LEFT JOIN tinv_hdr hh ON hh.inv_nomor = dd.invd_inv_nomor 
      GROUP BY dd.invd_inv_nomor
    ) n ON n.invd_inv_nomor = h.Inv_nomor
    LEFT JOIN tcustomer s ON s.cus_kode = h.Inv_cus_kode
    LEFT JOIN trekening r ON r.rek_nomor = h.inv_norek AND h.inv_norek <> ''
    LEFT JOIN tpiutang_hdr u ON u.ph_inv_nomor = h.inv_nomor
    LEFT JOIN (
      SELECT pd_ph_nomor, 
             SUM(CASE 
                WHEN pd_uraian IN ('Diskon Penjualan', 'Pundi Amal') THEN 0 
                ELSE pd_kredit 
             END) AS kredit_bayar 
      FROM tpiutang_dtl GROUP BY pd_ph_nomor
    ) v ON v.pd_ph_nomor = u.ph_nomor
    WHERE h.Inv_tanggal BETWEEN ? AND ?
    ORDER BY h.Inv_nomor ASC
  `;
  const [rows] = await db.query(query, [startDate, endDate]);
  return rows;
};

/**
 * Mengambil data Detail Invoice
 */
const fetchDetails = async (db, nomorInvoice) => {
  const query = `
    SELECT 
      d.invd_inv_nomor AS Nomor,
      d.invd_kode AS Kode,
      TRIM(CONCAT(a.brg_jeniskaos, ' ', a.brg_tipe, ' ', a.brg_lengan, ' ', a.brg_jeniskain, ' ', a.brg_warna)) AS Nama,
      d.invd_ukuran AS Ukuran,
      d.invd_jumlah AS Jumlah,
      d.invd_harga AS Harga,
      d.invd_diskon AS Diskon,
      (d.invd_jumlah * (d.invd_harga - d.invd_diskon)) AS Total
    FROM tinv_dtl d
    LEFT JOIN tbarang a ON a.brg_kode = d.invd_kode
    WHERE d.invd_inv_nomor = ?
    ORDER BY d.invd_nourut
  `;

  const [rows] = await db.query(query, [nomorInvoice]);
  return rows;
};

/**
 * Hapus Invoice (Header & Detail)
 */
const deleteInvoice = async (db, nomor) => {
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();

    await connection.query("DELETE FROM tinv_dtl WHERE invd_inv_nomor = ?", [
      nomor,
    ]);

    const [result] = await connection.query(
      "DELETE FROM tinv_hdr WHERE Inv_nomor = ?",
      [nomor],
    );

    if (result.affectedRows === 0) {
      throw new Error("Nomor invoice tidak ditemukan.");
    }

    await connection.commit();
    return { message: `Invoice ${nomor} berhasil dihapus.` };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
};

/**
 * Mengambil data lengkap untuk form edit
/**
 * Mengambil data lengkap untuk form edit
 */
const loadFormData = async (db, nomor) => {
  const [headerRows] = await db.query(
    `SELECT 
        h.*,
        c.cus_nama,
        r.rek_namabank AS namaBank,
        DATE_FORMAT(s.sh_tgltransfer, '%Y-%m-%d') AS tglTransfer,
        DATE_FORMAT(h.Inv_tanggal, '%Y-%m-%d') AS Inv_tanggal
     FROM tinv_hdr h
     LEFT JOIN tcustomer c 
       ON c.cus_kode = h.Inv_cus_kode
     LEFT JOIN trekening r
       ON r.rek_nomor = h.inv_norek AND h.inv_norek <> ''
     LEFT JOIN tsetor_hdr s
       ON s.sh_nomor = h.inv_nosetor AND h.inv_nosetor <> ''
     WHERE h.Inv_nomor = ?`,
    [nomor],
  );

  if (headerRows.length === 0) {
    throw new Error("Invoice tidak ditemukan.");
  }

  const [detailRows] = await db.query(
    `SELECT 
        d.invd_kode AS kode, 
        b.brgd_barcode AS barcode,
        TRIM(
          CONCAT(
            a.brg_jeniskaos, ' ',
            a.brg_tipe, ' ',
            a.brg_lengan, ' ',
            a.brg_jeniskain, ' ',
            a.brg_warna
          )
        ) AS nama,
        d.invd_ukuran AS ukuran,
        d.invd_jumlah AS jumlah,
        d.invd_harga AS harga,
        d.invd_disc AS disc,
        d.invd_diskon AS diskon,
        (d.invd_jumlah * (d.invd_harga - d.invd_diskon)) AS total,

        /* stok realtime */
        IFNULL((
          SELECT SUM(mst_stok_in - mst_stok_out)
          FROM tmasterstok
          WHERE mst_brg_kode = d.invd_kode
            AND mst_ukuran = d.invd_ukuran
            AND mst_aktif = 'Y'
        ), 0) + d.invd_jumlah AS stok, /* stok sekarang + qty invoice ini (Delphi) */

        d.invd_hpp AS hpp

     FROM tinv_dtl d
     LEFT JOIN tbarang a 
       ON a.brg_kode = d.invd_kode

     LEFT JOIN tbarang_dtl b 
       ON b.brgd_kode = d.invd_kode
      AND b.brgd_ukuran = d.invd_ukuran

     WHERE d.invd_inv_nomor = ?
     ORDER BY d.invd_nourut`,
    [nomor],
  );

  return {
    header: headerRows[0],
    items: detailRows,
  };
};

/**
 * Menyimpan Invoice (Baru/Ubah)
 */
const saveInvoice = async (db, header, items, userKode, isNew) => {
  const connection = await db.getConnection();
  await connection.beginTransaction();

  try {
    const [perushRows] = await connection.query(
      "SELECT perush_kode FROM tperusahaan LIMIT 1",
    );

    if (perushRows.length === 0) {
      throw new Error("Data perusahaan (tperusahaan) belum diatur.");
    }

    if (!isNew && !String(header.nomor || "").trim())
      throw new Error("Nomor invoice tidak terbaca. Tutup form lalu buka ulang invoicenya.");
    if (!String(header.kdCus || "").trim())
      throw new Error("Customer belum dipilih.");

    // Validasi hak ganti harga (server-side; UI saja tidak cukup)
    if (!(await canChangePrice(userKode))) {
      await assertPricesAllowed(connection, items, header.nomor, isNew);
    }

    const branchCode = perushRows[0].perush_kode;
    const tgl = format(new Date(header.tanggal), "yyyy-MM-dd");
    const serverTime = format(new Date(), "yyyy-MM-dd HH:mm:ss");
    const cAngsur = format(new Date(), "yyyyMMddHHmmssSSS");

    let nomorInv = header.nomor;
    const bykirim = Number(header.biayaKirim || 0);
    const rawBayarTunai = Number(header.rpTunai || 0);
    const diskonNominal = Number(header.diskonGlobal || 0);

    // --- Perhitungan sama dengan hitung() & kembali() di Delphi ---
    // Total Invoice -> Netto (total - diskon; <= 0 jadi 0) -> Total (netto + biaya kirim)
    const totalInvoice = items.reduce(
      (sum, i) => sum + i.jumlah * (i.harga - i.diskon),
      0,
    );
    const netto = totalInvoice - diskonNominal <= 0 ? 0 : totalInvoice - diskonNominal;
    const grandTotal = netto <= 0 ? 0 : netto + bykirim;
    const totalBayarServer = rawBayarTunai + Number(header.rpCard || 0);
    // Uang kembali (gross) & Pundi Amal dihitung server, tidak mempercayai kiriman klien
    const kembaliGross = totalBayarServer - grandTotal;
    const pundiAmal = hitungPundi(kembaliGross, await getMaxPundi(connection));
    const nKembali = Math.max(0, kembaliGross) - pundiAmal; // kembali bersih ke pelanggan
    // Diskon faktur bertingkat (%): disimpan apa adanya seperti Delphi (inv_disc1, inv_disc2)
    const disc1 = Number(header.diskonPersen1) || 0;
    const disc2 = Number(header.diskonPersen2) || 0;

    // Tgl transfer (dialog pembayaran); bila kosong/tidak valid pakai tanggal invoice
    const tglTransfer = /^\d{4}-\d{2}-\d{2}$/.test(String(header.tglTransfer || ""))
      ? header.tglTransfer
      : tgl;

    // No. WhatsApp (inv_hp): hanya angka (+ diperbolehkan di depan), maks 20 karakter
    const noHp = String(header.noHp || "").replace(/[^0-9+]/g, "").slice(0, 20);

    let noRek = header.noRek || "";
    let noSetor = header.noSetor || "";
    let bayarTunai = Number(header.rpTunai || 0);
    const bayarCard = Number(header.rpCard || 0);

    const bayarTunaiHeader = rawBayarTunai;

    // Delphi: tunai yang dicatat ke piutang = tunai - kembali (gross), bila ada kembalian
    let bayarTunaiPiutang =
      rawBayarTunai > kembaliGross && kembaliGross > 0
        ? rawBayarTunai - kembaliGross
        : rawBayarTunai;

    if (bayarCard !== 0 && (!noSetor || noSetor === "")) {
      noSetor = await generateNoSetor(connection, branchCode);
    }

    if (isNew) {
      nomorInv = await generateNomorInvoice(connection, branchCode, tgl);

      await connection.query(
        `INSERT INTO tinv_hdr (inv_nomor, inv_tanggal, inv_cus_kode, inv_disc, inv_disc1, inv_disc2, inv_bkrm, 
         inv_rptunai, inv_rpcard, inv_norek, inv_nosetor, inv_pundiamal, inv_hp, user_create, date_create) 
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          nomorInv,
          tgl,
          header.kdCus,
          header.diskonGlobal,
          disc1,
          disc2,
          bykirim,
          bayarTunaiHeader,
          bayarCard,
          header.noRek,
          noSetor,
          pundiAmal,
          noHp,
          userKode,
          serverTime,
        ],
      );
    } else {
      await connection.query(
        `UPDATE tinv_hdr SET inv_cus_kode=?, inv_tanggal=?, inv_bkrm=?, inv_disc=?, inv_disc1=?, inv_disc2=?, 
         inv_rptunai=?, inv_rpcard=?, inv_norek=?, inv_nosetor=?, inv_pundiamal=?, inv_hp=?, 
         user_modified=?, date_modified=? WHERE inv_nomor=?`,
        [
          header.kdCus,
          tgl,
          bykirim,
          header.diskonGlobal,
          disc1,
          disc2,
          bayarTunai,
          bayarCard,
          header.noRek,
          noSetor,
          pundiAmal,
          noHp,
          userKode,
          serverTime,
          nomorInv,
        ],
      );
    }

    // Hapus data piutang lama jika mode edit
    await connection.query("DELETE FROM tpiutang_hdr WHERE ph_inv_nomor = ?", [
      nomorInv,
    ]);

    const phNomor = header.kdCus.trim() + nomorInv.trim();

    // 1. Simpan Header Piutang (Total Tagihan Asli sebelum bayar)
    // Nilai piutang_hdr.ph_nominal = Netto Barang + Biaya Kirim - Diskon Global
    const totalTagihan = netto + bykirim; // Delphi: netto (sudah dikurangi diskon) + biaya kirim
    await connection.query(
      `INSERT INTO tpiutang_hdr (ph_nomor, ph_tanggal, ph_cus_kode, ph_inv_nomor, ph_nominal) VALUES (?, ?, ?, ?, ?)`,
      [phNomor, tgl, header.kdCus, nomorInv, totalTagihan],
    );

    // 2. Simpan Detail Debet (Tagihan)
    await connection.query(
      `INSERT INTO tpiutang_dtl (pd_ph_nomor, pd_tanggal, pd_uraian, pd_debet) VALUES (?, ?, 'Penjualan', ?)`,
      [phNomor, tgl, netto],
    );

    if (bykirim !== 0) {
      await connection.query(
        `INSERT INTO tpiutang_dtl (pd_ph_nomor, pd_tanggal, pd_uraian, pd_debet) VALUES (?, ?, 'Biaya Kirim', ?)`,
        [phNomor, tgl, bykirim],
      );
    }

    // 4. Simpan Detail Kredit untuk Pembayaran Tunai
    if (bayarTunaiPiutang !== 0) {
      await connection.query(
        `INSERT INTO tpiutang_dtl (pd_ph_nomor, pd_tanggal, pd_uraian, pd_kredit) VALUES (?, ?, 'BAYAR TUNAI', ?)`,
        [phNomor, tgl, bayarTunaiPiutang],
      );
    }

    // 5. Simpan Detail Kredit untuk Pembayaran Kartu (dan Setoran)
    if (noSetor) {
      await connection.query("DELETE FROM tsetor_hdr WHERE sh_nomor = ?", [
        noSetor,
      ]);
    }

    if (bayarCard !== 0) {
      await connection.query(
        `INSERT INTO tsetor_hdr (
        sh_nomor, sh_cus_kode, sh_tanggal, sh_jenis, 
        sh_nominal, sh_norek, sh_tgltransfer, sh_otomatis, 
        user_create, date_create
      ) 
      VALUES (?, ?, ?, 1, ?, ?, ?, 'Y', ?, ?)`,
        [
          noSetor,
          header.kdCus,
          tgl,
          bayarCard,
          header.noRek,
          tglTransfer,
          userKode,
          serverTime,
        ],
      );

      await connection.query(
        `INSERT INTO tsetor_dtl (sd_sh_nomor, sd_tanggal, sd_inv, sd_bayar, sd_ket, sd_angsur, sd_nourut) 
         VALUES (?, ?, ?, ?, 'PEMBAYARAN DARI KASIR', ?, 1)`,
        [noSetor, tgl, nomorInv, bayarCard, cAngsur],
      );

      await connection.query(
        `INSERT INTO tpiutang_dtl (pd_ph_nomor, pd_tanggal, pd_uraian, pd_kredit, pd_ket, pd_sd_angsur) 
         VALUES (?, ?, 'BAYAR CARD', ?, ?, ?)`,
        [phNomor, tglTransfer, bayarCard, noSetor, cAngsur],
      );
    }

    await connection.query("DELETE FROM tinv_dtl WHERE invd_inv_nomor = ?", [
      nomorInv,
    ]);
    const detailValues = items.map((item, index) => [
      nomorInv,
      item.kode,
      item.ukuran,
      item.jumlah,
      item.harga,
      item.hpp || 0,
      Number(item.disc) || 0, // Disc % per baris (invd_disc)
      item.diskon || 0, // Diskon Rp per unit (invd_diskon)
      index + 1,
    ]);

    await connection.query(
      `INSERT INTO tinv_dtl (invd_inv_nomor, invd_kode, invd_ukuran, invd_jumlah, invd_harga, invd_hpp, invd_disc, invd_diskon, invd_nourut) 
       VALUES ?`,
      [detailValues],
    );

    await connection.commit();
    return {
      message: "Invoice berhasil disimpan.",
      nomor: nomorInv,
      kembali: nKembali,
    };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
};

/**
 * Mengambil data lengkap untuk cetak struk kasir (58mm)
 */
const getPrintDataKasir = async (db, nomorInvoice, userNama) => {
  const [perusahaan] = await db.query(
    "SELECT perush_nama, perush_alamat, perush_kota, perush_telp, perush_ig, perush_fb FROM tperusahaan LIMIT 1",
  );

  const query = `
    SELECT 
      h.Inv_nomor AS nomor,
      DATE_FORMAT(h.Inv_tanggal, '%d-%m-%Y') AS tanggal,
      IFNULL(TIME(h.date_create), '00:00') AS jam,
      h.inv_disc AS diskonFaktur,
      h.inv_bkrm AS biayaKirim,
      h.inv_rptunai AS bayarTunai,
      h.inv_pundiamal,
      h.inv_hp AS hp,
      h.inv_rpcard AS bayarCard,
      s.cus_nama AS namaCustomer,
      d.invd_kode AS kode,
      TRIM(CONCAT_WS(' ', a.brg_jeniskaos, a.brg_tipe, a.brg_lengan, a.brg_jeniskain, a.brg_warna)) AS namaBarang,
      d.invd_ukuran AS ukuran,
      d.invd_jumlah AS jumlah,
      d.invd_harga AS harga,
      d.invd_diskon AS diskonItem,
      (d.invd_jumlah * (d.invd_harga - d.invd_diskon)) AS subTotalItem
    FROM tinv_hdr h
    LEFT JOIN tinv_dtl d ON d.invd_inv_nomor = h.Inv_nomor
    LEFT JOIN tcustomer s ON s.cus_kode = h.Inv_cus_kode
    LEFT JOIN tbarang a ON a.brg_kode = d.invd_kode
    WHERE h.Inv_nomor = ?
    ORDER BY d.invd_nourut
  `;

  const [rows] = await db.query(query, [nomorInvoice]);
  if (rows.length === 0) throw new Error("Data Invoice tidak ditemukan.");

  const first = rows[0];

  const totalItem = rows.reduce(
    (sum, row) => sum + Number(row.subTotalItem),
    0,
  );
  const grandTotal =
    totalItem - Number(first.diskonFaktur) + Number(first.biayaKirim);
  const totalBayar = Number(first.bayarTunai) + Number(first.bayarCard);
  const pundiAmal = Number(first.inv_pundiamal || 0);

  return {
    header: {
      nomor: first.nomor,
      tanggal: `${first.tanggal} ${first.jam}`,
      customer: first.namaCustomer || "RETAIL",
      hp: first.hp || "",
      userNama: userNama,
      perusahaanNama: perusahaan[0]?.perush_nama || "KAOSAN",
      perusahaanAlamat: perusahaan[0]?.perush_alamat || "",
      perusahaanKota: perusahaan[0]?.perush_kota || "", // ditampilkan sebagai "Cabang: ..."
      perusahaanTelp: perusahaan[0]?.perush_telp || "",
      // Medsos di struk: dari tperusahaan, bila kosong pakai "kaosan.official"
      instagram: (perusahaan[0]?.perush_ig || "").trim() || "kaosan.official",
      facebook: (perusahaan[0]?.perush_fb || "").trim() || "kaosan.official",
    },
    details: rows.map((r) => ({
      nama: r.namaBarang,
      ukuran: r.ukuran,
      qty: r.jumlah,
      harga: Number(r.harga) - Number(r.diskonItem),
      total: Number(r.subTotalItem),
    })),
    summary: {
      total: totalItem,
      diskon: first.diskonFaktur,
      netto: totalItem - first.diskonFaktur,
      biayaKirim: first.biayaKirim,
      grandTotal: grandTotal,
      bayar: totalBayar,
      kembaliGross: totalBayar - grandTotal,
      pundiAmal: pundiAmal,
      nettoKembali: totalBayar - grandTotal - pundiAmal,
    },
  };
};

const getPrintDataA4 = async (db, nomorInvoice) => {
  const [perusahaan] = await db.query(
    "SELECT perush_nama, perush_alamat, perush_kota, perush_telp FROM tperusahaan LIMIT 1",
  );

  const query = `
    SELECT 
      h.Inv_nomor, DATE_FORMAT(h.Inv_tanggal, '%d-%m-%Y') as inv_tanggal,
      h.inv_disc, h.inv_bkrm, h.inv_rptunai, h.inv_rpcard, h.user_create,
      s.cus_nama, s.cus_alamat, s.cus_kota, s.cus_telp,
      d.invd_kode, d.invd_ukuran, d.invd_jumlah, d.invd_harga, d.invd_diskon,
      TRIM(CONCAT_WS(' ', a.brg_jeniskaos, a.brg_tipe, a.brg_lengan, a.brg_jeniskain, a.brg_warna)) AS nama_barang
    FROM tinv_hdr h
    LEFT JOIN tinv_dtl d ON d.invd_inv_nomor = h.Inv_nomor
    LEFT JOIN tcustomer s ON s.cus_kode = h.Inv_cus_kode
    LEFT JOIN tbarang a ON a.brg_kode = d.invd_kode
    WHERE h.Inv_nomor = ?
    ORDER BY d.invd_nourut
  `;

  const [rows] = await db.query(query, [nomorInvoice]);
  if (rows.length === 0) throw new Error("Invoice tidak ditemukan");

  const first = rows[0];
  const subTotal = rows.reduce(
    (acc, r) => acc + r.invd_jumlah * (r.invd_harga - r.invd_diskon),
    0,
  );
  const grandTotal = subTotal - first.inv_disc + first.inv_bkrm;

  return {
    header: {
      nomor: first.Inv_nomor,
      tanggal: first.inv_tanggal,
      customer: first.cus_nama || "UMUM",
      alamatCustomer:
        `${first.cus_alamat || ""}, ${first.cus_kota || ""}`.trim(),
      userNama: first.user_create,
      perusahaanNama: perusahaan[0]?.perush_nama || "KAOSAN",
      perusahaanAlamat: perusahaan[0]?.perush_alamat || "",
      perusahaanKota: perusahaan[0]?.perush_kota || "", // ditampilkan sebagai "Cabang: ..."
      perusahaanTelp: perusahaan[0]?.perush_telp || "",
    },
    details: rows.map((r) => ({
      kode: r.invd_kode,
      nama: r.nama_barang,
      ukuran: r.invd_ukuran,
      qty: r.invd_jumlah,
      harga: r.invd_harga,
      diskon: r.invd_diskon,
      total: r.invd_jumlah * (r.invd_harga - r.invd_diskon),
    })),
    summary: {
      total: subTotal,
      diskon: first.inv_disc,
      netto: subTotal - first.inv_disc,
      grandTotal: grandTotal,
      bayar: first.inv_rptunai + first.inv_rpcard,
      kembali: Math.max(0, first.inv_rptunai + first.inv_rpcard - grandTotal),
    },
    terbilang: terbilang(grandTotal),
  };
};

/**
 * Normalisasi nomor WhatsApp ke format internasional tanpa "+": 0812... / 812... / +62812... -> 62812...
 * Mengembalikan null bila tidak layak (kosong, terlalu pendek/panjang).
 */
const normalisasiNoWa = (raw) => {
  let d = String(raw || "").replace(/\D/g, "");
  if (d.startsWith("00")) d = d.slice(2);
  if (d.startsWith("0")) d = "62" + d.slice(1);
  else if (d.startsWith("8")) d = "62" + d;
  return d.length >= 10 && d.length <= 15 ? d : null;
};

/**
 * Pesan WhatsApp berisi rincian struk, dibangun dari data cetak struk yang sama
 * (angka selalu konsisten dengan struk). Mengembalikan { hp, pesan }.
 */
const getPesanWhatsApp = async (db, nomorInvoice) => {
  const d = await getPrintDataKasir(db, nomorInvoice, "");
  const hp = normalisasiNoWa(d.header.hp);
  if (!hp)
    throw new Error(
      "No. WhatsApp pada invoice ini belum diisi atau tidak valid. Ubah invoice lalu isi No. WhatsApp.",
    );

  const rp = (v) => "Rp " + new Intl.NumberFormat("id-ID").format(Math.round(Number(v) || 0));
  const h = d.header;
  const s = d.summary;
  const garis = "--------------------------------";

  const baris = [];
  baris.push(`*${h.perusahaanNama}*`);
  if (h.perusahaanAlamat) baris.push(h.perusahaanAlamat);
  if (h.perusahaanKota) baris.push(`Cabang: ${h.perusahaanKota}`);
  if (h.perusahaanTelp) baris.push(`WA: ${h.perusahaanTelp}`);
  baris.push(garis);
  baris.push(`No   : ${h.nomor}`);
  baris.push(`Tgl  : ${h.tanggal}`);
  baris.push(`Cust : ${h.customer}`);
  baris.push(garis);
  d.details.forEach((it, i) => {
    baris.push(`${i + 1}. ${it.nama} (${it.ukuran})`);
    baris.push(`    ${it.qty} x ${rp(it.harga)} = ${rp(it.total)}`);
  });
  baris.push(garis);
  baris.push(`Total       : ${rp(s.total)}`);
  if (Number(s.diskon) > 0) baris.push(`Diskon      : -${rp(s.diskon)}`);
  if (Number(s.biayaKirim) > 0) baris.push(`Biaya Kirim : ${rp(s.biayaKirim)}`);
  baris.push(`*GRAND TOTAL: ${rp(s.grandTotal)}*`);
  baris.push(`Bayar       : ${rp(s.bayar)}`);
  if (s.kembaliGross > 0) baris.push(`Kembali     : ${rp(s.nettoKembali)}`);
  baris.push(garis);
  baris.push(`IG: ${h.instagram}`);
  baris.push(`FB: ${h.facebook}`);
  baris.push("");
  baris.push("TERIMAKASIH ATAS KUNJUNGAN ANDA");
  baris.push("Barang yang sudah dibeli tidak bisa dikembalikan.");

  return { hp, pesan: baris.join("\n") };
};

/**
 * Lookup barcode untuk scan di form Kasir.
 * Stok = SUM(in - out) baris aktif cabang ini (sama dengan query manual:
 * mst_cab = kode perusahaan, mst_aktif = 'Y', per kode barang + ukuran).
 */
const lookupBarcode = async (db, barcode) => {
  const [perush] = await db.query("SELECT perush_kode FROM tperusahaan LIMIT 1");
  if (perush.length === 0) throw new Error("Data perusahaan belum diatur.");

  const [rows] = await db.query(
    `SELECT
        b.brgd_kode AS kode,
        b.brgd_barcode AS barcode,
        b.brgd_ukuran AS ukuran,
        b.brgd_hpp AS hpp,
        b.brgd_harga AS jual,
        TRIM(CONCAT_WS(' ', a.brg_jeniskaos, a.brg_tipe, a.brg_lengan, a.brg_jeniskain, a.brg_warna)) AS nama,
        IFNULL((
          SELECT SUM(m.mst_stok_in - m.mst_stok_out)
          FROM tmasterstok m
          WHERE m.mst_cab = ? AND m.mst_aktif = 'Y'
            AND m.mst_brg_kode = b.brgd_kode
            AND m.mst_ukuran = b.brgd_ukuran
        ), 0) AS stok
     FROM tbarang_dtl b
     INNER JOIN tbarang a ON a.brg_kode = b.brgd_kode
     WHERE b.brgd_barcode = ?`,
    [perush[0].perush_kode, barcode],
  );
  if (rows.length === 0) throw new Error(`Barcode ${barcode} tidak ditemukan.`);
  return rows[0];
};

module.exports = {
  getPesanWhatsApp,
  getMaxPundi,
  canChangePrice,
  lookupBarcode,
  fetchHeaders,
  fetchDetails,
  deleteInvoice,
  loadFormData,
  saveInvoice,
  getPrintDataKasir,
  getPrintDataA4,
};
