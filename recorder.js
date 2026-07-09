const startButton = document.getElementById("startButton");
const stopButton = document.getElementById("stopButton");
const statusText = document.getElementById("statusText");
const audioPreview = document.getElementById("audioPreview");
const downloadLink = document.getElementById("downloadLink");
const transcriptPanel = document.getElementById("transcriptPanel");
const transcriptText = document.getElementById("transcriptText");
const loanLinkPanel = document.getElementById("loanLinkPanel");
const loanLinkText = document.getElementById("loanLinkText");
const showLoanIdButton = document.getElementById("showLoanIdButton");
const loanIdFallback = document.getElementById("loanIdFallback");
const loanIdInput = document.getElementById("loanIdInput");
const recorder = document.querySelector(".recorder");
const timerText = document.getElementById("timerText");
const urlParams = new URLSearchParams(window.location.search);
const sourceTabId = Number(urlParams.get("sourceTabId"));
const tabTitle = urlParams.get("tabTitle");
const detectedLoanId = urlParams.get("loanId");
const detectedLoanName = urlParams.get("loanName");
const TRANSCRIPTION_ENDPOINT = "http://localhost:3000/transcribe";

let mediaRecorder;
let tabAudioStream;
let microphoneStream;
let mixedAudioStream;
let playbackAudioContext;
let tabAudioSource;
let microphoneAudioSource;
let mixedAudioDestination;
let recordedChunks = [];
let currentRecordingUrl;
let recordingStartedAt;
let recordingTimer;
let linkedLoanId = detectedLoanId || "";
let isRecordingActive = false;

const setStatus = (message) => {
  statusText.textContent = message;
};

const setRecordingState = (isRecording) => {
  recorder.classList.toggle("is-recording", isRecording);
};

const formatElapsedTime = (totalSeconds) => {
  const minutes = String(Math.floor(totalSeconds / 60)).padStart(2, "0");
  const seconds = String(totalSeconds % 60).padStart(2, "0");

  return `${minutes}:${seconds}`;
};

const setTimer = (totalSeconds) => {
  timerText.textContent = formatElapsedTime(totalSeconds);
  timerText.dateTime = `PT${totalSeconds}S`;
};

const stopTimer = () => {
  if (!recordingTimer) {
    return;
  }

  clearInterval(recordingTimer);
  recordingTimer = undefined;
};

const resetTimer = () => {
  stopTimer();
  recordingStartedAt = undefined;
  setTimer(0);
};

const startTimer = () => {
  resetTimer();
  recordingStartedAt = Date.now();
  recordingTimer = setInterval(() => {
    const elapsedSeconds = Math.floor((Date.now() - recordingStartedAt) / 1000);
    setTimer(elapsedSeconds);
  }, 250);
};

const resetRecordingResult = () => {
  if (currentRecordingUrl) {
    URL.revokeObjectURL(currentRecordingUrl);
    currentRecordingUrl = undefined;
  }

  audioPreview.hidden = true;
  audioPreview.removeAttribute("src");
  downloadLink.hidden = true;
  downloadLink.removeAttribute("href");
  downloadLink.removeAttribute("download");
  transcriptPanel.hidden = true;
  transcriptText.textContent = "";
  resetTimer();
};

const getFreshTabStreamId = async () => {
  if (!Number.isInteger(sourceTabId)) {
    throw new Error("Source tab ID is missing.");
  }

  return chrome.tabCapture.getMediaStreamId({
    targetTabId: sourceTabId
  });
};

const createMixedAudioStream = (tabStream, micStream) => {
  playbackAudioContext = new AudioContext();
  mixedAudioDestination = playbackAudioContext.createMediaStreamDestination();
  tabAudioSource = playbackAudioContext.createMediaStreamSource(tabStream);
  microphoneAudioSource = playbackAudioContext.createMediaStreamSource(micStream);

  tabAudioSource.connect(mixedAudioDestination);
  microphoneAudioSource.connect(mixedAudioDestination);

  // Tab capture can mute local playback, so route tab audio back to speakers.
  tabAudioSource.connect(playbackAudioContext.destination);

  return mixedAudioDestination.stream;
};

const stopCapturedAudio = () => {
  if (tabAudioStream) {
    tabAudioStream.getTracks().forEach((track) => track.stop());
    tabAudioStream = undefined;
  }

  if (microphoneStream) {
    microphoneStream.getTracks().forEach((track) => track.stop());
    microphoneStream = undefined;
  }

  if (mixedAudioStream) {
    mixedAudioStream.getTracks().forEach((track) => track.stop());
    mixedAudioStream = undefined;
  }

  if (tabAudioSource) {
    tabAudioSource.disconnect();
    tabAudioSource = undefined;
  }

  if (microphoneAudioSource) {
    microphoneAudioSource.disconnect();
    microphoneAudioSource = undefined;
  }

  if (mixedAudioDestination) {
    mixedAudioDestination.disconnect();
    mixedAudioDestination = undefined;
  }

  if (playbackAudioContext) {
    playbackAudioContext.close();
    playbackAudioContext = undefined;
  }
};

