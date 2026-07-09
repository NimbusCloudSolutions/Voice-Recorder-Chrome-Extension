const RECORDER_WINDOW_WIDTH = 460;
const RECORDER_WINDOW_HEIGHT = 500;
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

const getSalesforceRecordId = (tabUrl) => {
  if (!tabUrl) {
    return null;
  }

  try {
    const parsedUrl = new URL(tabUrl);
    const lightningMatch = parsedUrl.pathname.match(
      /\/lightning\/r\/[^/]+\/([a-zA-Z0-9]{15,18})(?:\/|$)/
    );

    if (lightningMatch?.[1]) {
      return lightningMatch[1];
    }

    const classicMatch = parsedUrl.pathname.match(/\/([a-zA-Z0-9]{15,18})(?:\/|$)/);

    if (classicMatch?.[1] && /force\.com|salesforce\.com/i.test(parsedUrl.hostname)) {
      return classicMatch[1];
    }
  } catch (error) {
    return null;
  }

  return null;
};

const getLoanDisplayName = (tabTitle) => {
  if (!tabTitle) {
    return null;
  }

  return tabTitle
    .replace(/\s*\|\s*Loan\s*\|\s*Salesforce\s*$/i, "")
    .replace(/\s*-\s*$/, "")
    .trim() || null;
};

const getRecorderUrl = (sourceTab) => {
  const recorderUrl = new URL(chrome.runtime.getURL("recorder.html"));
  const loanId = getSalesforceRecordId(sourceTab.url);
  const loanName = getLoanDisplayName(sourceTab.title);

  recorderUrl.searchParams.set("sourceTabId", String(sourceTab.id));

  if (sourceTab.title) {
    recorderUrl.searchParams.set("tabTitle", sourceTab.title);
  }

  if (loanId) {
    recorderUrl.searchParams.set("loanId", loanId);
  }

  if (loanName) {
    recorderUrl.searchParams.set("loanName", loanName);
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
