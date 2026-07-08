const startButton = document.getElementById("startButton");
const stopButton = document.getElementById("stopButton");
const statusText = document.getElementById("statusText");
const audioPreview = document.getElementById("audioPreview");
const downloadLink = document.getElementById("downloadLink");
const transcriptPanel = document.getElementById("transcriptPanel");
const transcriptText = document.getElementById("transcriptText");
const recorder = document.querySelector(".recorder");
const timerText = document.getElementById("timerText");
const urlParams = new URLSearchParams(window.location.search);
const sourceTabId = Number(urlParams.get("sourceTabId"));
const tabTitle = urlParams.get("tabTitle");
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

const sendRecordingForTranscription = async (recordingBlob) => {
  setStatus("Sending recording for transcription...");

  const formData = new FormData();
  formData.append("audio", recordingBlob, "tab-and-mic-recording.webm");

  if (tabTitle) {
    formData.append("sourceTitle", tabTitle);
  }

  const response = await fetch(TRANSCRIPTION_ENDPOINT, {
    method: "POST",
    body: formData
  });

  if (!response.ok) {
    throw new Error(`Transcription request failed with ${response.status}`);
  }

  const data = await response.json();
  const transcript = getTranscriptFromResponse(data);

  showTranscript(transcript);
  setStatus("Transcript ready.");
};

const startRecording = async () => {
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
    setStatus("Recording is not supported in this browser.");
    return;
  }

  if (!Number.isInteger(sourceTabId)) {
    setStatus("No source tab found. Open this recorder from the tab you want to record.");
    return;
  }

  resetRecordingResult();
  recordedChunks = [];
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
      startButton.disabled = false;
      stopButton.disabled = true;
      setStatus("Recording ready.");
      sendRecordingForTranscription(recordingBlob).catch((error) => {
        setStatus("Could not send recording for transcription. Is the backend running?");
        console.error("Unable to transcribe recording:", error);
      });
    });

    mediaRecorder.start();
    setRecordingState(true);
    startTimer();
    stopButton.disabled = false;
    setStatus(tabTitle ? `Recording tab + mic: ${tabTitle}` : "Recording tab and microphone...");
  } catch (error) {
    stopCapturedAudio();
    setRecordingState(false);
    resetTimer();
    startButton.disabled = false;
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
