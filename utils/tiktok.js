const fs = require('fs');
const path = require('path');
const { download } = require('@silent-tech-offc/ttdl');

/**
 * Resolves short TikTok URLs (e.g. vt.tiktok.com) to full canonical URLs.
 * @param {string} inputUrl 
 * @returns {Promise<string>}
 */
async function resolveTiktokUrl(inputUrl) {
    try {
        const res = await fetch(inputUrl, {
            redirect: 'follow',
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
            }
        });
        return res.url || inputUrl;
    } catch {
        return inputUrl;
    }
}

/**
 * Scrapes Full HD video (original source) using MusicalDown HD parser.
 * Retrieves [HD] 1080p/720p stream without watermark.
 * @param {string} canonicalUrl 
 */
async function fetchFromMusicalDown(canonicalUrl) {
    try {
        const getRes = await fetch('https://musicaldown.com/en', {
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
            }
        });
        const cookie = getRes.headers.get('set-cookie')?.split(';')[0];
        const html = await getRes.text();

        const textInput = html.match(/<input[^>]+name="([^"]+)"[^>]+type="text"/i)?.[1];
        const hidden1 = html.match(/<input[^>]+name="([^"]+)"[^>]+type="hidden"[^>]+value="([^"]+)"/i);
        const verify = html.match(/<input[^>]+name="verify"[^>]+value="([^"]+)"/i)?.[1] || '1';

        if (!textInput || !hidden1) {
            throw new Error('Failed to parse MusicalDown form fields.');
        }

        const body = new URLSearchParams();
        body.append(textInput, canonicalUrl);
        body.append(hidden1[1], hidden1[2]);
        body.append('verify', verify);

        const postRes = await fetch('https://musicaldown.com/download', {
            method: 'POST',
            headers: {
                'Cookie': cookie || '',
                'Content-Type': 'application/x-www-form-urlencoded',
                'Origin': 'https://musicaldown.com',
                'Referer': 'https://musicaldown.com/en',
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
            },
            body: body
        });

        const postHtml = await postRes.text();
        const hdMatch = postHtml.match(/<a[^>]+href="([^"]+)"[^>]*data-event="hd_download_click"/i);
        const sdMatch = postHtml.match(/<a[^>]+href="([^"]+)"[^>]*data-event="mp4_download_click"/i);
        const coverMatch = postHtml.match(/<div class="img-area">\s*<img[^>]+src="([^"]+)"/i);
        const descMatch = postHtml.match(/<p class="video-desc">([^<]*)<\/p>/i);

        // Check for images if it is a slideshow post
        const images = [];
        const imageMatches = [...postHtml.matchAll(/<img[^>]+src="([^"]+)"[^>]*class="responsive-img"/gi)];
        for (const m of imageMatches) {
            images.push(m[1]);
        }

        // Prioritize Full HD (1080p/720p) stream
        const videoUrl = hdMatch?.[1] || sdMatch?.[1];
        const hdUrl = hdMatch?.[1];

        if (!videoUrl && images.length === 0) {
            throw new Error('No video or images found on MusicalDown.');
        }

        return {
            videoUrl: videoUrl,
            hdUrl: hdUrl,
            isHD: !!hdMatch,
            cover: coverMatch?.[1],
            title: descMatch?.[1]?.trim() || 'TikTok Media',
            images: images
        };
    } catch (err) {
        console.warn(`[TikTok Downloader] MusicalDown HD scraper failed: ${err.message}`);
        return null;
    }
}

/**
 * Scraper fallback via TikTok official mobile feed API.
 * Selects highest bitrate H.264 stream available.
 * @param {string} canonicalUrl 
 */
