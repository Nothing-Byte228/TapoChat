import { app, BrowserWindow, ipcMain, Notification, dialog, shell } from 'electron';
import { fileURLToPath, pathToFileURL } from 'url';
import crypto from 'crypto';
import * as dotenv from 'dotenv';
import * as path from 'path';
import Store from 'electron-store';
import { exec } from 'child_process';
import fs from 'fs';

const FileName = fileURLToPath(import.meta.url);
const DirName = path.dirname(FileName);

dotenv.config({
    path: path.join(DirName, 'Config', '.env')
});

import { supabase } from './Assets/Scripts/Supabase.js';

const MAX_MESSAGE_LENGTH = 4000;
const MAX_NAME_LENGTH = 32;
const MIN_PASSWORD_LENGTH = 6;
const MAX_PASSWORD_LENGTH = 128;
const MAX_FILE_SIZE = 10 * 1024 * 1024;
const PAGE_SIZE = 50;
const STORAGE_BUCKET = process.env.SUPABASE_STORAGE_BUCKET || 'chat-files';
const UPDATE_CHECK_INTERVAL = 60 * 60 * 1000;

let win;
let splash;
let realtimeChannel = null;
let currentNotification;

// Сессия живёт только в памяти. В файле настроек храним хеш пароля из базы, не сам пароль.
let session = null;

const store = new Store();

/* ------------------------------------------------------------------ */
/* Вспомогательные функции                                             */
/* ------------------------------------------------------------------ */

function loadPage(targetWindow, page) {
    return targetWindow.loadURL(pathToFileURL(path.join(DirName, 'Src', page)).toString());
}

function sendToWindow(channel, payload) {
    if (win && !win.isDestroyed()) {
        win.webContents.send(channel, payload);
    }
}

// Проверяем, что запрос пришёл из нашего окна, а не из чужой страницы.
function isTrustedSender(event) {
    try {
        const frameUrl = event.senderFrame ? event.senderFrame.url : '';
        if (!frameUrl.startsWith('file:')) return false;
        const senderPath = fileURLToPath(frameUrl.split('#')[0].split('?')[0]);
        return path.resolve(senderPath).startsWith(path.resolve(DirName) + path.sep);
    } catch {
        return false;
    }
}

function handle(channel, handler) {
    ipcMain.handle(channel, async (event, ...args) => {
        if (!isTrustedSender(event)) {
            console.log(`Отклонён вызов ${channel}: неизвестный отправитель.`);
            return { success: false, error: 'Недостаточно прав.' };
        }
        return await handler(event, ...args);
    });
}

const passwordSalt = process.env.PASSWORD_SALT || 'default_salt';

// Старый формат (SHA-256). Нужен только для входа старых аккаунтов.
function legacyHash(password) {
    return crypto.createHash('sha256').update(password + passwordSalt).digest('hex');
}

// Новый формат: scrypt со своей солью. Встроен в Node, внешняя библиотека не нужна.
function hashPassword(password) {
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = crypto.scryptSync(password, salt + passwordSalt, 32).toString('hex');
    return `scrypt$${salt}$${hash}`;
}

function isScryptHash(value) {
    return typeof value === 'string' && value.startsWith('scrypt$');
}

function verifyPassword(password, stored) {
    if (!stored) return false;

    if (isScryptHash(stored)) {
        const parts = stored.split('$');
        if (parts.length !== 3) return false;
        const salt = parts[1];
        const expected = Buffer.from(parts[2], 'hex');
        const actual = crypto.scryptSync(password, salt + passwordSalt, 32);
        return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
    }

    const legacy = Buffer.from(legacyHash(password));
    const storedBuffer = Buffer.from(stored);
    if (legacy.length !== storedBuffer.length) return false;
    return crypto.timingSafeEqual(legacy, storedBuffer);
}

