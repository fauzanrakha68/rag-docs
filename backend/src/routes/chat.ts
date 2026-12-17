import { Router } from "express";
import { z } from "zod";
import { pool } from "../db";
import { requireAuth } from "../middleware/auth";
import { retrieve } from "../lib/retrieve";
import { chat, chatStream } from "../lib/llm";
import { attachCitations, type CitedAnswer } from "../lib/citations";

export const chatRouter = Router();

const bodySchema = z.object({
  question: z.string().min(3).max(1000),
  conversationId: z.string().uuid().optional(),
});

const MIN_SCORE = Number(process.env.MIN_SCORE) || 0.3;
const NOT_FOUND_ANSWER = "Saya tidak menemukan informasi tersebut di dokumen ini.";

const SYSTEM_PROMPT = `Kamu adalah asisten yang menjawab pertanyaan HANYA berdasarkan kutipan dokumen yang diberikan.
Aturan:
- Jawab langsung ke inti pertanyaan dengan 2 sampai 5 kalimat lengkap, gunakan detail dari kutipan (definisi, contoh, langkah).
- Jangan menulis frasa seperti "disebut dalam konteks" atau "berdasarkan konteks"; langsung jelaskan isinya.
- Abaikan bagian kutipan yang hanya berisi nama penulis, kontak, daftar pustaka, atau nomor halaman.
- Satu kalimat = satu fakta dari kutipan. Jangan menulis nomor sumber atau tanda kurung siku.
- Jika jawabannya tidak ada di kutipan, jawab persis dengan kalimat: Saya tidak menemukan informasi tersebut di dokumen ini. Jangan tambahkan penjelasan.
- Jangan menambahkan informasi dari luar kutipan.
- Jawab dalam bahasa yang sama dengan pertanyaan.`;

const buildContext = (relevant: { page: number; content: string }[]) =>
  relevant.map((s, i) => `[${i + 1}] (halaman ${s.page})\n${s.content}`).join("\n\n");

async function prepare(
  docIdRaw: unknown,
  body: unknown,
  userId: string
): Promise<
  | { error: { status: number; message: string } }
  | { docId: string; question: string; conversationId: string }
> {
  const docId = z.string().uuid().safeParse(docIdRaw);
  const parsed = bodySchema.safeParse(body);
  if (!docId.success || !parsed.success) {
    return { error: { status: 400, message: "Input tidak valid" } };
  }
  const { question } = parsed.data;

  const doc = await pool.query(
    "select status from documents where id = $1 and user_id = $2",
    [docId.data, userId]
  );
  if (!doc.rows[0]) return { error: { status: 404, message: "Dokumen tidak ditemukan" } };
  if (doc.rows[0].status !== "ready") {
    return { error: { status: 409, message: "Dokumen belum selesai diproses" } };
  }

  let conversationId = parsed.data.conversationId;
  if (conversationId) {
    const own = await pool.query(
      "select 1 from conversations where id = $1 and user_id = $2 and document_id = $3",
      [conversationId, userId, docId.data]
    );
    if (!own.rows[0]) return { error: { status: 404, message: "Percakapan tidak ditemukan" } };
  } else {
    const created = await pool.query(
      "insert into conversations (user_id, document_id) values ($1, $2) returning id",
      [userId, docId.data]
    );
    conversationId = created.rows[0].id as string;
  }

  await pool.query(
    "insert into messages (conversation_id, role, content) values ($1, 'user', $2)",
    [conversationId, question]
  );
  return { docId: docId.data, question, conversationId };
}

async function saveAnswer(conversationId: string, cited: CitedAnswer) {
  const saved = await pool.query(
    "insert into messages (conversation_id, role, content) values ($1, 'assistant', $2) returning id",
    [conversationId, cited.answer]
  );
  for (const s of cited.sources) {
    await pool.query(
      "insert into message_sources (message_id, chunk_id, score, n, snippet) values ($1, $2, $3, $4, $5)",
      [saved.rows[0].id, s.chunkId, s.score, s.n, s.snippet]
    );
  }
}

const publicSources = (c: CitedAnswer) =>
  c.sources.map(({ n, page, snippet, score }) => ({ n, page, snippet, score }));

