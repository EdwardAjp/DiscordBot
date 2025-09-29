// index.js (ESM)
// Ejecuta con Node 18/20. Añade "type": "module" en package.json.
// .env: DISCORD_TOKEN, CLIENT_ID, GUILD_ID, (opcional) YTDLP_PATH, FFMPEG_PATH, PLAYLIST_LIMIT
import 'dotenv/config';
import {
    Client,
    GatewayIntentBits,
    REST,
    Routes,
    SlashCommandBuilder,
    PermissionFlagsBits,
    EmbedBuilder,      
    ActivityType,
} from 'discord.js';

import {
    joinVoiceChannel,
    createAudioPlayer,
    createAudioResource,
    AudioPlayerStatus,
    NoSubscriberBehavior,
    VoiceConnectionStatus,
    entersState,
    demuxProbe,
} from '@discordjs/voice';

import { spawn } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';

// ------------------------------------------------------------------
// Paths y constantes
// ------------------------------------------------------------------
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const TOKEN = process.env.DISCORD_TOKEN;
const CLIENT_ID = process.env.CLIENT_ID;
const GUILD_ID = process.env.GUILD_ID;

if (!TOKEN || !CLIENT_ID || !GUILD_ID) {
    console.error('Faltan DISCORD_TOKEN / CLIENT_ID / GUILD_ID en .env');
    process.exit(1);
}

const YTDLP_BIN = process.env.YTDLP_PATH
    ? path.resolve(__dirname, process.env.YTDLP_PATH)
    : 'yt-dlp';

const FFMPEG_BIN = process.env.FFMPEG_PATH
    ? path.resolve(__dirname, process.env.FFMPEG_PATH)
    : 'ffmpeg';

const PLAYLIST_LIMIT = Math.max(1, parseInt(process.env.PLAYLIST_LIMIT ?? '50', 10));

console.log('[BIN] yt-dlp:', YTDLP_BIN);
console.log('[BIN] ffmpeg:', FFMPEG_BIN);
console.log('[CFG] PLAYLIST_LIMIT:', PLAYLIST_LIMIT);

// ------------------------------------------------------------------
// Cliente Discord
// ------------------------------------------------------------------
const client = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildVoiceStates,
        GatewayIntentBits.GuildMessages,
    ],
});

// Estado por guild
const queues = new Map(); // guildId -> [{ url, title, requestedBy, channelId }]
const connections = new Map(); // guildId -> VoiceConnection
const players = new Map(); // guildId -> AudioPlayer
const volumes = new Map(); // guildId -> number (0.0 - 2.0)
const currentResources = new Map(); // guildId -> AudioResource
const nowPlayingChannels = new Map(); // guildId -> textChannelId
    

function getQueue(guildId) {
    if (!queues.has(guildId)) queues.set(guildId, []);
    return queues.get(guildId);
}

function getOrCreatePlayer(connection, guildId) {
    let player = players.get(guildId);
    if (!player) {
        player = createAudioPlayer({
            behaviors: { noSubscriber: NoSubscriberBehavior.Pause },
        });

        player.on('error', (err) => {
            console.error('[AUDIO] Error en player:', err);
            const q = getQueue(guildId);
            q.shift(); // salta a la siguiente
            playNext(guildId).catch(console.error);
        });

        player.on(AudioPlayerStatus.Idle, () => {
            const q = getQueue(guildId);
            q.shift();
            playNext(guildId).catch(console.error);
        });

        connection.subscribe(player); // ¡crítico para que suene!
        players.set(guildId, player);
    }
    return player;
}

async function getOrCreateConnection(guild, channelId) {
    let conn = connections.get(guild.id);
    if (!conn) {
        conn = joinVoiceChannel({
            channelId,
            guildId: guild.id,
            adapterCreator: guild.voiceAdapterCreator,
        });
        connections.set(guild.id, conn);
    }
    await entersState(conn, VoiceConnectionStatus.Ready, 15_000);
    return conn;
}

// ------------------------------------------------------------------
// Utils YouTube (yt-dlp)
// ------------------------------------------------------------------