function sameHash(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string') return false;
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

function cleanName(value) {
    if (typeof value !== 'string') return '';
    return value.trim().slice(0, MAX_NAME_LENGTH);
}

function cleanMessage(value) {
    if (typeof value !== 'string') return '';
    return value.trim().slice(0, MAX_MESSAGE_LENGTH);
}

/* ------------------------------------------------------------------ */
/* Аккаунт                                                             */
/* ------------------------------------------------------------------ */

async function fetchAccount(username) {
    const { data, error } = await supabase
        .from('users')
        .select('uuid, username, password, displayname, is_banned')
        .eq('username', username)
        .maybeSingle();

    if (error || !data) return null;
    return data;
}

function rememberAccount(account) {
    session = {
        uuid: account.uuid,
        username: account.username,
        displayname: account.displayname
    };

    // Храним хеш пароля из базы. Его нельзя превратить обратно в пароль.
    store.set('SavedAccount', {
        username: account.username,
        displayname: account.displayname,
        passwordHash: account.password
    });
}

function clearSession() {
    session = null;
    if (realtimeChannel) {
        supabase.removeChannel(realtimeChannel);
        realtimeChannel = null;
    }
    store.delete('SavedAccount');
}

async function restoreSession() {
    const saved = store.get('SavedAccount');
    if (!saved || !saved.username || !saved.passwordHash) return false;

    const account = await fetchAccount(saved.username);
    if (!account || account.is_banned) return false;

    // Пароль сменили в другом месте — нужен новый вход.
    if (!sameHash(account.password, saved.passwordHash)) return false;

    session = {
        uuid: account.uuid,
        username: saved.username,
        displayname: account.displayname
    };

    // Обновляем отображаемое имя, если оно изменилось.
    store.set('SavedAccount', {
        username: saved.username,
        displayname: account.displayname,
        passwordHash: account.password
    });

    return true;
}

/* ------------------------------------------------------------------ */
/* Окно                                                                */
/* ------------------------------------------------------------------ */

async function CreateClientWindow() {
    try {
        splash = new BrowserWindow({
            width: 300,
            height: 400,
            transparent: false,
            frame: false,
            alwaysOnTop: true,
            resizable: false,
            center: true,
            autoHideMenuBar: true
        });

        splash.loadURL(pathToFileURL(path.join(DirName, 'Src', 'Loading.html')).toString());

        win = new BrowserWindow({
            title: 'TapoChat',
            width: 1280,
            height: 720,
            minWidth: 720,
            minHeight: 480,
            autoHideMenuBar: true,
            show: false,
            webPreferences: {
                preload: path.join(DirName, 'Preload.cjs'),
                nodeIntegration: false,
                contextIsolation: true
            }
        });

        // Окно показываем только когда страница готова. Заставка живёт до этого момента.
        // Ссылки открываем в системном браузере, а не в новом окне Electron.
        win.webContents.setWindowOpenHandler(({ url }) => {
            if (/^https:\/\//i.test(url)) shell.openExternal(url);
            return { action: 'deny' };
        });

        win.once('ready-to-show', () => {
            if (!splash || splash.isDestroyed()) return;
            win.show();
            splash.destroy();
            splash = null;
        });

        win.on('closed', () => {
            win = null;
            if (realtimeChannel) {
                supabase.removeChannel(realtimeChannel);
                realtimeChannel = null;
            }
        });

        const restored = await restoreSession();

        if (!restored) {
            clearSession();
            loadPage(win, 'Login.html');
            return;
        }

        loadPage(win, 'Chat.html');
        EnableMessages();
    } catch (error) {
        console.log('Error:', error);
    }
}

app.on('ready', async () => {
    await CreateClientWindow();
    startUpdateChecker();
});
app.setAppUserModelId('TapoChat');

/* ------------------------------------------------------------------ */
/* Реальное время                                                      */
/* ------------------------------------------------------------------ */

function EnableMessages() {
    if (realtimeChannel) {
        supabase.removeChannel(realtimeChannel);
        realtimeChannel = null;
    }

    realtimeChannel = supabase.channel('tapo-chat', {
        config: {
            presence: { key: session ? session.uuid : 'anonymous' }
        }
    });

    realtimeChannel
        .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'messages' }, (payload) => {
            const msg = payload.new;
            sendToWindow('new-message-received', msg);

            const myName = session ? session.displayname : '';
            if (msg.author === myName) return;
            if (win && win.isFocused()) return;

            showNotification(`${msg.author}`, msg.text, () => {
                if (!win) return;
                if (win.isMinimized()) win.restore();
                win.focus();
            });
        })
        .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'messages' }, (payload) => {
            sendToWindow('message-edited', payload.new);
        })
        .on('postgres_changes', { event: 'DELETE', schema: 'public', table: 'messages' }, (payload) => {
            // Supabase отдаёт старую строку только если в таблице включён REPLICA IDENTITY FULL.
            const deletedUuid = payload.old ? payload.old.uuid : null;
            if (deletedUuid) {
                sendToWindow('message-deleted', deletedUuid);
            } else {
                // Если uuid нет, просим интерфейс перезагрузить историю.
                sendToWindow('messages-changed');
            }
        })
        .on('presence', { event: 'sync' }, () => {
            const state = realtimeChannel ? realtimeChannel.presenceState() : {};
            const names = [];
            Object.values(state).forEach((entries) => {
                entries.forEach((entry) => {
                    if (entry && entry.displayname) names.push(entry.displayname);
                });
            });
            sendToWindow('presence-update', names);
        })
        .on('broadcast', { event: 'typing' }, ({ payload }) => {
            sendToWindow('user-typing', payload);
        })
        .subscribe(async (status) => {
            if (status === 'SUBSCRIBED' && session) {
                await realtimeChannel.track({
                    uuid: session.uuid,
                    displayname: session.displayname
                });
            }
        });
}

