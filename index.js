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

// Helper to load data
const loadData = (filePath) => {
    try {
        if (!fs.existsSync(filePath)) return filePath.endsWith('userData.json') ? [] : {};
        return fs.readJsonSync(filePath);
    } catch (err) {
        return filePath.endsWith('userData.json') ? [] : {};
    }
};

// Helper to save data
const saveData = (filePath, data) => {
    fs.writeJsonSync(filePath, data, { spaces: 4 });
};

const texts = loadData(textPath);

bot.onText(/\/start/, (msg) => {
    const chatId = msg.chat.id;
    let userData = loadData(userDataPath);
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

bot.on('callback_query', (callbackQuery) => {
    const msg = callbackQuery.message;
    const chatId = msg.chat.id;
    const data = callbackQuery.data;

    if (data.startsWith('lang_')) {
        const langCode = data.split('_')[1];
        let userData = loadData(userDataPath);
        let userIndex = userData.findIndex(u => u.id === chatId);

        if (userIndex !== -1) {
            userData[userIndex].lang = langCode;
        } else {
            userData.push({ id: chatId, lang: langCode });
        }

        saveData(userDataPath, userData);
        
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
        let userData = loadData(userDataPath);
        let user = userData.find(u => u.id === chatId);
        const lang = user ? user.lang : 'en';

        const statusMsg = await bot.sendMessage(chatId, texts[lang].downloading);

        try {
            // Using v3 for HD video support
            const result = await Downloader(text, { version: 'v3' });
            
            if (result.status !== 'success' || !result.result) {
                throw new Error(result.message || 'Download failed');
            }

            const data = result.result;
            let videoUrl = '';

            if (data.type === 'video') {
                videoUrl = data.videoHD || data.videoWatermark || '';
            } else if (data.type === 'image') {
                throw new Error('This is a photo slide, not a video.');
            }

            if (!videoUrl) throw new Error('Video URL not found');

            const fileName = `tiktok_${chatId}_${Date.now()}.mp4`;
            const filePath = path.join(tempDir, fileName);

            // Download the video
            const response = await axios({
                method: 'get',
                url: videoUrl,
                responseType: 'stream'
            });

            const writer = fs.createWriteStream(filePath);
            response.data.pipe(writer);

            writer.on('finish', async () => {
                try {
                    await bot.sendVideo(chatId, filePath, {
                        caption: texts[lang].success
                    });
                    // Delete the "Downloading..." message
                    bot.deleteMessage(chatId, statusMsg.message_id).catch(() => {});
                    // Delete the file after sending
                    fs.remove(filePath).catch(err => console.error('Error deleting file:', err));
                } catch (sendErr) {
                    console.error('Error sending video:', sendErr);
                    bot.sendMessage(chatId, texts[lang].error);
                    bot.deleteMessage(chatId, statusMsg.message_id).catch(() => {});
                    fs.remove(filePath).catch(err => console.error('Error deleting file:', err));
                }
            });

            writer.on('error', (err) => {
                console.error('Writer error:', err);
                bot.sendMessage(chatId, texts[lang].error);
                bot.deleteMessage(chatId, statusMsg.message_id).catch(() => {});
                fs.remove(filePath).catch(err => console.error('Error deleting file:', err));
            });

        } catch (err) {
            console.error('DL Error:', err.message);
            bot.sendMessage(chatId, texts[lang].error);
            bot.deleteMessage(chatId, statusMsg.message_id).catch(() => {});
        }
    }
});


console.log('Bot is running...');
