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
const SF_MAPPING_METADATA_OBJECT =
  process.env.SF_MAPPING_METADATA_OBJECT || "Voice_Field_Mapping__mdt";
const SF_FIELD_UPDATE_ENDPOINT =
  process.env.SF_FIELD_UPDATE_ENDPOINT ||
  "/services/apexrest/voice-recording/field-updates";
const FIELD_MAPPING_CACHE_MS = 5 * 60 * 1000;
const DEFAULT_FIELD_MAPPINGS = [
  {
    sourceKey: "loan_purpose",
    promptLabel: "Loan Purpose",
    extractionInstructions: "Extract whether the loan is Purchase or Refinance.",
    targetObject: SF_LOAN_OBJECT,
    targetField: "imbus__Loan_Purpose__c",
    dataType: "Picklist",
    allowedValues: ["Purchase", "Refinance"],
    overwriteMode: "Always",
    confidenceThreshold: "low",
    sortOrder: 10
  },
  {
    sourceKey: "estimated_value",
    promptLabel: "Estimated Value",
    extractionInstructions: "Extract the estimated property value as a number.",
    targetObject: SF_LOAN_OBJECT,
    targetField: "Estimated_Value__c",
    dataType: "Currency",
    allowedValues: [],
    overwriteMode: "Always",
    confidenceThreshold: "low",
    sortOrder: 20
  },
  {
    sourceKey: "base_loan_amount",
    promptLabel: "Base Loan Amount",
    extractionInstructions: "Extract the base loan amount as a number.",
    targetObject: SF_LOAN_OBJECT,
    targetField: "imbus__Base_Loan_Amount__c",
    dataType: "Currency",
    allowedValues: [],
    overwriteMode: "Always",
    confidenceThreshold: "low",
    sortOrder: 30
  },
  {
    sourceKey: "note_rate",
    promptLabel: "Note Rate",
    extractionInstructions:
      "Extract the mortgage interest rate as a percentage number. If the speaker says six and a half percent, return 6.5.",
    targetObject: SF_LOAN_OBJECT,
    targetField: "imbus__Interest_Rate__c",
    dataType: "Percent",
    allowedValues: [],
    overwriteMode: "Always",
    confidenceThreshold: "low",
    sortOrder: 40
  }
];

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
let fieldMappingCache = null;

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

const buildMentionedFieldsShape = (fieldMappings) => {
  return fieldMappings.reduce((shape, mapping) => {
    const dataType = mapping.allowedValues.length
      ? `${mapping.allowedValues.join("|")}|null`
      : `${mapping.dataType.toLowerCase()}|null`;

    shape[mapping.sourceKey] = dataType;

    return shape;
  }, {});
};

const buildMappingPromptLines = (fieldMappings) => {
  return fieldMappings.map((mapping) => {
    const allowedValues = mapping.allowedValues.length
      ? ` Allowed values: ${mapping.allowedValues.join(", ")}.`
      : "";

    return `- ${mapping.sourceKey} (${mapping.promptLabel}): ${mapping.extractionInstructions} Return type: ${mapping.dataType}.${allowedValues}`;
  });
};

const buildExtractionPrompt = ({ transcript, sourceTitle, fieldMappings }) => {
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
        mentioned_fields: buildMentionedFieldsShape(fieldMappings),
        confidence: "low|medium|high",
        needs_human_review: true
      },
      null,
      2
    ),
    "Use null when the transcript does not contain a value.",
    "Do not invent borrower, agent, loan, or contact details.",
    "For numeric values, return numbers only with no currency symbols, commas, or percent signs.",
    "Set needs_human_review to true when any important field is uncertain.",
    "Fields to extract:",
    ...buildMappingPromptLines(fieldMappings),
    sourceTitle ? `Source title: ${sourceTitle}` : "",
    "Transcript:",
    transcript
  ]
    .filter(Boolean)
    .join("\n\n");
};

