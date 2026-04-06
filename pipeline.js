// pipeline.js
// Plain async pipeline — no LangChain, no LangGraph.
// Three steps: validate → describe → generate.
// All traceability via console logs, prefixed with [PIPELINE].

import { GoogleGenerativeAI } from "@google/generative-ai";
import dotenv from "dotenv";
dotenv.config();

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);

// ─── Logging ──────────────────────────────────────────────────────────────────

function log(step, message, data = null) {
  const ts = new Date().toISOString();
  console.log(`\n[PIPELINE][${step}][${ts}] ${message}`);
  if (data) console.log(`[PIPELINE][${step}] →`, JSON.stringify(data, null, 2));
}

// ─── Typed errors ─────────────────────────────────────────────────────────────

export class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = "ValidationError";
    this.userMessage = message;
  }
}

export class PipelineError extends Error {
  constructor(message, cause) {
    super(message);
    this.name = "PipelineError";
    this.userMessage = message;
    this.cause = cause;
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function stripFences(text) {
  return text.replace(/```json|```/g, "").trim();
}

function buildImagePart(imageBase64, mimeType) {
  return { inlineData: { data: imageBase64, mimeType } };
}

// ─── Step 1: validateGarment ──────────────────────────────────────────────────
// Sends image to Gemini, asks if it's a clothing item.
// Logs exactly what the model thinks of the image.

async function validateGarment(imageBase64, mimeType) {
  log("VALIDATE", "Starting — sending image to Gemini for validation");

  const model = genAI.getGenerativeModel({ model: "gemini-2.5-flash" });

  const prompt = `Look at this image carefully.
Is this a clothing item or fashion accessory?

Respond ONLY with this JSON, no markdown, no extra text:
{"isGarment": true or false, "reason": "one sentence describing what you see and why"}`;

  const result = await model.generateContent({
    contents: [{ role: "user", parts: [buildImagePart(imageBase64, mimeType), { text: prompt }] }],
  });

  const raw = stripFences(result.response.candidates[0].content.parts[0].text);

  log("VALIDATE", "What Gemini thinks of the image", { raw });

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new PipelineError("Validation response was not valid JSON. Please try again.");
  }

  log("VALIDATE", "Parsed result", {
    isGarment: parsed.isGarment,
    modelReasoning: parsed.reason,
  });

  if (!parsed.isGarment) {
    log("VALIDATE", "REJECTED", { reason: parsed.reason });
    throw new ValidationError(`This doesn't look like a clothing item. ${parsed.reason}`);
  }

  log("VALIDATE", "PASSED ✓", { reason: parsed.reason });
  return { isValid: true, validationReason: parsed.reason };
}

// ─── Step 2: describeGarment ──────────────────────────────────────────────────
// Extracts items from the image (handles multi-item detection).
// Returns an array of items, each with category, colour, and description prompt.
// Logs each detected item for debugging.

async function describeGarment(imageBase64, mimeType) {
  log("DESCRIBE", "Starting — extracting garment metadata (may detect multiple items)");

  const model = genAI.getGenerativeModel({ model: "gemini-2.5-flash" });

  const prompt = `Analyse all clothing items visible in this image.

If multiple items are present (e.g., person wearing both a shirt and jeans), detect and describe EACH item separately.

Respond ONLY with this JSON, no markdown:
{
  "items": [
    {
      "category": "TOP" or "BOTTOM" or "FOOTWEAR" or "ACCESSORY",
      "colour": {
        "hex": "#RRGGBB of the dominant colour",
        "name": "human readable colour name e.g. Navy Blue"
      },
      "descriptionPrompt": "A detailed product photography description for generating a clean studio shot. Include: garment type, cut, fabric appearance, colour, key design details. Write as a generation prompt e.g. A slim-fit white cotton Oxford shirt with button-down collar and chest pocket..."
    }
  ]
}`;

  const result = await model.generateContent({
    contents: [{ role: "user", parts: [buildImagePart(imageBase64, mimeType), { text: prompt }] }],
  });

  const raw = stripFences(result.response.candidates[0].content.parts[0].text);

  log("DESCRIBE", "Raw model response", { raw });

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new PipelineError("Description response was not valid JSON. Please try again.");
  }

  if (!parsed.items || !Array.isArray(parsed.items) || parsed.items.length === 0) {
    log("DESCRIBE", "No items or invalid response", { parsed });
    throw new PipelineError("Model detected no items. Please upload a clearer garment photo.");
  }

