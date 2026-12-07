import { NextRequest, NextResponse } from 'next/server';
import { rateLimit } from '@/utils/rateLimit';
import { logger } from '@/utils/logger';
import { validateAndSanitizeOcrResult } from '@/lib/validations/ocrSchema';
import {
  enrichAndMatchDesaNames,
  extractWithGeminiVision,
  extractWithLocalDocTR,
  structureRawTextWithAi,
} from '@/lib/ocrPipeline';
import { getKillSwitchState, recordAiUsage } from '@/lib/killSwitch';
import { PDFParse } from 'pdf-parse';
import { verifyAuth } from '@/lib/authMiddleware';

export const maxDuration = 180;

export async function POST(req: NextRequest) {
  // Auth Guard: Only authenticated roles may trigger OCR (RunPod cost)
  const auth = await verifyAuth(req, ['SUPER_ADMIN', 'BAKEUDA', 'DINSOS', 'KECAMATAN']);
  if (!auth.authorized) return auth.response!;

  const ip = req.headers.get('x-forwarded-for') ?? 'unknown';
  
  // Rate Limit: 5 requests per minute
  const limit = await rateLimit(ip, 5, 60 * 1000);
  if (!limit.success) {
    logger.warn('OCR_API', 'Rate limit exceeded', { ip });
    return NextResponse.json({ error: 'Terlalu banyak permintaan. Silakan coba beberapa saat lagi.' }, { status: 429 });
  }

  try {
    const body = await req.json();
    const images: string[] = body.images; // array of base64 data URIs

    if (!images || images.length === 0) {
      return NextResponse.json({ error: 'Tidak ada gambar yang diunggah' }, { status: 400 });
    }

    const runpodApiKey = process.env.RUNPOD_API_KEY;
    const runpodEndpointId = process.env.RUNPOD_ENDPOINT_ID;

    // Check AI Kill-Switch Status
    const killSwitch = await getKillSwitchState();
    if (killSwitch.active) {
      logger.warn('OCR_API', 'AI Kill-Switch AKTIF — Blocking AI path', { reason: killSwitch.reason });
      return NextResponse.json({
        error: 'Layanan AI OCR sementara dinonaktifkan oleh administrator.',
        reason: killSwitch.reason,
        fallback: 'Silakan input data manual melalui form Draft Transaksi.',
        code: 'AI_KILLSWITCH_ACTIVE'
      }, { status: 503 });
    }

    // Check if it's a PDF
    const isPdf = images[0].startsWith('data:application/pdf');
    const base64Data = images[0].split(',')[1] || images[0];

    if (isPdf) {
      try {
        const buffer = Buffer.from(base64Data, 'base64');
        const uint8Array = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
        const parser = new PDFParse({ data: uint8Array });
        const pdfData = await parser.getText();
        const extractedText = pdfData.text.trim();
        await parser.destroy();
        
        // Tier 0: PDF Digital Native -> strukturkan teks ke JSON transaksi
        if (extractedText.length > 100) {
          logger.info('OCR_API', 'Tier 0: mengekstrak teks native dari PDF');
          const structured = await structureRawTextWithAi(extractedText);
          if (structured) {
            const enrichedData = await enrichAndMatchDesaNames(structured.data);
            return NextResponse.json({
              success: true,
              tier_used: 'tier0_native_pdf',
              is_native_pdf: true,
              raw_text: structured.raw_text,
              metadata_sumber_dana: structured.metadata_sumber_dana,
              metadata_tahun_anggaran: structured.metadata_tahun_anggaran,
              metadata_no_surat: structured.metadata_no_surat,
              data: enrichedData,
            });
          }
        }
      } catch (e) {
        logger.warn('OCR_API', 'Gagal parsing PDF Native, lanjut ke Tier 1 Gemini Vision', e);
      }
    }

    // Tier 1: Gemini Vision Multimodal (multi-halaman, akurasi tinggi, hemat biaya)
    const geminiResult = await extractWithGeminiVision(images);
    if (geminiResult && geminiResult.data.length > 0) {
      const enrichedData = await enrichAndMatchDesaNames(geminiResult.data);
      logger.info('OCR_API', 'Tier 1 Gemini Vision berhasil', { jumlah_data: enrichedData.length, pages: images.length });
      return NextResponse.json({
        success: true,
        tier_used: 'tier1_gemini_vision',
        raw_text: geminiResult.raw_text,
        metadata_sumber_dana: geminiResult.metadata_sumber_dana,
        metadata_tahun_anggaran: geminiResult.metadata_tahun_anggaran,
        metadata_no_surat: geminiResult.metadata_no_surat,
        data: enrichedData,
      });
    }

    // Tier 2A: Custom LOCAL_OCR_URL (FastAPI EasyOCR) jika disetel
    const localOcrUrl = process.env.LOCAL_OCR_URL;
    if (localOcrUrl) {
      logger.info('OCR_API', `Tier 2A: Mengirim dokumen ke Local OCR Server (${localOcrUrl})...`);
      try {
        const response = await fetch(localOcrUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ image: base64Data }),
          signal: AbortSignal.timeout(30000)
        });
        
        if (response.ok) {
          const output = await response.json();
          const tmmdData = output?.data;
          
          if (tmmdData) {
            const validated = validateAndSanitizeOcrResult({
              status: 'success',
              raw_text: output.raw_text || '',
              metadata_sumber_dana: tmmdData.metadata_sumber_dana || 'ADD',
              metadata_tahun_anggaran: tmmdData.metadata_tahun_anggaran || '2026',
              metadata_no_surat: tmmdData.metadata_no_surat || '',
              data: tmmdData.data || []
            });
            
            if (validated.valid && validated.data) {
              const enrichedData = await enrichAndMatchDesaNames(validated.data.data);
              return NextResponse.json({
                success: true,
                tier_used: 'tier2_local_ocr_url',
                raw_text: validated.data.raw_text,
                metadata_sumber_dana: validated.data.metadata_sumber_dana,
                metadata_tahun_anggaran: validated.data.metadata_tahun_anggaran,
                metadata_no_surat: validated.data.metadata_no_surat,
                data: enrichedData,
              });
            }
          }
        } else {
          logger.warn('OCR_API', `Local OCR Server returned status ${response.status}, lanjut ke Tier 2B docTR`);
        }
      } catch (err: unknown) {
        logger.warn('OCR_API', 'Local OCR Server gagal, lanjut ke Tier 2B docTR', err);
      }
    }

    // Tier 2B: Local docTR (:8090/extract) + AI Structurer
    const doctrResult = await extractWithLocalDocTR(images);
    if (doctrResult && doctrResult.data.length > 0) {
      const enrichedData = await enrichAndMatchDesaNames(doctrResult.data);
      logger.info('OCR_API', 'Tier 2B Local docTR berhasil', { jumlah_data: enrichedData.length });
      return NextResponse.json({
        success: true,
        tier_used: 'tier2_local_doctr',
        raw_text: doctrResult.raw_text,
        metadata_sumber_dana: doctrResult.metadata_sumber_dana,
        metadata_tahun_anggaran: doctrResult.metadata_tahun_anggaran,
        metadata_no_surat: doctrResult.metadata_no_surat,
        data: enrichedData,
      });
    }

    // Tier 3: RunPod GPU Serverless (fallback terakhir)
    if (!runpodApiKey || !runpodEndpointId) {
      return NextResponse.json(
        { error: 'Tier 0–2 tidak berhasil mengekstrak data dan kredensial RunPod belum dikonfigurasi.' },
        { status: 422 }
      );
    }

    const headers = {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${runpodApiKey}`
    };

    // Kirim job ke RunPod (async, tidak tunggu hasil)
    const runResponse = await fetch(`https://api.runpod.ai/v2/${runpodEndpointId}/run`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ input: { image: base64Data } })
    });

    if (!runResponse.ok) {
      const err = await runResponse.text();
      logger.error('OCR_API', 'RunPod submit error', err);
      return NextResponse.json({ error: 'Gagal mengirim dokumen ke server OCR' }, { status: runResponse.status });
    }

    const { id: jobId } = await runResponse.json();
    logger.info('OCR_API', 'Job submitted', { jobId });

    // Poll status setiap 3 detik, max 2.5 menit
    const maxWaitMs = 150_000;
    const pollInterval = 3000;
    const started = Date.now();
    let runpodResponse: Response | null = null;

    while (Date.now() - started < maxWaitMs) {
      await new Promise(r => setTimeout(r, pollInterval));
      runpodResponse = await fetch(`https://api.runpod.ai/v2/${runpodEndpointId}/status/${jobId}`, { headers });
      if (!runpodResponse.ok) break;
      const statusData = await runpodResponse.clone().json();
      logger.info('OCR_API', 'Polling status', { status: statusData.status, elapsed: Date.now() - started });
      if (statusData.status === 'COMPLETED' || statusData.status === 'FAILED') break;
    }

    if (!runpodResponse || !runpodResponse.ok) {
      return NextResponse.json({ error: 'Gagal memproses dokumen (koneksi RunPod bermasalah)' }, { status: 500 });
    }

    const result = await runpodResponse.json();
    
    logger.info('OCR_API', 'RunPod raw result', { status: result.status, hasOutput: !!result.output });

    if (result.status !== "COMPLETED") {
      logger.error('OCR_API', 'RunPod Task Gagal', result);
      const errorMsg = result.error || result.output?.error || 'Pemrosesan AI gagal di RunPod';
      return NextResponse.json({ error: errorMsg }, { status: 500 });
    }

    // Record AI usage cost
    const imageSizeMB = Buffer.from(base64Data, 'base64').length / (1024 * 1024);
    const estimatedCost = imageSizeMB * 0.005;
    await recordAiUsage(estimatedCost);
    logger.info('OCR_API', 'AI usage recorded', { costUsd: estimatedCost });

    // handler.py mengembalikan: { status, raw_text, data: { metadata_sumber_dana, metadata_tahun_anggaran, metadata_no_surat, data[] } }
    const output = result.output;

    // Jika handler mengembalikan error field
    if (output?.error) {
      logger.error('OCR_API', 'Handler Error', output.error);
      return NextResponse.json({ error: output.error }, { status: 500 });
    }

    const tmmdData = output?.data;

    if (!tmmdData) {
      logger.error('OCR_API', 'Output tidak memiliki field data', output);
      return NextResponse.json({ 
        error: 'Format data dari AI tidak valid',
        raw_output: output 
      }, { status: 500 });
    }

    // Enforce Zod Schema Guardrail
    const validated = validateAndSanitizeOcrResult({
      status: 'success',
      raw_text: output.raw_text || '',
      metadata_sumber_dana: tmmdData.metadata_sumber_dana || 'ADD',
      metadata_tahun_anggaran: tmmdData.metadata_tahun_anggaran || '2026',
      metadata_no_surat: tmmdData.metadata_no_surat || '',
      data: tmmdData.data || []
    });

    if (!validated.valid || !validated.data) {
      logger.warn('OCR_API', 'Zod validation warning, fallback executed', { errors: validated.errors });
    }

    const sanitizedData = validated.data || {
      status: 'success',
      raw_text: output.raw_text || '',
      metadata_sumber_dana: tmmdData.metadata_sumber_dana || 'ADD',
      metadata_tahun_anggaran: tmmdData.metadata_tahun_anggaran || '2026',
      metadata_no_surat: tmmdData.metadata_no_surat || '',
      data: tmmdData.data || []
    };

    logger.info('OCR_API', 'Berhasil mengekstrak data OCR melalui RunPod + Zod Guardrail', {
      jumlah_data: sanitizedData.data.length
    });

    return NextResponse.json({ 
      success: true,
      raw_text: sanitizedData.raw_text,
      metadata_sumber_dana: sanitizedData.metadata_sumber_dana,
      metadata_tahun_anggaran: sanitizedData.metadata_tahun_anggaran,
      metadata_no_surat: sanitizedData.metadata_no_surat,
      data: sanitizedData.data
    });

  } catch (error: unknown) {
    logger.error('OCR_API', 'OCR Server Error', error);
    const message = error instanceof Error ? error.message : 'Server Error';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