// ¿URL de YouTube con parámetro list=...?
function isYouTubePlaylistUrl(input) {
    try {
        const u = new URL(input);
        const host = u.hostname.replace(/^www\./, '');
        const isYT = ['youtube.com', 'music.youtube.com', 'm.youtube.com', 'youtu.be'].some(h => host.endsWith(h));
        if (!isYT) return false;
        return !!u.searchParams.get('list');
    } catch {
        return false;
    }
}

// Pide la URL directa del audio con yt-dlp (-g)
function ytdlpGetDirectUrl(ytWatchUrlOrSearch) {
    return new Promise((resolve, reject) => {
        const args = [
            '-f', '251/140/bestaudio',
            '--no-playlist',
            '--no-warnings',
            '-g',
            '--',
            ytWatchUrlOrSearch,
        ];
        const p = spawn(YTDLP_BIN, args, { stdio: ['ignore', 'pipe', 'pipe'] });

        let out = '', err = '';
        p.stdout.on('data', d => out += d.toString());
        p.stderr.on('data', d => err += d.toString());

        p.on('error', e => reject(new Error(`No pude ejecutar yt-dlp (${YTDLP_BIN}): ${e.message}`)));
        p.on('close', code => {
            if (code !== 0) return reject(new Error(`yt-dlp (-g) salió con código ${code}: ${err || out}`));
            const lines = out.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
            const direct = lines[0];
            try { new URL(direct); } catch { return reject(new Error('URL directa inválida')); }
            resolve(direct);
        });
    });
}

// Título rápido de un video (o búsqueda) con yt-dlp (-e)
function ytdlpGetTitle(ytWatchUrlOrSearch) {
    return new Promise((resolve, reject) => {
        const args = [
            '--no-playlist',
            '--no-warnings',
            '-e',
            '--',
            ytWatchUrlOrSearch,
        ];
        const p = spawn(YTDLP_BIN, args, { stdio: ['ignore', 'pipe', 'pipe'] });

        let out = '', err = '';
        p.stdout.on('data', d => out += d.toString());
        p.stderr.on('data', d => err += d.toString());
        p.on('error', e => reject(new Error(`No pude ejecutar yt-dlp (${YTDLP_BIN}): ${e.message}`)));
        p.on('close', code => {
            if (code !== 0) return reject(new Error(`yt-dlp (-e) salió con código ${code}: ${err || out}`));
            const title = out.split(/\r?\n/).map(s => s.trim()).find(Boolean) || 'Desconocido';
            resolve(title);
        });
    });
}

// Devuelve {watchUrl, title} para una entrada que puede ser URL o texto de búsqueda
async function resolveInputToVideo(input) {
 
    let selector = input;
    try {
        const u = new URL(input);
        if (!/^https?:/.test(u.protocol)) throw 0;
        // Normalizamos a URL tal cual; yt-dlp maneja youtu.be/watch/music.youtube.com
        selector = u.toString();
    } catch {
        selector = `ytsearch1:${input}`;
    }
    const title = await ytdlpGetTitle(selector).catch(() => selector);
 
    return { watchUrl: selector, title };
}

// Lista los ítems de una playlist
function fetchPlaylistItems(url, limit = PLAYLIST_LIMIT) {
    return new Promise((resolve, reject) => {
        const args = [
            '-J',
            '--flat-playlist',
            '--no-warnings',
            '--playlist-start', '1',
            '--playlist-end', String(limit),
            '--',
            url
        ];
        const p = spawn(YTDLP_BIN, args, { stdio: ['ignore', 'pipe', 'pipe'] });

        let out = '', err = '';
        p.stdout.on('data', d => out += d.toString());
        p.stderr.on('data', d => err += d.toString());
        p.on('error', e => reject(new Error(`No pude ejecutar yt-dlp (${YTDLP_BIN}): ${e.message}`)));
        p.on('close', code => {
            if (code !== 0) return reject(new Error(`yt-dlp (playlist) salió con código ${code}: ${err || out}`));
            try {
                const json = JSON.parse(out);
                const title = json.title || 'Playlist';
                const entries = Array.isArray(json.entries) ? json.entries : [];
                const items = entries.map(e => {
                    const id = e.url || e.id;
                    const vurl = id?.startsWith('http') ? id : `https://www.youtube.com/watch?v=${id}`;
                    return {
                        url: vurl,
                        title: e.title || e.alt_title || id || 'Desconocido'
                    };
                }).filter(x => !!x.url);
                resolve({ title, items });
            } catch (e) {
                reject(new Error(`No pude parsear la playlist: ${e.message}`));
            }
        });
    });
}

