let currentDisplayname = '';
let currentUsername = '';
let currentReplyUuid = null;
let editingUuid = null;

const messagesById = new Map();
let lastMessage = null;
let lastDateKey = null;
let firstDateKey = null;
let oldestTimestamp = null;
let hasMoreHistory = true;
let loadingOlder = false;

const PAGE_SIZE = 50;
const GROUP_WINDOW_MS = 5 * 60 * 1000;

// Элементы интерфейса
const msgContainer = document.getElementById('msg-container');
const messageInput = document.getElementById('message-input');
const sendBtn = document.getElementById('send-btn');
const logoutBtn = document.getElementById('logout-btn');
const currentUserLabel = document.getElementById('current-user-label');
const onlineLabel = document.getElementById('online-label');
const typingIndicator = document.getElementById('typing-indicator');
const toast = document.getElementById('toast');

// Элементы ответа (Reply)
const replyPreviewContainer = document.getElementById('reply-preview-container');
const replyPreviewAuthor = document.getElementById('reply-preview-author');
const replyPreviewText = document.getElementById('reply-preview-text');
const cancelReplyBtn = document.getElementById('cancel-reply-btn');

// Редактирование
const editBar = document.getElementById('edit-bar');
const editText = document.getElementById('edit-text');
const cancelEditBtn = document.getElementById('cancel-edit-btn');

// Файлы
const attachBtn = document.getElementById('attach-btn');
const fileInput = document.getElementById('file-input');

// Обновление
const updateBanner = document.getElementById('update-banner');
const updateBannerText = document.getElementById('update-banner-text');
const btnStartUpdate = document.getElementById('btn-start-update');
const progressContainer = document.getElementById('update-progress-container');
const progressFill = document.getElementById('update-pb-fill');
const percentText = document.getElementById('update-percent-text');
const statusText = document.getElementById('update-status-text');

/* ------------------------------------------------------------------ */
/* Вспомогательные функции                                             */
/* ------------------------------------------------------------------ */

function scrollToBottom() {
    msgContainer.scrollTop = msgContainer.scrollHeight;
}

