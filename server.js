require("dotenv").config();

const cors = require("cors");
const express = require("express");
const multer = require("multer");

const PORT = process.env.PORT || 3000;
const DEEPGRAM_API_KEY = process.env.DEEPGRAM_API_KEY;
const DEEPGRAM_LISTEN_URL = "https://api.deepgram.com/v1/listen";

const app = express();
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

    response.json({
      transcript: getTranscriptFromDeepgram(deepgramData),
      sourceTitle: request.body.sourceTitle || null,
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
