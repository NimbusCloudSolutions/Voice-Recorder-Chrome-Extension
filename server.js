require("dotenv").config({
  override: true
});

const cors = require("cors");
const express = require("express");
const multer = require("multer");
const OpenAI = require("openai");

const PORT = process.env.PORT || 3000;
const DEEPGRAM_API_KEY = process.env.DEEPGRAM_API_KEY;
const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
const SF_CLIENT_ID = process.env.SF_CLIENT_ID;
const SF_CLIENT_SECRET = process.env.SF_CLIENT_SECRET;
const SF_LOGIN_URL = process.env.SF_LOGIN_URL;
const DEEPGRAM_LISTEN_URL = "https://api.deepgram.com/v1/listen";
const OPENAI_MODEL = process.env.OPENAI_MODEL || "gpt-4.1-mini";
const SF_API_VERSION = process.env.SF_API_VERSION || "v62.0";
const SF_LOAN_OBJECT = process.env.SF_LOAN_OBJECT || "Opportunity";
const LOAN_FIELD_MAP = {
  loan_purpose: "imbus__Loan_Purpose__c",
  estimated_value: "Estimated_Value__c",
  base_loan_amount: "imbus__Base_Loan_Amount__c",
  note_rate: "imbus__Interest_Rate__c"
};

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

let salesforceTokenCache = null;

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

const isSalesforceConfigured = () => {
  return Boolean(SF_CLIENT_ID && SF_CLIENT_SECRET && SF_LOGIN_URL);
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
          loan_purpose: "Purchase|Refinance|null",
          estimated_value: "number|null",
          base_loan_amount: "number|null",
          note_rate: "number|null"
        },
        confidence: "low|medium|high",
        needs_human_review: true
      },
      null,
      2
    ),
    "Use null when the transcript does not contain a value.",
    "Do not invent borrower, agent, loan, or contact details.",
    "loan_purpose must be exactly Purchase or Refinance when present.",
    "estimated_value, base_loan_amount, and note_rate must be numbers only (no currency symbols or % signs).",
    "note_rate should be the interest rate percentage, e.g. 6.5 for 6.5%.",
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
    return {
      data: null,
      error: openai ? null : "OPENAI_API_KEY is not configured."
    };
  }

  try {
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
      return {
        data: null,
        error: "OpenAI returned an empty response."
      };
    }

    return {
      data: JSON.parse(content),
      error: null
    };
  } catch (error) {
    console.error("Unable to extract Salesforce data with OpenAI:", error);
    return {
      data: null,
      error: error?.error?.message || error.message || "OpenAI extraction failed."
    };
  }
};

const parseNumericValue = (value) => {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }

  if (typeof value !== "string") {
    return null;
  }

  const normalized = value.replace(/[$,%\s,]/g, "");

  if (!normalized) {
    return null;
  }

  const parsed = Number(normalized);

  return Number.isFinite(parsed) ? parsed : null;
};

const normalizeLoanPurpose = (value) => {
  if (typeof value !== "string") {
    return null;
  }

  const normalized = value.trim().toLowerCase();

  if (normalized.includes("purchase") || normalized.includes("buy")) {
    return "Purchase";
  }

  if (normalized.includes("refi")) {
    return "Refinance";
  }

  return null;
};

const extractNumberNearLabel = (transcript, labelPattern) => {
  const match = transcript.match(
    new RegExp(
      `${labelPattern}[^\\d$]{0,40}(?:\\$\\s*)?([\\d][\\d,]*(?:\\.[\\d]+)?)`,
      "i"
    )
  );

  return match?.[1] ? parseNumericValue(match[1]) : null;
};

const extractLoanFieldsFromTranscript = (transcript) => {
  if (!transcript) {
    return null;
  }

  const mentionedFields = {
    phone: null,
    email: null,
    address: null,
    loan_purpose: null,
    estimated_value: null,
    base_loan_amount: null,
    note_rate: null
  };

  if (/\bpurchase\b/i.test(transcript)) {
    mentionedFields.loan_purpose = "Purchase";
  } else if (/\brefinanc(?:e|ing)\b|\brefi\b/i.test(transcript)) {
    mentionedFields.loan_purpose = "Refinance";
  }

  mentionedFields.estimated_value = extractNumberNearLabel(
    transcript,
    "estimated\\s+value"
  );
  mentionedFields.base_loan_amount =
    extractNumberNearLabel(transcript, "base\\s+loan\\s+amount") ||
    extractNumberNearLabel(transcript, "loan\\s+amount");
  mentionedFields.note_rate =
    extractNumberNearLabel(transcript, "note\\s+rate") ||
    extractNumberNearLabel(transcript, "interest\\s+rate");

  const hasAnyField = Object.values(mentionedFields).some((value) => value != null);

  if (!hasAnyField) {
    return null;
  }

  return {
    agent_name: null,
    borrower_name: null,
    intent: mentionedFields.loan_purpose
      ? `${mentionedFields.loan_purpose} loan details captured`
      : "Loan details captured",
    summary: "Extracted loan fields from transcript using local fallback parsing.",
    action_items: [],
    mentioned_fields: mentionedFields,
    confidence: "medium",
    needs_human_review: true,
    extraction_source: "local_fallback"
  };
};

