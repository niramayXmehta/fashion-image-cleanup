# VirtualWardrobe — Image Pipeline

## What this project is

A standalone web app (intentionally decoupled from the main VirtualWardrobe mobile app) that takes a messy photo of a garment and returns a clean, studio-quality product shot plus structured metadata (category, colour). Built primarily as a learning vehicle for LangChain/LangGraph concepts before integrating into the main app.

---

## Current task

**Status: BUILT — ready to install and run**

All files created. See "How to run" section below.

Next steps:
1. `npm install`
2. Copy `.env.example` to `.env`, fill in keys
3. `npm run dev`
4. Upload a garment photo and watch the pipeline run

---

## What we are building right now

A standalone Express.js app with:
- Image upload UI (drag + drop or browse)
- LangGraph pipeline: validate → describe → generate
- Live progress streamed to UI via Server-Sent Events (SSE)
- Full LangSmith tracing (every node input/output, token count, latency)
- Heavy logging: console logs on server side + live step messages in UI
- Debug panel in UI showing raw prompts sent to generation model
- Clean generated product shot as output
- Download button for the generated image

**Explicitly excluded from this build:**
- Brand detection (removed from scope)
- Integration with main VirtualWardrobe mobile app
- Any wardrobe management features

---

## Why this is decoupled from the main app

The goal is to understand LangGraph properly in isolation before wiring it into a production app. Debugging four things simultaneously (LangGraph + Gemini + SSE + Express) is fine. Debugging those four things inside a React Native mobile app backend is not.

---

## File structure (planned)

```
/
├── server.js            Express server, SSE endpoint, calls pipeline
├── pipeline.js          LangGraph graph — nodes: validate → describe → generate
├── public/
│   └── index.html       Full UI — upload, progress, result panel, debug panel
├── .env                 API keys (never committed)
├── .env.example         Template — safe to commit
├── package.json
└── README.md            This file
```

---

## Tech stack

| Layer | Tool | Why |
|---|---|---|
| Server | Express.js | Simple, familiar from main app |
| File upload | Multer | Handles multipart/form-data |
| Pipeline orchestration | LangGraph | Learn graph-based LLM pipelines |
| Tracing | LangSmith | Full trace dashboard per run |
| Vision + description | Gemini 2.5 Flash | Best vision quality for clothing |
| Image generation | Gemini 2.5 Flash Image | Clean product shot generation |
| LLM abstraction | LangChain | Provider-agnostic, swap models with one line |
| Streaming | Server-Sent Events (SSE) | Push node progress to frontend live |
| Frontend | Single index.html | No framework, pure learning focus |

---

## Environment variables

```bash
# .env
GEMINI_API_KEY=        # Google AI Studio — gemini-2.5-flash + image generation
LANGSMITH_API_KEY=     # LangSmith tracing dashboard
LANGSMITH_PROJECT=     # e.g. "virtual-wardrobe-pipeline"
PORT=3000
```

**Security model:** All API keys live server-side only. Frontend never sees them. Multer receives the image, server processes everything, only the result is returned to the client.

---

## The pipeline — how it works

```
User uploads image
       ↓
[Node 1: validateGarment]
  - Gemini 2.5 Flash vision call
  - Is this a clothing item? YES / NO
  - If NO → throws ValidationError → UI shows clear error message → pipeline stops
  - If YES → passes image + initial state to next node
       ↓
[Node 2: describeGarment]
  - Gemini 2.5 Flash vision call
  - Extracts: category (TOP/BOTTOM/FOOTWEAR/ACCESSORY), colour (hex + name), description prompt
  - Returns structured JSON (enforced by LangChain output parser)
  - Description prompt is what gets passed to image generation
       ↓
[Node 3: generateProductShot]
  - Gemini 2.5 Flash Image call
  - Input: description prompt from Node 2
  - Prompt instructs: white background, flat lay, studio lighting, product photography style
  - Returns generated image as base64
       ↓
[Node 4: formatResult]
  - Assembles final output object
  - { generatedImage, category, colour, descriptionPrompt }
  - Sent back to frontend
       ↓
UI renders: clean image + metadata + debug panel
```

Each node emits an SSE event when it starts and when it completes. Frontend updates progress bar in real time.

---

## LangGraph concepts you will learn here

