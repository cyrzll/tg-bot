process.env.NTBA_FIX_619 = '1';
process.env.NTBA_FIX_350 = '1';
process.env.NTBA_FIX_319 = '1';
const TelegramBot = require('node-telegram-bot-api');
const { downloadTiktokVideo } = require('./utils/tiktok');
const fs = require('fs-extra');
const path = require('path');
require('dotenv').config();
const ffmpeg = require('fluent-ffmpeg');
const ffmpegPath = require('ffmpeg-static');
const ffprobePath = require('ffprobe-static').path;

// Set ffmpeg paths
ffmpeg.setFfmpegPath(ffmpegPath);
ffmpeg.setFfprobePath(ffprobePath);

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
            const filePath = media.filePath;
            tempFilesToClean.push(filePath);

            // Check File Size (50MB Limit for Telegram API)
            const stats = await fs.stat(filePath);
            const sizeInMB = stats.size / (1024 * 1024);

            if (sizeInMB > 50) {
                await bot.sendMessage(chatId, `${texts[lang].file_too_large}`);
                bot.deleteMessage(chatId, statusMsg.message_id).catch(() => { });
                for (const f of tempFilesToClean) await fs.remove(f).catch(() => { });
                return;
            }

            // 1. Compress & format video (smaller size, HD quality, yuv420p & faststart)
            const processedPath = path.join(tempDir, `processed_${path.basename(filePath)}`);
            tempFilesToClean.push(processedPath);

            await new Promise((resolve) => {
                ffmpeg(filePath)
                    .outputOptions([
                        '-c:v libx264',
                        '-crf 23',             // High visual HD quality with smaller bitrate
                        '-preset superfast',   // Fast processing
                        '-pix_fmt yuv420p',    // Standard color format for Telegram video previews
                        '-c:a aac',
                        '-b:a 128k',
                        '-movflags +faststart' // Move moov atom to front for streaming
                    ])
                    .on('end', resolve)
                    .on('error', (err) => {
                        console.warn('FFmpeg compression warning, using original file:', err.message);
                        resolve();
                    })
                    .save(processedPath);
            });

            const finalVideoPath = (await fs.pathExists(processedPath)) ? processedPath : filePath;

            // 2. Extract JPEG thumbnail cover for Telegram preview
            const thumbName = `thumb_${Date.now()}_${Math.random().toString(36).substring(7)}.jpg`;
            const thumbPath = path.join(tempDir, thumbName);

            await new Promise((resolve) => {
                ffmpeg(finalVideoPath)
                    .screenshots({
                        timestamps: ['1'],
                        filename: thumbName,
                        folder: tempDir
                    })
                    .on('end', resolve)
                    .on('error', (err) => {
                        console.warn('Failed to generate thumbnail screenshot:', err.message);
                        resolve();
                    });
            });

            const hasThumb = await fs.pathExists(thumbPath);
            if (hasThumb) {
                tempFilesToClean.push(thumbPath);
            }

            // 3. Extract video metadata (width, height, duration) using ffprobe
            const getVideoMetadata = (file) => new Promise((resolve) => {
                ffmpeg.ffprobe(file, (err, metadata) => {
                    if (err || !metadata) return resolve({ width: undefined, height: undefined, duration: undefined });
                    const stream = metadata.streams.find(s => s.codec_type === 'video');
                    const duration = metadata.format?.duration ? Math.round(metadata.format.duration) : undefined;
                    resolve({
                        width: stream?.width,
                        height: stream?.height,
                        duration: duration
                    });
                });
            });

            const { width, height, duration } = await getVideoMetadata(finalVideoPath);

            // 4. Send video to Telegram with explicit thumbnail preview & metadata
            const sendOptions = {
                caption: texts[lang].success,
                supports_streaming: true,
                width: width,
                height: height,
                duration: duration
            };

            if (hasThumb) {
                sendOptions.thumb = thumbPath;
            }

            await bot.sendVideo(chatId, finalVideoPath, sendOptions);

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