function formatTime(isoString) {
    const date = isoString ? new Date(isoString) : new Date();
    return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function formatDate(isoString) {
    const date = isoString ? new Date(isoString) : new Date();
    const today = new Date();
    const yesterday = new Date();
    yesterday.setDate(today.getDate() - 1);

    if (date.toDateString() === today.toDateString()) return 'Сегодня';
    if (date.toDateString() === yesterday.toDateString()) return 'Вчера';

    return date.toLocaleDateString([], { day: '2-digit', month: 'long', year: 'numeric' });
}

function dateKey(isoString) {
    return new Date(isoString).toDateString();
}

function showToast(text) {
    if (!toast) return;
    toast.textContent = text;
    toast.classList.add('visible');
    clearTimeout(showToast.timer);
    showToast.timer = setTimeout(() => toast.classList.remove('visible'), 3000);
}

let audioCache = null;

function PlayNotification(sound) {
    try {
        const file = sound === 'update' ? '../Assets/Sounds/Update_Available.mp3' : '../Assets/Sounds/Notification.mp3';
        if (!audioCache || audioCache.sound !== sound) {
            audioCache = { sound, audio: new Audio(file) };
            audioCache.audio.volume = 0.6;
        }
        const audio = audioCache.audio;
        audio.currentTime = 0;
        audio.play().catch((e) => {
            console.log(`Ошибка воспроизведения звука: ${e}`);
        });
    } catch (err) {
        console.log(`Не удалось запустить звук: ${err}`);
    }
}

/* ------------------------------------------------------------------ */
/* Отрисовка сообщений                                                 */
/* ------------------------------------------------------------------ */

function buildTextElement(text) {
    const p = document.createElement('p');
    const value = typeof text === 'string' ? text : '';
    const trimmed = value.trim();
    const isUrl = /^https:\/\/[^\s]+$/i.test(trimmed);

    if (isUrl && /\.(png|jpe?g|gif|webp|avif)$/i.test(trimmed)) {
        const img = document.createElement('img');
        img.className = 'msg-image';
        img.loading = 'lazy';
        img.referrerPolicy = 'no-referrer';
        img.src = trimmed;
        p.appendChild(img);
        return p;
    }

    if (isUrl) {
        const link = document.createElement('a');
        link.href = trimmed;
        link.textContent = trimmed;
        link.target = '_blank';
        link.rel = 'noreferrer noopener';
        p.appendChild(link);
        return p;
    }

    p.textContent = value;
    return p;
}

const FILE_URL_RE = /\/storage\/v1\/object\/public\//i;
const IMAGE_EXT_RE = /^(png|jpe?g|gif|webp|avif|bmp|svg)$/i;
const VIDEO_EXT_RE = /^(mp4|webm|ogv|mov|m4v)$/i;
const AUDIO_EXT_RE = /^(mp3|wav|ogg|oga|m4a|aac|flac)$/i;

// Понимаем ссылку на файл из Supabase Storage.
function parseFileUrl(text) {
    const value = typeof text === 'string' ? text.trim() : '';
    if (!/^https:\/\/[^\s]+$/i.test(value) || !FILE_URL_RE.test(value)) return null;

    let url;
    try {
        url = new URL(value);
    } catch {
        return null;
    }

    const rawName = decodeURIComponent(url.pathname.split('/').pop() || '');
    const name = rawName.replace(/^\d+-/, '') || 'файл';
    const dot = name.lastIndexOf('.');
    const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';

    let kind = 'file';
    if (IMAGE_EXT_RE.test(ext)) kind = 'image';
    else if (VIDEO_EXT_RE.test(ext)) kind = 'video';
    else if (AUDIO_EXT_RE.test(ext)) kind = 'audio';

    return { url: value, name, ext, kind };
}

async function downloadFile(file) {
    showToast(`Скачивание «${file.name}»…`);
    try {
        const result = await window.System.DownloadFile(file.url);
        if (result && result.success) showToast('Файл сохранён.');
        else if (result && result.canceled) return;
        else showToast((result && result.error) || 'Не удалось скачать файл.');
    } catch {
        showToast('Не удалось скачать файл.');
    }
}

function buildFileElement(file) {
    const block = document.createElement('div');
    block.className = 'msg-file';

    const media = document.createElement('div');
    media.className = 'msg-file-media';

    if (file.kind === 'image') {
        const img = document.createElement('img');
        img.className = 'msg-image';
        img.loading = 'lazy';
        img.referrerPolicy = 'no-referrer';
        img.src = file.url;
        img.alt = file.name;
        media.appendChild(img);
    } else if (file.kind === 'video') {
        const video = document.createElement('video');
        video.className = 'msg-video';
        video.src = file.url;
        video.controls = true;
        video.preload = 'metadata';
        media.appendChild(video);
    } else if (file.kind === 'audio') {
        const audio = document.createElement('audio');
        audio.className = 'msg-audio';
        audio.src = file.url;
        audio.controls = true;
        audio.preload = 'metadata';
        media.appendChild(audio);
    } else {
        const icon = document.createElement('i');
        icon.className = 'ti ti-file msg-file-icon';
        media.appendChild(icon);

        const ext = document.createElement('div');
        ext.className = 'msg-file-ext';
        ext.textContent = file.ext || 'файл';
        media.appendChild(ext);
    }

    block.appendChild(media);

    const bar = document.createElement('div');
    bar.className = 'msg-file-bar';

    const name = document.createElement('div');
    name.className = 'msg-file-name';
    name.textContent = file.name;
    name.title = file.name;
    bar.appendChild(name);

    const open = document.createElement('a');
    open.className = 'msg-file-action';
    open.href = file.url;
    open.target = '_blank';
    open.rel = 'noreferrer noopener';
    open.title = 'Открыть';
    const openIcon = document.createElement('i');
    openIcon.className = 'ti ti-external-link';
    open.appendChild(openIcon);
    bar.appendChild(open);

    const download = document.createElement('button');
    download.className = 'msg-file-action';
    download.title = 'Скачать';
    const downloadIcon = document.createElement('i');
    downloadIcon.className = 'ti ti-download';
    download.appendChild(downloadIcon);
    download.addEventListener('click', (e) => {
        e.stopPropagation();
        downloadFile(file);
    });
    bar.appendChild(download);

    block.appendChild(bar);
    return block;
}

function buildMessageBody(text) {
    const file = parseFileUrl(text);
    const node = file ? buildFileElement(file) : buildTextElement(text);
    node.classList.add('msg-body');
    return node;
}

function buildReplyBlock(msg) {
    if (!msg.reply_uuid) return null;

    const target = messagesById.get(msg.reply_uuid);
    const wrapper = document.createElement('div');
    wrapper.className = 'msg-reply';

    const author = document.createElement('h5');
    author.textContent = target ? target.author : 'Удалённое сообщение';

    const textEl = document.createElement('p');
    textEl.textContent = target ? target.text : 'Сообщение недоступно';

    wrapper.appendChild(author);
    wrapper.appendChild(textEl);
    return wrapper;
}

function createMessageNode(msg) {
    const el = document.createElement('div');
    el.className = msg.author === currentDisplayname ? 'msg-my' : 'msg-other';
    el.dataset.uuid = msg.uuid;

    const author = document.createElement('h4');
    author.textContent = msg.author || 'Аноним';
    el.appendChild(author);

    const reply = buildReplyBlock(msg);
    if (reply) el.appendChild(reply);

    el.appendChild(buildMessageBody(msg.text));

    const time = document.createElement('span');
    time.textContent = formatTime(msg.timestamp);
    el.appendChild(time);

    return el;
}

function createDateSeparator(isoString) {
    const el = document.createElement('div');
    el.className = 'date-separator';
    el.textContent = formatDate(isoString);
    return el;
}

function isGrouped(prev, msg) {
    if (!prev) return false;
    if (prev.author !== msg.author) return false;
    const diff = new Date(msg.timestamp) - new Date(prev.timestamp);
    return diff >= 0 && diff < GROUP_WINDOW_MS;
}

function appendMessage(msg) {
    if (!msg || !msg.uuid || messagesById.has(msg.uuid)) return;

    const key = dateKey(msg.timestamp);
    if (key !== lastDateKey) {
        msgContainer.appendChild(createDateSeparator(msg.timestamp));
        lastDateKey = key;
        if (!firstDateKey) firstDateKey = key;
    }

    const el = createMessageNode(msg);
    if (isGrouped(lastMessage, msg)) el.classList.add('grouped');
    msgContainer.appendChild(el);

    messagesById.set(msg.uuid, msg);
    lastMessage = msg;
    if (!oldestTimestamp) oldestTimestamp = msg.timestamp;
}

function prependMessages(list) {
    if (!list || list.length === 0) return;

    const anchorHeight = msgContainer.scrollHeight;
    const fragment = document.createDocumentFragment();

    let prev = null;
    let localDateKey = null;

    list.forEach((msg, index) => {
        messagesById.set(msg.uuid, msg);

        const key = dateKey(msg.timestamp);
        const separatorNeeded = index === 0 ? key !== firstDateKey : key !== localDateKey;

        if (separatorNeeded) fragment.appendChild(createDateSeparator(msg.timestamp));
        localDateKey = key;

        const el = createMessageNode(msg);
        if (isGrouped(prev, msg)) el.classList.add('grouped');
        fragment.appendChild(el);

        prev = msg;
    });

    firstDateKey = dateKey(list[0].timestamp);
    msgContainer.insertBefore(fragment, msgContainer.firstChild);

    // Сохраняем позицию прокрутки, чтобы история не «прыгала».
    const addedHeight = msgContainer.scrollHeight - anchorHeight;
    msgContainer.scrollTop += addedHeight;
}

function renderInitial(list) {
    msgContainer.innerHTML = '';
    messagesById.clear();
    lastMessage = null;
    lastDateKey = null;
    firstDateKey = null;

    (list || []).forEach(appendMessage);
    oldestTimestamp = list && list.length > 0 ? list[0].timestamp : null;
    scrollToBottom();
}

/* ------------------------------------------------------------------ */
/* Инициализация                                                       */
/* ------------------------------------------------------------------ */

window.addEventListener('DOMContentLoaded', async () => {
    const isBanned = await window.System.CheckBanStatus();
    if (isBanned) return;

    currentDisplayname = await window.System.GetDisplayname();
    const profile = await window.System.GetProfile();
    currentUsername = profile ? profile.username : '';
    currentUserLabel.textContent = `Вы вошли как: ${currentDisplayname}`;

    const history = await window.System.LoadAllMessages();
    const list = Array.isArray(history) ? history : [];
    renderInitial(list);
    hasMoreHistory = list.length >= PAGE_SIZE;

    messageInput.focus();
});

/* ------------------------------------------------------------------ */
/* Отправка и редактирование                                            */
/* ------------------------------------------------------------------ */

async function handleSendMessage() {
    const text = messageInput.value.trim();
    if (!text) return;

    if (text.length > 4000) {
        showToast('Сообщение слишком длинное.');
        return;
    }

    if (editingUuid) {
        const uuid = editingUuid;
        clearEditing();
        const result = await window.System.EditMessage(uuid, text);
        if (!result.success) {
            showToast(result.error || 'Не удалось изменить сообщение.');
            return;
        }
        inputReset();
        return;
    }

    const replyUuidToSend = currentReplyUuid;
    clearReply();
    inputReset();

    const result = await window.System.SendMessage(text, replyUuidToSend);
    if (!result.success) {
        showToast(result.error || 'Не удалось отправить сообщение.');
        return;
    }

    appendMessage(result.message);
    scrollToBottom();
}

function inputReset() {
    messageInput.value = '';
    messageInput.style.height = 'auto';
}

sendBtn.addEventListener('click', handleSendMessage);

messageInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        handleSendMessage();
    }
    if (e.key === 'Escape') {
        if (editingUuid) clearEditing();
        else if (currentReplyUuid) clearReply();
    }
});