// Stream de audio para Discord: ffmpeg lee la URL directa y saca OGG/Opus a stdout
async function getReadableFromUrl(watchUrlOrSearch) {
    const direct = await ytdlpGetDirectUrl(watchUrlOrSearch);

    const ffArgs = [
        '-hide_banner', '-loglevel', 'error', '-nostdin',
        // reconexión por si la URL corta el stream
        '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5',
        '-i', direct,
        '-vn',
        '-c:a', 'libopus',
        '-ar', '48000', '-ac', '2',
        '-f', 'ogg',
        'pipe:1'
    ];

    const ffmpeg = spawn(FFMPEG_BIN, ffArgs, { stdio: ['ignore', 'pipe', 'inherit'] });
    ffmpeg.on('error', (e) => {
        console.error(`[STREAM] ffmpeg error (${FFMPEG_BIN}):`, e.message);
    });

    return { readable: ffmpeg.stdout, kind: 'yt-dlp:url+ffmpeg', inputType: undefined };
}

// ------------------------------------------------------------------
// Cola / reproducción
// ------------------------------------------------------------------
async function enqueue(guildId, item) {
    const q = getQueue(guildId);
    q.push(item);
}

async function playNext(guildId) {
    const q = getQueue(guildId);
    const guild = client.guilds.cache.get(guildId);
    if (!guild) return;

    if (q.length === 0) {
        console.log('[playNext] Cola vacía.');
        // Limpia el presence si ya no hay nada
        try { client.user?.setPresence({ activities: [], status: 'online' }); } catch { }
        return;
    }

    const track = q[0];
    console.log('[playNext] Reproduciendo:', track.title);
    console.log('[playNext] URL/selector:', track.url);

    // Conexión
    const me = guild.members.me;
    const voiceState = me?.voice;
    if (!voiceState?.channelId) {
        if (!track.channelId) {
            console.error('[playNext] No hay canal de voz para reconectar. Descarta y sigue.');
            q.shift();
            return playNext(guildId);
        }
        await getOrCreateConnection(guild, track.channelId);
    }
    const connection = connections.get(guildId) || (await getOrCreateConnection(guild, track.channelId));
    const player = getOrCreatePlayer(connection, guildId);

    // Crea stream
    const { readable } = await getReadableFromUrl(track.url);
    const probe = await demuxProbe(readable);
    const resource = createAudioResource(probe.stream, {
        inputType: probe.type,
        inlineVolume: true,
    });

    // Volumen
    const vol = volumes.get(guildId) ?? 0.5;
    resource.volume.setVolume(vol);
    currentResources.set(guildId, resource);

    // Anuncio "Now Playing" una sola vez cuando empieza realmente
    const textChannelId = track.textChannelId || nowPlayingChannels.get(guildId);
    if (textChannelId) {
        player.once(AudioPlayerStatus.Playing, async () => {
            try {
                // Presence: Listening to {title}
                client.user?.setPresence({
                    activities: [{ name: track.title, type: ActivityType.Listening }],
                    status: 'online'
                });

                const ch =
                    guild.channels.cache.get(textChannelId) ||
                    (await guild.channels.fetch(textChannelId).catch(() => null));

                if (ch && ch.isTextBased()) {
                    const maybeLink = /^https?:\/\//.test(track.url) ? track.url : null;

                    const embed = new EmbedBuilder()
                        .setColor(0x00AEFF)
                        .setTitle('🎶 Reproduciendo ahora')
                        .setDescription(
                            maybeLink ? `[${track.title}](${maybeLink})` : track.title
                        )
                        .setFooter({ text: track.requestedBy ? `Pedido por ${track.requestedBy}` : ' ' });

                    await ch.send({ embeds: [embed] });
                }
            } catch (e) {
                console.error('[NOW PLAYING] No pude anunciar la canción:', e?.message ?? e);
            }
        });
    }

    // Reproduce
    player.play(resource);
}