const getSupportedMimeType = () => {
  const mimeTypes = [
    "audio/webm;codecs=opus",
    "audio/webm",
    "audio/ogg;codecs=opus",
    "audio/mp4"
  ];

  return mimeTypes.find((mimeType) => MediaRecorder.isTypeSupported(mimeType)) || "";
};

const getFileExtension = (mimeType) => {
  if (mimeType.includes("ogg")) {
    return "ogg";
  }

  if (mimeType.includes("mp4")) {
    return "m4a";
  }

  return "webm";
};

const createRecordingPreview = () => {
  const mimeType = mediaRecorder.mimeType || "audio/webm";
  const recordingBlob = new Blob(recordedChunks, { type: mimeType });
  const fileExtension = getFileExtension(mimeType);

  currentRecordingUrl = URL.createObjectURL(recordingBlob);
  audioPreview.src = currentRecordingUrl;
  audioPreview.hidden = false;

  downloadLink.href = currentRecordingUrl;
  downloadLink.download = `tab-and-mic-recording-${Date.now()}.${fileExtension}`;
  downloadLink.hidden = false;

  return recordingBlob;
};

const getTranscriptFromResponse = (data) => {
  if (typeof data?.transcript === "string") {
    return data.transcript;
  }

  const deepgramTranscript = data?.results?.channels?.[0]?.alternatives?.[0]?.transcript;

  if (typeof deepgramTranscript === "string") {
    return deepgramTranscript;
  }

  return "";
};

const showTranscript = (transcript) => {
  transcriptText.textContent = transcript || "No transcript text was returned.";
  transcriptPanel.hidden = false;
};

const getLoanDisplayName = () => {
  if (detectedLoanName) {
    return detectedLoanName;
  }

  if (!tabTitle) {
    return null;
  }

  return (
    tabTitle
      .replace(/\s*\|\s*Loan\s*\|\s*Salesforce\s*$/i, "")
      .replace(/\s*-\s*$/, "")
      .trim() || null
  );
};

const getLoanId = () => {
  return (loanIdInput.value.trim() || linkedLoanId || "").trim();
};

const syncLoanLinkUi = () => {
  const loanId = getLoanId();
  const loanName = getLoanDisplayName();
  const isLinked = Boolean(loanId);

  loanLinkPanel.classList.toggle("is-linked", isLinked);
  loanLinkPanel.classList.toggle("is-missing", !isLinked);

  if (isLinked) {
    loanLinkText.textContent = loanName
      ? `Linked to: ${loanName}`
      : "Linked to Salesforce Loan";
    showLoanIdButton.hidden = true;
    loanIdFallback.hidden = true;
  } else {
    loanLinkText.textContent =
      "No Loan linked. Open a Loan in Salesforce, then reopen the recorder.";
    showLoanIdButton.hidden = false;
  }

  if (!isRecordingActive) {
    startButton.disabled = !isLinked;
  }

  if (!isLinked && !isRecordingActive) {
    setStatus("Open a Loan in Salesforce, then reopen the recorder.");
  } else if (isLinked && !isRecordingActive && statusText.textContent.includes("No Loan linked")) {
    setStatus("Ready to record tab and microphone audio.");
  } else if (
    isLinked &&
    !isRecordingActive &&
    statusText.textContent.includes("Open a Loan in Salesforce")
  ) {
    setStatus("Ready to record tab and microphone audio.");
  }
};

