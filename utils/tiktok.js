const fs = require('fs');
const path = require('path');

/**
 * Downloads a TikTok video or photo slideshow by fetching the media from TikWM API and storing in a temporary folder.
 * @param {string} tiktokUrl - The TikTok URL to download
 * @returns {Promise<{ type: 'video'|'image', filePath?: string, filePaths?: string[], title: string }>}
 */
async function downloadTiktokVideo(tiktokUrl) {
    try {
        const cdnUrl = (process.env.TIKTOK_CDN_URL || 'https://www.tikwm.com').replace(/\/$/, '');
        const apiUrl = `${cdnUrl}/api/`;

        console.log(`[TikTok Downloader] Querying TikWM API for: ${tiktokUrl}`);

        const params = new URLSearchParams();
        params.append('url', tiktokUrl);
        params.append('hd', '1');

        const response = await fetch(apiUrl, {
            method: 'POST',
            headers: {
                'accept': 'application/json, text/javascript, */*; q=0.01',
                'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
                'origin': cdnUrl,
                'referer': `${cdnUrl}/`,
                'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36',
                'x-requested-with': 'XMLHttpRequest'
            },
            body: params
        });

        if (!response.ok) {
            throw new Error(`TikWM API server returned status ${response.status}`);
        }

        const json = await response.json();
        
        // Check for success code from TikWM API
        if (json.code !== 0 || !json.data) {
            throw new Error(json.msg || 'Failed to fetch TikTok video details.');
        }

        const videoData = json.data;
        const title = videoData.title || 'TikTok Media';

        // Ensure temporary media directory exists
        const tempDir = path.join(process.cwd(), 'temp');
        if (!fs.existsSync(tempDir)) {
            fs.mkdirSync(tempDir, { recursive: true });
        }

        // Handle Image Slideshow if present
        if (Array.isArray(videoData.images) && videoData.images.length > 0) {
            const imagesToDownload = videoData.images.slice(0, 10);
            const filePaths = [];

            for (let i = 0; i < imagesToDownload.length; i++) {
                let imgUrl = imagesToDownload[i];
                if (imgUrl.startsWith('/')) imgUrl = `${cdnUrl}${imgUrl}`;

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

        // Handle Video: Extract HD video URL ('hdplay' field from TikWM API)
        let playPath = videoData.hdplay || videoData.play;
        if (!playPath) {
            throw new Error('No playable video stream found in API response.');
        }

        let downloadUrl = playPath;
        if (playPath.startsWith('/')) {
            downloadUrl = `${cdnUrl}${playPath}`;
        }

        console.log(`[TikTok Downloader] Using HD play URL (hdplay): ${downloadUrl}`);

        const videoResponse = await fetch(downloadUrl);
        if (!videoResponse.ok) {
            throw new Error(`Failed to download video stream: ${videoResponse.statusText}`);
        }

        const tempFilePath = path.join(tempDir, `tiktok_${Date.now()}_${Math.random().toString(36).substring(7)}.mp4`);
        const arrayBuffer = await videoResponse.arrayBuffer();
        const buffer = Buffer.from(arrayBuffer);
        
        await fs.promises.writeFile(tempFilePath, buffer);
        console.log(`[TikTok Downloader] Video saved temporarily to: ${tempFilePath}`);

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