  // Validate each item
  for (const item of parsed.items) {
    if (!item.category || !item.colour?.hex || !item.descriptionPrompt) {
      log("DESCRIBE", "Incomplete item", { item });
      throw new PipelineError("Model returned incomplete item description. Please try again.");
    }
  }

  log("DESCRIBE", "Items detected ✓", {
    itemCount: parsed.items.length,
    items: parsed.items.map((it, i) => ({
      index: i,
      category: it.category,
      colour: it.colour.name,
    })),
  });

  return parsed.items;
}

// ─── Step 3: generateProductShot ──────────────────────────────────────────────
// Sends the description prompt + original image to gemini-2.5-flash-image.
// Uses the original garment photo as reference context so the generated shot
// accurately represents the actual item.
// Logs the exact prompt string before sending.

// Category-specific style directives for rigid consistency
const CATEGORY_STYLE_DIRECTIVES = {
  TOP: `Professional e-commerce product photography requirements:
- Pure white background, no gradients or shadows
- Flat lay presentation: single, clean shot of garment laid flat on surface
- Garment positioned to show maximum visible surface and key design details
- Symmetric composition, centered
- Studio lighting: soft, even, absolutely no harsh shadows or highlights
- Single, straightforward angle — NOT multiple views in one frame
- Crisp fabric texture clearly visible
- No mannequins, no people, no props, no hangers, no mirror/reflection views
- High resolution detail of seams, stitching, material weave`,

  BOTTOM: `Professional e-commerce product photography requirements:
- Pure white background, no gradients or shadows
- Flat lay presentation: laid flat on surface, fully extended/visible
- Symmetric composition, centered
- Studio lighting: soft, even, no harsh shadows
- Show full length and waistband clearly
- Fabric weave and texture sharp and detailed
- No mannequins, no people, no props
- High contrast between garment and background`,

  FOOTWEAR: `Professional e-commerce product photography requirements:
- Pure white background, absolutely no gradients or shadows
- Flat lay presentation: shoe/sneaker placed on surface at 45-degree angle showing side and top
- Camera positioned far enough to show FULL shoe clearly without cropping
- Both shoes visible if pair, single shoe clearly in frame if single item
- Centered, balanced composition on white background
- Studio lighting: extremely bright, perfectly even, ABSOLUTELY SHADOWLESS (critical)
- Sole, laces, mesh, leather texture all crisp and detailed
- No feet, no people, no props, no mannequins, no hands, no stands
- Material texture (mesh, leather, rubber, sole tread) crystal clear
- Adequate whitespace around shoe (not zoomed in, clean framing)
- High resolution detail of construction and stitching`,

  ACCESSORY: `Professional e-commerce product photography requirements:
- Pure white background, no gradients or shadows
- Flat lay or elegant placement: item laid flat or artfully displayed
- Centered composition
- Studio lighting: bright, even, no harsh shadows
- Full item visible and in focus
- Material texture sharp: leather grain, metal finish, stitching detail
- No people, no props, no hands holding item
- For belts: laid in gentle curve or straight line
- For jewelry/small items: centered, shadow-free
- Crystal clear surface and material detail`,

  DEFAULT: `Professional e-commerce product photography:
- Pure white background, no gradients
- Flat lay or neutral presentation
- Centered, symmetric composition
- Even studio lighting, no harsh shadows
- Fabric/material texture sharp and clear
- No people, mannequins, or props
- High resolution detail`
};

function getStyleDirective(category) {
  const normalized = category?.toUpperCase()?.trim();
  return CATEGORY_STYLE_DIRECTIVES[normalized] || CATEGORY_STYLE_DIRECTIVES.DEFAULT;
}

