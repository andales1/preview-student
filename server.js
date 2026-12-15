const express = require("express");
const { Parser } = require("htmlparser2");
const { fetchPublicPage, PreviewError } = require("./public-preview");
const path = require("path");

const app = express();
app.disable("x-powered-by");
app.use(express.urlencoded({ extended: false, limit: "16kb", parameterLimit: 8 }));
app.use(express.static(path.join(__dirname, "public"), { index: false }));

const saved = [
  {
    url: "https://example.edu/robotics",
    title: "Robotics club",
    snippet: "Shop hours, ride board, and the missing hex-driver thread."
  },
  {
    url: "https://example.edu/film",
    title: "Film society",
    snippet: "Thursday screening in the basement theater. Bring a chair."
  }
];

function extract(body, type) {
  const normalize = (text) => text.replace(/\s+/g, " ").trim();
  let text = body;
  let title = "";

  if (type !== "text/plain") {
    const hiddenTags = new Set(["script", "style", "template"]);
    const bodyParts = [];
    const titleParts = [];
    let hiddenDepth = 0;
    let inTitle = false;
    const parser = new Parser({
      onopentag(name) {
        if (hiddenTags.has(name)) hiddenDepth += 1;
        if (name === "title") inTitle = true;
      },
      onclosetag(name) {
        if (hiddenTags.has(name)) hiddenDepth -= 1;
        if (name === "title") inTitle = false;
      },
      ontext(value) {
        if (hiddenDepth === 0) {
          (inTitle ? titleParts : bodyParts).push(value);
        }
      },
    });
    parser.end(body);
    title = normalize(titleParts.join(""));
    text = bodyParts.join(" ");
  }

  text = normalize(text);
  return {
    title: title.slice(0, 120) || text.slice(0, 60) || "Untitled",
    snippet: text.slice(0, 240),
  };
}

app.get("/health", (_req, res) => {
  res.json({ ok: true });
});

app.get("/", (_req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.post("/preview", async (req, res) => {
  const submitted = req.body?.url;
  const url = typeof submitted === "string" ? submitted.trim() : "";
  res.set("Cache-Control", "no-store");
  if (!url || url.length > 2048) {
    return res.status(400).send(page("Paste a URL of up to 2,048 characters.", saved, null));
  }

  try {
    const { body, type, status } = await fetchPublicPage(url);
    const card = { url, ...extract(body, type), status };
    return res.send(page(null, saved, card));
  } catch (error) {
    const expected = error instanceof PreviewError;
    const message = expected ? error.message : "Could not fetch that URL.";
    return res.status(expected ? error.status : 502).send(page(message, saved, null));
  }
});

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function page(error, cards, fresh) {
  const list = cards
    .map(
      (card) => `<article class="card"><h2>${escapeHtml(card.title)}</h2><p>${escapeHtml(card.snippet)}</p><p class="url">${escapeHtml(card.url)}</p></article>`
    )
    .join("");
  const result = fresh
    ? `<article class="card fresh"><p class="status">${fresh.status}</p><h2>${escapeHtml(fresh.title)}</h2><p>${escapeHtml(fresh.snippet)}</p><p class="url">${escapeHtml(fresh.url)}</p></article>`
    : "";
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Preview</title>
  <link rel="stylesheet" href="/styles.css">
</head>
<body>
  <div class="shell">
    <header class="top">
      <a class="brand" href="/"><span class="mark">Pv</span><span><strong>Preview</strong><em>Club link cards</em></span></a>
    </header>
    <main>
      <section class="hero">
        <h1>Paste a club URL. Get a card.</h1>
        <p class="lede">Preview fetches a public page and shows its title and a short snippet. No account required.</p>
      </section>
      <form method="post" action="/preview" class="stack">
        <label><span>URL</span><input name="url" type="url" placeholder="https://..." maxlength="2048" required></label>
        <button type="submit">Preview</button>
      </form>
      ${error ? `<p class="flash">${escapeHtml(error)}</p>` : ""}
      ${result}
      <h2 class="section">Saved cards</h2>
      ${list}
    </main>
    <footer>Preview is unofficial. New cards are not saved.</footer>
  </div>
</body>
</html>`;
}

if (require.main === module) {
  const port = Number(process.env.PORT || 3000);
  app.listen(port, "0.0.0.0", () => {
    console.log("Preview listening on " + port);
  });
}

module.exports = app;
