const { ipcRenderer, contextBridge } = require('electron');

contextBridge.exposeInMainWorld('System', {
    QueryLogin: (username, password) => ipcRenderer.invoke('query-login', username, password),
    QueryRegister: (username, displayname, password) => ipcRenderer.invoke('query-register', username, displayname, password),
    QueryLogout: () => ipcRenderer.invoke('query-logout'),
    CheckBanStatus: () => ipcRenderer.invoke('check-current-ban-status'),

    GetDisplayname: () => ipcRenderer.invoke('get-displayname'),
    GetProfile: () => ipcRenderer.invoke('get-profile'),

    LoadAllMessages: () => ipcRenderer.invoke('load-all-messages'),
    LoadOlderMessages: (beforeTimestamp) => ipcRenderer.invoke('load-older-messages', beforeTimestamp),
    SendMessage: (text, replyUuid) => ipcRenderer.invoke('send-message', text, replyUuid),
    EditMessage: (uuid, text) => ipcRenderer.invoke('edit-message', uuid, text),
    DeleteMessage: (uuid) => ipcRenderer.invoke('delete-message', uuid),
    UploadFile: (file) => ipcRenderer.invoke('upload-file', file),
    DownloadFile: (url) => ipcRenderer.invoke('download-file', url),

    SendTyping: () => ipcRenderer.invoke('send-typing'),
    OnUserTyping: (callback) => ipcRenderer.on('user-typing', (event, payload) => callback(payload)),
    OnPresenceUpdate: (callback) => ipcRenderer.on('presence-update', (event, names) => callback(names)),

    OnNewMessage: (callback) => ipcRenderer.on('new-message-received', (event, msg) => callback(msg)),
    OnMessageEdited: (callback) => ipcRenderer.on('message-edited', (event, msg) => callback(msg)),
    OnMessageDeleted: (callback) => ipcRenderer.on('message-deleted', (event, uuid) => callback(uuid)),
    OnMessagesChanged: (callback) => ipcRenderer.on('messages-changed', () => callback()),

    OnUpdateAvailable: (callback) => ipcRenderer.on('update-available', (event, version) => callback(version)),
    RunUpdater: () => ipcRenderer.invoke('run-updater')
});