function showNotification(title, body, onClick) {
    if (!Notification.isSupported()) return;

    if (currentNotification) {
        currentNotification.close();
        currentNotification = null;
    }

    currentNotification = new Notification({ title, body, silent: true });
    currentNotification.on('click', onClick);
    currentNotification.show();
}

/* ------------------------------------------------------------------ */
/* Вход и регистрация                                                  */
/* ------------------------------------------------------------------ */

async function QueryRegister(rawUsername, rawDisplayname, rawPassword) {
    const username = cleanName(rawUsername);
    const displayname = cleanName(rawDisplayname);
    const password = typeof rawPassword === 'string' ? rawPassword : '';

    if (!username || !displayname || !password) {
        return { success: false, error: 'Заполните все поля.' };
    }
    if (username.length < 3) {
        return { success: false, error: 'Логин должен быть не короче 3 символов.' };
    }
    if (password.length < MIN_PASSWORD_LENGTH) {
        return { success: false, error: `Пароль должен быть не короче ${MIN_PASSWORD_LENGTH} символов.` };
    }
    if (password.length > MAX_PASSWORD_LENGTH) {
        return { success: false, error: 'Пароль слишком длинный.' };
    }

    try {
        const passwordHash = hashPassword(password);

        const { data, error } = await supabase
            .from('users')
            .insert([{
                username: username,
                displayname: displayname,
                password: passwordHash,
                is_banned: false
            }])
            .select('uuid, password, displayname')
            .single();

        if (error) {
            console.error('Ошибка при создании пользователя:', error.message);
            if (error.code === '23505') {
                return { success: false, error: 'Этот логин уже занят.' };
            }
            return { success: false, error: 'Не удалось создать аккаунт.' };
        }

        rememberAccount({
            uuid: data.uuid,
            username: username,
            displayname: data.displayname,
            password: data.password
        });

        loadPage(win, 'Chat.html');
        EnableMessages();
        return { success: true };
    } catch (err) {
        console.error('Критическая ошибка регистрации:', err.message);
        return { success: false, error: 'Внутренняя ошибка приложения.' };
    }
}

async function QueryLogin(rawUsername, rawPassword) {
    const username = cleanName(rawUsername);
    const password = typeof rawPassword === 'string' ? rawPassword : '';

    if (!username || !password) {
        return { success: false, error: 'Введите логин и пароль.' };
    }

    try {
        const account = await fetchAccount(username);

        // Одинаковый ответ на неверный логин и неверный пароль.
        if (!account || !verifyPassword(password, account.password)) {
            return { success: false, error: 'Неверный логин или пароль.' };
        }

        if (account.is_banned) {
            return { success: false, error: 'Этот аккаунт заблокирован.' };
        }

        if (!account.displayname) {
            return { success: false, error: 'У аккаунта нет отображаемого имени.' };
        }

        // Плавный переход со старых хешей SHA-256 на scrypt.
        if (!isScryptHash(account.password)) {
            const upgraded = hashPassword(password);
            const { error: upgradeError } = await supabase
                .from('users')
                .update({ password: upgraded })
                .eq('uuid', account.uuid);

            if (!upgradeError) account.password = upgraded;
        }

        account.username = username;
        rememberAccount(account);

        loadPage(win, 'Chat.html');
        EnableMessages();
        return { success: true };
    } catch (err) {
        console.error('Ошибка входа:', err.message);
        return { success: false, error: 'Не удалось связаться с сервером.' };
    }
}

async function IsBanned(userUuid) {
    if (!userUuid) return true;

    const { data, error } = await supabase
        .from('users')
        .select('is_banned')
        .eq('uuid', userUuid)
        .maybeSingle();

    if (error || !data) return true;
    return data.is_banned === true;
}

async function QueryLogout() {
    clearSession();
    if (win) loadPage(win, 'Login.html');
}

/* ------------------------------------------------------------------ */
/* Сообщения                                                           */
/* ------------------------------------------------------------------ */

const MESSAGE_FIELDS = 'uuid, author, text, reply_uuid, timestamp';