messageInput.addEventListener('input', () => {
    messageInput.style.height = 'auto';
    messageInput.style.height = Math.min(messageInput.scrollHeight, 120) + 'px';
    notifyTyping();
});

/* ------------------------------------------------------------------ */
/* Индикатор «печатает» и онлайн-список                                */
/* ------------------------------------------------------------------ */

let lastTypingSent = 0;
let typingHideTimer = null;

function notifyTyping() {
    const now = Date.now();
    if (now - lastTypingSent < 1500) return;
    lastTypingSent = now;
    window.System.SendTyping();
}

function showTyping(author) {
    if (!typingIndicator || !author) return;
    typingIndicator.textContent = `${author} печатает…`;
    typingIndicator.classList.add('visible');

    clearTimeout(typingHideTimer);
    typingHideTimer = setTimeout(() => {
        typingIndicator.classList.remove('visible');
    }, 2500);
}

function renderPresence(names) {
    if (!onlineLabel) return;
    const list = Array.isArray(names) ? [...new Set(names)] : [];
    onlineLabel.textContent = list.length > 0 ? `Онлайн: ${list.join(', ')}` : '';
}

/* ------------------------------------------------------------------ */
/* Контекстное меню                                                    */
/* ------------------------------------------------------------------ */

msgContainer.addEventListener('contextmenu', (e) => {
    const msgEl = e.target.closest('.msg-my, .msg-other');
    if (!msgEl) return;

    e.preventDefault();
    removeExistingContextMenus();

    const uuid = msgEl.getAttribute('data-uuid');
    const msg = messagesById.get(uuid);
    if (!msg) return;

    const menu = document.createElement('div');
    menu.className = 'context-menu';
    menu.style.left = `${Math.min(e.pageX, window.innerWidth - 190)}px`;
    menu.style.top = `${Math.min(e.pageY, window.innerHeight - 170)}px`;

    menu.appendChild(makeMenuButton('ti-corner-up-left', 'Ответить', () => {
        setReply(msg.uuid, msg.author, msg.text);
        removeExistingContextMenus();
    }));

    menu.appendChild(makeMenuButton('ti-copy', 'Копировать текст', async () => {
        removeExistingContextMenus();
        try {
            await navigator.clipboard.writeText(msg.text);
            showToast('Текст скопирован.');
        } catch {
            showToast('Не удалось скопировать текст.');
        }
    }));

    if (msg.author === currentDisplayname) {
        menu.appendChild(makeMenuButton('ti-pencil', 'Изменить', () => {
            removeExistingContextMenus();
            startEditing(msg);
        }));

        const deleteOption = makeMenuButton('ti-trash', 'Удалить', async () => {
            if (!window.confirm('Удалить это сообщение?')) return;
            removeExistingContextMenus();

            const result = await window.System.DeleteMessage(uuid);
            if (!result.success) {
                showToast(result.error || 'Не удалось удалить сообщение.');
                return;
            }

            removeMessageNode(msgEl);
        });
        deleteOption.classList.add('danger');
        menu.appendChild(deleteOption);
    }

    document.body.appendChild(menu);
});