// ------------------------------------------------------------------
// Slash commands
// ------------------------------------------------------------------
async function registerCommands() {
    const rest = new REST({ version: '10' }).setToken(TOKEN);

    const commands = [
        new SlashCommandBuilder()
            .setName('ping')
            .setDescription('Prueba que el bot responde'),

        new SlashCommandBuilder()
            .setName('join')
            .setDescription('Hace que el bot se una a tu canal de voz'),

        new SlashCommandBuilder()
            .setName('play')
            .setDescription('Reproduce música desde YouTube (URL o búsqueda; soporta playlists con ?list=...)')
            .addStringOption(o =>
                o.setName('query')
                    .setDescription('URL de YouTube o texto a buscar')
                    .setRequired(true)
            ),

        new SlashCommandBuilder()
            .setName('skip')
            .setDescription('Salta la canción en curso'),

        new SlashCommandBuilder()
            .setName('stop')
            .setDescription('Detiene y vacía la cola'),

        new SlashCommandBuilder()
            .setName('pause')
            .setDescription('Pausa la reproducción'),

        new SlashCommandBuilder()
            .setName('resume')
            .setDescription('Reanuda la reproducción'),

        new SlashCommandBuilder()
            .setName('volume')
            .setDescription('Ajusta volumen (0-200%)')
            .addIntegerOption(o =>
                o.setName('percent')
                    .setDescription('Porcentaje')
                    .setRequired(true)
            )
            .setDefaultMemberPermissions(PermissionFlagsBits.SendMessages),
    ].map(c => c.toJSON());

    // Limpia globales y registra en tu guild
    await rest.put(Routes.applicationCommands(CLIENT_ID), { body: [] });
    console.log('[READY] Comandos globales eliminados.');

    await rest.put(Routes.applicationGuildCommands(CLIENT_ID, GUILD_ID), { body: commands });
    console.log('[READY] Slash commands de guild registrados.');

    const guildCmds = await rest.get(Routes.applicationGuildCommands(CLIENT_ID, GUILD_ID));
    console.log('[DEBUG] Comandos en guild:', guildCmds.map(c => c.name).join(', ') || '—');
}

client.once('ready', async () => {
    console.log(`[READY] Logueado como ${client.user.tag}`);
    try {
        await registerCommands();
    } catch (e) {
        console.error('Error registrando comandos:', e);
    }
});

