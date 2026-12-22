const mysql = require("mysql2/promise");

// Koneksi ke server eksternal "retail" (tarik invoice supplier untuk form Pembelian).
// SEMUA nilai wajib diisi di .env (tidak ada nilai cadangan di kode):
//   EXT_DB_HOST, EXT_DB_PORT, EXT_DB_USER, EXT_DB_PASSWORD, EXT_DB_NAME
const REQUIRED = [
  "EXT_DB_HOST",
  "EXT_DB_PORT",
  "EXT_DB_USER",
  "EXT_DB_PASSWORD",
  "EXT_DB_NAME",
];

let pool = null;

// Pool dibuat saat pertama dipakai, sehingga aplikasi tetap bisa jalan walau pengaturan
// ini belum diisi (hanya fitur tarik invoice yang menolak dengan pesan jelas).
const getExternalPool = () => {
  if (pool) return pool;
  const missing = REQUIRED.filter((k) => !String(process.env[k] || "").trim());
  if (missing.length > 0) {
    throw new Error(
      `Pengaturan server eksternal belum lengkap di file .env: ${missing.join(", ")}`,
    );
  }
  pool = mysql.createPool({
    host: process.env.EXT_DB_HOST,
    port: Number(process.env.EXT_DB_PORT),
    user: process.env.EXT_DB_USER,
    password: process.env.EXT_DB_PASSWORD,
    database: process.env.EXT_DB_NAME,
    waitForConnections: true,
    connectionLimit: 5, // Batasi koneksi ke server eksternal
    queueLimit: 0,
    connectTimeout: 10000, // 10 detik timeout
  });
  return pool;
};

// Pesan yang ramah untuk kegagalan koneksi (padanan pesan di program Delphi)
const KODE_TIDAK_TERJANGKAU = [
  "ECONNREFUSED",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ECONNRESET",
  "PROTOCOL_CONNECTION_LOST",
];
const pesanKoneksi = (error) => {
  if (KODE_TIDAK_TERJANGKAU.includes(error?.code))
    return "Tidak terkoneksi ke server kaosan. Coba lagi beberapa saat...";
  if (error?.code === "ER_ACCESS_DENIED_ERROR")
    return "Akses ke server eksternal ditolak. Periksa EXT_DB_USER dan EXT_DB_PASSWORD di file .env.";
  return null;
};

// Fungsi tes koneksi (opsional)
const testExternalConnection = async () => {
  try {
    const connection = await getExternalPool().getConnection();
    console.log("Koneksi database EKSTERNAL (Retail) berhasil!");
    connection.release();
  } catch (error) {
    console.error("Gagal terhubung ke database EKSTERNAL:", error.message);
  }
};

module.exports = {
  getExternalPool,
  pesanKoneksi,
  testExternalConnection,
};
