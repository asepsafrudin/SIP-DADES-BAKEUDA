import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';
import OpenAI from 'openai';
import { GoogleGenerativeAI } from '@google/generative-ai';
import { pgPool } from '@/lib/pgDb';
import { logger } from '@/utils/logger';
import {
  OcrResult,
  OcrTransactionItem,
  parseRupiahNominal,
  validateAndSanitizeOcrResult,
} from '@/lib/validations/ocrSchema';

const EXTRACTION_PROMPT = `Anda adalah mesin ekstraksi dokumen keuangan desa (SIP-DADES Bakeuda Kabupaten Purbalingga).
Tugas Anda: membaca seluruh halaman dokumen surat rekomendasi / lampiran pencairan dana desa (ADD, BKK, BHPR, atau DD) dan mengekstraknya menjadi JSON terstruktur.

Aturan ketat:
1. Ekstrak metadata surat:
   - metadata_sumber_dana: salah satu dari "ADD", "BKK", "BHPR", atau "DD"
   - metadata_tahun_anggaran: 4 digit tahun (misal "2026")
   - metadata_no_surat: nomor surat rekomendasi jika ada (kosongkan "" jika tidak ada)
2. Ekstrak seluruh baris desa dalam tabel/daftar ke array "data":
   - nama_desa: format "NAMA_DESA Kec. NAMA_KECAMATAN" jika kecamatan diketahui, atau "NAMA_DESA"
   - kegiatan: uraian kegiatan/keperluan pencairan (singkat & jelas)
   - nominal: angka bulat Rupiah tanpa titik/koma/simbol Rp (contoh: 120000000)
   - no_rekening: nomor rekening kas desa jika tercantum, atau "00000000"
3. Jika dokumen hanya berisi 1 desa (misal surat pengantar/kuitansi tunggal), tetap masukkan sebagai 1 item di array "data".
4. Kembalikan HANYA objek JSON valid dengan struktur:
{
  "metadata_sumber_dana": "ADD",
  "metadata_tahun_anggaran": "2026",
  "metadata_no_surat": "",
  "raw_text": "ringkasan teks utama",
  "data": [
    { "nama_desa": "...", "kegiatan": "...", "nominal": 0, "no_rekening": "..." }
  ]
}`;

export function getOpenRouterConfig(): { apiKey: string; baseURL: string; model: string } | null {
  let apiKey = process.env.OPENROUTER_API_KEY;
  let baseURL = process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1';

  if (!apiKey) {
    try {
      const workspaceEnv = path.resolve(process.cwd(), '../../config/env/.env.ai');
      if (fs.existsSync(workspaceEnv)) {
        const parsed = dotenv.parse(fs.readFileSync(workspaceEnv, 'utf8'));
        apiKey = parsed.OPENROUTER_API_KEY;
        if (parsed.OPENROUTER_BASE_URL) baseURL = parsed.OPENROUTER_BASE_URL;
      }
    } catch {
      // Abaikan jika config/env/.env.ai tidak tersedia
    }
  }

  if (!apiKey) return null;
  return {
    apiKey,
    baseURL,
    model: process.env.OPENROUTER_GEMINI_MODEL || 'google/gemini-3.5-flash',
  };
}

function parseDataUri(dataUri: string): { mimeType: string; base64: string } {
  const match = /^data:([^;]+);base64,([\s\S]+)$/.exec(dataUri);
  if (match) {
    return { mimeType: match[1], base64: match[2] };
  }
  return { mimeType: 'image/jpeg', base64: dataUri };
}

