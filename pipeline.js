// pipeline.js
// All LangGraph + LangChain + Gemini logic lives here.
// server.js calls runPipeline() and listens to the stream it returns.

import { ChatGoogleGenerativeAI } from "@langchain/google-genai";
import { JsonOutputParser } from "@langchain/core/output_parsers";
import { StateGraph, END } from "@langchain/langgraph";
import { GoogleGenerativeAI } from "@google/generative-ai";
import dotenv from "dotenv";
dotenv.config();

// ─── Logging helper ──────────────────────────────────────────────────────────
// Prefix every log so you can grep "[PIPELINE]" in console

function log(step, message, data = null) {
  const ts = new Date().toISOString();
  console.log(`\n[PIPELINE][${step}][${ts}] ${message}`);
  if (data) console.log(`[PIPELINE][${step}] →`, JSON.stringify(data, null, 2));
}

// ─── Typed errors ────────────────────────────────────────────────────────────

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

// ─── Model setup ─────────────────────────────────────────────────────────────
// LangChain wraps Gemini here. Swapping to Ollama or GPT-4o later = one line.
// Everything downstream stays identical — that's the point of LangChain.

const textModel = new ChatGoogleGenerativeAI({
  model: "gemini-2.5-flash",
  apiKey: process.env.GEMINI_API_KEY,
  temperature: 0.1, // low = more consistent structured output
});

// Direct Google GenAI client for image generation (not yet in LangChain wrappers)
const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);

// ─── State definition ─────────────────────────────────────────────────────────
// This shared object flows through every node in the graph.
// Each node receives the full state, returns only what it wants to update.
// LangGraph merges those updates before passing to the next node.

const graphChannels = {
  // inputs
  imageBase64:           { value: (a, b) => b ?? a, default: () => null },
  mimeType:              { value: (a, b) => b ?? a, default: () => null },
  // from validateGarment
  isValid:               { value: (a, b) => b ?? a, default: () => false },
  validationReason:      { value: (a, b) => b ?? a, default: () => null },
  // from describeGarment
  category:              { value: (a, b) => b ?? a, default: () => null },
  colour:                { value: (a, b) => b ?? a, default: () => null },
  descriptionPrompt:     { value: (a, b) => b ?? a, default: () => null },
  // from generateProductShot
  generatedImageBase64:  { value: (a, b) => b ?? a, default: () => null },
  generatedImageMime:    { value: (a, b) => b ?? a, default: () => null },
  // error
  error:                 { value: (a, b) => b ?? a, default: () => null },
};

// ─── Node 1: validateGarment ─────────────────────────────────────────────────
// Is this actually clothing? If not, sets error and the graph ends early.

async function validateGarment(state) {
  log("VALIDATE", "Starting garment validation");

  try {
    const result = await textModel.invoke([
      {
        role: "user",
        content: [
          {
            type: "image_url",
            image_url: { url: `data:${state.mimeType};base64,${state.imageBase64}` },
          },
          {
            type: "text",
            text: `Is this image a clothing item or fashion accessory?
Respond ONLY with this JSON, no markdown, no extra text:
{"isGarment": true or false, "reason": "one sentence"}`,
          },
        ],
      },
    ]);

    const raw = result.content.replace(/```json|```/g, "").trim();
    log("VALIDATE", "Raw model response", { raw });

    const parsed = JSON.parse(raw);
    log("VALIDATE", "Parsed result", parsed);

    if (!parsed.isGarment) {
      log("VALIDATE", "REJECTED — not a garment");
      return {
        isValid: false,
        validationReason: parsed.reason,
        error: `This doesn't look like a clothing item. ${parsed.reason}`,
      };
    }

    log("VALIDATE", "PASSED — confirmed garment");
    return { isValid: true, validationReason: parsed.reason };

  } catch (err) {
    log("VALIDATE", "ERROR", { message: err.message });
    throw new PipelineError("Validation step failed. Please try again.", err);
  }
}

// ─── Node 2: describeGarment ─────────────────────────────────────────────────
// Extracts category, colour, and builds the generation prompt.

async function describeGarment(state) {
  log("DESCRIBE", "Starting garment description");

  try {
    const result = await textModel.invoke([
      {
        role: "user",
        content: [
          {
            type: "image_url",
            image_url: { url: `data:${state.mimeType};base64,${state.imageBase64}` },
          },
          {
            type: "text",
            text: `Analyse this clothing item. Respond ONLY with this JSON, no markdown:
{
  "category": "TOP" or "BOTTOM" or "FOOTWEAR" or "ACCESSORY",
  "colour": {
    "hex": "#RRGGBB of dominant colour",
    "name": "human readable colour name e.g. Navy Blue"
  },
  "descriptionPrompt": "Detailed product photography description for generating a clean studio shot. Include: garment type, cut, fabric appearance, colour, key design details. Write as a generation prompt e.g. A slim-fit white cotton Oxford shirt with button-down collar..."
}`,
          },
        ],
      },
    ]);

    const raw = result.content.replace(/```json|```/g, "").trim();
    log("DESCRIBE", "Raw model response", { raw });

    const parsed = JSON.parse(raw);

    // Validate all expected fields came back
    if (!parsed.category || !parsed.colour?.hex || !parsed.descriptionPrompt) {
      throw new PipelineError("Model returned incomplete description. Please try again.");
    }

    log("DESCRIBE", "Description extracted", {
      category: parsed.category,
      colour: parsed.colour,
      promptLength: parsed.descriptionPrompt.length,
      descriptionPrompt: parsed.descriptionPrompt,
    });

    return {
      category: parsed.category,
      colour: parsed.colour,
      descriptionPrompt: parsed.descriptionPrompt,
    };

  } catch (err) {
    if (err instanceof PipelineError) throw err;
    log("DESCRIBE", "ERROR", { message: err.message });
    throw new PipelineError("Description step failed. Please try again.", err);
  }
}

