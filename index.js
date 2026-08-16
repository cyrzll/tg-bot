process.env.NTBA_FIX_619 = '1';
process.env.NTBA_FIX_350 = '1';
process.env.NTBA_FIX_319 = '1';
const TelegramBot = require('node-telegram-bot-api');
const { downloadTiktokVideo } = require('./utils/tiktok');
const fs = require('fs-extra');
const path = require('path');
require('dotenv').config();
const ffmpeg = require('fluent-ffmpeg');
const ffprobePath = require('ffprobe-static').path;
ffmpeg.setFfprobePath(ffprobePath);

// Helper to extract exact original video metadata (width, height, duration) without re-encoding
const getVideoMetadata = (filePath) => new Promise((resolve) => {
    if (!filePath || !fs.existsSync(filePath)) return resolve({});
    ffmpeg.ffprobe(filePath, (err, metadata) => {
        if (err || !metadata) return resolve({});
        const videoStream = metadata.streams ? metadata.streams.find(s => s.codec_type === 'video') : null;
        const duration = metadata.format?.duration ? Math.round(metadata.format.duration) : undefined;
        resolve({
            width: videoStream?.width,
            height: videoStream?.height,
            duration: duration
        });
    });
});

const token = process.env.BOT_TOKEN;
const bot = new TelegramBot(token, { polling: true });

const userDataPath = path.join(__dirname, 'user', 'userData.json');
const textPath = path.join(__dirname, 'chat', 'text.json');
const tempDir = path.join(__dirname, 'temp');

// Ensure temp directory exists
fs.ensureDirSync(tempDir);

// Helper to load data (async)
const loadData = async (filePath) => {
    try {
        if (!(await fs.pathExists(filePath))) return filePath.endsWith('userData.json') ? [] : {};
        return await fs.readJson(filePath);
    } catch (err) {
        return filePath.endsWith('userData.json') ? [] : {};
    }
};

// Helper to save data (async)
const saveData = async (filePath, data) => {
    await fs.writeJson(filePath, data, { spaces: 4 });
};

let texts = {};
(async () => {
    texts = await loadData(textPath);
})();

bot.onText(/\/start/, async (msg) => {
    const chatId = msg.chat.id;
    let userData = await loadData(userDataPath);
    let user = userData.find(u => u.id === chatId);

    if (!user) {
        const opts = {
            reply_markup: {
                inline_keyboard: [
                    [
                        { text: 'Bahasa Indonesia 🇮🇩', callback_data: 'lang_id' },
                        { text: 'English 🇺🇸', callback_data: 'lang_en' }
                    ]
                ]
            }
        };
        bot.sendMessage(chatId, "Please choose your language / Silakan pilih bahasa Anda:", opts);
    } else {
        const lang = user.lang || 'en';
        bot.sendMessage(chatId, texts[lang].welcome);
    }
});

bot.on('callback_query', async (callbackQuery) => {
    const msg = callbackQuery.message;
    const chatId = msg.chat.id;
    const data = callbackQuery.data;

    if (data.startsWith('lang_')) {
        const langCode = data.split('_')[1];
        let userData = await loadData(userDataPath);
        let userIndex = userData.findIndex(u => u.id === chatId);

        if (userIndex !== -1) {
            userData[userIndex].lang = langCode;
        } else {
            userData.push({ id: chatId, lang: langCode });
        }

        await saveData(userDataPath, userData);

        bot.answerCallbackQuery(callbackQuery.id);
        bot.editMessageText(texts[langCode].welcome, {
            chat_id: chatId,
            message_id: msg.message_id
        });
    }
});

bot.on('text', async (msg) => {
    const chatId = msg.chat.id;
    const text = msg.text;

    if (!text || text.startsWith('/')) return;

    // Simple TikTok link regex
    const tiktokRegex = /https?:\/\/(www\.|v[tm]\.)?tiktok\.com\/[\w\d\/@?=&.-]+/i;
    if (tiktokRegex.test(text)) {
        // Run the download process without awaiting it to allow other messages to be processed concurrently
        processTikTokDownload(msg);
    }
});