async function InsertMessage(text, replyUuid) {
    if (!session) return { success: false, error: 'Вы не вошли в аккаунт.' };

    const safeReplyUuid = (typeof replyUuid === 'string' && replyUuid.trim() !== '') ? replyUuid.trim() : null;

    const { data, error } = await supabase
        .from('messages')
        .insert([{
            author: session.displayname,
            text: text,
            reply_uuid: safeReplyUuid
        }])
        .select(MESSAGE_FIELDS)
        .single();

    if (error) {
        console.log(`Ошибка отправки сообщения: ${error.message}`);
        return { success: false, error: 'Не удалось отправить сообщение.' };
    }

    return { success: true, message: data };
}

async function SendMessage(rawText, replyUuid) {
    const text = cleanMessage(rawText);
    if (!text) return { success: false, error: 'Сообщение пустое.' };
    return await InsertMessage(text, replyUuid);
}

async function LoadMessages(beforeTimestamp = null) {
    let query = supabase
        .from('messages')
        .select(MESSAGE_FIELDS)
        .order('timestamp', { ascending: false })
        .limit(PAGE_SIZE);

    if (beforeTimestamp) {
        query = query.lt('timestamp', beforeTimestamp);
    }

    const { data, error } = await query;
    if (error) {
        console.log(`Ошибка загрузки истории: ${error.message}`);
        return [];
    }

    return (data || []).reverse();
}

async function EditMessage(messageUuid, rawText) {
    if (!session) return { success: false, error: 'Вы не вошли в аккаунт.' };

    const text = cleanMessage(rawText);
    if (!text) return { success: false, error: 'Сообщение пустое.' };

    const { data: existing, error: fetchError } = await supabase
        .from('messages')
        .select('author')
        .eq('uuid', messageUuid)
        .maybeSingle();

    if (fetchError || !existing || existing.author !== session.displayname) {
        return { success: false, error: 'Это не ваше сообщение.' };
    }

    const { data, error } = await supabase
        .from('messages')
        .update({ text: text })
        .eq('uuid', messageUuid)
        .select(MESSAGE_FIELDS)
        .single();

    if (error) {
        return { success: false, error: 'Не удалось изменить сообщение.' };
    }

    return { success: true, message: data };
}

async function DeleteMessage(messageUuid) {
    if (!session) return { success: false, error: 'Вы не вошли в аккаунт.' };

    const { data: existing, error: fetchError } = await supabase
        .from('messages')
        .select('author')
        .eq('uuid', messageUuid)
        .maybeSingle();

    if (fetchError || !existing || existing.author !== session.displayname) {
        return { success: false, error: 'Это не ваше сообщение.' };
    }

    const { error } = await supabase
        .from('messages')
        .delete()
        .eq('uuid', messageUuid);

    if (error) {
        return { success: false, error: 'Не удалось удалить сообщение.' };
    }

    return { success: true };
}

async function UploadFile(payload) {
    if (!session) return { success: false, error: 'Вы не вошли в аккаунт.' };
    if (!payload || !payload.data) return { success: false, error: 'Файл не выбран.' };

    const buffer = Buffer.from(payload.data);
    if (buffer.length === 0) return { success: false, error: 'Файл пустой.' };
    if (buffer.length > MAX_FILE_SIZE) return { success: false, error: 'Файл больше 10 МБ.' };

    const safeName = String(payload.name || 'file')
        .replace(/[^a-zA-Z0-9._-]/g, '_')
        .slice(-80);
    const filePath = `${session.uuid}/${Date.now()}-${safeName}`;

    const { error: uploadError } = await supabase
        .storage
        .from(STORAGE_BUCKET)
        .upload(filePath, buffer, {
            contentType: payload.mime || 'application/octet-stream',
            upsert: false
        });

    if (uploadError) {
        console.log(`Ошибка загрузки файла: ${uploadError.message}`);
        return { success: false, error: 'Не удалось загрузить файл. Проверьте хранилище Supabase.' };
    }

    const { data: publicUrlData } = supabase
        .storage
        .from(STORAGE_BUCKET)
        .getPublicUrl(filePath);

    const url = publicUrlData ? publicUrlData.publicUrl : '';
    if (!url) return { success: false, error: 'Не удалось получить ссылку на файл.' };

    return await InsertMessage(url, null);
}

