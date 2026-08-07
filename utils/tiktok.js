const fs = require('fs');
const path = require('path');
const { Downloader } = require('@tobyg74/tiktok-api-dl');

/**
 * Downloads a TikTok video (HD) or photo slideshow using @tobyg74/tiktok-api-dl.
 * @param {string} tiktokUrl - The TikTok URL to download
 * @returns {Promise<{ type: 'video'|'image', filePath?: string, filePaths?: string[], videoUrl?: string, title: string }>}
 */
async function downloadTiktokVideo(tiktokUrl) {
    try {
        console.log(`[TikTok Downloader] Fetching data with @tobyg74/tiktok-api-dl for: ${tiktokUrl}`);

        const result = await Downloader(tiktokUrl, { version: 'v3' });

        if (result.status !== 'success' || !result.result) {
            throw new Error(result.message || 'Failed to fetch TikTok media with downloader.');
        }

        const data = result.result;
        const title = data.desc || data.title || 'TikTok Media';

        // Ensure temporary media directory exists
        const tempDir = path.join(process.cwd(), 'temp');
        if (!fs.existsSync(tempDir)) {
            fs.mkdirSync(tempDir, { recursive: true });
        }

        // Handle Photo / Image Slideshow if present
        if (data.type === 'image' || (Array.isArray(data.images) && data.images.length > 0)) {
            const imageUrls = data.images || [];
            const imagesToDownload = imageUrls.slice(0, 10);
            const filePaths = [];

            for (let i = 0; i < imagesToDownload.length; i++) {
                const imgUrl = imagesToDownload[i];
                const imgResponse = await fetch(imgUrl);
                if (!imgResponse.ok) continue;

                const imgBuffer = Buffer.from(await imgResponse.arrayBuffer());
                const imgPath = path.join(tempDir, `tiktok_${Date.now()}_${i}_${Math.random().toString(36).substring(7)}.jpg`);
                await fs.promises.writeFile(imgPath, imgBuffer);
                filePaths.push(imgPath);
            }

            if (filePaths.length === 0) {
                throw new Error('Failed to download image slideshow.');
            }

            return {
                type: 'image',
                filePaths: filePaths,
                title: title
            };
        }

        // Handle Video: Prioritize HD URL from Toby's library (videoHD)
        const downloadUrl = data.videoHD || data.videoSD || data.videoWatermark || data.video1;
        if (!downloadUrl) {
            throw new Error('No playable video stream found in TikTok response.');
        }

        console.log(`[TikTok Downloader] Downloading HD video stream from: ${downloadUrl}`);

        const videoResponse = await fetch(downloadUrl);
        if (!videoResponse.ok) {
            throw new Error(`Failed to download video stream (${videoResponse.status} ${videoResponse.statusText})`);
        }

        const tempFilePath = path.join(tempDir, `tiktok_${Date.now()}_${Math.random().toString(36).substring(7)}.mp4`);
        const arrayBuffer = await videoResponse.arrayBuffer();
        const buffer = Buffer.from(arrayBuffer);

        await fs.promises.writeFile(tempFilePath, buffer);
        console.log(`[TikTok Downloader] HD Video saved temporarily to: ${tempFilePath}`);

        return {
            type: 'video',
            filePath: tempFilePath,
            videoUrl: downloadUrl,
            title: title
        };
    } catch (error) {
        console.error('[TikTok Downloader] Error:', error.message);
        throw error;
    }
}

module.exports = {
    downloadTiktokVideo
};
