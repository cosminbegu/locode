import { contextBridge, ipcRenderer } from "electron";

const CALLS = ["chooseFolder", "read", "write", "create", "unsaved", "unsavedCount", "complete", "send", "stop", "decide", "newChat", "undoTurn", "thinking", "allowAll", "terminalStart", "terminalWrite", "terminalResize", "terminalStop", "runFile", "runScript", "conversations", "openConversation", "deleteConversation", "compact", "find", "replace", "quickEdit", "stopQuickEdit", "readDocument", "picture", "browserNew", "browserGo", "browserDo", "browserName", "browserPlace", "terminalBusy",  "runTests", "findModels", "modelVersions", "downloadModel", "stopDownload", "checkUpdate", "openRelease", "planFirst", "offline", "changeProject", "activityReport", "checkpoints", "checkpointDifference", "restoreCheckpoint", "gitView", "gitVersions", "gitDo", "commitMessage", "addService", "saveProfile", "usePrompt", "compare", "judge", "memoryNeeded", "removeService", "settings", "changeSettings", "chooseBackup", "restoreBackup", "addServer", "removeServer", "switchServer", "restartServer", "findPlugins", "installPlugin", "removePlugin", "switchPlugin", "choosePluginFolder", "models", "useModel", "setup", "tasksView", "saveWeb", "runWeb", "repairWeb", "deleteWeb", "putSchedule", "switchSchedule", "removeSchedule", "runSchedule", "stopRun", "clearRuns", "background", "openSignIn", "forgetSignIns", "codeShow", "codeHide", "codeAsk", "codeErrors", "attemptAdd", "attemptStop", "attemptDiscard", "attemptKeep", "attemptVersions", "voiceState", "voiceInstall", "voiceAllowed", "voiceText"];

contextBridge.exposeInMainWorld("locode", {
  platform: process.platform,
  call: async (name: string, ...args: unknown[]) => {
    if (!CALLS.includes(name)) throw new Error(`Unknown call ${name}`);
    return ipcRenderer.invoke(name, ...args);
  },
  onEvent: (fn: (e: unknown) => void) => void ipcRenderer.on("event", (_, e) => fn(e)),
  onCommand: (fn: (id: string) => void) => void ipcRenderer.on("command", (_, id) => fn(id)),
});