chatRouter.post("/:id/ask", requireAuth, async (req, res) => {
  const userId = res.locals.userId as string;
  const p = await prepare(req.params.id, req.body, userId);
  if ("error" in p) return res.status(p.error.status).json({ error: p.error.message });

  try {
    const found = await retrieve(p.docId, userId, p.question, 3);
    const relevant = found.filter((s) => s.score >= MIN_SCORE);

    let cited: CitedAnswer = { answer: NOT_FOUND_ANSWER, sources: [] };
    if (relevant.length > 0) {
      const raw = await chat([
        { role: "system", content: SYSTEM_PROMPT },
        {
          role: "user",
          content: `Kutipan dokumen:\n${buildContext(relevant)}\n\nPertanyaan: ${p.question}`,
        },
      ]);
      cited = raw.trim().startsWith("Saya tidak menemukan informasi")
        ? { answer: NOT_FOUND_ANSWER, sources: [] }
        : await attachCitations(raw, relevant);
    }

    await saveAnswer(p.conversationId, cited);
    res.json({
      conversationId: p.conversationId,
      answer: cited.answer,
      sources: publicSources(cited),
    });
  } catch (err) {
    res.status(502).json({ error: (err as Error).message });
  }
});

chatRouter.get("/:id/history", requireAuth, async (req, res) => {
  const docId = z.string().uuid().safeParse(req.params.id);
  if (!docId.success) {
    return res.status(400).json({ error: "ID tidak valid" });
  }
  const userId = res.locals.userId as string;

  const conv = await pool.query(
    `select id from conversations
     where document_id = $1 and user_id = $2
     order by created_at desc
     limit 1`,
    [docId.data, userId]
  );
  if (!conv.rows[0]) {
    return res.json({ conversationId: null, messages: [] });
  }

  // Pesan lama (sebelum migrasi 003) tidak punya n/snippet -> fallback ke potongan awal chunk.
  const { rows } = await pool.query(
    `select m.id, m.role, m.content,
            coalesce((
              select json_agg(
                       json_build_object('n', x.n, 'page', x.page_number,
                                         'snippet', x.snippet, 'score', x.score)
                       order by x.n)
              from (
                select coalesce(ms.n, row_number() over (order by ms.score desc)) as n,
                       c.page_number,
                       coalesce(ms.snippet, left(c.content, 200)) as snippet,
                       round(ms.score::numeric, 3) as score
                from message_sources ms
                join chunks c on c.id = ms.chunk_id
                where ms.message_id = m.id
              ) x
            ), '[]'::json) as sources
     from messages m
     where m.conversation_id = $1
     order by m.created_at, m.id`,
    [conv.rows[0].id]
  );

  res.json({
    conversationId: conv.rows[0].id,
    messages: rows.map((r) => ({ role: r.role, text: r.content, sources: r.sources })),
  });
});

chatRouter.post("/:id/ask-stream", requireAuth, async (req, res) => {
  const userId = res.locals.userId as string;
  const p = await prepare(req.params.id, req.body, userId);
  if ("error" in p) return res.status(p.error.status).json({ error: p.error.message });

  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders();

  const send = (event: string, data: unknown) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  try {
    const found = await retrieve(p.docId, userId, p.question, 3);
    const relevant = found.filter((s) => s.score >= MIN_SCORE);
    send("meta", { conversationId: p.conversationId });

    let raw = "";
    if (relevant.length === 0) {
      raw = NOT_FOUND_ANSWER;
      send("token", { text: raw });
    } else {
      for await (const piece of chatStream([
        { role: "system", content: SYSTEM_PROMPT },
        {
          role: "user",
          content: `Kutipan dokumen:\n${buildContext(relevant)}\n\nPertanyaan: ${p.question}`,
        },
      ])) {
        raw += piece;
        send("token", { text: piece });
      }
    }

    if (!raw.trim()) {
      throw new Error("Model tidak menghasilkan jawaban");
    }

    // Setelah selesai streaming: pasang sitasi per kalimat, lalu kirim versi final.
    const refused = raw.trim().startsWith("Saya tidak menemukan informasi");
    const cited: CitedAnswer = refused
      ? { answer: NOT_FOUND_ANSWER, sources: [] }
      : await attachCitations(raw, relevant);

    await saveAnswer(p.conversationId, cited);
    send("final", { answer: cited.answer, sources: publicSources(cited) });
    send("done", {});
  } catch (err) {
    send("error", { message: (err as Error).message });
  } finally {
    res.end();
  }
});