const resolveExtractedData = async ({ transcript, sourceTitle }) => {
  const extractionResult = await extractSalesforceData({
    transcript,
    sourceTitle
  });

  if (extractionResult.data) {
    return extractionResult;
  }

  const fallbackData = extractLoanFieldsFromTranscript(transcript);

  if (!fallbackData) {
    return extractionResult;
  }

  return {
    data: fallbackData,
    error: extractionResult.error
      ? `${extractionResult.error} Used local transcript fallback for loan fields.`
      : null
  };
};

const getSalesforceAccessToken = async () => {
  if (!isSalesforceConfigured()) {
    throw new Error("Missing Salesforce environment variables.");
  }

  const now = Date.now();

  if (
    salesforceTokenCache?.accessToken &&
    salesforceTokenCache?.instanceUrl &&
    salesforceTokenCache.expiresAt > now
  ) {
    return salesforceTokenCache;
  }

  const tokenUrl = new URL("/services/oauth2/token", SF_LOGIN_URL);
  const body = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: SF_CLIENT_ID,
    client_secret: SF_CLIENT_SECRET
  });

  const tokenResponse = await fetch(tokenUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body
  });

  const tokenData = await tokenResponse.json();

  if (!tokenResponse.ok) {
    const error = new Error("Salesforce authentication failed.");
    error.details = tokenData;
    throw error;
  }

  salesforceTokenCache = {
    accessToken: tokenData.access_token,
    instanceUrl: tokenData.instance_url,
    // Refresh a little early; Salesforce access tokens are typically ~2 hours.
    expiresAt: now + 90 * 60 * 1000
  };

  return salesforceTokenCache;
};

const buildTaskDescription = ({ transcript, extracted, sourceTitle }) => {
  const actionItems = Array.isArray(extracted?.action_items)
    ? extracted.action_items.filter(Boolean)
    : [];
  const mentionedFields = extracted?.mentioned_fields || {};

  return [
    sourceTitle ? `Source: ${sourceTitle}` : null,
    extracted?.summary ? `Summary:\n${extracted.summary}` : null,
    extracted?.intent ? `Intent: ${extracted.intent}` : null,
    extracted?.borrower_name ? `Borrower: ${extracted.borrower_name}` : null,
    extracted?.agent_name ? `Agent: ${extracted.agent_name}` : null,
    actionItems.length ? `Action items:\n- ${actionItems.join("\n- ")}` : null,
    mentionedFields.phone ? `Phone: ${mentionedFields.phone}` : null,
    mentionedFields.email ? `Email: ${mentionedFields.email}` : null,
    mentionedFields.address ? `Address: ${mentionedFields.address}` : null,
    mentionedFields.loan_purpose
      ? `Loan purpose: ${mentionedFields.loan_purpose}`
      : null,
    mentionedFields.estimated_value != null
      ? `Estimated value: ${mentionedFields.estimated_value}`
      : null,
    mentionedFields.base_loan_amount != null
      ? `Base loan amount: ${mentionedFields.base_loan_amount}`
      : null,
    mentionedFields.note_rate != null
      ? `Note rate: ${mentionedFields.note_rate}`
      : null,
    extracted?.confidence ? `Confidence: ${extracted.confidence}` : null,
    typeof extracted?.needs_human_review === "boolean"
      ? `Needs human review: ${extracted.needs_human_review}`
      : null,
    "Transcript:",
    transcript || "(empty transcript)"
  ]
    .filter(Boolean)
    .join("\n\n");
};

const createLoanTask = async ({ loanId, transcript, extracted, sourceTitle }) => {
  const { accessToken, instanceUrl } = await getSalesforceAccessToken();
  const subjectParts = [
    "Voice Recording",
    extracted?.intent || extracted?.summary || "Call notes"
  ].filter(Boolean);
  const taskPayload = {
    Subject: subjectParts.join(" - ").slice(0, 255),
    Description: buildTaskDescription({
      transcript,
      extracted,
      sourceTitle
    }).slice(0, 32000),
    Status: "Completed",
    Priority: "Normal",
    WhatId: loanId
  };

  const createResponse = await fetch(
    `${instanceUrl}/services/data/${SF_API_VERSION}/sobjects/Task`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(taskPayload)
    }
  );

  const createData = await createResponse.json();

  if (!createResponse.ok) {
    const error = new Error("Salesforce Task creation failed.");
    error.details = createData;
    throw error;
  }

  return {
    id: createData.id,
    success: Boolean(createData.success),
    loanId,
    subject: taskPayload.Subject
  };
};

