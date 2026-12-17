import rateLimit from "express-rate-limit";
import multer from "multer";
import "dotenv/config";
import express from "express";
import { pool } from "./db";
import { authRouter } from "./routes/auth";
import { requireAuth } from "./middleware/auth";
import { Request, Response, NextFunction } from "express";
import { documentsRouter } from "./routes/documents";
import "./worker";
import { chatRouter } from "./routes/chat";
import cors from "cors";

const app = express();

app.use(cors({ origin: process.env.FRONTEND_URL || "http://localhost:3000" }));

app.use(express.json());

app.get("/health", async (_req, res) => {
  try {
    const { rows } = await pool.query(
      "select now() as time, (select extname from pg_extension where extname = 'vector') as vector"
    );
    res.json({ status: "ok", db: rows[0] });
  } catch (err) {
    console.error(err);
    res.status(500).json({ status: "error" });
  }
});

app.use("/auth", rateLimit({ windowMs: 15 * 60 * 1000, limit: 20 }), authRouter);
app.use("/documents", documentsRouter);
app.use("/documents", chatRouter);

app.get("/me", requireAuth, async (_req, res) => {
  const { rows } = await pool.query(
    "select id, email, created_at from users where id = $1",
    [res.locals.userId]
  );
  res.json(rows[0]);
});

app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof multer.MulterError || err.message === "Hanya file PDF yang diperbolehkan") {
    return res.status(400).json({ error: err.message });
  }
  console.error(err);
  res.status(500).json({ error: "Terjadi kesalahan" });
});

const port = Number(process.env.PORT) || 3001;
app.listen(port, () => console.log(`API running on http://localhost:${port}`));