const sendRecordingForTranscription = async (recordingBlob) => {
  setStatus("Sending recording for transcription...");

  const formData = new FormData();
  const loanId = getLoanId();

  if (!loanId) {
    throw new Error("No Loan linked. Open a Loan in Salesforce, then reopen the recorder.");
  }

  formData.append("audio", recordingBlob, "tab-and-mic-recording.webm");
  formData.append("loanId", loanId);

  if (tabTitle) {
    formData.append("sourceTitle", tabTitle);
  }

  let response;

  try {
    response = await fetch(TRANSCRIPTION_ENDPOINT, {
      method: "POST",
      body: formData
    });
  } catch (error) {
    throw new Error("Could not reach the backend. Is it running on localhost:3000?");
  }

  let data = null;

  try {
    data = await response.json();
  } catch (error) {
    data = null;
  }

  if (!response.ok) {
    throw new Error(data?.error || `Transcription request failed with ${response.status}`);
  }

  const transcript = getTranscriptFromResponse(data);

  showTranscript(transcript);

  if (data?.salesforce?.loanUpdate?.updated) {
    const updatedFields = Object.keys(data.salesforce.loanUpdate.fields || {});
    setStatus(
      `Transcript ready. Updated Loan fields (${updatedFields.length}) and saved Task.`
    );
  } else if (data?.extractionError) {
    setStatus(`Transcript ready. Extraction issue: ${data.extractionError}`);
  } else if (data?.salesforce?.success && data?.salesforce?.loanUpdate?.message) {
    setStatus(
      `Transcript ready. Saved Task. ${data.salesforce.loanUpdate.message}`
    );
  } else if (data?.salesforce?.success) {
    setStatus(`Transcript ready. Saved Task ${data.salesforce.task?.id || ""} to Loan.`);
  } else if (data?.salesforce?.error) {
    setStatus(`Transcript ready. Salesforce save failed: ${data.salesforce.error}`);
  } else {
    setStatus("Transcript ready.");
  }
};

if (detectedLoanId) {
  linkedLoanId = detectedLoanId;
  loanIdInput.value = detectedLoanId;
}

syncLoanLinkUi();

showLoanIdButton.addEventListener("click", () => {
  loanIdFallback.hidden = false;
  showLoanIdButton.hidden = true;
  loanIdInput.focus();
});

loanIdInput.addEventListener("input", () => {
  linkedLoanId = loanIdInput.value.trim();
  syncLoanLinkUi();
});

const startRecording = async () => {
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
    setStatus("Recording is not supported in this browser.");
    return;
  }

  if (!Number.isInteger(sourceTabId)) {
    setStatus("No source tab found. Open this recorder from the tab you want to record.");
    return;
  }

  if (!getLoanId()) {
    syncLoanLinkUi();
    setStatus("Open a Loan in Salesforce, then reopen the recorder.");
    return;
  }

  resetRecordingResult();
  recordedChunks = [];
  isRecordingActive = true;
  startButton.disabled = true;
  stopButton.disabled = true;
  setStatus("Requesting tab and microphone audio...");

  try {
    const tabStreamId = await getFreshTabStreamId();

    tabAudioStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        mandatory: {
          chromeMediaSource: "tab",
          chromeMediaSourceId: tabStreamId
        }
      },
      video: false
    });
    microphoneStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const mimeType = getSupportedMimeType();
    const options = mimeType ? { mimeType } : undefined;

    mixedAudioStream = createMixedAudioStream(tabAudioStream, microphoneStream);
    mediaRecorder = new MediaRecorder(mixedAudioStream, options);

    mediaRecorder.addEventListener("dataavailable", (event) => {
      if (event.data.size > 0) {
        recordedChunks.push(event.data);
      }
    });

    mediaRecorder.addEventListener("stop", () => {
      stopTimer();
      setRecordingState(false);
      stopCapturedAudio();
      const recordingBlob = createRecordingPreview();
      isRecordingActive = false;
      syncLoanLinkUi();
      stopButton.disabled = true;
      setStatus("Recording ready.");
      sendRecordingForTranscription(recordingBlob).catch((error) => {
        setStatus(error.message || "Could not send recording for transcription.");
        console.error("Unable to transcribe recording:", error);
      });
    });

    mediaRecorder.start();
    setRecordingState(true);
    startTimer();
    stopButton.disabled = false;
    setStatus(
      getLoanDisplayName()
        ? `Recording for ${getLoanDisplayName()}...`
        : "Recording tab and microphone..."
    );
  } catch (error) {
    stopCapturedAudio();
    setRecordingState(false);
    resetTimer();
    isRecordingActive = false;
    syncLoanLinkUi();
    stopButton.disabled = true;
    setStatus("Could not capture tab and microphone audio. Check the tab and mic permissions.");
    console.error("Unable to start mixed audio recording:", error);
  }
};

const stopRecording = () => {
  if (!mediaRecorder || mediaRecorder.state === "inactive") {
    return;
  }

  setStatus("Stopping...");
  stopButton.disabled = true;
  mediaRecorder.stop();
};

startButton.addEventListener("click", startRecording);
stopButton.addEventListener("click", stopRecording);

window.addEventListener("beforeunload", () => {
  stopTimer();
  stopCapturedAudio();

  if (currentRecordingUrl) {
    URL.revokeObjectURL(currentRecordingUrl);
  }
});
