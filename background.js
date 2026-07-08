const RECORDER_WINDOW_WIDTH = 460;
const RECORDER_WINDOW_HEIGHT = 420;
const RECORDER_WINDOW_MARGIN = 24;
const RECORDER_WINDOW_TOP_OFFSET = 80;

let recorderWindowId;
let recorderTabId;

const getRecorderWindowBounds = async (sourceTab) => {
  const browserWindow = await chrome.windows.get(sourceTab.windowId);

  return {
    width: RECORDER_WINDOW_WIDTH,
    height: RECORDER_WINDOW_HEIGHT,
    left: Math.max(
      browserWindow.left + RECORDER_WINDOW_MARGIN,
      browserWindow.left + browserWindow.width - RECORDER_WINDOW_WIDTH - RECORDER_WINDOW_MARGIN
    ),
    top: browserWindow.top + RECORDER_WINDOW_TOP_OFFSET
  };
};

const getRecorderUrl = (sourceTab) => {
  const recorderUrl = new URL(chrome.runtime.getURL("recorder.html"));

  recorderUrl.searchParams.set("sourceTabId", String(sourceTab.id));

  if (sourceTab.title) {
    recorderUrl.searchParams.set("tabTitle", sourceTab.title);
  }

  return recorderUrl.toString();
};

const getRecorderTabId = async () => {
  if (recorderTabId) {
    return recorderTabId;
  }

  if (!recorderWindowId) {
    return undefined;
  }

  const recorderTabs = await chrome.tabs.query({
    windowId: recorderWindowId
  });
  recorderTabId = recorderTabs[0]?.id;

  return recorderTabId;
};

const updateRecorderWindow = async (sourceTab) => {
  const currentRecorderTabId = await getRecorderTabId();

  if (!currentRecorderTabId) {
    throw new Error("Recorder tab was not found.");
  }

  const recorderUrl = getRecorderUrl(sourceTab);
  const recorderWindowBounds = await getRecorderWindowBounds(sourceTab);

  await chrome.tabs.update(currentRecorderTabId, {
    url: recorderUrl
  });

  await chrome.windows.update(recorderWindowId, {
    ...recorderWindowBounds,
    focused: true
  });
};

const createRecorderWindow = async (sourceTab) => {
  const recorderUrl = getRecorderUrl(sourceTab);
  const recorderWindowBounds = await getRecorderWindowBounds(sourceTab);

  const recorderWindow = await chrome.windows.create({
    url: recorderUrl,
    type: "popup",
    ...recorderWindowBounds,
    focused: true
  });

  recorderWindowId = recorderWindow.id;
  await getRecorderTabId();
};

const openRecorderWindow = async (sourceTab) => {
  if (recorderWindowId) {
    try {
      await updateRecorderWindow(sourceTab);
      return;
    } catch (error) {
      recorderWindowId = undefined;
      recorderTabId = undefined;
    }
  }

  await createRecorderWindow(sourceTab);
};

chrome.action.onClicked.addListener((tab) => {
  openRecorderWindow(tab);
});

chrome.windows.onRemoved.addListener((closedWindowId) => {
  if (closedWindowId === recorderWindowId) {
    recorderWindowId = undefined;
    recorderTabId = undefined;
  }
});