client.on('interactionCreate', async (interaction) => {
    try {
        if (interaction.isChatInputCommand()) {
            console.log(
                `[INT] /${interaction.commandName} en guild ${interaction.guildId} por ${interaction.user.tag} | opts:`,
                interaction.options?.data ?? []
            );
        } else {
            return;
        }

        const { commandName } = interaction;

        if (commandName === 'ping') {
            return interaction.reply('🏓 Pong');
        }

        if (commandName === 'join') {
            const memberVc = interaction.member?.voice?.channel;
            if (!memberVc) {
                return interaction.reply({ content: '❌ Debes estar en un canal de voz.', ephemeral: true });
            }
            const conn = await getOrCreateConnection(interaction.guild, memberVc.id);
            getOrCreatePlayer(conn, interaction.guildId);
            return interaction.reply(`✅ Me uní a **${memberVc.name}**.`);
        }

        if (commandName === 'play') {
            console.log('[PLAY] Entrando a /play');

            const input =
                interaction.options.getString('query') ??
                interaction.options.getString('url') ??
                null;

            if (!input) {
                return interaction.reply({
                    content: '❌ Usa: **/play query:<URL o texto>**',
                    ephemeral: true
                });
            }

            const memberVc = interaction.member?.voice?.channel;
            if (!memberVc) {
                return interaction.reply({ content: '❌ Debes estar en un canal de voz.', ephemeral: true });
            }

            await interaction.deferReply();
            nowPlayingChannels.set(interaction.guildId, interaction.channelId);


            // Si es playlist (tiene ?list=...), expándela y encola
            if (isYouTubePlaylistUrl(input)) {
                try {
                    await interaction.editReply('📃 Detecté una playlist. Analizando…');
                    const { title: plTitle, items } = await fetchPlaylistItems(input);

                    if (!items.length) {
                        return interaction.editReply('⚠️ No encontré elementos reproducibles en esa playlist.');
                    }

                    const conn = await getOrCreateConnection(interaction.guild, memberVc.id);
                    const player = getOrCreatePlayer(conn, interaction.guildId);

                    const q = getQueue(interaction.guildId);
                    for (const it of items) {
                        q.push({
                            url: it.url,              // usamos watchUrl del ítem
                            title: it.title,
                            requestedBy: interaction.user.tag,
                            channelId: memberVc.id,
                            textChannelId: interaction.channelId

                        });
                    }

                    await interaction.editReply(`✅ Añadí **${items.length}** temas de **${plTitle}** a la cola (límite ${PLAYLIST_LIMIT}).`);

                    if (player.state.status === AudioPlayerStatus.Idle && q.length > 0) {
                        await playNext(interaction.guildId);
                    }
                    return;
                } catch (e) {
                    console.error('[PLAYLIST] Error:', e);
                    await interaction.editReply(`⚠️ No pude expandir la playlist (${e.message}). Intento como pista individual…`);
                    // si falla, continúa abajo con flujo de 1 pista
                }
            }

            // Flujo de 1 sola pista: URL directa o búsqueda
            const { watchUrl, title } = await resolveInputToVideo(input);
            console.log('[PLAY] Selector:', watchUrl);
            const conn = await getOrCreateConnection(interaction.guild, memberVc.id);
            const player = getOrCreatePlayer(conn, interaction.guildId);

            await enqueue(interaction.guildId, {
                url: watchUrl,                      // puede ser URL o "ytsearch1:..."
                title,
                requestedBy: interaction.user.tag,
                channelId: memberVc.id,
                textChannelId: interaction.channelId
            });

            const q = getQueue(interaction.guildId);
            const position = q.length;
            await interaction.editReply(`▶️ **${title}** añadida a la cola ${position > 1 ? `(posición ${position})` : ''}.`);

            if (player.state.status === AudioPlayerStatus.Idle) {
                await playNext(interaction.guildId);
            }
            return;
        }

        if (commandName === 'skip') {
            const player = players.get(interaction.guildId);
            if (!player) return interaction.reply({ content: '⏭️ No hay nada reproduciéndose.', ephemeral: true });
            await interaction.reply('⏭️ Saltando…');
            player.stop(true);
            return;
        }

        if (commandName === 'stop') {
            const q = getQueue(interaction.guildId);
            q.splice(0, q.length);
            const player = players.get(interaction.guildId);
            const conn = connections.get(interaction.guildId);
            if (player) player.stop(true);
            if (conn) {
                try { conn.destroy(); } catch { }
                connections.delete(interaction.guildId);
            }
            return interaction.reply('⏹️ Detenido y cola vaciada.');
        }

        if (commandName === 'pause') {
            const player = players.get(interaction.guildId);
            if (!player) return interaction.reply({ content: 'No hay reproducción activa.', ephemeral: true });
            player.pause();
            return interaction.reply('⏸️ Pausado.');
        }

        if (commandName === 'resume') {
            const player = players.get(interaction.guildId);
            if (!player) return interaction.reply({ content: 'No hay reproducción activa.', ephemeral: true });
            player.unpause();
            return interaction.reply('▶️ Reanudado.');
        }

        if (commandName === 'volume') {
            const percent = interaction.options.getInteger('percent', true);
            if (percent < 0 || percent > 200) {
                return interaction.reply({ content: 'El volumen debe estar entre 0 y 200.', ephemeral: true });
            }
            const vol = Math.round(percent) / 100;
            volumes.set(interaction.guildId, vol);

            const res = currentResources.get(interaction.guildId);
            const nowPlayingChannels = new Map(); // guildId -> textChannelId
            if (res?.volume) res.volume.setVolume(vol);

            return interaction.reply(`🔊 Volumen ajustado a **${percent}%**.`);
        }
    } catch (e) {
        console.error('Error en comando:', e);
        const msg = `❌ Error: ${e?.message ?? e}`;
        if (interaction.deferred || interaction.replied) {
            await interaction.editReply(msg).catch(() => { });
        } else {
            await interaction.reply({ content: msg, ephemeral: true }).catch(() => { });
        }
    }
});

client.login(TOKEN);
