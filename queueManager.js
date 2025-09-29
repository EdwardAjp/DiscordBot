
class GuildQueue {
    constructor() {
        this.songs = []; // { title, url, requestedBy, duration }
        this.loop = false;
    }
}
class QueueManager {
    constructor() {
        this.queues = new Map(); // guildId -> GuildQueue
    }

    get(guildId) {
        if (!this.queues.has(guildId)) this.queues.set(guildId, new GuildQueue());
        return this.queues.get(guildId);
    }

    push(guildId, song) {
        const q = this.get(guildId);
        q.songs.push(song);
        return q;
    }

    shift(guildId) {
        const q = this.get(guildId);
        if (!q.songs.length) return null;
        const s = q.songs.shift();
        if (q.loop) q.songs.push(s);
        return s;
    }

    clear(guildId) {
        const q = this.get(guildId);
        q.songs = [];
    }
}
module.exports = new QueueManager();