async function DownloadFile(fileUrl) {
    if (!session) return { success: false, error: 'Вы не вошли в аккаунт.' };

    const base = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
    const prefix = `${base}/storage/v1/object/public/`;

    // Разрешаем скачивать только файлы из нашего хранилища.
    if (!base || typeof fileUrl !== 'string' || !fileUrl.startsWith(prefix)) {
        return { success: false, error: 'Неверная ссылка на файл.' };
    }

    try {
        const response = await fetch(fileUrl);
        if (!response.ok) return { success: false, error: 'Не удалось скачать файл.' };

        const buffer = Buffer.from(await response.arrayBuffer());
        const rawName = decodeURIComponent(fileUrl.split('?')[0].split('/').pop() || 'file');
        const fileName = rawName.replace(/^\d+-/, '') || 'file';

        const { canceled, filePath } = await dialog.showSaveDialog(win, {
            title: 'Сохранить файл',
            defaultPath: path.join(app.getPath('downloads'), fileName)
        });

        if (canceled || !filePath) return { success: false, canceled: true };

        await fs.promises.writeFile(filePath, buffer);
        return { success: true, filePath };
    } catch (err) {
        console.log(`Ошибка скачивания файла: ${err.message}`);
        return { success: false, error: 'Не удалось сохранить файл.' };
    }
}

/* ------------------------------------------------------------------ */
/* Обновления                                                          */
/* ------------------------------------------------------------------ */

function startUpdateChecker() {
    let notifiedVersion = null;

    const check = async () => {
        try {
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 15000);

            const apiUrl = `https://api.github.com/repos/Nothing-Byte228/TapoChat/contents/package.json?v=${Date.now()}`;

            const response = await fetch(apiUrl, {
                headers: {
                    'User-Agent': 'TapoChat-App',
                    'Accept': 'application/vnd.github.v3+json'
                },
                signal: controller.signal
            });

            clearTimeout(timeoutId);

            if (!response.ok) return;
            const apiData = await response.json();

            if (!apiData.content || apiData.encoding !== 'base64') return;

            const remotePkg = JSON.parse(Buffer.from(apiData.content, 'base64').toString('utf8'));

            const localPkgPath = path.join(DirName, 'package.json');
            if (!fs.existsSync(localPkgPath)) return;
            const localPkg = JSON.parse(fs.readFileSync(localPkgPath, 'utf8'));

            if (remotePkg.version !== localPkg.version && notifiedVersion !== remotePkg.version) {
                notifiedVersion = remotePkg.version;
                sendToWindow('update-available', remotePkg.version);
            }
        } catch (err) {
            if (err.name === 'AbortError') {
                console.log('Проверка обновлений: превышено время ожидания.');
            } else {
                console.log(`Проверка обновлений пропущена: ${err.message}`);
            }
        }
    };

    setTimeout(check, 5000);
    setInterval(check, UPDATE_CHECK_INTERVAL);
}

function runUpdater() {
    if (!session) return;

    const scriptPath = path.join(DirName, 'update.ps1');
    if (!fs.existsSync(scriptPath)) return;

    exec(`powershell -ExecutionPolicy Bypass -File "${scriptPath}"`, (error) => {
        if (error) console.error(`Ошибка запуска обновлятора: ${error}`);
    });

    setTimeout(() => app.quit(), 1000);
}

/* ------------------------------------------------------------------ */
/* IPC                                                                 */
/* ------------------------------------------------------------------ */

handle('query-login', async (event, username, password) => await QueryLogin(username, password));
handle('query-register', async (event, username, displayname, password) => await QueryRegister(username, displayname, password));
handle('query-logout', async () => { await QueryLogout(); return { success: true }; });

handle('check-current-ban-status', async () => {
    if (!session) {
        clearSession();
        if (win) loadPage(win, 'Login.html');
        return true;
    }

    const banned = await IsBanned(session.uuid);
    if (banned) {
        clearSession();
        if (win) loadPage(win, 'Login.html');
        return true;
    }

    return false;
});

handle('get-displayname', async () => session ? session.displayname : '');
handle('get-profile', async () => session ? { uuid: session.uuid, username: session.username, displayname: session.displayname } : null);

handle('load-all-messages', async () => await LoadMessages(null));
handle('load-older-messages', async (event, beforeTimestamp) => await LoadMessages(beforeTimestamp));
handle('send-message', async (event, text, replyUuid) => await SendMessage(text, replyUuid));
handle('edit-message', async (event, uuid, text) => await EditMessage(uuid, text));
handle('delete-message', async (event, uuid) => await DeleteMessage(uuid));
handle('upload-file', async (event, payload) => await UploadFile(payload));
handle('download-file', async (event, url) => await DownloadFile(url));

handle('send-typing', async () => {
    if (!realtimeChannel || !session) return { success: false };
    await realtimeChannel.send({
        type: 'broadcast',
        event: 'typing',
        payload: { author: session.displayname }
    });
    return { success: true };
});

handle('run-updater', async () => {
    runUpdater();
    return { success: true };
});