const extractSalesforceData = async ({ transcript, sourceTitle, fieldMappings }) => {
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
            sourceTitle,
            fieldMappings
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

const resolveExtractedData = async ({ transcript, sourceTitle, fieldMappings }) => {
  const extractionResult = await extractSalesforceData({
    transcript,
    sourceTitle,
    fieldMappings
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

const parseAllowedValues = (value) => {
  if (!value) {
    return [];
  }

  if (Array.isArray(value)) {
    return value.filter(Boolean);
  }

  try {
    const parsed = JSON.parse(value);

    if (Array.isArray(parsed)) {
      return parsed.filter(Boolean);
    }
  } catch (error) {
    // Fall back to comma/newline parsing below.
  }

  return String(value)
    .split(/[\n,]/)
    .map((item) => item.trim())
    .filter(Boolean);
};

const normalizeFieldMapping = (record) => {
  return {
    sourceKey: record.Source_Key__c,
    promptLabel: record.Prompt_Label__c || record.Source_Key__c,
    extractionInstructions:
      record.Extraction_Instructions__c ||
      `Extract ${record.Prompt_Label__c || record.Source_Key__c}.`,
    targetObject: record.Target_Object__c || SF_LOAN_OBJECT,
    targetField: record.Target_Field__c,
    dataType: record.Data_Type__c || "Text",
    allowedValues: parseAllowedValues(record.Allowed_Values__c),
    overwriteMode: record.Overwrite_Mode__c || "Always",
    confidenceThreshold: record.Confidence_Threshold__c || "low",
    sortOrder: record.Sort_Order__c || 0
  };
};

const getFallbackFieldMappings = (error) => {
  return {
    mappings: DEFAULT_FIELD_MAPPINGS,
    source: "fallback",
    error: error?.message || null,
    metadataObject: SF_MAPPING_METADATA_OBJECT
  };
};

const getFieldMappings = async () => {
  const now = Date.now();

  if (fieldMappingCache && fieldMappingCache.expiresAt > now) {
    return fieldMappingCache.value;
  }

  if (!isSalesforceConfigured()) {
    const fallback = getFallbackFieldMappings(
      new Error("Salesforce is not configured for metadata mappings.")
    );
    fieldMappingCache = {
      value: fallback,
      expiresAt: now + FIELD_MAPPING_CACHE_MS
    };
    return fallback;
  }

  try {
    const { accessToken, instanceUrl } = await getSalesforceAccessToken();
    const query = [
      "SELECT Source_Key__c, Prompt_Label__c, Extraction_Instructions__c,",
      "Target_Object__c, Target_Field__c, Data_Type__c, Allowed_Values__c,",
      "Overwrite_Mode__c, Confidence_Threshold__c, Sort_Order__c",
      `FROM ${SF_MAPPING_METADATA_OBJECT}`,
      "WHERE Active__c = true",
      "ORDER BY Sort_Order__c ASC"
    ].join(" ");
    const queryUrl = new URL(
      `/services/data/${SF_API_VERSION}/query`,
      instanceUrl
    );

    queryUrl.searchParams.set("q", query);

    const mappingResponse = await fetch(queryUrl, {
      headers: {
        Authorization: `Bearer ${accessToken}`
      }
    });
    const mappingData = await mappingResponse.json();

    if (!mappingResponse.ok) {
      const error = new Error("Salesforce Custom Metadata mapping query failed.");
      error.details = mappingData;
      throw error;
    }

    const mappings = (mappingData.records || [])
      .map(normalizeFieldMapping)
      .filter((mapping) => mapping.sourceKey && mapping.targetField);
    const result = mappings.length
      ? {
          mappings,
          source: "custom_metadata",
          error: null,
          metadataObject: SF_MAPPING_METADATA_OBJECT
        }
      : getFallbackFieldMappings(
          new Error("No active Custom Metadata mappings were found.")
        );

    fieldMappingCache = {
      value: result,
      expiresAt: now + FIELD_MAPPING_CACHE_MS
    };

    return result;
  } catch (error) {
    console.warn(
      "Using fallback field mappings because Custom Metadata mappings could not be loaded:",
      error
    );

    const fallback = getFallbackFieldMappings(error);
    fieldMappingCache = {
      value: fallback,
      expiresAt: now + FIELD_MAPPING_CACHE_MS
    };

    return fallback;
  }
};

const getExtractedFieldValue = (fieldValue) => {
  if (
    fieldValue &&
    typeof fieldValue === "object" &&
    Object.prototype.hasOwnProperty.call(fieldValue, "value")
  ) {
    return fieldValue.value;
  }

  return fieldValue;
};

const getExtractedFieldConfidence = (fieldValue, fallbackConfidence) => {
  if (
    fieldValue &&
    typeof fieldValue === "object" &&
    typeof fieldValue.confidence === "string"
  ) {
    return fieldValue.confidence;
  }

  return fallbackConfidence || "medium";
};

const formatExtractedValue = (value) => {
  const extractedValue = getExtractedFieldValue(value);

  if (extractedValue == null || extractedValue === "") {
    return null;
  }

  if (typeof extractedValue === "object") {
    return JSON.stringify(extractedValue);
  }

  return String(extractedValue);
};

const buildExtractedFieldLines = (mentionedFields) => {
  return Object.entries(mentionedFields)
    .map(([key, value]) => {
      const formattedValue = formatExtractedValue(value);

      return formattedValue ? `${key}: ${formattedValue}` : null;
    })
    .filter(Boolean);
};

const buildTaskDescription = ({ transcript, extracted, sourceTitle }) => {
  const actionItems = Array.isArray(extracted?.action_items)
    ? extracted.action_items.filter(Boolean)
    : [];
  const mentionedFields = extracted?.mentioned_fields || {};
  const extractedFieldLines = buildExtractedFieldLines(mentionedFields);

  return [
    sourceTitle ? `Source: ${sourceTitle}` : null,
    extracted?.summary ? `Summary:\n${extracted.summary}` : null,
    extracted?.intent ? `Intent: ${extracted.intent}` : null,
    extracted?.borrower_name ? `Borrower: ${extracted.borrower_name}` : null,
    extracted?.agent_name ? `Agent: ${extracted.agent_name}` : null,
    actionItems.length ? `Action items:\n- ${actionItems.join("\n- ")}` : null,
    extractedFieldLines.length
      ? `Extracted fields:\n- ${extractedFieldLines.join("\n- ")}`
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

const normalizePicklistValue = (value, mapping) => {
  if (value == null || value === "") {
    return null;
  }

  const textValue = String(value).trim();

  if (!mapping.allowedValues.length) {
    return mapping.sourceKey === "loan_purpose"
      ? normalizeLoanPurpose(textValue)
      : textValue;
  }

  return (
    mapping.allowedValues.find(
      (allowedValue) => allowedValue.toLowerCase() === textValue.toLowerCase()
    ) || null
  );
};

const convertFieldValue = (value, mapping) => {
  const extractedValue = getExtractedFieldValue(value);

  if (extractedValue == null || extractedValue === "") {
    return null;
  }

  const dataType = mapping.dataType.toLowerCase();

  if (["number", "currency", "percent", "double", "integer"].includes(dataType)) {
    return parseNumericValue(extractedValue);
  }

  if (dataType === "boolean") {
    if (typeof extractedValue === "boolean") {
      return extractedValue;
    }

    if (typeof extractedValue === "string") {
      if (/^(true|yes|y)$/i.test(extractedValue.trim())) {
        return true;
      }

      if (/^(false|no|n)$/i.test(extractedValue.trim())) {
        return false;
      }
    }

    return null;
  }

  if (dataType === "date") {
    const date = new Date(extractedValue);

    if (Number.isNaN(date.getTime())) {
      return null;
    }

    return date.toISOString().slice(0, 10);
  }

  if (dataType === "picklist") {
    return normalizePicklistValue(extractedValue, mapping);
  }

  return String(extractedValue).trim();
};

const isLoanObjectMapping = (mapping) => {
  return mapping.targetObject.toLowerCase() === SF_LOAN_OBJECT.toLowerCase();
};

const buildApexFieldPayload = (extracted, fieldMappings) => {
  const mentionedFields = extracted?.mentioned_fields || {};
  const defaultConfidence = extracted?.confidence || "medium";
  const fields = {};

  fieldMappings.filter(isLoanObjectMapping).forEach((mapping) => {
    const fieldValue = mentionedFields[mapping.sourceKey];
    const extractedValue = getExtractedFieldValue(fieldValue);

    if (extractedValue != null && extractedValue !== "") {
      fields[mapping.sourceKey] = {
        value: extractedValue,
        confidence: getExtractedFieldConfidence(fieldValue, defaultConfidence)
      };
    }
  });

  return fields;
};

const updateLoanFields = async ({ loanId, transcript, extracted, fieldMappings }) => {
  const fields = buildApexFieldPayload(extracted, fieldMappings);

  if (!Object.keys(fields).length) {
    return {
      success: true,
      loanId,
      updated: false,
      fields: {},
      message: "No mapped loan fields were extracted from the transcript."
    };
  }

  const { accessToken, instanceUrl } = await getSalesforceAccessToken();
  const updateResponse = await fetch(
    new URL(SF_FIELD_UPDATE_ENDPOINT, instanceUrl),
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        recordId: loanId,
        source: "voice_recorder",
        transcript,
        fields
      })
    }
  );

  let updateData = null;

  try {
    updateData = await updateResponse.json();
  } catch (error) {
    updateData = null;
  }

  if (!updateResponse.ok) {
    const error = new Error("Salesforce field update endpoint failed.");
    error.details = updateData;
    throw error;
  }

  const updatedFields = Array.isArray(updateData?.updatedFields)
    ? updateData.updatedFields
    : [];
  const successfulFields = updatedFields.reduce((result, fieldResult) => {
    if (fieldResult?.success && !fieldResult?.skipped && fieldResult?.targetField) {
      result[fieldResult.targetField] = fieldResult.attemptedValue;
    }

    return result;
  }, {});

  return {
    success: Boolean(updateData?.success),
    loanId,
    updated: Object.keys(successfulFields).length > 0,
    fields: successfulFields,
    apex: updateData,
    message: Object.keys(successfulFields).length
      ? "Updated by Apex mapping endpoint."
      : "Apex mapping endpoint did not update any fields."
  };
};

const syncLoanFromRecording = async ({
  loanId,
  transcript,
  extracted,
  sourceTitle,
  fieldMappings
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
      transcript,
      extracted,
      fieldMappings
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
    const fieldMappingResult = await getFieldMappings();
    const extractionResult = await resolveExtractedData({
      transcript,
      sourceTitle,
      fieldMappings: fieldMappingResult.mappings
    });
    const extracted = extractionResult.data;

    let salesforce = null;

    if (loanId && isSalesforceConfigured()) {
      salesforce = await syncLoanFromRecording({
        loanId,
        transcript,
        extracted,
        sourceTitle,
        fieldMappings: fieldMappingResult.mappings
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
      fieldMappings: {
        source: fieldMappingResult.source,
        count: fieldMappingResult.mappings.length,
        metadataObject: fieldMappingResult.metadataObject,
        error: fieldMappingResult.error
      },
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
