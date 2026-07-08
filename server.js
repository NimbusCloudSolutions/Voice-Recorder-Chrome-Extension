require("dotenv").config();

const cors = require("cors");
const express = require("express");
const multer = require("multer");
const OpenAI = require("openai");

const PORT = process.env.PORT || 3000;
const DEEPGRAM_API_KEY = process.env.DEEPGRAM_API_KEY;
const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
const DEEPGRAM_LISTEN_URL = "https://api.deepgram.com/v1/listen";
const OPENAI_MODEL = process.env.OPENAI_MODEL || "gpt-4.1-mini";

const app = express();
const openai = OPENAI_API_KEY
  ? new OpenAI({
      apiKey: OPENAI_API_KEY
    })
  : null;
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 100 * 1024 * 1024
  }
});

app.use(
  cors({
    origin: true
  })
);

const getTranscriptFromDeepgram = (data) => {
  return data?.results?.channels?.[0]?.alternatives?.[0]?.transcript || "";
};

const buildDeepgramUrl = () => {
  const url = new URL(DEEPGRAM_LISTEN_URL);

  url.searchParams.set("model", "nova-3");
  url.searchParams.set("smart_format", "true");
  url.searchParams.set("punctuate", "true");
  url.searchParams.set("paragraphs", "true");

  return url;
};

const buildExtractionPrompt = ({ transcript, sourceTitle }) => {
  return [
    "Extract Salesforce-relevant information from the transcript.",
    "Return only JSON matching this shape:",
    JSON.stringify(
      {
        agent_name: "string|null",
        borrower_name: "string|null",
        intent: "string|null",
        summary: "string",
        action_items: ["string"],
        mentioned_fields: {
          phone: "string|null",
          email: "string|null",
          address: "string|null",
          loan_purpose: "string|null",
          loan_amount: "string|null"
        },
        confidence: "low|medium|high",
        needs_human_review: true
      },
      null,
      2
    ),
    "Use null when the transcript does not contain a value.",
    "Do not invent borrower, agent, loan, or contact details.",
    "Set needs_human_review to true when any important field is uncertain.",
    sourceTitle ? `Source title: ${sourceTitle}` : "",
    "Transcript:",
    transcript
  ]
    .filter(Boolean)
    .join("\n\n");
};

const extractSalesforceData = async ({ transcript, sourceTitle }) => {
  if (!openai || !transcript) {
    return null;
  }

  const completion = await openai.chat.completions.create({
    model: OPENAI_MODEL,
    response_format: {
      type: "json_object"
    },
    messages: [
      {
        role: "system",
        content:
          "You extract structured CRM data from call transcripts. Return strict JSON only."
      },
      {
        role: "user",
        content: buildExtractionPrompt({
          transcript,
          sourceTitle
        })
      }
    ]
  });

  const content = completion.choices[0]?.message?.content;

  if (!content) {
    return null;
  }

  return JSON.parse(content);
};

app.get("/health", (_request, response) => {
  response.json({
    ok: true
  });
});

app.post("/transcribe", upload.single("audio"), async (request, response) => {
  if (!DEEPGRAM_API_KEY) {
    response.status(500).json({
      error: "Missing DEEPGRAM_API_KEY environment variable."
    });
    return;
  }

  if (!request.file) {
    response.status(400).json({
      error: "Missing audio file. Expected multipart field named 'audio'."
    });
    return;
  }

  try {
    const deepgramResponse = await fetch(buildDeepgramUrl(), {
      method: "POST",
      headers: {
        Authorization: `Token ${DEEPGRAM_API_KEY}`,
        "Content-Type": request.file.mimetype || "audio/webm"
      },
      body: request.file.buffer
    });

    const deepgramData = await deepgramResponse.json();

    if (!deepgramResponse.ok) {
      response.status(deepgramResponse.status).json({
        error: "Deepgram transcription failed.",
        deepgram: deepgramData
      });
      return;
    }

    const transcript = getTranscriptFromDeepgram(deepgramData);
    const sourceTitle = request.body.sourceTitle || null;
    const extracted = await extractSalesforceData({
      transcript,
      sourceTitle
    });

    response.json({
      transcript,
      sourceTitle,
      extracted,
      deepgram: deepgramData
    });
  } catch (error) {
    console.error("Unable to transcribe audio:", error);
    response.status(500).json({
      error: "Unable to transcribe audio."
    });
  }
});

app.listen(PORT, () => {
  console.log(`Transcription server listening on http://localhost:${PORT}`);
});
