import { useState, useCallback, useEffect } from 'react';

export interface Transaction {
  $id: string;
  desa_id: string;
  jenis_dana: string;
  bulan_penyaluran: string;
  nominal_pengajuan: number;
  potongan_bpjs: number;
  nominal_pencairan_net: number;
  status_verifikasi: string;
  hasil_ocr?: string;
}

export function useAddTransactions(bulan: string) {
  const [data, setData] = useState<Transaction[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  const refetch = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/add?bulan=${encodeURIComponent(bulan)}`);
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Gagal memuat transaksi ADD');
      const rows = (json.data || []).map((row: Record<string, unknown>) => ({
        ...row,
        $id: String(row.$id || row.id || ''),
      }));
      setData(rows as Transaction[]);
    } catch (err) {
      setError(err as Error);
    } finally {
      setLoading(false);
    }
  }, [bulan]);

  useEffect(() => {
    if (bulan) {
      refetch();
    }
  }, [bulan, refetch]);

  const updateStatus = async (id: string, newStatus: string) => {
    try {
      const response = await fetch('/api/transactions', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, status_verifikasi: newStatus })
      });
      
      const resData = await response.json();
      if (!response.ok) {
        throw new Error(resData.message || resData.error || 'Gagal memperbarui status transaksi.');
      }
      
      await refetch();
    } catch (err) {
      console.error('Update status failed:', err);
      throw err;
    }
  };

  return { data, loading, error, refetch, updateStatus };
}
