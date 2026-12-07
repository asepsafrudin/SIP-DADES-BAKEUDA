import './dotenv-pre';
import fs from 'fs';
import path from 'path';
import { databases, Query, pgPool } from '../../src/lib/pgDb';

const DB_ID = 'sipdades_db';
const TRANSAKSI_COL = 'transaksi_pencairan';
const BASE_URL = process.env.TEST_BASE_URL || 'http://127.0.0.1:3099';

async function loginAs(email: string, password: string): Promise<string> {
  const res = await fetch(`${BASE_URL}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  if (!res.ok) {
    throw new Error(`Login gagal untuk ${email}: ${res.status}`);
  }
  const setCookie = res.headers.get('set-cookie') || '';
  const match = /sipdades_session=([^;]+)/.exec(setCookie);
  if (!match) throw new Error(`Cookie sipdades_session tidak ditemukan untuk ${email}`);
  return `sipdades_session=${match[1]}`;
}

async function testUploadAPI() {
  console.log('====================================================');
  console.log('🧪 E2E REGRESSION: RBAC + APPROVE + UPLOAD-SCAN + PAGU SYNC');
  console.log('====================================================\n');

  let testTrxId: string | null = null;
  let uploadedFilePath: string | null = null;
  let paguId: string | null = null;
  let originalRealisasi = 0;
  let originalSisa = 0;

  try {
    // 1. Ambil 1 desa & pagu ADD dari PostgreSQL
    const villageList = await databases.listDocuments(DB_ID, 'master_desa', [Query.limit(1)]);
    if (villageList.total === 0) {
      throw new Error('master_desa kosong. Jalankan seed terlebih dahulu.');
    }
    const testDesa = villageList.documents[0];

    const paguList = await databases.listDocuments(DB_ID, 'pagu_alokasi', [
      Query.equal('desa', testDesa.$id),
      Query.equal('sumber_dana', '6a64bfd90021763084f9'),
      Query.limit(1),
    ]);
    if (paguList.total > 0) {
      paguId = paguList.documents[0].$id;
      originalRealisasi = Number(paguList.documents[0].realisasi_kumulatif || 0);
      originalSisa = Number(paguList.documents[0].sisa_pagu || 0);
    }

    const nominalTest = 10_000_000;
    const testDoc = await databases.createDocument(DB_ID, TRANSAKSI_COL, 'unique()', {
      desa_id: testDesa.$id,
      pagu_id: paguId,
      jenis_dana: 'ADD',
      bulan_penyaluran: 'Agustus 2026',
      tahap_ke: 'Tahap I',
      nominal_pengajuan: nominalTest,
      potongan_bpjs: 0,
      nominal_net: nominalTest,
      nominal_pencairan_net: nominalTest,
      status: 'DRAFT',
      status_verifikasi: 'DRAFT',
    });
    testTrxId = testDoc.$id;
    console.log(`✅ 1. Created DRAFT transaction ${testTrxId} (Desa: ${testDesa.nama_desa})`);

    // 2. Uji unauthenticated access ditolak (401)
    const unauthRes = await fetch(`${BASE_URL}/api/dashboard/summary`);
    if (unauthRes.status !== 401) {
      throw new Error(`Expected 401 for unauthenticated request, got ${unauthRes.status}`);
    }
    console.log('✅ 2. Unauthenticated request rejected with 401.');

    // 3. Login sebagai USER & pastikan tidak bisa approve atau upload-scan (403)
    const userCookie = await loginAs('user@sipdades.go.id', process.env.SEED_USER_PASSWORD || 'BakeudaUser#2026');
    const userPatchRes = await fetch(`${BASE_URL}/api/transactions`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: userCookie },
      body: JSON.stringify({ id: testTrxId, status_verifikasi: 'DISETUJUI' }),
    });
    if (userPatchRes.status !== 403) {
      throw new Error(`Expected 403 for USER PATCH /api/transactions, got ${userPatchRes.status}`);
    }
    console.log('✅ 3. USER role blocked from approving transaction (403).');

    // 4. Login sebagai ADMIN
    const adminCookie = await loginAs('admin@sipdades.go.id', process.env.SEED_ADMIN_PASSWORD || 'BakeudaAdmin#2026');

    const filePath = path.resolve(process.cwd(), 'storage/Transfer_ADD_2026_8-1.pdf');
    if (!fs.existsSync(filePath)) {
      throw new Error('Test file storage/Transfer_ADD_2026_8-1.pdf not found.');
    }
    const fileBuffer = fs.readFileSync(filePath);

    // 5. Pastikan DRAFT tidak boleh langsung upload-scan -> CAIR (400)
    const draftForm = new FormData();
    draftForm.append('transaction_id', testTrxId);
    draftForm.append('file', new Blob([fileBuffer], { type: 'application/pdf' }), 'test.pdf');
    const draftUploadRes = await fetch(`${BASE_URL}/api/transactions/upload-scan`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
      body: draftForm,
    });
    if (draftUploadRes.status !== 400) {
      throw new Error(`Expected 400 for DRAFT upload-scan, got ${draftUploadRes.status}`);
    }
    console.log('✅ 4. State machine blocked DRAFT -> CAIR bypass (400).');

    // 6. ADMIN menyetujui transaksi (DRAFT -> DISETUJUI)
    const approveRes = await fetch(`${BASE_URL}/api/transactions`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ id: testTrxId, status_verifikasi: 'DISETUJUI' }),
    });
    if (!approveRes.ok) {
      const errBody = await approveRes.text();
      throw new Error(`ADMIN approve failed (${approveRes.status}): ${errBody}`);
    }
    console.log('✅ 5. ADMIN approved transaction (DRAFT -> DISETUJUI).');

    // 7. ADMIN upload scan TTE (DISETUJUI -> CAIR + Atomic Pagu Sync)
    const validForm = new FormData();
    validForm.append('transaction_id', testTrxId);
    validForm.append('file', new Blob([fileBuffer], { type: 'application/pdf' }), 'tte-signed.pdf');
    const uploadRes = await fetch(`${BASE_URL}/api/transactions/upload-scan`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
      body: validForm,
    });
    const uploadJson = (await uploadRes.json()) as { status?: string; paguSync?: { realisasi_kumulatif: number } };
    if (uploadRes.status !== 200 || uploadJson.status !== 'success') {
      throw new Error(`Upload scan failed (${uploadRes.status}): ${JSON.stringify(uploadJson)}`);
    }

    const updatedDoc = await databases.getDocument(DB_ID, TRANSAKSI_COL, testTrxId);
    if (updatedDoc.status_verifikasi !== 'CAIR' || !updatedDoc.file_kuitansi_id) {
      throw new Error('Transaction did not transition to CAIR with file_kuitansi_id');
    }
    uploadedFilePath = path.resolve(process.cwd(), 'storage/uploads/kuitansi_storage', String(updatedDoc.file_kuitansi_id));

    if (paguId) {
      const updatedPagu = await databases.getDocument(DB_ID, 'pagu_alokasi', paguId);
      if (Number(updatedPagu.realisasi_kumulatif) !== originalRealisasi + nominalTest) {
        throw new Error(`Pagu realisasi mismatch: expected ${originalRealisasi + nominalTest}, got ${updatedPagu.realisasi_kumulatif}`);
      }
    }
    console.log('✅ 6. ADMIN upload-scan -> CAIR + Atomic Pagu Sync verified.');

    // 8. Pastikan transaksi CAIR tidak bisa ditimpa ulang (409)
    const dupForm = new FormData();
    dupForm.append('transaction_id', testTrxId);
    dupForm.append('file', new Blob([fileBuffer], { type: 'application/pdf' }), 'dup.pdf');
    const dupRes = await fetch(`${BASE_URL}/api/transactions/upload-scan`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
      body: dupForm,
    });
    if (dupRes.status !== 409) {
      throw new Error(`Expected 409 for duplicate upload-scan on CAIR, got ${dupRes.status}`);
    }
    console.log('✅ 7. Double-disbursement blocked on CAIR transaction (409).');

    console.log('\n🎉 ALL E2E REGRESSION CHECKS PASSED (7/7)!');
  } finally {
    if (testTrxId) {
      await databases.deleteDocument(DB_ID, TRANSAKSI_COL, testTrxId).catch(() => {});
    }
    if (paguId) {
      await databases
        .updateDocument(DB_ID, 'pagu_alokasi', paguId, {
          realisasi_kumulatif: originalRealisasi,
          sisa_pagu: originalSisa,
        })
        .catch(() => {});
    }
    if (uploadedFilePath && fs.existsSync(uploadedFilePath)) {
      fs.unlinkSync(uploadedFilePath);
    }
    await pgPool.end();
  }
}

testUploadAPI().catch((err) => {
  console.error('\n❌ E2E REGRESSION FAILED:', err);
  process.exit(1);
});
