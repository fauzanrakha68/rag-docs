import { embedTexts } from "./embeddings";
import type { Source } from "./retrieve";

export type CitedSource = {
  n: number;
  chunkId: string;
  page: number;
  snippet: string;
  score: number;
};

export type CitedAnswer = { answer: string; sources: CitedSource[] };

// Kalimat di bawah skor ini dianggap tidak punya dukungan di dokumen -> tanpa sitasi.
const CITE_MIN_SCORE = Number(process.env.CITE_MIN_SCORE) || 0.35;
const WINDOW_WORDS = 45;
const WINDOW_STEP = 25;

export const stripMarkers = (t: string) => t.replace(/\s*\[\d+\]/g, "");

export function splitSentences(line: string): string[] {
  return line
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

type Win = { src: number; text: string; first: boolean; last: boolean };

function windowsOf(content: string, src: number): Win[] {
  const words = content.split(/\s+/).filter(Boolean);
  if (words.length <= WINDOW_WORDS) {
    return [{ src, text: words.join(" "), first: true, last: true }];
  }
  const out: Win[] = [];
  for (let i = 0; i < words.length; i += WINDOW_STEP) {
    const end = Math.min(i + WINDOW_WORDS, words.length);
    out.push({
      src,
      text: words.slice(i, end).join(" "),
      first: i === 0,
      last: end >= words.length,
    });
    if (end >= words.length) break;
  }
  return out;
}

function cosine(a: number[], b: number[]) {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return dot / (Math.sqrt(na * nb) || 1);
}

/**
 * Membuang penanda [n] buatan model, lalu menaruh sitasi sendiri di akhir
 * SETIAP kalimat: kalimat dicocokkan (embedding) dengan potongan-potongan kecil
 * dari kutipan, sehingga sumber & cuplikan yang tampil memang bagian yang
 * mendukung kalimat tersebut.
 */
export async function attachCitations(
  rawAnswer: string,
  sources: Source[]
): Promise<CitedAnswer> {
  const clean = stripMarkers(rawAnswer).trim();
  const lines = clean.split("\n").map((l) => l.trim());
  const structure = lines.map(splitSentences);
  const sentences = structure.flat();
  if (sentences.length === 0 || sources.length === 0) {
    return { answer: clean, sources: [] };
  }

  const wins = sources.flatMap((s, i) => windowsOf(s.content, i));

  let vecs: number[][];
  try {
    vecs = await embedTexts([...sentences, ...wins.map((w) => w.text)]);
  } catch (err) {
    console.error("attachCitations: embedding gagal", err);
    return { answer: clean, sources: [] };
  }
  const sVecs = vecs.slice(0, sentences.length);
  const wVecs = vecs.slice(sentences.length);

  // n baru diberikan berdasarkan urutan pertama kali sumber dipakai
  const order: number[] = [];
  const best = new Map<number, { sim: number; win: Win }>();
  const label: (number | null)[] = [];

  sentences.forEach((sentence, si) => {
    if (sentence.endsWith(":")) {
      label.push(null);
      return;
    }
    let top = -1;
    let topSim = -1;
    wVecs.forEach((wv, wi) => {
      const sim = cosine(sVecs[si], wv);
      if (sim > topSim) {
        topSim = sim;
        top = wi;
      }
    });
    if (top < 0 || topSim < CITE_MIN_SCORE) {
      label.push(null);
      return;
    }
    const win = wins[top];
    if (!order.includes(win.src)) order.push(win.src);
    const prev = best.get(win.src);
    if (!prev || topSim > prev.sim) best.set(win.src, { sim: topSim, win });
    label.push(win.src);
  });

  let idx = 0;
  const answer = structure
    .map((sents) =>
      sents
        .map((s) => {
          const src = label[idx++];
          return src == null ? s : `${s} [${order.indexOf(src) + 1}]`;
        })
        .join(" ")
    )
    .join("\n");

  const cited: CitedSource[] = order.map((srcIdx, i) => {
    const { win } = best.get(srcIdx)!;
    return {
      n: i + 1,
      chunkId: sources[srcIdx].chunkId,
      page: sources[srcIdx].page,
      snippet: `${win.first ? "" : "… "}${win.text}${win.last ? "" : " …"}`,
      score: Number(sources[srcIdx].score.toFixed(3)),
    };
  });

  return { answer, sources: cited };
}