async function processTikTokDownload(msg) {
    const chatId = msg.chat.id;
    const userMessageId = msg.message_id;
    const url = msg.text;

    let userData = await loadData(userDataPath);
    let user = userData.find(u => u.id === chatId);
    const lang = user ? user.lang : 'en';

    let statusMsg;
    const tempFilesToClean = [];

    try {
        // Add initial reaction (Downloading)
        const tryInitialReact = async (emoji) => {
            try {
                await bot.setMessageReaction(chatId, userMessageId, {
                    reaction: [{ type: 'emoji', emoji: emoji }],
                    is_big: false
                });
                return true;
            } catch (err) {
                if (err.response?.body?.description?.includes('REACTION_INVALID')) {
                    return false;
                }
                throw err;
            }
        };

        try {
            const success = await tryInitialReact('⏳');
            if (!success) await tryInitialReact('⚡');
        } catch (reactErr) {
            console.error('Failed to set initial reaction:', reactErr.response?.body?.description || reactErr.message);
        }

        // Send status message
        statusMsg = await bot.sendMessage(chatId, texts[lang].downloading);

        // Download TikTok content via utils/tiktok.js
        const media = await downloadTiktokVideo(url);

        if (media.type === 'video') {
            if (media.filePath) tempFilesToClean.push(media.filePath);

            // Extract EXACT native video dimensions (width, height, duration) without re-encoding to preserve original aspect ratio
            const meta = await getVideoMetadata(media.filePath);

            const videoOptions = {
                caption: texts[lang].success,
                supports_streaming: true
            };

            if (meta.width && meta.height) {
                videoOptions.width = meta.width;
                videoOptions.height = meta.height;
            }
            if (meta.duration) {
                videoOptions.duration = meta.duration;
            }

            let sentSuccess = false;

            // 1. Send directly via HD URL string with exact original aspect ratio (Instant! 0% VPS CPU & 0 MB Disk I/O)
            if (media.videoUrl) {
                try {
                    await bot.sendVideo(chatId, media.videoUrl, videoOptions);
                    sentSuccess = true;
                } catch (urlErr) {
                    console.warn('[TikTok Bot] Direct URL send failed, falling back to local file upload:', urlErr.message);
                }
            }

            // 2. Fallback: Send downloaded local video file directly with exact original aspect ratio
            if (!sentSuccess && media.filePath) {
                const stats = await fs.stat(media.filePath);
                const sizeInMB = stats.size / (1024 * 1024);

                if (sizeInMB > 50) {
                    await bot.sendMessage(chatId, `${texts[lang].file_too_large}`);
                    bot.deleteMessage(chatId, statusMsg.message_id).catch(() => { });
                    for (const f of tempFilesToClean) await fs.remove(f).catch(() => { });
                    return;
                }

                await bot.sendVideo(chatId, media.filePath, videoOptions);
            }

        } else if (media.type === 'image') {
            if (media.filePaths) tempFilesToClean.push(...media.filePaths);

            const mediaGroup = media.filePaths.map((imgPath, i) => ({
                type: 'photo',
                media: imgPath,
                caption: i === 0 ? texts[lang].success : ''
            }));

            await bot.sendMediaGroup(chatId, mediaGroup);
        }

        // Final Cleanup
        bot.deleteMessage(chatId, statusMsg.message_id).catch(() => { });
        for (const f of tempFilesToClean) {
            await fs.remove(f).catch(() => { });
        }

        // Add final reaction (Finished)
        const tryReact = async (emoji) => {
            try {
                await bot.setMessageReaction(chatId, userMessageId, {
                    reaction: [{ type: 'emoji', emoji: emoji }],
                    is_big: false
                });
                return true;
            } catch (err) {
                if (err.response?.body?.description?.includes('REACTION_INVALID')) {
                    return false;
                }
                throw err;
            }
        };

        try {
            const success = await tryReact('✅');
            if (!success) await tryReact('👍');
        } catch (reactErr) {
            console.error('Failed to set final reaction:', reactErr.response?.body?.description || reactErr.message);
        }

    } catch (err) {
        console.error('Download Process Error:', err.message);
        bot.sendMessage(chatId, `${texts[lang].error}\nDetails: ${err.message}`);
        if (statusMsg) bot.deleteMessage(chatId, statusMsg.message_id).catch(() => { });
        for (const f of tempFilesToClean) await fs.remove(f).catch(() => { });
    }
}


bot.on('polling_error', (error) => {
    console.error('Polling Error:', error.code, error.message);
});

console.log('Bot is running...');