function parseJsonFromAiText(raw: string): Record<string, unknown> | null {
  const cleaned = raw.replace(/```json\s*/gi, '').replace(/```\s*/g, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(cleaned.slice(start, end + 1)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * Deterministic fallback extractor jika semua LLM tidak tersedia.
 * Mencari pola nominal Rupiah & nama desa dari teks mentah.
 */
function deterministicFallbackExtract(rawText: string): OcrResult | null {
  const sumberMatch = /\b(ADD|BKK|BHPR|DD)\b/i.exec(rawText);
  const tahunMatch = /\b(202[4-9]|203\d)\b/.exec(rawText);
  const suratMatch = /(?:Nomor|No\.?)\s*[:.]?\s*([A-Z0-9./-]{5,40})/i.exec(rawText);

  const items: OcrTransactionItem[] = [];
  const lineRegex = /(?:Desa\s+)?([A-Z][A-Za-z\s]{2,25})(?:\s+Kec\.?\s+([A-Z][A-Za-z\s]{2,20}))?[^\n]*?(?:Rp\.?\s*)?(\d{1,3}(?:\.\d{3}){2,}(?:,\d{1,2})?)/g;
  let m: RegExpExecArray | null;
  while ((m = lineRegex.exec(rawText)) !== null) {
    const nominal = parseRupiahNominal(m[3]);
    if (nominal >= 100000) {
      const desa = m[1].trim();
      const kec = m[2]?.trim();
      items.push({
        nama_desa: kec ? `${desa} Kec. ${kec}` : desa,
        kegiatan: `Penyaluran ${sumberMatch?.[1]?.toUpperCase() || 'Dana Desa'}`,
        nominal,
        no_rekening: '00000000',
      });
    }
  }

  // Fallback untuk PDF tabular yang mengekstrak kolom Desa & Nominal secara terpisah
  if (items.length === 0) {
    const desaRows: string[] = [];
    const nominalRows: number[] = [];
    for (const line of rawText.split(/\r?\n/)) {
      const trimmed = line.trim();
      const desaCol = /^\d{1,3}\s+([A-Za-z][A-Za-z\s]{1,30}\s+Kec\.\s+[A-Za-z\s]{2,25})$/i.exec(trimmed);
      if (desaCol) {
        desaRows.push(desaCol[1].trim());
        continue;
      }
      if (/^(?:Rp\.?\s*)?\d{1,3}(?:\.\d{3}){2,}(?:,\d{1,2})?$/i.test(trimmed)) {
        const val = parseRupiahNominal(trimmed);
        if (val >= 100000) nominalRows.push(val);
      }
    }
    const pairCount = Math.min(desaRows.length, nominalRows.length);
    for (let i = 0; i < pairCount; i++) {
      items.push({
        nama_desa: desaRows[i],
        kegiatan: `Penyaluran ${sumberMatch?.[1]?.toUpperCase() || 'Dana Desa'}`,
        nominal: nominalRows[i],
        no_rekening: '00000000',
      });
    }
  }

  if (items.length === 0) return null;

  return {
    status: 'success',
    raw_text: rawText.slice(0, 4000),
    metadata_sumber_dana: sumberMatch?.[1]?.toUpperCase() || 'ADD',
    metadata_tahun_anggaran: tahunMatch?.[1] || '2026',
    metadata_no_surat: suratMatch?.[1] || '',
    data: items,
  };
}

/**
 * Mengubah raw_text (dari Tier 0 pdf-parse atau Tier 2 docTR) menjadi JSON transaksi terstruktur.
 */
export async function structureRawTextWithAi(rawText: string): Promise<OcrResult | null> {
  // 1. Prioritas: OpenRouter Gemini 2.5 Flash
  const openRouter = getOpenRouterConfig();
  if (openRouter) {
    try {
      const openai = new OpenAI({
        apiKey: openRouter.apiKey,
        baseURL: openRouter.baseURL,
      });
      const completion = await openai.chat.completions.create({
        model: openRouter.model,
        temperature: 0,
        response_format: { type: 'json_object' },
        messages: [
          {
            role: 'user',
            content: `${EXTRACTION_PROMPT}\n\nTEKS DOKUMEN:\n${rawText.slice(0, 30000)}`,
          },
        ],
      });
      const content = completion.choices[0]?.message?.content || '';
      const parsed = parseJsonFromAiText(content);
      if (parsed) {
        const validated = validateAndSanitizeOcrResult({
          status: 'success',
          raw_text: rawText.slice(0, 4000),
          metadata_sumber_dana: parsed.metadata_sumber_dana || 'ADD',
          metadata_tahun_anggaran: parsed.metadata_tahun_anggaran || '2026',
          metadata_no_surat: parsed.metadata_no_surat || '',
          data: parsed.data || [],
        });
        if (validated.valid && validated.data) {
          return validated.data;
        }
      }
    } catch (err) {
      logger.warn('OCR_PIPELINE', 'OpenRouter text structurer gagal, mencoba Google/Ollama fallback', err);
    }
  }

  // 2. Alternatif: Google AI Studio langsung
  const apiKey = process.env.GOOGLE_API_KEY;
  if (apiKey) {
    try {
      const genAI = new GoogleGenerativeAI(apiKey);
      const model = genAI.getGenerativeModel({
        model: process.env.GEMINI_MODEL || 'gemini-2.5-flash',
        generationConfig: {
          temperature: 0,
          responseMimeType: 'application/json',
        },
      });
      const result = await model.generateContent([
        EXTRACTION_PROMPT,
        `\n\nTEKS DOKUMEN:\n${rawText.slice(0, 30000)}`,
      ]);
      const parsed = parseJsonFromAiText(result.response.text());
      if (parsed) {
        const validated = validateAndSanitizeOcrResult({
          status: 'success',
          raw_text: rawText.slice(0, 4000),
          metadata_sumber_dana: parsed.metadata_sumber_dana || 'ADD',
          metadata_tahun_anggaran: parsed.metadata_tahun_anggaran || '2026',
          metadata_no_surat: parsed.metadata_no_surat || '',
          data: parsed.data || [],
        });
        if (validated.valid && validated.data) {
          return validated.data;
        }
      }
    } catch (err) {
      logger.warn('OCR_PIPELINE', 'Gemini text structurer gagal, mencoba Ollama/fallback', err);
    }
  }

  // Fallback ke Ollama lokal jika berjalan
  try {
    const ollamaRes = await fetch('http://127.0.0.1:11434/api/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: process.env.LOCAL_LLM_MODEL || 'qwen2.5:7b',
        prompt: `${EXTRACTION_PROMPT}\n\nTEKS DOKUMEN:\n${rawText.slice(0, 12000)}`,
        stream: false,
        format: 'json',
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (ollamaRes.ok) {
      const ollamaJson = (await ollamaRes.json()) as { response?: string };
      const parsed = ollamaJson.response ? parseJsonFromAiText(ollamaJson.response) : null;
      if (parsed) {
        const validated = validateAndSanitizeOcrResult({
          status: 'success',
          raw_text: rawText.slice(0, 4000),
          metadata_sumber_dana: parsed.metadata_sumber_dana || 'ADD',
          metadata_tahun_anggaran: parsed.metadata_tahun_anggaran || '2026',
          metadata_no_surat: parsed.metadata_no_surat || '',
          data: parsed.data || [],
        });
        if (validated.valid && validated.data) {
          return validated.data;
        }
      }
    }
  } catch {
    // Abaikan jika Ollama lokal tidak aktif
  }

  return deterministicFallbackExtract(rawText);
}

/**
 * Tier 1: Ekstraksi langsung multi-halaman menggunakan Gemini Vision Multimodal.
 */
export async function extractWithGeminiVision(images: string[]): Promise<OcrResult | null> {
  if (images.length === 0) return null;

  // 1. Prioritas: OpenRouter Gemini Vision (google/gemini-2.5-flash)
  const openRouter = getOpenRouterConfig();
  if (openRouter) {
    try {
      const openai = new OpenAI({
        apiKey: openRouter.apiKey,
        baseURL: openRouter.baseURL,
      });

      const allItems: OcrTransactionItem[] = [];
      let metaSumber = 'ADD';
      let metaTahun = '2026';
      let metaNoSurat = '';
      const rawSummaries: string[] = [];

      const batchSize = 6;
      for (let i = 0; i < images.length; i += batchSize) {
        const batch = images.slice(i, i + batchSize);
        const contentParts: OpenAI.Chat.Completions.ChatCompletionContentPart[] = [
          { type: 'text', text: EXTRACTION_PROMPT },
          ...batch.map((img) => ({
            type: 'image_url' as const,
            image_url: { url: img.startsWith('data:') ? img : `data:image/jpeg;base64,${img}` },
          })),
        ];

        const completion = await openai.chat.completions.create({
          model: openRouter.model,
          temperature: 0,
          response_format: { type: 'json_object' },
          messages: [{ role: 'user', content: contentParts }],
        });

        const parsed = parseJsonFromAiText(completion.choices[0]?.message?.content || '');
        if (!parsed) continue;

        if (i === 0) {
          metaSumber = String(parsed.metadata_sumber_dana || 'ADD');
          metaTahun = String(parsed.metadata_tahun_anggaran || '2026');
          metaNoSurat = String(parsed.metadata_no_surat || '');
        }
        if (typeof parsed.raw_text === 'string' && parsed.raw_text) {
          rawSummaries.push(parsed.raw_text);
        }

        const validated = validateAndSanitizeOcrResult({
          status: 'success',
          raw_text: String(parsed.raw_text || ''),
          metadata_sumber_dana: metaSumber,
          metadata_tahun_anggaran: metaTahun,
          metadata_no_surat: metaNoSurat,
          data: parsed.data || [],
        });
        if (validated.valid && validated.data) {
          allItems.push(...validated.data.data);
        }
      }

      if (allItems.length > 0) {
        return {
          status: 'success',
          raw_text: rawSummaries.join('\n').slice(0, 4000),
          metadata_sumber_dana: metaSumber,
          metadata_tahun_anggaran: metaTahun,
          metadata_no_surat: metaNoSurat,
          data: allItems,
        };
      }
    } catch (err) {
      logger.warn('OCR_PIPELINE', 'Tier 1 OpenRouter Gemini Vision gagal, mencoba Google API/Tier 2', err);
    }
  }

  // 2. Alternatif: Google AI Studio langsung
  const apiKey = process.env.GOOGLE_API_KEY;
  if (!apiKey) return null;

  try {
    const genAI = new GoogleGenerativeAI(apiKey);
    const model = genAI.getGenerativeModel({
      model: process.env.GEMINI_MODEL || 'gemini-2.5-flash',
      generationConfig: {
        temperature: 0,
        responseMimeType: 'application/json',
      },
    });

    const allItems: OcrTransactionItem[] = [];
    let metaSumber = 'ADD';
    let metaTahun = '2026';
    let metaNoSurat = '';
    const rawSummaries: string[] = [];

    // Proses dalam batch maks 6 halaman agar payload tetap ringan
    const batchSize = 6;
    for (let i = 0; i < images.length; i += batchSize) {
      const batch = images.slice(i, i + batchSize);
      const parts = [
        { text: EXTRACTION_PROMPT },
        ...batch.map((img) => {
          const { mimeType, base64 } = parseDataUri(img);
          return { inlineData: { mimeType, data: base64 } };
        }),
      ];

      const result = await model.generateContent(parts);
      const parsed = parseJsonFromAiText(result.response.text());
      if (!parsed) continue;

      if (i === 0) {
        metaSumber = String(parsed.metadata_sumber_dana || 'ADD');
        metaTahun = String(parsed.metadata_tahun_anggaran || '2026');
        metaNoSurat = String(parsed.metadata_no_surat || '');
      }
      if (typeof parsed.raw_text === 'string' && parsed.raw_text) {
        rawSummaries.push(parsed.raw_text);
      }

      const validated = validateAndSanitizeOcrResult({
        status: 'success',
        raw_text: String(parsed.raw_text || ''),
        metadata_sumber_dana: metaSumber,
        metadata_tahun_anggaran: metaTahun,
        metadata_no_surat: metaNoSurat,
        data: parsed.data || [],
      });
      if (validated.valid && validated.data) {
        allItems.push(...validated.data.data);
      }
    }

    if (allItems.length === 0) return null;

    return {
      status: 'success',
      raw_text: rawSummaries.join('\n').slice(0, 4000),
      metadata_sumber_dana: metaSumber,
      metadata_tahun_anggaran: metaTahun,
      metadata_no_surat: metaNoSurat,
      data: allItems,
    };
  } catch (err) {
    logger.warn('OCR_PIPELINE', 'Tier 1 Gemini Vision gagal, beralih ke Tier 2', err);
    return null;
  }
}

/**
 * Tier 2: Ekstraksi luring via Local docTR Service (:8090/extract) + AI Structurer.
 */
export async function extractWithLocalDocTR(images: string[]): Promise<OcrResult | null> {
  const doctrUrl = process.env.DOCTR_URL || 'http://127.0.0.1:8090/extract';
  if (images.length === 0) return null;

  const pageTexts: string[] = [];
  for (let i = 0; i < images.length; i++) {
    try {
      const { mimeType, base64 } = parseDataUri(images[i]);
      const buf = Buffer.from(base64, 'base64');
      const ext = mimeType.includes('png') ? 'png' : mimeType.includes('pdf') ? 'pdf' : 'jpg';
      const form = new FormData();
      form.append('file', new Blob([new Uint8Array(buf)], { type: mimeType }), `page-${i + 1}.${ext}`);

      const res = await fetch(doctrUrl, {
        method: 'POST',
        body: form,
        signal: AbortSignal.timeout(25000),
      });
      if (!res.ok) continue;

      const json = (await res.json()) as Record<string, unknown>;
      const text =
        typeof json.text === 'string'
          ? json.text
          : typeof json.raw_text === 'string'
            ? json.raw_text
            : JSON.stringify(json);
      if (text.trim()) {
        pageTexts.push(text.trim());
      }
    } catch (err) {
      logger.warn('OCR_PIPELINE', `Tier 2 docTR gagal pada halaman ${i + 1}`, err);
      return null;
    }
  }

  const combinedText = pageTexts.join('\n\n');
  if (!combinedText.trim()) return null;

  return await structureRawTextWithAi(combinedText);
}

function levenshtein(a: string, b: string): number {
  const m = Array.from({ length: a.length + 1 }, () => Array<number>(b.length + 1).fill(0));
  for (let i = 0; i <= a.length; i++) m[i][0] = i;
  for (let j = 0; j <= b.length; j++) m[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      m[i][j] =
        a[i - 1] === b[j - 1]
          ? m[i - 1][j - 1]
          : Math.min(m[i - 1][j - 1], m[i][j - 1], m[i - 1][j]) + 1;
    }
  }
  return m[a.length][b.length];
}

/**
 * Menormalkan nama desa hasil OCR terhadap tabel master_desa di PostgreSQL lokal
 * dan mengisi nomor rekening bila OCR belum menemukannya.
 */
export async function enrichAndMatchDesaNames(items: OcrTransactionItem[]): Promise<OcrTransactionItem[]> {
  if (items.length === 0) return items;

  try {
    const res = await pgPool.query<{ nama_desa: string; kecamatan: string; no_rekening: string | null }>(
      'SELECT nama_desa, kecamatan, no_rekening FROM master_desa'
    );
    const desaList = res.rows;
    if (desaList.length === 0) return items;

    return items.map((item) => {
      const parts = item.nama_desa.split(/\s+Kec\.?\s+/i);
      const rawDesa = parts[0].replace(/^DESA\s+/i, '').trim().toUpperCase();
      const rawKec = parts[1]?.trim().toUpperCase() || '';

      let matched = desaList.find(
        (d) => d.nama_desa.toUpperCase() === rawDesa && (!rawKec || d.kecamatan.toUpperCase() === rawKec)
      );

      if (!matched) {
        let bestDist = 999;
        const pool = rawKec
          ? desaList.filter((d) => d.kecamatan.toUpperCase() === rawKec)
          : desaList;
        for (const d of pool.length > 0 ? pool : desaList) {
          const dist = levenshtein(rawDesa, d.nama_desa.toUpperCase());
          if (dist < bestDist && dist <= 2) {
            bestDist = dist;
            matched = d;
          }
        }
      }

      if (!matched) return item;

      return {
        ...item,
        nama_desa: `${matched.nama_desa} Kec. ${matched.kecamatan}`,
        no_rekening:
          (!item.no_rekening || item.no_rekening === '00000000') && matched.no_rekening
            ? matched.no_rekening
            : item.no_rekening,
      };
    });
  } catch (err) {
    logger.warn('OCR_PIPELINE', 'Gagal mencocokkan nama desa dengan master_desa', err);
    return items;
  }
}