function makeMenuButton(icon, label, onClick) {
    const button = document.createElement('button');
    const iconEl = document.createElement('i');
    iconEl.className = `ti ${icon}`;
    button.appendChild(iconEl);
    button.appendChild(document.createTextNode(label));
    button.addEventListener('click', onClick);
    return button;
}

function removeMessageNode(el) {
    el.style.transition = 'opacity 0.2s ease, transform 0.2s ease';
    el.style.opacity = '0';
    el.style.transform = 'scale(0.95)';
    setTimeout(() => el.remove(), 200);
}

function removeExistingContextMenus() {
    document.querySelectorAll('.context-menu').forEach(menu => {
        menu.classList.add('closing');
        setTimeout(() => menu.remove(), 120);
    });
}

document.addEventListener('click', (e) => {
    if (!e.target.closest('.context-menu')) {
        removeExistingContextMenus();
    }
});

/* ------------------------------------------------------------------ */
/* Ответ                                                               */
/* ------------------------------------------------------------------ */

function setReply(uuid, author, text) {
    clearEditing();
    currentReplyUuid = uuid;
    replyPreviewAuthor.textContent = `Ответ для ${author}`;
    replyPreviewText.textContent = text;
    replyPreviewContainer.style.display = 'flex';
    messageInput.focus();
}