async function fetchFromOfficialApi(canonicalUrl) {
    const videoIdMatch = canonicalUrl.match(/video\/(\d+)/) || canonicalUrl.match(/\/(\d{17,21})/);
    const videoId = videoIdMatch ? videoIdMatch[1] : null;

    if (!videoId) {
        throw new Error(`Could not extract TikTok Video ID from URL: ${canonicalUrl}`);
    }

    const params = new URLSearchParams({
        aweme_id: videoId,
        version_name: '34.1.2',
        version_code: '340102',
        build_number: '34.1.2',
        manifest_version_code: '340102',
        update_version_code: '340102',
        resolution: '1080*1920',
        dpi: '480',
        device_platform: 'android',
        os_api: '33',
        os_version: '13',
        device_type: 'Pixel 7 Pro',
        device_brand: 'Google',
        carrier_region: 'US',
        sys_region: 'US',
        region: 'US',
        ac: 'wifi'
    });

    const apiUrl = `https://api16-normal-useast5.tiktokv.us/aweme/v1/feed/?${params.toString()}`;
    const response = await fetch(apiUrl, {
        method: 'OPTIONS',
        headers: {
            'User-Agent': 'com.zhiliaoapp.musically/340102 (Linux; U; Android 13; en_US; Pixel 7 Pro; Build/TD1A.220804.031; Cronet/TTNetVersion:58.0.2991.0)'
        }
    });

    if (!response.ok) {
        throw new Error(`TikTok Feed API failed with status ${response.status}`);
    }

    const data = await response.json();
    const item = data?.aweme_list?.find((x) => x.aweme_id === videoId) || data?.aweme_list?.[0];

    if (!item) {
        throw new Error('Video item not found in TikTok response.');
    }

    const isImagePost = item.image_post_info && Array.isArray(item.image_post_info.images) && item.image_post_info.images.length > 0;
    const images = isImagePost
        ? item.image_post_info.images.map((img) => img.display_image?.url_list?.[0]).filter(Boolean)
        : [];

    // Select the highest bitrate H.264 stream (non-bytevc1) to avoid Telegram FPS drop
    let bestPlayAddr = item.video?.play_addr;
    if (item.video?.bit_rate && Array.isArray(item.video.bit_rate) && item.video.bit_rate.length > 0) {
        const h264Bitrates = item.video.bit_rate.filter(b => b.is_bytevc1 === 0);
        const candidates = h264Bitrates.length > 0 ? h264Bitrates : item.video.bit_rate;
        const sortedBitrates = [...candidates].sort((a, b) => (b.bit_rate || 0) - (a.bit_rate || 0));
        if (sortedBitrates[0]?.play_addr?.url_list?.[0]) {
            bestPlayAddr = sortedBitrates[0].play_addr;
        }
    }

    return {
        id: item.aweme_id,
        title: item.desc || 'TikTok Media',
        duration: item.video?.duration ? Math.round(item.video.duration / 1000) : undefined,
        width: bestPlayAddr?.width || item.video?.width,
        height: bestPlayAddr?.height || item.video?.height,
        cover: item.video?.cover?.url_list?.[0] || item.video?.origin_cover?.url_list?.[0],
        videoUrl: bestPlayAddr?.url_list?.[0] || item.video?.download_addr?.url_list?.[0],
        images: images
    };
}

/**
 * Downloads a TikTok video (Full HD 1080p/720p) or photo slideshow.
 * Prioritizes Full HD streams.
 * @param {string} tiktokUrl - The TikTok URL to download
 * @returns {Promise<{ type: 'video'|'image', filePath?: string, filePaths?: string[], coverPath?: string, videoUrl?: string, hdUrl?: string, title: string, duration?: number, width?: number, height?: number }>}
 */
