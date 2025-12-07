const fs = require("fs");
const path = require('path');
const fetch = require("node-fetch");
const qrcode = require("qrcode-terminal");
const puppeteer = require('puppeteer');
const https = require('https');
const { Client, LocalAuth, MessageMedia } = require("whatsapp-web.js");

// --- CONFIGURATION ---
const WEBHOOK_URL = "https://ainsley.app.n8n.cloud/webhook/9186690c-ace7-4404-8957-30444d2ec39c";
const POLLING_BASE_URL = "https://ainsley.app.n8n.cloud/webhook/aad560cd-e524-411c-850b-1f2cc90f2f3f";

const MODELS = {
    standard: "sora-2-text-to-video",
    pro: "sora-2-pro-text-to-video"
};

const POLLING_INTERVAL_MS = 60000; 
const MAX_POLLING_TIME_MS = 1800000;

// --- CLIENT SETUP ---
const client = new Client({
    authStrategy: new LocalAuth(),
    puppeteer: {
        executablePath: puppeteer.executablePath(),
        args: ['--no-sandbox', '--disable-setuid-sandbox']
    }
});

client.initialize();

client.on("qr", (qr) => {
    qrcode.generate(qr, { small: true });
    console.log("QR Code received, scan please!");
});

client.on("ready", () => {
    console.log("Client is ready!");
    const dir = path.join(__dirname, "downloads");
    if (!fs.existsSync(dir)) fs.mkdirSync(dir);
});

// --- HELPER FUNCTIONS ---

async function triggerVideoGeneration(prompt, isPro, improvise, isSurprise = false) {
    const model = isPro ? MODELS.pro : MODELS.standard;

    const payload = {
        query: prompt,
        model: model,
        enable_improvisation: improvise,
        isSurprise: isSurprise
    };

    console.log("\n--- [DEBUG] TRIGGER REQUEST ---");
    console.log(JSON.stringify(payload, null, 2));

    const response = await fetch(WEBHOOK_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
    });

    const rawData = await response.json();
    const responseObj = Array.isArray(rawData) ? rawData[0] : rawData;

    if (responseObj.code !== 200 || !responseObj?.data?.taskId) {
        throw new Error(responseObj.message || "Failed to get taskId");
    }

    return responseObj.data.taskId;
}

async function pollForVideo(taskId) {
    const start = Date.now();

    while (Date.now() - start < MAX_POLLING_TIME_MS) {
        const pollUrl = `${POLLING_BASE_URL}?taskId=${taskId}`;
        console.log(`Polling: ${pollUrl}`);

        try {
            const response = await fetch(pollUrl);
            if (response.ok) {
                const rawData = await response.json();
                const data = (Array.isArray(rawData) ? rawData[0] : rawData).data || {};
                const state = (data.state || "").toLowerCase();

                if (state === "success") {
                    if (data.resultJson) {
                        const parsed = JSON.parse(data.resultJson);
                        if (parsed.resultUrls?.length) {
                            return parsed.resultUrls[0];
                        }
                    }
                    throw new Error("Success but no video URL found");
                }

                if (state === "fail") {
                    throw new Error(data.failMsg || "Generation failed");
                }
            }
        } catch (err) {
            if (err.message.includes("Generation failed")) throw err;
        }

        console.log("Waiting 60s before next poll...");
        await new Promise(r => setTimeout(r, POLLING_INTERVAL_MS));
    }

    throw new Error("Timeout: video generation exceeded 10 minutes");
}

async function downloadFile(url, filePath) {
    console.log(`Downloading from: ${url}`);
    return new Promise((resolve, reject) => {
        const file = fs.createWriteStream(filePath);
        https.get(url, (response) => {
            if (response.statusCode !== 200) {
                reject(new Error(`Download failed: ${response.statusCode}`));
                return;
            }

            response.pipe(file);
            file.on("finish", () => file.close(resolve));
        }).on("error", (err) => {
            fs.unlink(filePath, () => {});
            reject(err);
        });
    });
}

async function handleReelRequest(message, prompt, isPro, improvise, isSurprise = false) {
    try {
        await message.reply(
            `🎬 *Generating your video... Hold tight!*\n\n` +
            `📝 Prompt: "${prompt}"\n` +
            `🤖 Model: ${isPro ? "Sora 2.0 Pro" : "Sora 2.0"}\n` +
            `✨ Improvise: ${improvise ? "ON" : "OFF"}\n` +
            `🎁 Surprise Mode: ${isSurprise ? "ON" : "OFF"}`
        );

        const taskId = await triggerVideoGeneration(prompt, isPro, improvise, isSurprise);
        
        if (isPro)
            await message.reply(`🆔 Task ID: ${taskId}\n⏳ Rendering your video... This will take 15-20 minutes`);
        else
            await message.reply(`_🆔 Task ID: ${taskId}_\n_⏳ Rendering your video... This will take 3-4 minutes_`);

        const videoUrl = await pollForVideo(taskId);

        await message.reply(`✨ Video is ready! Uploading now...`);

        const filename = `video-${Date.now()}.mp4`;
        const filePath = path.join(__dirname, "downloads", filename);

        await downloadFile(videoUrl, filePath);

        const fileSizeMB = fs.statSync(filePath).size / (1024 * 1024);
        const sendAsDoc = fileSizeMB > 15;

        const media = MessageMedia.fromFilePath(filePath);

        await client.sendMessage(
            message.from,
            media,
            {
                caption: `🎥 *Your generated video*`,
                sendMediaAsDocument: sendAsDoc,
                quotedMessageId: message.id._serialized
            }
        );

        fs.unlink(filePath, () => console.log("Temp file removed"));

    } catch (err) {
        console.error("ERROR:", err);
        await message.reply(`❌ Error: ${err.message}`);
    }
}

