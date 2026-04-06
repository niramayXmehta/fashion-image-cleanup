// server.js
// Express server — receives image uploads, runs the processing pipeline,
// and streams progress to frontend via Server-Sent Events (SSE).

import express from "express";
import multer from "multer";
import path from "path";
import { fileURLToPath } from "url";
import dotenv from "dotenv";
import { runPipeline } from "./pipeline.js";

dotenv.config();

// ─── Startup checks ───────────────────────────────────────────────────────────

const REQUIRED_ENV = ["GEMINI_API_KEY"];
const missing = REQUIRED_ENV.filter((k) => !process.env[k]);
if (missing.length) {
  console.error(`\n[SERVER] ERROR — missing required env vars: ${missing.join(", ")}`);
  console.error(`[SERVER] Copy .env.example to .env and fill in your keys.\n`);
  process.exit(1);
}

// ─── App setup ────────────────────────────────────────────────────────────────

const app = express();
const PORT = process.env.PORT || 3000;
const __dirname = path.dirname(fileURLToPath(import.meta.url));

app.use(express.static(path.join(__dirname, "public")));

// Multer — memory storage, never writes uploads to disk
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB max
  fileFilter: (req, file, cb) => {
    const allowed = ["image/jpeg", "image/png", "image/webp"];
    if (!allowed.includes(file.mimetype)) {
      console.log(`[SERVER] Rejected file type: ${file.mimetype}`);
      return cb(new Error("Only JPEG, PNG, and WebP images are supported."));
    }
    cb(null, true);
  },
});

function log(message, data = null) {
  const ts = new Date().toISOString();
  console.log(`\n[SERVER][${ts}] ${message}`);
  if (data) console.log(`[SERVER] →`, JSON.stringify(data, null, 2));
}

// ─── POST /process ────────────────────────────────────────────────────────────
// Accepts multipart image, streams SSE events back as each pipeline node completes.
// SSE format: "data: <json>\n\n" — browser uses EventSource API to listen.

app.post("/process", upload.single("image"), async (req, res) => {
  log("POST /process received");

  if (!req.file) {
    return res.status(400).json({ error: "No image uploaded." });
  }

  log("File received", {
    originalName: req.file.originalname,
    mimeType: req.file.mimetype,
    sizeBytes: req.file.size,
  });

  // SSE headers — tell browser this is a streaming text response
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders();

  function sendEvent(type, payload) {
    const data = JSON.stringify({ type, ...payload });
    res.write(`data: ${data}\n\n`);
    log(`SSE → ${type}`, payload.node ? { node: payload.node } : {});
  }

  try {
    const imageBase64 = req.file.buffer.toString("base64");
    const mimeType = req.file.mimetype;

    sendEvent("status", { message: "Pipeline started", step: "start" });

    const stepLabels = {
      validateGarment:     "Validating image...",
      describeGarment:     "Analysing garment...",
      generateProductShot: "Generating product shot...",
    };

    // Called by pipeline.js as each step starts and completes
    function onStep({ node, status, output = {} }) {
      log(`Pipeline step: ${node}`, { status });
      sendEvent("step", {
        node,
        status,
        label: stepLabels[node] || node,
        output: {
          isValid:           output.isValid,
          validationReason:  output.validationReason,
          category:          output.category,
          colour:            output.colour,
          descriptionPrompt: output.descriptionPrompt,
          error:             output.error,
          hasGeneratedImage: !!output.generatedImageBase64,
        },
      });
    }

    const finalState = await runPipeline(imageBase64, mimeType, onStep);

    if (finalState.error) {
      log("Pipeline ended with error", { error: finalState.error });
      sendEvent("error", { message: finalState.error });
      res.end();
      return;
    }

    log("Sending final result with items", { itemCount: finalState.items.length });
    sendEvent("result", {
      items: finalState.items.map((item) => ({
        category: item.category,
        colour: item.colour,
        descriptionPrompt: item.descriptionPrompt,
        generatedImage: `data:${item.generatedImageMime};base64,${item.generatedImageBase64}`,
      })),
    });

    sendEvent("status", { message: "Complete", step: "done" });
    res.end();

  } catch (err) {
    log("Unhandled error", { name: err.name, message: err.message });
    sendEvent("error", { message: err.userMessage || "Something went wrong. Please try again." });
    res.end();
  }
});

// ─── POST /generate-single ────────────────────────────────────────────────────
// Accepts original image + description prompt, generates a single product shot.
// Used by frontend when user clicks "Generate" on a specific item card.

app.post("/generate-single", upload.single("image"), async (req, res) => {
  log("POST /generate-single received");

  if (!req.file) {
    return res.status(400).json({ error: "No image uploaded." });
  }

  const { descriptionPrompt, category } = req.body;
  if (!descriptionPrompt) {
    return res.status(400).json({ error: "Missing descriptionPrompt." });
  }

  log("Single generation request", {
    originalName: req.file.originalname,
    mimeType: req.file.mimetype,
    promptLength: descriptionPrompt.length,
    category: category || "DEFAULT",
  });

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders();

  function sendEvent(type, payload) {
    const data = JSON.stringify({ type, ...payload });
    res.write(`data: ${data}\n\n`);
  }

  try {
    const imageBase64 = req.file.buffer.toString("base64");
    const mimeType = req.file.mimetype;

    sendEvent("status", { message: "Generating product shot", step: "start" });

    const { generateProductShot } = await import("./pipeline.js");
    const generated = await generateProductShot(descriptionPrompt, imageBase64, mimeType, category || "DEFAULT");

    log("Single generation complete");
    sendEvent("result", {
      generatedImage: `data:${generated.generatedImageMime};base64,${generated.generatedImageBase64}`,
    });

    sendEvent("status", { message: "Complete", step: "done" });
    res.end();

  } catch (err) {
    log("Single generation error", { message: err.message });
    sendEvent("error", { message: err.userMessage || "Image generation failed. Please try again." });
    res.end();
  }
});

app.use((err, req, res, next) => {
  log("Express error", { message: err.message });
  if (err.code === "LIMIT_FILE_SIZE") {
    return res.status(400).json({ error: "File too large. Max 10MB." });
  }
  res.status(400).json({ error: err.message });
});

app.listen(PORT, () => {
  console.log(`\n[SERVER] ─────────────────────────────────────`);
  console.log(`[SERVER] Running at http://localhost:${PORT}`);
  console.log(`[SERVER] ─────────────────────────────────────\n`);
});