async function downloadTiktokVideo(tiktokUrl) {
    try {
        console.log(`[TikTok Downloader] Resolving URL: ${tiktokUrl}`);
        const resolvedUrl = await resolveTiktokUrl(tiktokUrl);

        let videoUrl;
        let hdUrl;
        let coverUrl;
        let title = 'TikTok Media';
        let duration;
        let width;
        let height;
        let images = [];

        // 1. Prioritize MusicalDown scraper (Full HD stream)
        console.log(`[TikTok Downloader] Fetching video for: ${resolvedUrl}`);
        const musicalDownResult = await fetchFromMusicalDown(resolvedUrl);
        if (musicalDownResult && musicalDownResult.videoUrl) {
            videoUrl = musicalDownResult.videoUrl;
            hdUrl = musicalDownResult.hdUrl;
            coverUrl = musicalDownResult.cover;
            title = musicalDownResult.title || title;
            images = musicalDownResult.images || [];
            console.log(`[TikTok Downloader] Got HD stream (Master HD available: ${!!hdUrl})`);
        }

        // 2. Try @silent-tech-offc/ttdl if MusicalDown did not return videoUrl
        if (!videoUrl && images.length === 0) {
            try {
                console.log(`[TikTok Downloader] Trying @silent-tech-offc/ttdl...`);
                const v = await download(resolvedUrl);
                if (v && (v.video || v.videoNoWatermark)) {
                    videoUrl = v.video || v.videoNoWatermark;
                    if (videoUrl.startsWith('/')) videoUrl = `https://tikwm.com${videoUrl}`;
                    coverUrl = v.cover;
                    if (coverUrl && coverUrl.startsWith('/')) coverUrl = `https://tikwm.com${coverUrl}`;
                    title = v.title || title;
                    duration = typeof v.duration === 'number' ? Math.round(v.duration) : undefined;
                }
            } catch (ttdlErr) {
                console.warn(`[TikTok Downloader] @silent-tech-offc/ttdl failed (${ttdlErr.message}).`);
            }
        }

        // 3. Fallback to TikTok Mobile Feed API (highest available bitrate)
        if (!videoUrl && images.length === 0) {
            console.log(`[TikTok Downloader] Fetching with TikTok Feed API fallback...`);
            const officialData = await fetchFromOfficialApi(resolvedUrl);
            videoUrl = officialData.videoUrl;
            coverUrl = officialData.cover;
            title = officialData.title || title;
            duration = officialData.duration;
            width = officialData.width;
            height = officialData.height;
            images = officialData.images || [];
        }

        // Ensure temporary media directory exists
        const tempDir = path.join(process.cwd(), 'temp');
        if (!fs.existsSync(tempDir)) {
            fs.mkdirSync(tempDir, { recursive: true });
        }

        // Handle Photo / Image Slideshow
        if (images && images.length > 0) {
            console.log(`[TikTok Downloader] Downloading ${images.length} images for photo slideshow...`);
            const imagesToDownload = images.slice(0, 10);
            const filePaths = [];

            for (let i = 0; i < imagesToDownload.length; i++) {
                const imgUrl = imagesToDownload[i];
                const imgResponse = await fetch(imgUrl, {
                    headers: { 'User-Agent': 'Mozilla/5.0' }
                });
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

        if (!videoUrl) {
            throw new Error('No playable video stream found in TikTok response.');
        }

        const uniquePrefix = `tiktok_${Date.now()}_${Math.random().toString(36).substring(7)}`;
        const tempFilePath = path.join(tempDir, `${uniquePrefix}.mp4`);

        console.log(`[TikTok Downloader] Downloading HD video stream from: ${videoUrl}`);

        const videoResponse = await fetch(videoUrl, {
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
            }
        });
        if (!videoResponse.ok) {
            throw new Error(`Failed to download video stream (${videoResponse.status} ${videoResponse.statusText})`);
        }

        const arrayBuffer = await videoResponse.arrayBuffer();
        await fs.promises.writeFile(tempFilePath, Buffer.from(arrayBuffer));
        console.log(`[TikTok Downloader] HD Video saved temporarily to: ${tempFilePath} (${arrayBuffer.byteLength} bytes)`);

        // Download cover thumbnail if available
        let coverPath;
        if (coverUrl) {
            try {
                const coverRes = await fetch(coverUrl, {
                    headers: { 'User-Agent': 'Mozilla/5.0' }
                });
                if (coverRes.ok) {
                    coverPath = path.join(tempDir, `${uniquePrefix}_cover.jpg`);
                    await fs.promises.writeFile(coverPath, Buffer.from(await coverRes.arrayBuffer()));
                }
            } catch (coverErr) {
                console.warn('[TikTok Downloader] Failed to download thumbnail cover:', coverErr.message);
            }
        }

        return {
            type: 'video',
            filePath: tempFilePath,
            coverPath: coverPath,
            videoUrl: videoUrl,
            hdUrl: hdUrl,
            title: title,
            duration: duration,
            width: width,
            height: height
        };
    } catch (error) {
        console.error('[TikTok Downloader] Error:', error.message);
        throw error;
    }
}

module.exports = {
    downloadTiktokVideo
};