async function testVideoSend(message, videoUrl) {
    try {
        message.reply(`Testing video send...\n${videoUrl}`);
        const filename = `test-${Date.now()}.mp4`;
        const filePath = path.join(__dirname, "downloads", filename);

        await downloadFile(videoUrl, filePath);

        const media = MessageMedia.fromFilePath(filePath);
        await client.sendMessage(message.from, media);

        fs.unlink(filePath, () => {});
    } catch (err) {
        message.reply(`❌ Test failed: ${err.message}`);
    }
}

// --- MESSAGE HANDLER ---

client.on("message_create", async (message) => {
    if (message.fromMe) return;

    const body = message.body.trim();

    // --- /help command ---
    if (body === "/help") {
        await message.reply(
            `📘 *Ainsley AI Command Guide*\n\n` +

            `🎬 */reel {prompt}*\n` +
            `Create a video based on your prompt.\n` +
            `Example: /reel A futuristic neon city\n\n` +

            `   🔹 *--improvise*\n` +
            `     AI enhances your idea into a cinematic version.\n` +
            `     Default: OFF\n\n` +

            `   🔹 *--pro*\n` +
            `     Enables high-quality Sora-Pro mode.\n\n` +

            `🎁 */surprise [optional words]*\n` +
            `Creates a viral-format video using trends — **no prompt required**.\n` +
            `Example: /surprise doorbell video, orange cat\n\n or simply,\n/surprise` +

            `   🔹 *--pro*\n` +
            `     Use pro-grade output.\n\n` +

            `📊 */status {taskId}*\n` +
            `Check current progress of a video generation.\n` +
            `Example: /status 12345abcd\n\n`
        );
        return;
    }

    // --- /status command ---
    if (body.startsWith("/status")) {
        const parts = body.split(" ");
        const taskId = parts[1];

        if (!taskId) {
            await message.reply("⚠️ Usage: /status {taskId}\nExample: /status 12345abcd");
            return;
        }

        try {
            const pollUrl = `${POLLING_BASE_URL}?taskId=${taskId}`;
            const response = await fetch(pollUrl);

            if (!response.ok) throw new Error("Failed to fetch task status");

            const rawData = await response.json();
            const data = (Array.isArray(rawData) ? rawData[0] : rawData).data || {};
            const state = (data.state || "").toLowerCase();

            if (!state) {
                await message.reply("⚠️ Invalid Task ID or no data found.");
                return;
            }

            if (state === "success") {
                let videoUrl = "No URL found";
                if (data.resultJson) {
                    try {
                        const parsed = JSON.parse(data.resultJson);
                        videoUrl = parsed?.resultUrls?.[0] || videoUrl;
                    } catch {}
                }

                await message.reply(
                    `✅ *Status: SUCCESS*\n\n🎥 Video URL:\n${videoUrl}`
                );
                return;
            }

            if (state === "fail") {
                await message.reply(
                    `❌ *Status: FAILED*\nReason: ${data.failMsg || "Unknown"}`
                );
                return;
            }

            await message.reply(
                `⏳ *Status:* ${state.toUpperCase()}\n` +
                `🆔 Task ID: ${taskId}\n` +
                `Generation still in progress...`
            );

        } catch (err) {
            await message.reply(`❌ Error fetching status: ${err.message}`);
        }
        return;
    }

    // --- /reel command ---
    if (body.startsWith("/reel")) {
        const args = body.split(" ");
        let raw = args.slice(1);

        let isPro = false;
        let improvise = false;

        const clean = raw.filter(part => {
            const p = part.toLowerCase();
            if (p === "--pro") { isPro = true; return false; }
            if (p === "--improvise") { improvise = true; return false; }
            return true;
        });

        const prompt = clean.join(" ");

        if (!prompt) {
            message.reply("⚠️ Please provide a prompt.\nExample: /reel A futuristic city");
            return;
        }

        await handleReelRequest(message, prompt, isPro, improvise, false);
        return;
    }

    // --- /surprise command ---
    if (body.startsWith("/surprise")) {
        const args = body.split(" ");
        let raw = args.slice(1);

        let isPro = false;

        const clean = raw.filter(part => {
            const p = part.toLowerCase();
            if (p === "--pro") { isPro = true; return false; }
            return true;
        });

        const prompt = clean.join(" ") || "";

        await handleReelRequest(message, prompt, isPro, false, true);
        return;
    }

    // --- /testvideo command ---
    if (body.startsWith("/testvideo")) {
        const parts = body.split(" ");
        const url = parts[1];

        if (!url) {
            message.reply("Usage: /testvideo https://example.com/video.mp4");
            return;
        }

        await testVideoSend(message, url);
        return;
    }
});