function clearReply() {
    currentReplyUuid = null;
    replyPreviewContainer.style.display = 'none';
}

cancelReplyBtn.addEventListener('click', clearReply);

/* ------------------------------------------------------------------ */
/* Редактирование                                                      */
/* ------------------------------------------------------------------ */

function startEditing(msg) {
    clearReply();
    editingUuid = msg.uuid;
    editText.textContent = msg.text;
    editBar.style.display = 'flex';
    messageInput.value = msg.text;
    messageInput.focus();
    messageInput.setSelectionRange(msg.text.length, msg.text.length);
    messageInput.style.height = 'auto';
    messageInput.style.height = Math.min(messageInput.scrollHeight, 120) + 'px';
}

function clearEditing() {
    editingUuid = null;
    editBar.style.display = 'none';
}

cancelEditBtn.addEventListener('click', () => {
    clearEditing();
    inputReset();
});

/* ------------------------------------------------------------------ */
/* Файлы                                                               */
/* ------------------------------------------------------------------ */

attachBtn.addEventListener('click', () => fileInput.click());

fileInput.addEventListener('change', async () => {
    const file = fileInput.files && fileInput.files[0];
    fileInput.value = '';
    if (!file) return;

    if (file.size > 10 * 1024 * 1024) {
        showToast('Файл больше 10 МБ.');
        return;
    }

    showToast('Загрузка файла…');

    try {
        const buffer = await file.arrayBuffer();
        const result = await window.System.UploadFile({
            name: file.name,
            mime: file.type,
            data: new Uint8Array(buffer)
        });

        if (!result.success) {
            showToast(result.error || 'Не удалось загрузить файл.');
            return;
        }

        appendMessage(result.message);
        scrollToBottom();
    } catch (err) {
        console.log(err);
        showToast('Не удалось прочитать файл.');
    }
});