async function generateProductShot(descriptionPrompt, imageBase64, mimeType, category = "DEFAULT") {
  log("GENERATE", "Starting — building category-specific generation prompt", {
    category,
    hasOriginalImage: true,
  });

  // Get category-specific style directive
  const styleDirective = getStyleDirective(category);

  // Strengthen description prompt to emphasize texture fidelity AND clean composition
  const textureEmphasis = `CRITICAL: This generated image MUST:

COMPOSITION & FRAMING (PRIMARY):
- Show the complete item clearly without cropping or zooming too close
- Maintain adequate whitespace around the item (not cramped)
- Use a clean, straightforward angle — NOT multiple views in one frame
- Center the item with balanced composition
- Ensure proper camera distance (not zoomed in, professional framing)

TEXTURE & MATERIAL FIDELITY (SECONDARY):
- Faithfully reproduce the exact fabric texture, weave, and finish from original
- Preserve material appearance (cotton, polyester, leather, mesh, rubber, etc.)
- Maintain accurate color tone and saturation
- Show visible stitching, seams, and construction details
- Preserve surface characteristics and tactile appearance

ZERO TOLERANCE:
- No shadows, gradients, or artistic effects
- No multiple views, mirrors, or reflections in one frame
- No mannequins, people, props, or hangers
- Pure white background ONLY
- Shadowless lighting (especially for footwear)`;

  const fullPrompt = `Generate a professional e-commerce product shot.

Subject to photograph: ${descriptionPrompt}

${textureEmphasis}

${styleDirective}

MANDATORY RULES:
- White background only (RGB 255,255,255)
- Single, clean composition — NOT multiple views
- Complete item visible, properly framed, NOT zoomed in
- No mannequins, figures, or human parts
- No shadows, gradients, or artistic effects
- Shadowless lighting throughout
- Composition professional and gallery-ready
- Texture detail sharp where visible`;

  log("GENERATE", "Category-specific prompt built", { 
    category,
    styleLength: styleDirective.length,
    textureEmphasisIncluded: true,
    compositionPriority: "clean_framing_first",
  });

  const model = genAI.getGenerativeModel({ model: "gemini-2.5-flash-image" });

  const result = await model.generateContent({
    contents: [{
      role: "user",
      parts: [
        buildImagePart(imageBase64, mimeType),  // Original image as reference
        { text: fullPrompt }
      ]
    }],
    generationConfig: { responseModalities: ["TEXT", "IMAGE"] },
  });

  const parts = result.response.candidates?.[0]?.content?.parts ?? [];

  log("GENERATE", "Response received", {
    partCount: parts.length,
    partTypes: parts.map((p) => (p.inlineData ? "image" : "text")),
  });

  // Log any text the model returned alongside the image
  parts.filter((p) => p.text).forEach((p) => {
    log("GENERATE", "Model commentary", { text: p.text });
  });

  const imagePart = parts.find((p) => p.inlineData?.mimeType?.startsWith("image/"));

  if (!imagePart) {
    log("GENERATE", "ERROR — no image in response", { parts });
    throw new PipelineError("Image generation returned no image. Please try again.");
  }

  log("GENERATE", "Product shot generated ✓", {
    mimeType: imagePart.inlineData.mimeType,
    sizeBytes: Math.round((imagePart.inlineData.data.length * 3) / 4),
  });

  return {
    generatedImageBase64: imagePart.inlineData.data,
    generatedImageMime: imagePart.inlineData.mimeType,
  };
}

// ─── Public API ───────────────────────────────────────────────────────────────
// server.js calls this. onStep is a callback that server.js uses to push
// SSE progress updates to the frontend as each step completes.

export async function runPipeline(imageBase64, mimeType, onStep) {
  log("RUNNER", "Pipeline started", { mimeType, imageSizeChars: imageBase64.length });

  // Step 1 — validate
  onStep({ node: "validateGarment", status: "active" });
  const validation = await validateGarment(imageBase64, mimeType);
  onStep({ node: "validateGarment", status: "done", output: validation });

  // Step 2 — describe (now returns array of items)
  onStep({ node: "describeGarment", status: "active" });
  const items = await describeGarment(imageBase64, mimeType);
  onStep({ node: "describeGarment", status: "done", output: { itemCount: items.length } });

  // Step 3 — generate product shot for each item
  const generatedItems = [];
  
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    log("RUNNER", `Generating product shot for item ${i + 1}/${items.length}`, {
      category: item.category,
      colour: item.colour.name,
    });

    onStep({ 
      node: "generateProductShot", 
      status: "active",
      itemIndex: i,
      itemTotal: items.length,
    });

    const generated = await generateProductShot(item.descriptionPrompt, imageBase64, mimeType, item.category);

    generatedItems.push({
      category: item.category,
      colour: item.colour,
      descriptionPrompt: item.descriptionPrompt,
      generatedImageBase64: generated.generatedImageBase64,
      generatedImageMime: generated.generatedImageMime,
    });

    onStep({ 
      node: "generateProductShot", 
      status: "done", 
      itemIndex: i,
      itemTotal: items.length,
      output: { hasGeneratedImage: true } 
    });
  }

  log("RUNNER", "Pipeline complete ✓", {
    itemsDetected: generatedItems.length,
    items: generatedItems.map((it, i) => ({
      index: i,
      category: it.category,
      colour: it.colour.name,
      hasImage: !!it.generatedImageBase64,
    })),
  });

  return {
    items: generatedItems,
  };
}

// Export generateProductShot for standalone use in /generate-single endpoint
export { generateProductShot };