| Concept | Where it appears |
|---|---|
| `StateGraph` | The overall pipeline definition in pipeline.js |
| Typed state | The shared state object passed between nodes |
| Nodes | Each processing step (validate, describe, generate, format) |
| Edges | The connections between nodes |
| Conditional edges | The validate → (error OR continue) branching |
| `.compile()` | Compiling the graph before running |
| `stream()` | Streaming node events for SSE |
| LangSmith tracing | Automatic when env vars are set |

---

## LangChain concepts you will learn here

| Concept | Where it appears |
|---|---|
| `ChatGoogleGenerativeAI` | Model wrapper — swap for Ollama with one line |
| `PromptTemplate` | Structured prompt building |
| `JsonOutputParser` | Enforces structured JSON from model |
| `RunnableSequence` | Used inside individual nodes |
| Provider abstraction | Same chain code works with any model |

---

## The UX flow

1. User sees upload screen — drag + drop or click to browse
2. User hits "Process"
3. UI shows live progress with exact step names:
   - `Validating image...`
   - `Analysing garment...`
   - `Generating product shot...`
   - `Done`
4. Result panel appears:
   - Clean generated image (left)
   - Category badge, colour swatch + hex + name (right)
   - Download button
5. Debug panel (collapsible):
   - Raw description prompt sent to generation model
   - LangSmith trace link for this run
   - Full console log output visible in browser
6. Error state (if not a garment):
   - Clear human-readable message
   - Retry button
   - Error reason from model

---

## Broader project context

This pipeline is being built for eventual integration into **VirtualWardrobe** — a React Native mobile app (BSc final year project, Queen Mary University of London). The main app lets users:
- Upload clothing photos to a digital wardrobe
- Create outfits from uploaded items
- Log and track outfit usage
- Plan future outfits with calendar integration

The current manual flow requires users to enter category, colour, brand manually. This pipeline will automate that. Once this standalone version is validated, it gets integrated into the main app's Node.js/Express backend.

**Main app tech stack (for context):**
- Frontend: React Native + TypeScript
- Backend: Node.js + Express.js
- Database: MongoDB + Prisma ORM
- Image hosting: ImgBB
- Deployed on: Railway.app

---

## Decisions made and why

| Decision | Reasoning |
|---|---|
| No brand detection | Unreliable for clothing without visible logos. Removed from scope. |
| Gemini over GPT-4o | Better vision quality for clothing specifically, image generation in same API |
| LangGraph over plain chain | Learning goal — also better traceability per node |
| SSE over WebSockets | Simpler for one-way server → client streaming, no extra library |
| Express over pure HTML file | API keys must stay server-side, never exposed to client |
| Standalone app, not integrated | Learn the concepts in isolation before adding complexity |
| Heavy logging everywhere | Explicit requirement — traceable at every step, UI + console |

---

## Decisions confirmed (previously open)

| Decision | Choice | Reasoning |
|---|---|---|
| Ollama fallback? | Gemini only | Ollama only useful for text steps — Gemini 2.5 Flash covers those already |
| Image generation model | Gemini 2.5 Flash Image | User confirmed — the image gen variant |
| Comments in pipeline.js? | Yes, not excessive | Learning goal, comments on LangGraph concepts only |

---

## Future phases (not being built now)

- **Path A (Traditional ML):** Train a CNN classifier (ResNet/EfficientNet) on DeepFashion dataset for offline classification. Use rembg for background removal. Cheaper at scale, no API costs per image.
- **Hybrid approach:** Use trained classifier for fast cheap classification, only invoke LLM when confidence is low.
- **n8n integration:** Once integrated into main app, n8n for webhook-driven workflows (notifications, data sync, Google Sheets logging).
- **Integration into main app:** Replace manual form entry in VirtualWardrobe with this pipeline output.

---

## How to run (once built)

```bash
# Install dependencies
npm install

# Copy env template and fill in keys
cp .env.example .env

# Start server
npm start

# Dev mode with auto-restart
npm run dev

# Open in browser
open http://localhost:3000
```

---

## Notes for next chat session

- All decisions and reasoning are documented above
- File structure is planned, implementation not yet started
- Two questions need answering before build starts (see "Decisions still open")
- The README should be updated after every significant decision or completed file
