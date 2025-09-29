import 'dotenv/config';
import { spawn } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const YTDLP_BIN = process.env.YTDLP_PATH ? path.resolve(__dirname, process.env.YTDLP_PATH) : 'yt-dlp';
const FFMPEG_BIN = process.env.FFMPEG_PATH ? path.resolve(__dirname, process.env.FFMPEG_PATH) : 'ffmpeg';
const url = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';

function getDirect(u) {
    return new Promise((resolve, reject) => {
        const p = spawn(YTDLP_BIN, ['-f', '251/140/bestaudio', '--no-playlist', '--no-warnings', '-g', '--', u],
            { stdio: ['ignore', 'pipe', 'pipe'] });
        let out = ''; let err = '';
        p.stdout.on('data', d => out += d.toString());
        p.stderr.on('data', d => err += d.toString());
        p.on('close', c => {
            if (c !== 0) return reject(new Error(err || out || `yt-dlp code ${c}`));
            const direct = out.split(/\r?\n/).map(s => s.trim()).find(Boolean);
            resolve(direct);
        });
        p.on('error', e => reject(e));
    });
}

const direct = await getDirect(url);
console.log('[TEST] Direct URL:', direct?.slice(0, 80), '...');

const ff = spawn(FFMPEG_BIN, [
    '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5',
    '-i', direct,
    '-vn', '-c:a', 'libopus', '-ar', '48000', '-ac', '2',
    '-f', 'null', '-'
], { stdio: ['ignore', 'inherit', 'inherit'] });

ff.on('close', (code) => {
    console.log('[TEST] ffmpeg terminó con código', code);
});
