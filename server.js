const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");

const PORT = process.env.PORT || 3000;

// Free Official Government & PIB Hindi Live RSS Sources
const SOURCES = [
  {
    id: "PIBHindi",
    dept: "PIB Hindi (प्रेस सूचना ब्यूरो)",
    handle: "@PIBHindi",
    avatar: "PIB",
    url: "https://news.google.com/rss/search?q=PIB+Hindi+OR+site:pib.gov.in&hl=hi&gl=IN&ceid=IN:hi",
    urgentKeywords: ["चेतावनी", "अर्जेंट", "अलर्ट", "आपात", "बंद", "फैसला", "कैबिनेट"]
  },
  {
    id: "PIBEnglish",
    dept: "PIB India",
    handle: "@PIB_India",
    avatar: "PIB",
    url: "https://news.google.com/rss/search?q=site:pib.gov.in&hl=en-IN&gl=IN&ceid=IN:en",
    urgentKeywords: ["alert", "warning", "urgent", "cabinet", "emergency", "advisory"]
  },
  {
    id: "DDNews",
    dept: "Govt of India (PMO / Ministries)",
    handle: "@PMOIndia",
    avatar: "GOI",
    url: "https://news.google.com/rss/search?q=PMO+India+OR+FinMinIndia+OR+RailMinIndia+OR+IMDWeather&hl=hi&gl=IN&ceid=IN:hi",
    urgentKeywords: ["alert", "pm", "cabinet", "rbi", "imd", "warning", "अलर्ट", "मौसम"]
  }
];

let cachedItems = [];
const seenLinks = new Set();
const sseClients = new Set();

function fetchUrl(url) {
  return new Promise((resolve, reject) => {
    const client = url.startsWith("https") ? https : http;
    const req = client.get(
      url,
      {
        headers: {
          "User-Agent": "GovNotify/1.0 (+https://pib.gov.in)",
          Accept: "application/rss+xml, application/xml, text/xml, */*"
        },
        timeout: 10000
      },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          return fetchUrl(res.headers.location).then(resolve).catch(reject);
        }
        if (res.statusCode !== 200) {
          return reject(new Error(`HTTP ${res.statusCode}`));
        }
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => resolve(data));
      }
    );
    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy();
      reject(new Error("Request timeout"));
    });
  });
}

function decodeHtml(str) {
  return str
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/<[^>]*>/g, "")
    .trim();
}

function parseRssItems(xml, source) {
  const items = [];
  const itemRegex = /<item>([\s\S]*?)<\/item>/gi;
  let match;
  while ((match = itemRegex.exec(xml)) !== null) {
    const block = match[1];
    const titleMatch = block.match(/<title>([\s\S]*?)<\/title>/i);
    const linkMatch = block.match(/<link>([\s\S]*?)<\/link>/i);
    const pubDateMatch = block.match(/<pubDate>([\s\S]*?)<\/pubDate>/i);

    const title = titleMatch ? decodeHtml(titleMatch[1]) : "";
    const link = linkMatch ? decodeHtml(linkMatch[1]) : "";
    const pubDate = pubDateMatch ? decodeHtml(pubDateMatch[1]) : new Date().toUTCString();

    if (!title || !link) continue;

    const lower = title.toLowerCase();
    const urgent = source.urgentKeywords.some((kw) => lower.includes(kw.toLowerCase()));
    const dateObj = new Date(pubDate);
    const timeStr = isNaN(dateObj.getTime())
      ? new Date().toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" })
      : dateObj.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" });

    items.push({
      id: Buffer.from(link).toString("base64").slice(0, 16),
      dept: source.dept,
      handle: source.handle,
      avatar: source.avatar,
      category: source.id,
      urgent,
      time: timeStr,
      timestamp: isNaN(dateObj.getTime()) ? Date.now() : dateObj.getTime(),
      text: title,
      link
    });
  }
  return items;
}

function broadcastNewItem(item) {
  const payload = `data: ${JSON.stringify(item)}\n\n`;
  for (const res of sseClients) {
    res.write(payload);
  }
}

async function pollFeeds(isInitial = false) {
  for (const source of SOURCES) {
    try {
      const xml = await fetchUrl(source.url);
      const parsed = parseRssItems(xml, source);
      for (const item of parsed.slice(0, 15)) {
        if (!seenLinks.has(item.link)) {
          seenLinks.add(item.link);
          cachedItems.unshift(item);
          if (!isInitial) {
            broadcastNewItem(item);
          }
        }
      }
    } catch (err) {
      console.error(`[Feed Error] ${source.handle}: ${err.message}`);
    }
  }
  cachedItems.sort((a, b) => b.timestamp - a.timestamp);
  cachedItems = cachedItems.slice(0, 100);
}

const server = http.createServer((req, res) => {
  if (req.url === "/api/tweets") {
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    return res.end(JSON.stringify({ items: cachedItems, updatedAt: new Date().toISOString() }));
  }

  if (req.url === "/api/stream") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive"
    });
    res.write(": connected\n\n");
    sseClients.add(res);
    req.on("close", () => sseClients.delete(res));
    return;
  }

  // Serve index.html
  const filePath = path.join(__dirname, "public", "index.html");
  fs.readFile(filePath, (err, content) => {
    if (err) {
      res.writeHead(500);
      return res.end("Error loading UI");
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(content);
  });
});

(async () => {
  console.log("Fetching initial official government feeds...");
  await pollFeeds(true);
  console.log(`Loaded ${cachedItems.length} official items.`);

  // Poll every 60 seconds for real-time updates
  setInterval(() => pollFeeds(false), 60000);

  server.listen(PORT, () => {
    console.log(`GovNotify Live Server running at http://localhost:${PORT}`);
  });
})();
