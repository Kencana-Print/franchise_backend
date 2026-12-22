// const { pool } = require("../config/database");

/**
 * Mengambil daftar perusahaan/cabang dari Master DB (Berdasarkan Hak Akses)
 */
const getPerusahaanList = async (db, cabangId, role) => {
  let query = `
    SELECT 
      kode_cabang AS Kode, 
      nama_cabang AS Nama 
    FROM cabang 
  `;

  let params = [];

  // Jika sistemmu memiliki role khusus untuk Pusat (misal: 'superadmin' atau 'pusat')
  // yang boleh melihat semua cabang, kamu bisa menggunakan kondisi ini.
  // Tapi secara default, kita paksa user hanya bisa melihat cabangnya sendiri:
  if (role !== "superadmin") {
    query += ` WHERE id = ? `;
    params.push(cabangId);
  }

  query += ` ORDER BY nama_cabang ASC`;

  const [rows] = await db.query(query, params);
  return rows;
};

const savePerusahaan = async (db, perusahaanData, isNew) => {
  const { Kode, Nama, Alamat, Kota } = perusahaanData;

  if (!Kode?.trim()) throw new Error("Kode Perusahaan tidak boleh kosong.");
  if (!Nama?.trim()) throw new Error("Nama Perusahaan tidak boleh kosong.");
  if (!Alamat?.trim()) throw new Error("Alamat Perusahaan tidak boleh kosong.");
  if (!Kota?.trim()) throw new Error("Kota Perusahaan tidak boleh kosong.");

  let query = "";
  let params = [];

  if (isNew) {
    const [existing] = await db.query(
      "SELECT 1 FROM tperusahaan WHERE perush_kode = ?",
      [Kode.trim()],
    );
    if (existing.length > 0) {
      throw new Error(`Kode perusahaan ${Kode} sudah ada.`);
    }

    query =
      "INSERT INTO tperusahaan (perush_kode, Perush_nama, Perush_alamat, Perush_kota) VALUES (?, ?, ?, ?)";
    params = [Kode.trim(), Nama.trim(), Alamat.trim(), Kota.trim()];
  } else {
    query =
      "UPDATE tperusahaan SET perush_nama = ?, perush_alamat = ?, perush_kota = ? WHERE perush_kode = ?";
    params = [Nama.trim(), Alamat.trim(), Kota.trim(), Kode.trim()];
  }

  const [result] = await db.query(query, params);
  if (result.affectedRows === 0) {
    throw new Error("Gagal menyimpan data, tidak ada baris yang terpengaruh.");
  }
  return { message: `Perusahaan ${Kode} berhasil disimpan.` };
};

// ── Identitas Perusahaan (menu Tools > Perusahaan, men_id 3) ─────────────────
// Padanan form Delphi ufrmPerusahaan: tabel tperusahaan berisi 1 baris per cabang.
const IDENTITAS_LIMIT = {
  alamat: 200,
  kota: 40,
  telp: 20,
  ig: 40,
  fb: 50,
  footer1: 120,
  footer2: 40,
};

// Target omset bulanan (tperusahaan.perush_target). Kolom ini baru; di database yang belum
// di-ALTER, fitur tetap jalan memakai nilai bawaan dan tidak membuat halaman error.
const TARGET_DEFAULT = 150000000;
const TARGET_ALTER_SQL =
  "ALTER TABLE tperusahaan ADD COLUMN perush_target DOUBLE NOT NULL DEFAULT 0;";

const hasTargetColumn = async (db) => {
  const [r] = await db.query(
    `SELECT 1 FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'tperusahaan'
        AND COLUMN_NAME = 'perush_target' LIMIT 1`,
  );
  return r.length > 0;
};

/** Target omset bulanan untuk dashboard: nilai tersimpan, atau bawaan bila kosong/0/kolom belum ada. */
const getTargetOmset = async (db) => {
  if (!(await hasTargetColumn(db))) return TARGET_DEFAULT;
  const [r] = await db.query("SELECT perush_target FROM tperusahaan LIMIT 1");
  const t = Number(r[0]?.perush_target) || 0;
  return t > 0 ? t : TARGET_DEFAULT;
};

const getIdentitas = async (db) => {
  const [rows] = await db.query(
    `SELECT perush_kode AS kode,
            perus_cus_kode AS kodeKpr,
            Perush_nama AS nama,
            Perush_alamat AS alamat,
            Perush_kota AS kota,
            perush_telp AS telp,
            perush_ig AS ig,
            perush_fb AS fb,
            perush_footer1 AS footer1,
            perush_footer2 AS footer2
     FROM tperusahaan
     ORDER BY perush_kode
     LIMIT 1`,
  );
  if (rows.length === 0) throw new Error("Data perusahaan belum tersedia.");
  // Target omset: 0 = belum diisi (dashboard memakai nilai bawaan)
  let target = 0;
  if (await hasTargetColumn(db)) {
    const [t] = await db.query("SELECT perush_target FROM tperusahaan LIMIT 1");
    target = Number(t[0]?.perush_target) || 0;
  }
  return { ...rows[0], target };
};

const saveIdentitas = async (db, input) => {
  const d = {};
  const label = {
    alamat: "Alamat",
    kota: "Kota",
    telp: "No WA",
    ig: "Instagram",
    fb: "Facebook",
    footer1: "Footer 1",
    footer2: "Footer 2",
  };
  for (const key of Object.keys(IDENTITAS_LIMIT)) {
    const v = String(input?.[key] ?? "").trim();
    // Instagram & Facebook boleh kosong (struk memakai nilai bawaan bila kosong)
    if (!v && key !== "fb" && key !== "ig")
      throw new Error(`${label[key]} kosong, tidak dapat disimpan.`);
    if (v.length > IDENTITAS_LIMIT[key])
      throw new Error(
        `${label[key]} maksimal ${IDENTITAS_LIMIT[key]} karakter.`,
      );
    d[key] = v;
  }
  if (!/^[0-9]+$/.test(d.telp))
    throw new Error("No WA hanya boleh berisi angka.");

  // Target omset bulanan (opsional; 0/kosong = pakai nilai bawaan dashboard)
  const target = Math.round(Number(input?.target) || 0);
  if (target < 0 || target > 1e13)
    throw new Error("Target omset tidak valid.");
  const targetCol = await hasTargetColumn(db);
  if (target > 0 && !targetCol)
    throw new Error(
      `Kolom perush_target belum ada di database ini. Jalankan dulu: ${TARGET_ALTER_SQL}`,
    );

  // Kode diambil dari data tersimpan (bukan dari input) agar tidak bisa
  // mengubah baris perusahaan lain.
  const current = await getIdentitas(db);
  const [result] = await db.query(
    `UPDATE tperusahaan
        SET Perush_alamat = ?, Perush_kota = ?, perush_telp = ?,
            perush_ig = ?, perush_fb = ?, perush_footer1 = ?, perush_footer2 = ?
            ${targetCol ? ", perush_target = ?" : ""}
      WHERE perush_kode = ?`,
    [
      d.alamat,
      d.kota,
      d.telp,
      d.ig,
      d.fb,
      d.footer1,
      d.footer2,
      ...(targetCol ? [target] : []),
      current.kode,
    ],
  );
  if (result.affectedRows === 0)
    throw new Error("Gagal menyimpan, data perusahaan tidak ditemukan.");
  return { message: "Identitas perusahaan berhasil disimpan." };
};

module.exports = {
  getPerusahaanList,
  savePerusahaan,
  getIdentitas,
  saveIdentitas,
  getTargetOmset,
};