// ─── Node 3: generateProductShot ─────────────────────────────────────────────
// Takes the description prompt and generates a clean studio product image.

async function generateProductShot(state) {
  log("GENERATE", "Starting product shot generation");

  const fullPrompt = `Professional product photography of: ${state.descriptionPrompt}

Requirements:
- Pure white background
- Flat lay or ghost mannequin presentation
- Studio lighting, no harsh shadows
- E-commerce product shot style
- No people, no props, no background elements`;

  log("GENERATE", "Full generation prompt", { fullPrompt });

  try {
    // gemini-2.5-flash-image uses generateContent with responseModalities
    const imageModel = genAI.getGenerativeModel({
      model: "gemini-2.5-flash-image",
    });

    log("GENERATE", "Calling gemini-2.5-flash-image");

    const result = await imageModel.generateContent({
      contents: [{ role: "user", parts: [{ text: fullPrompt }] }],
      generationConfig: { responseModalities: ["TEXT", "IMAGE"] },
    });

    const parts = result.response.candidates?.[0]?.content?.parts ?? [];

    log("GENERATE", "Response parts", {
      count: parts.length,
      types: parts.map((p) => p.inlineData ? "image" : "text"),
    });

    // Log any text the model returns alongside the image (useful for debugging)
    parts.filter((p) => p.text).forEach((p) => {
      log("GENERATE", "Model text response", { text: p.text });
    });

    const imagePart = parts.find((p) => p.inlineData?.mimeType?.startsWith("image/"));

    if (!imagePart) {
      log("GENERATE", "No image part in response", { parts });
      throw new PipelineError("Image generation returned no image. Please try again.");
    }

    log("GENERATE", "Product shot generated", {
      mimeType: imagePart.inlineData.mimeType,
      sizeBytes: Math.round((imagePart.inlineData.data.length * 3) / 4),
    });

    return {
      generatedImageBase64: imagePart.inlineData.data,
      generatedImageMime: imagePart.inlineData.mimeType,
    };

  } catch (err) {
    if (err instanceof PipelineError) throw err;
    log("GENERATE", "ERROR", { message: err.message });
    throw new PipelineError("Image generation failed. Please try again.", err);
  }
}

// ─── Conditional edge function ───────────────────────────────────────────────
// Called by LangGraph after validateGarment to decide where to route next.
// Returning END terminates the graph. Returning a node name continues it.

function routeAfterValidation(state) {
  if (!state.isValid || state.error) {
    log("ROUTER", "Routing to END — validation failed");
    return END;
  }
  log("ROUTER", "Routing to describeGarment");
  return "describeGarment";
}

// ─── Build and compile the graph ──────────────────────────────────────────────
// StateGraph = the container for your nodes and edges
// addNode = register a function as a named step
// setEntryPoint = which node runs first
// addConditionalEdges = branch based on state
// addEdge = fixed connection between two nodes
// compile() = validates the graph and locks it

const workflow = new StateGraph({ channels: graphChannels });

workflow.addNode("validateGarment", validateGarment);
workflow.addNode("describeGarment", describeGarment);
workflow.addNode("generateProductShot", generateProductShot);

workflow.setEntryPoint("validateGarment");

// After validation, either END (invalid) or continue to describe
workflow.addConditionalEdges("validateGarment", routeAfterValidation);

// Happy path is linear after validation
workflow.addEdge("describeGarment", "generateProductShot");
workflow.addEdge("generateProductShot", END);

export const graph = workflow.compile();

// ─── Public API ───────────────────────────────────────────────────────────────
// server.js calls this. onStep callback receives each node completion event
// so server.js can push SSE updates to the frontend in real time.
// LangSmith traces this entire run automatically if env vars are set.

export async function runPipeline(imageBase64, mimeType, onStep) {
  log("RUNNER", "Pipeline started", {
    mimeType,
    imageSizeChars: imageBase64.length,
  });

  const inputState = { imageBase64, mimeType };

  // graph.stream() is a LangGraph method that yields an event per node completion
  // Each event = { nodeName: { fields that node returned } }
  const stream = await graph.stream(inputState);

  let finalState = {};

  for await (const event of stream) {
    const nodeName = Object.keys(event)[0];
    const nodeOutput = event[nodeName];

    log("RUNNER", `Node completed: ${nodeName}`);

    // Forward to server.js which pushes it to the browser via SSE
    if (onStep) onStep({ node: nodeName, output: nodeOutput });

    finalState = { ...finalState, ...nodeOutput };
  }

  log("RUNNER", "Pipeline complete", {
    isValid: finalState.isValid,
    category: finalState.category,
    colour: finalState.colour,
    hasGeneratedImage: !!finalState.generatedImageBase64,
    error: finalState.error ?? null,
  });

  return finalState;
}