const buildLoanUpdatePayload = (extracted) => {
  const mentionedFields = extracted?.mentioned_fields || {};
  const payload = {};

  const loanPurpose = normalizeLoanPurpose(mentionedFields.loan_purpose);
  const estimatedValue = parseNumericValue(mentionedFields.estimated_value);
  const baseLoanAmount = parseNumericValue(mentionedFields.base_loan_amount);
  const noteRate = parseNumericValue(mentionedFields.note_rate);

  if (loanPurpose) {
    payload[LOAN_FIELD_MAP.loan_purpose] = loanPurpose;
  }

  if (estimatedValue != null) {
    payload[LOAN_FIELD_MAP.estimated_value] = estimatedValue;
  }

  if (baseLoanAmount != null) {
    payload[LOAN_FIELD_MAP.base_loan_amount] = baseLoanAmount;
  }

  if (noteRate != null) {
    payload[LOAN_FIELD_MAP.note_rate] = noteRate;
  }

  return payload;
};

const updateLoanFields = async ({ loanId, extracted }) => {
  const fields = buildLoanUpdatePayload(extracted);

  if (!Object.keys(fields).length) {
    return {
      success: true,
      loanId,
      updated: false,
      fields: {},
      message: "No loan fields were extracted from the transcript."
    };
  }

  const { accessToken, instanceUrl } = await getSalesforceAccessToken();
  const updateResponse = await fetch(
    `${instanceUrl}/services/data/${SF_API_VERSION}/sobjects/${SF_LOAN_OBJECT}/${loanId}`,
    {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(fields)
    }
  );

  if (!updateResponse.ok) {
    let details = null;

    try {
      details = await updateResponse.json();
    } catch (error) {
      details = null;
    }

    const error = new Error("Salesforce Loan update failed.");
    error.details = details;
    throw error;
  }

  return {
    success: true,
    loanId,
    updated: true,
    fields
  };
};

const syncLoanFromRecording = async ({
  loanId,
  transcript,
  extracted,
  sourceTitle
}) => {
  const result = {
    success: true,
    loanId,
    task: null,
    loanUpdate: null,
    errors: []
  };

  try {
    result.task = await createLoanTask({
      loanId,
      transcript,
      extracted,
      sourceTitle
    });
  } catch (error) {
    console.error("Unable to create Salesforce Task:", error);
    result.success = false;
    result.errors.push({
      step: "task",
      error: error.message,
      details: error.details || null
    });
  }

  try {
    result.loanUpdate = await updateLoanFields({
      loanId,
      extracted
    });
  } catch (error) {
    console.error("Unable to update Salesforce Loan fields:", error);
    result.success = false;
    result.errors.push({
      step: "loanUpdate",
      error: error.message,
      details: error.details || null
    });
    result.loanUpdate = {
      success: false,
      loanId,
      updated: false,
      fields: {},
      error: error.message,
      details: error.details || null
    };
  }

  if (!result.success) {
    result.error = result.errors.map((item) => item.error).join("; ");
  }

  return result;
};

app.get("/health", (_request, response) => {
  response.json({
    ok: true,
    salesforceConfigured: isSalesforceConfigured()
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
    const loanId = request.body.loanId || null;
    const extractionResult = await resolveExtractedData({
      transcript,
      sourceTitle
    });
    const extracted = extractionResult.data;

    let salesforce = null;

    if (loanId && isSalesforceConfigured()) {
      salesforce = await syncLoanFromRecording({
        loanId,
        transcript,
        extracted,
        sourceTitle
      });
    } else if (loanId && !isSalesforceConfigured()) {
      salesforce = {
        success: false,
        loanId,
        error: "Salesforce environment variables are not configured."
      };
    }

    response.json({
      transcript,
      sourceTitle,
      loanId,
      extracted,
      extractionError: extractionResult.error,
      salesforce,
      deepgram: deepgramData
    });
  } catch (error) {
    console.error("Unable to transcribe audio:", error);
    response.status(500).json({
      error: error.message || "Unable to transcribe audio."
    });
  }
});

app.listen(PORT, () => {
  console.log(`Transcription server listening on http://localhost:${PORT}`);
});
