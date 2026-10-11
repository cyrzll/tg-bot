process.env.NTBA_FIX_619 = '1';
process.env.NTBA_FIX_350 = '1';
process.env.NTBA_FIX_319 = '1';
const TelegramBot = require('node-telegram-bot-api');
const { downloadTiktokVideo } = require('./utils/tiktok');
const fs = require('fs-extra');
const path = require('path');
require('dotenv').config();
const { exec } = require('child_process');

// Detect available ffmpeg binary cross-platform
let ffmpegBinaryPath = null;
try {
    const installer = require('@ffmpeg-installer/ffmpeg');
    if (installer && installer.path && fs.existsSync(installer.path)) {
        ffmpegBinaryPath = installer.path;
    }
} catch (_) {}

if (!ffmpegBinaryPath) {
    try {
        const whichOut = require('child_process').execSync('which ffmpeg', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
        if (whichOut && fs.existsSync(whichOut)) {
            ffmpegBinaryPath = whichOut;
        }
    } catch (_) {}
}

if (ffmpegBinaryPath) {
    try {
        ffmpeg.setFfmpegPath(ffmpegBinaryPath);
    } catch (_) {}
}

// Helper to extract exact original video metadata (width, height, duration, codec)
const getVideoMetadata = (filePath) => new Promise((resolve) => {
    if (!filePath || !fs.existsSync(filePath)) return resolve({});

    // 1. Pure JS MP4 box parser (super fast, <1ms, 0% CPU, no external binary needed)
    try {
        const fd = fs.openSync(filePath, 'r');
        const buffer = Buffer.alloc(128 * 1024);
        const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, 0);
        fs.closeSync(fd);

        let width, height, duration, codec;

        const mvhdIdx = buffer.indexOf(Buffer.from('mvhd'));
        if (mvhdIdx !== -1 && mvhdIdx + 36 <= bytesRead) {
            const version = buffer.readUInt8(mvhdIdx + 4);
            let timescale, dur;
            if (version === 1) {
                timescale = buffer.readUInt32BE(mvhdIdx + 28);
                dur = Number(buffer.readBigUInt64BE(mvhdIdx + 32));
            } else {
                timescale = buffer.readUInt32BE(mvhdIdx + 16);
                dur = buffer.readUInt32BE(mvhdIdx + 20);
            }
            if (timescale > 0) {
                duration = Math.round(dur / timescale);
            }
        }

        let offset = 0;
        while (offset < bytesRead - 4) {
            const tkhdIdx = buffer.indexOf(Buffer.from('tkhd'), offset);
            if (tkhdIdx === -1) break;
            const boxSize = tkhdIdx >= 4 ? buffer.readUInt32BE(tkhdIdx - 4) : 92;
            const boxEnd = tkhdIdx - 4 + boxSize;
            if (boxEnd <= bytesRead) {
                const w = buffer.readUInt16BE(boxEnd - 8);
                const h = buffer.readUInt16BE(boxEnd - 4);
                if (w > 0 && h > 0) {
                    width = w;
                    height = h;
                    break;
                }
            }
            offset = tkhdIdx + 4;
        }

        offset = 0;
        while (offset < bytesRead - 4) {
            const stsdIdx = buffer.indexOf(Buffer.from('stsd'), offset);
            if (stsdIdx === -1) break;
            const c = buffer.toString('utf8', stsdIdx + 16, stsdIdx + 20);
            if (['avc1', 'hvc1', 'hev1', 'vp09', 'av01'].includes(c)) {
                codec = c;
                break;
            }
            offset = stsdIdx + 4;
        }

        if (width && height && duration && codec) {
            return resolve({ width, height, duration, codec });
        }
    } catch (_) {}

    // 2. High-precision ffmpeg fallback (handles moov at end of file, rotated videos, etc.)
    if (ffmpegBinaryPath) {
        exec(`"${ffmpegBinaryPath}" -i "${filePath}"`, (err, stdout, stderr) => {
            const out = stderr || '';
            const resMatch = out.match(/Video:.*?,.*?(\d{2,5})x(\d{2,5})/);
            const durMatch = out.match(/Duration: (\d{2}):(\d{2}):(\d{2}\.\d+)/);
            const codecMatch = out.match(/Video: ([a-zA-Z0-9]+)/);

            let width, height, duration, codec;
            if (resMatch) {
                width = parseInt(resMatch[1], 10);
                height = parseInt(resMatch[2], 10);
            }
            if (durMatch) {
                duration = Math.round(parseFloat(durMatch[1]) * 3600 + parseFloat(durMatch[2]) * 60 + parseFloat(durMatch[3]));
            }
            if (codecMatch) {
                const c = codecMatch[1].toLowerCase();
                if (c.includes('h264')) codec = 'avc1';
                else if (c.includes('hevc') || c.includes('h265')) codec = 'hvc1';
                else codec = c;
            }
            resolve({ width, height, duration, codec });
        });
    } else {
        resolve({});
    }
});

