const TelegramBot = require('node-telegram-bot-api');
const { Downloader } = require('@tobyg74/tiktok-api-dl');
const axios = require('axios');
const fs = require('fs-extra');
const path = require('path');
require('dotenv').config();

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

bot.on('message', async (msg) => {
    const chatId = msg.chat.id;
    const text = msg.text;

    if (!text || text.startsWith('/')) return;

    // Simple TikTok link regex
    const tiktokRegex = /https?:\/\/(www\.|v[tm]\.)?tiktok\.com\/[\w\d\/@?=&.-]+/i;
    if (tiktokRegex.test(text)) {
        // Run the download process without awaiting it to allow other messages to be processed concurrently
        processTikTokDownload(chatId, text);
    }
});

async function processTikTokDownload(chatId, url) {
    let userData = await loadData(userDataPath);
    let user = userData.find(u => u.id === chatId);
    const lang = user ? user.lang : 'en';

    let filePath = '';
    try {
        // 1. Get Video / Image Data
        const result = await Downloader(url, { version: 'v3' });
        if (result.status !== 'success' || !result.result) {
            throw new Error(result.message || 'Download failed');
        }

        const data = result.result;
        
        // 2. Send loading message based on type
        const loadingText = data.type === 'image' ? texts[lang].downloading_photo : texts[lang].downloading;
        statusMsg = await bot.sendMessage(chatId, loadingText);

        let videoUrl = '';
        let imageUrls = [];

        if (data.type === 'video') {
            videoUrl = data.videoHD || data.videoWatermark || '';
        } else if (data.type === 'image') {
            imageUrls = data.images || [];
        }

        if (!videoUrl && imageUrls.length === 0) throw new Error('No media found');

        if (videoUrl) {
            // --- VIDEO HANDLING ---
            // 2. Check File Size (50MB Limit)
            let head = await axios.head(videoUrl);
            let sizeInBytes = head.headers['content-length'];
            let sizeInMB = sizeInBytes / (1024 * 1024);

            // Fallback to non-HD if HD is too large
            if (sizeInMB > 50 && data.videoWatermark && videoUrl !== data.videoWatermark) {
                console.log(`HD video too large (${sizeInMB.toFixed(2)}MB), trying non-HD...`);
                videoUrl = data.videoWatermark;
                head = await axios.head(videoUrl);
                sizeInBytes = head.headers['content-length'];
                sizeInMB = sizeInBytes / (1024 * 1024);
            }

            if (sizeInMB > 50) {
                // Inform user it's too large and provide direct link
                await bot.sendMessage(chatId, `${texts[lang].file_too_large}\n\nDownload Link: ${videoUrl}`);
                bot.deleteMessage(chatId, statusMsg.message_id).catch(() => {});
                return;
            }

            // 3. Download the video using a Promise to ensure proper completion
            const fileName = `tiktok_${chatId}_${Date.now()}.mp4`;
            filePath = path.join(tempDir, fileName);

            const response = await axios({
                method: 'get',
                url: videoUrl,
                responseType: 'stream'
            });

            await new Promise((resolve, reject) => {
                const writer = fs.createWriteStream(filePath);
                response.data.pipe(writer);
                writer.on('finish', resolve);
                writer.on('error', reject);
            });

            // 4. Send video and cleanup
            await bot.sendVideo(chatId, filePath, {
                caption: texts[lang].success
            });
        } else {
            // --- IMAGE SLIDE HANDLING ---
            const mediaGroup = [];
            const tempFiles = [];

            // Telegram sendMediaGroup limit is 10 photos
            const imagesToDownload = imageUrls.slice(0, 10);

            for (let i = 0; i < imagesToDownload.length; i++) {
                const imgUrl = imagesToDownload[i];
                const imgName = `tiktok_${chatId}_${Date.now()}_${i}.jpg`;
                const imgPath = path.join(tempDir, imgName);

                const response = await axios({
                    method: 'get',
                    url: imgUrl,
                    responseType: 'stream'
                });

                await new Promise((resolve, reject) => {
                    const writer = fs.createWriteStream(imgPath);
                    response.data.pipe(writer);
                    writer.on('finish', resolve);
                    writer.on('error', reject);
                });

                tempFiles.push(imgPath);
                mediaGroup.push({
                    type: 'photo',
                    media: imgPath,
                    caption: i === 0 ? texts[lang].success : '' // Add caption only to the first photo
                });
            }

            await bot.sendMediaGroup(chatId, mediaGroup);

            // Cleanup all image files
            for (const file of tempFiles) {
                await fs.remove(file).catch(() => {});
            }
        }

        // Final Cleanup
        bot.deleteMessage(chatId, statusMsg.message_id).catch(() => {});
        if (filePath) await fs.remove(filePath).catch(() => {});

    } catch (err) {
        console.error('Download Process Error:', err.message);
        bot.sendMessage(chatId, `${texts[lang].error}\nDetails: ${err.message}`);
        if (statusMsg) bot.deleteMessage(chatId, statusMsg.message_id).catch(() => {});
        if (filePath) await fs.remove(filePath).catch(() => {});
    }
}


console.log('Bot is running...');