/* ------------------------------------------------------------------ */
/* Выход                                                               */
/* ------------------------------------------------------------------ */

logoutBtn.addEventListener('click', () => {
    window.System.QueryLogout();
});

/* ------------------------------------------------------------------ */
/* Подгрузка истории при прокрутке вверх                               */
/* ------------------------------------------------------------------ */

msgContainer.addEventListener('scroll', async () => {
    if (loadingOlder || !hasMoreHistory || msgContainer.scrollTop > 60) return;
    if (!oldestTimestamp) return;

    loadingOlder = true;
    try {
        const older = await window.System.LoadOlderMessages(oldestTimestamp);
        if (!Array.isArray(older) || older.length === 0) {
            hasMoreHistory = false;
            return;
        }
        prependMessages(older);
        oldestTimestamp = older[0].timestamp;
        hasMoreHistory = older.length >= PAGE_SIZE;
    } catch (err) {
        console.log(err);
    } finally {
        loadingOlder = false;
    }
});

/* ------------------------------------------------------------------ */
/* Реальное время                                                      */
/* ------------------------------------------------------------------ */

window.System.OnNewMessage((msg) => {
    if (!msg) return;
    if (msg.author === currentDisplayname) return;

    PlayNotification();
    appendMessage(msg);
    scrollToBottom();
});

window.System.OnMessageEdited((msg) => {
    if (!msg || !msg.uuid) return;

    messagesById.set(msg.uuid, msg);
    const el = msgContainer.querySelector(`[data-uuid="${msg.uuid}"]`);
    if (!el) return;

    const body = el.querySelector('.msg-body');
    if (body) {
        body.replaceWith(buildMessageBody(msg.text));
    }
});

window.System.OnMessageDeleted((uuid) => {
    const el = msgContainer.querySelector(`[data-uuid="${uuid}"]`);
    if (el) removeMessageNode(el);
    messagesById.delete(uuid);
});

window.System.OnMessagesChanged(async () => {
    const history = await window.System.LoadAllMessages();
    renderInitial(Array.isArray(history) ? history : []);
});

window.System.OnUserTyping((payload) => {
    if (!payload || payload.author === currentDisplayname) return;
    showTyping(payload.author);
});

window.System.OnPresenceUpdate((names) => renderPresence(names));

/* ------------------------------------------------------------------ */
/* Обновление приложения                                               */
/* ------------------------------------------------------------------ */

window.System.OnUpdateAvailable((newVersion) => {
    PlayNotification('update');
    updateBannerText.textContent = `Доступно обновление TapoChat v${newVersion}`;
    updateBanner.style.display = 'flex';
});

btnStartUpdate.addEventListener('click', async () => {
    updateBanner.style.display = 'none';
    progressContainer.style.display = 'flex';

    let progress = 0;
    statusText.textContent = 'Скачивание архива с GitHub…';
    progressFill.style.width = '0%';
    percentText.textContent = '0%';

    const timer = setInterval(() => {
        if (progress < 40) {
            progress += 8;
        } else if (progress < 75) {
            progress += 4;
            statusText.textContent = 'Распаковка и замена файлов…';
        } else if (progress < 92) {
            progress += 1;
            statusText.textContent = 'Подготовка к перезапуску…';
        }
        progressFill.style.width = `${progress}%`;
        percentText.textContent = `${progress}%`;
    }, 120);

    try {
        await window.System.RunUpdater();
        clearInterval(timer);
        progressFill.style.width = '100%';
        percentText.textContent = '100%';
        statusText.textContent = 'Обновление завершено! Перезапуск…';
    } catch (err) {
        clearInterval(timer);
        statusText.textContent = 'Ошибка при запуске обновления';
        console.error(err);
    }
});