/**
 * Generates an exact video thumbnail directly from the actual video frame:
 * - Scaled to max 320px while preserving 100% exact aspect ratio (per Telegram Bot API specs)
 * - Guarantees the thumbnail and video have identical aspect ratio, preventing any stretching/gepeng.
 */
async function generateVideoThumbnail(videoPath, tempDir) {
    if (!ffmpegBinaryPath || !fs.existsSync(videoPath)) return null;
    const thumbPath = path.join(tempDir, `thumb_${Date.now()}_${Math.random().toString(36).substring(7)}.jpg`);
    const vf = "scale='if(gt(a,1),min(320,iw),-2)':'if(gt(a,1),-2,min(320,ih))'";
    return new Promise((resolve) => {
        const cmd = `"${ffmpegBinaryPath}" -y -ss 00:00:00.5 -i "${videoPath}" -vf "${vf}" -vframes 1 -q:v 2 "${thumbPath}"`;
        exec(cmd, { timeout: 10000 }, (err) => {
            if (err || !fs.existsSync(thumbPath)) {
                return resolve(null);
            }
            resolve(thumbPath);
        });
    });
}

/**
 * Optimizes video for Telegram:
 * - If video is HEVC (hvc1/hev1), converts video stream to H.264 (avc1) using ultrafast preset
 *   with 2-second keyframes and faststart, eliminating Telegram player FPS drops while preserving Full HD quality.
 * - If already H.264 (avc1), leaves it untouched (0% CPU).
 */
async function optimizeVideoForTelegram(inputPath, meta) {
    if (!ffmpegBinaryPath || !fs.existsSync(inputPath)) return inputPath;

    const isHEVC = meta?.codec === 'hvc1' || meta?.codec === 'hev1' || meta?.codec === 'hevc';
    if (!isHEVC) {
        return inputPath;
    }

    const tempDir = path.dirname(inputPath);
    const outputPath = path.join(tempDir, `opt_${path.basename(inputPath)}`);

    console.log(`[Video Optimizer] Optimizing HEVC to H.264 HD for smooth Telegram playback (no FPS drop)...`);
    return new Promise((resolve) => {
        const cmd = `"${ffmpegBinaryPath}" -y -i "${inputPath}" -c:v libx264 -preset ultrafast -crf 22 -g 60 -keyint_min 30 -pix_fmt yuv420p -c:a copy -movflags +faststart "${outputPath}"`;
        exec(cmd, { timeout: 45000 }, (err) => {
            if (err || !fs.existsSync(outputPath)) {
                console.warn('[Video Optimizer] Optimization warning:', err?.message || 'Output missing, fallback to original');
                return resolve(inputPath);
            }
            console.log(`[Video Optimizer] Optimization complete: ${outputPath}`);
            resolve(outputPath);
        });
    });
}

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

            // Extract EXACT native video dimensions (width, height, duration, codec)
            let meta = await getVideoMetadata(media.filePath);

            // If the video is HEVC (which causes Telegram player FPS drops/stuttering), optimize to smooth H.264 HD
            let sendFilePath = media.filePath;
            if (meta.codec === 'hvc1' || meta.codec === 'hev1' || meta.codec === 'hevc') {
                const optPath = await optimizeVideoForTelegram(media.filePath, meta);
                if (optPath !== media.filePath) {
                    sendFilePath = optPath;
                    tempFilesToClean.push(optPath);
                    const optMeta = await getVideoMetadata(optPath);
                    if (optMeta.width && optMeta.height) meta = optMeta;
                }
            }

            // Generate exact video thumbnail directly from the actual video frame (guarantees 100% matching aspect ratio, no gepeng!)
            const extractedThumb = await generateVideoThumbnail(sendFilePath, tempDir);
            if (extractedThumb) {
                tempFilesToClean.push(extractedThumb);
            }

            const videoOptions = {
                caption: texts[lang].success,
                supports_streaming: true
            };

            if (media.hdUrl) {
                videoOptions.reply_markup = {
                    inline_keyboard: [
                        [
                            { text: '🎬 Unduh Full HD Master (1080p)', url: media.hdUrl }
                        ]
                    ]
                };
            }

            const finalWidth = meta.width || media.width;
            const finalHeight = meta.height || media.height;
            if (finalWidth && finalHeight) {
                videoOptions.width = finalWidth;
                videoOptions.height = finalHeight;
            }
            if (meta.duration || media.duration) {
                videoOptions.duration = meta.duration || media.duration;
            }

            if (extractedThumb) {
                videoOptions.thumb = extractedThumb;
            }

            // Check file size limit (50MB Telegram bot limit)
            const stats = await fs.stat(sendFilePath);
            const sizeInMB = stats.size / (1024 * 1024);

            if (sizeInMB > 50) {
                await bot.sendMessage(chatId, `${texts[lang].file_too_large}`);
                bot.deleteMessage(chatId, statusMsg.message_id).catch(() => { });
                for (const f of tempFilesToClean) await fs.remove(f).catch(() => { });
                return;
            }

            // Send smooth HD video directly to Telegram
            await bot.sendVideo(chatId, sendFilePath, videoOptions);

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
