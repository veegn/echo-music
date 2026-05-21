export interface PodcastTrack {
    songmid: string;
    songname: string;
    singer: string;
    albumname: string;
    intro: string;
    audioSize: number;
    duration: number;
    cachedAt: string;
    audioUrl: string;
    coverUrl: string;
}

const TAG = "PodcastFeed";

/** Escape XML special characters */
function escXml(s: string): string {
    return s
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&apos;");
}

/** Convert ISO 8601 to RFC 2822 (pubDate format) */
function isoToRfc2822(iso: string): string {
    try {
        const d = new Date(iso);
        if (isNaN(d.getTime())) {
            // Fallback to current time
            return new Date().toUTCString();
        }
        return d.toUTCString();
    } catch {
        return new Date().toUTCString();
    }
}

/**
 * Generate a higher-resolution cover URL from QQ Music's standard 300x300.
 * QQ Music supports T002R800x800 or T002R500x500 image sizes.
 */
function coverUrlToHiRes(coverUrl: string): string {
    // Replace 300x300 with 800x800 in the QQ Music photo URL pattern
    // Pattern: T002R300x300M000{albummid}.jpg
    return coverUrl.replace(/R300x300/, "R800x800");
}

/** Infer MIME type from file extension */
function mimeFromUrl(url: string): string {
    const ext = url.split(".").pop()?.toLowerCase() || "";
    switch (ext) {
        case "mp3": return "audio/mpeg";
        case "m4a": return "audio/x-m4a";
        case "aac": return "audio/aac";
        case "flac": return "audio/flac";
        case "ogg": return "audio/ogg";
        default: return "audio/mpeg";
    }
}

/** Format duration in seconds to HH:MM:SS or MM:SS */
function formatDuration(sec: number): string {
    if (!sec || sec <= 0) return "0:00";
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = Math.floor(sec % 60);
    if (h > 0) {
        return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
    }
    return `${m}:${String(s).padStart(2, "0")}`;
}

export interface PodcastFeedOptions {
    title?: string;
    description?: string;
    author?: string;
    link?: string;
    language?: string;
    imageUrl?: string;
    baseUrl?: string;
}

/**
 * Generate an Apple Podcasts-compatible RSS 2.0 XML feed from cached tracks.
 */
export function generateFeed(
    tracks: PodcastTrack[],
    options: PodcastFeedOptions = {},
): string {
    const {
        title = "Echo Music Offline Library",
        description = "Auto-generated podcast feed from cached QQ Music tracks.",
        author = "Echo Music",
        link = options.baseUrl || "",
        language = "zh-cn",
        imageUrl = "",
        baseUrl = "",
    } = options;

    // Channel-level image: prefer supplied, otherwise first track's cover
    const channelImage = imageUrl ||
        (tracks.length > 0 ? baseUrl + coverUrlToHiRes(tracks[0].coverUrl || "") : "");

    const items = tracks.map((track) => {
        const audioFullUrl = baseUrl + track.audioUrl;
        const coverFullUrl = baseUrl + coverUrlToHiRes(track.coverUrl || "");
        const fileType = mimeFromUrl(track.audioUrl);
        const pubDate = isoToRfc2822(track.cachedAt);
        const dur = formatDuration(track.duration || 0);
        const summary = track.intro || `${track.songname} - ${track.singer}`;

        return `    <item>
      <title>${escXml(track.songname)}</title>
      <itunes:title>${escXml(track.songname)}</itunes:title>
      <itunes:author>${escXml(track.singer)}</itunes:author>
      <itunes:summary>${escXml(summary)}</itunes:summary>
      <itunes:subtitle>${escXml(track.albumname)}</itunes:subtitle>
      <itunes:image href="${escXml(coverFullUrl)}" />
      <itunes:duration>${dur}</itunes:duration>
      <enclosure url="${escXml(audioFullUrl)}" length="${track.audioSize}" type="${fileType}" />
      <guid isPermaLink="false">${escXml(track.songmid)}</guid>
      <pubDate>${pubDate}</pubDate>
      <description>${escXml(summary)}</description>
    </item>`;
    }).join("\n");

    return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"
     xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"
     xmlns:content="http://purl.org/rss/1.0/modules/content/">
  <channel>
    <title>${escXml(title)}</title>
    <link>${escXml(link)}</link>
    <description>${escXml(description)}</description>
    <language>${language}</language>
    <itunes:author>${escXml(author)}</itunes:author>
    <itunes:summary>${escXml(description)}</itunes:summary>
    <itunes:image href="${escXml(channelImage)}" />
    <itunes:explicit>no</itunes:explicit>
    <itunes:category text="Music" />
${items}
  </channel>
</rss>`;
}
