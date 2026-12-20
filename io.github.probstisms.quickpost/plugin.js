// io.github.probstisms.quickpost
//
// Write new posts to a self-hosted WordPress site from Tapestry's composer. Made for people who use WordPress as a
// microblog: short text posts, photos, embeds and links with commentary. It only writes; to follow a site's posts,
// use Tapestry's own RSS connector.
//
// How it fits Tapestry (API 2.1):
//   * a `feeds` action with the `compose` role ("New Post") opens the composer with a Draft built here;
//   * the composer's submit button is the `drafts` action "send", which creates the post through WordPress's
//     REST API (/wp/v2/posts);
//   * photos are pre-uploaded to the Media Library while the user is still writing (`uploadAttachment`).
//
// Sign-in: WordPress application passwords over HTTP Basic auth. The user name and the application password come
// from ui-config.json; the password input is the "password" type, so Tapestry keeps it in the keychain. The header is
// only ever sent to the feed's own https host.

const IMAGE_MAX_BYTES = 8000000;      // a safe ceiling for shared hosting upload limits
const IMAGE_MAX_PIXELS = 2560;        // WordPress scales anything bigger down to 2560 px anyway
const MAX_IMAGES = 10;
const MAX_TAGS = 20;

let restBase = null;        // "https://site/wp-json" or "https://site/?rest_route=", found once per context
let siteIndex = null;       // the REST index (site name, icon), when it has been read
const attemptedSends = new Set();   // idempotency keys of sends that failed in this context (see sendDraft)

// ---------------------------------------------------------------------------------------------------------------
// Settings, sign-in and errors

function userError(message) {
    const error = new Error(message);
    error.userMessage = message;
    return error;
}

function setting(name, fallback) {
    // ui-config variables are set as globals before this script runs. Read each one with typeof, so a setting that
    // doesn't exist yet (an older feed, say) never throws a ReferenceError.
    const values = {
        username: typeof username == "undefined" ? undefined : username,
        appPassword: typeof appPassword == "undefined" ? undefined : appPassword,
        defaultStatus: typeof defaultStatus == "undefined" ? undefined : defaultStatus,
        hashtagsToTags: typeof hashtagsToTags == "undefined" ? undefined : hashtagsToTags
    };
    const value = values[name];
    return (typeof value == "string" && value.length > 0) ? value : fallback;
}

function siteAddress() {
    const raw = String(typeof site == "string" ? site : "").trim().replace(/\/+$/, "");
    if (!/^https:\/\/[^\/\s]+/i.test(raw)) {
        throw userError("Use your site's https:// address. This connector never sends your password over plain http.");
    }
    return raw;
}

function siteHost() {
    return siteAddress().replace(/^https:\/\//i, "").split("/")[0].toLowerCase();
}

function hostOf(url) {
    const match = /^https:\/\/([^\/?#]+)/i.exec(url);
    return match ? match[1].toLowerCase() : null;
}

function authHeaders() {
    const user = setting("username", "").trim();
    const password = setting("appPassword", "").trim();
    if (user.length == 0 || password.length == 0) {
        throw userError("Add your WordPress user name and application password in this feed's settings.");
    }
    // btoa only takes Latin-1, so encode as UTF-8 bytes first (a user name can have accents).
    const bytes = new TextEncoder().encode(`${user}:${password}`);
    let binary = "";
    for (const byte of bytes) {
        binary += String.fromCharCode(byte);
    }
    return { "Authorization": "Basic " + btoa(binary) };
}

// Turn a failed request into an Error whose userMessage the composer can show. Keeps WordPress's error code and data
// (for example term_exists' term_id) on the error for callers that want to recover.
async function explain(error) {
    if (error == null || error.name != "HTTPError") {
        return error;
    }
    let body = null;
    try {
        body = await error.response.json();
    } catch (ignored) {
        body = null;
    }
    const code = body?.code;
    const serverMessage = body?.message ? stripTags(decodeEntities(body.message)) : (error.userMessage ?? null);
    let message;
    if (error.status == 401) {
        message = "WordPress didn't accept the user name and application password. If both are right, your web host may be " +
            "removing the sign-in header before WordPress sees it. The connector's notes explain the fix.";
    } else if (serverMessage) {
        message = `WordPress said: ${serverMessage}`;
    } else {
        message = `WordPress returned an error (${error.status}).`;
    }
    const wrapped = userError(message);
    wrapped.status = error.status;
    wrapped.wpCode = code;
    wrapped.wpData = body?.data;
    return wrapped;
}

// ---------------------------------------------------------------------------------------------------------------
// The REST API

function apiUrl(base, path, params) {
    let url = base + path;
    const query = Object.entries(params ?? {})
        .filter(([key, value]) => value !== undefined && value !== null && value !== "")
        .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`)
        .join("&");
    if (query.length > 0) {
        url += (url.includes("?") ? "&" : "?") + query;
    }
    return url;
}

// Find the REST API: pretty permalinks first (/wp-json), then the ?rest_route= form that works on every site.
async function restRoot() {
    if (restBase != null) {
        return restBase;
    }
    const address = siteAddress();
    const cached = getItem("restBase");
    if (typeof cached == "string" && cached.startsWith(address)) {
        restBase = cached;
        return restBase;
    }
    for (const candidate of [`${address}/wp-json`, `${address}/?rest_route=`]) {
        try {
            const response = await fetch(candidate + "/").response();
            if (!response.ok) {
                continue;
            }
            const index = await response.json();
            if (index && Array.isArray(index.namespaces) && index.namespaces.includes("wp/v2")) {
                restBase = candidate;
                siteIndex = index;
                setItem("restBase", candidate);
                return restBase;
            }
        } catch (ignored) {
            // not JSON, or the request failed: try the next form
        }
    }
    throw userError("Couldn't find WordPress's REST API at this address. Check the site address, and that a security " +
        "plugin isn't turning the REST API off.");
}

// One REST call. `auth: false` skips the password for public reads (posts, tags, categories).
async function api(method, path, options = {}) {
    const base = await restRoot();
    const url = apiUrl(base, path, options.params);
    const headers = Object.assign({}, options.headers ?? {});
    if (options.auth !== false) {
        if (hostOf(url) != siteHost()) {
            throw userError("Refusing to send your password to another site.");
        }
        Object.assign(headers, authHeaders());
    }
    const request = { method: method, headers: headers };
    if (options.json !== undefined) {
        request.json = options.json;
    }
    if (options.body !== undefined) {
        request.body = options.body;
    }
    try {
        return await fetch(url, request).json();
    } catch (error) {
        throw await explain(error);
    }
}

async function readSiteIndex() {
    if (siteIndex == null) {
        try {
            siteIndex = await api("GET", "/", { auth: false });
        } catch (ignored) {
            siteIndex = {};
        }
    }
    return siteIndex;
}

// ---------------------------------------------------------------------------------------------------------------
// Interface functions

async function verify() {
    await restRoot();
    const me = await api("GET", "/wp/v2/users/me", { params: { context: "edit" } });
    const capabilities = me.capabilities ?? {};
    if (capabilities.edit_posts !== true) {
        throw userError("This WordPress user isn't allowed to write posts on this site.");
    }
    setItem("canPublish", capabilities.publish_posts === true ? "yes" : "no");
    setItem("userId", String(me.id));

    const index = await readSiteIndex();
    const avatar = pickAvatar(me.avatar_urls);
    const identity = Identity.create(me.name || me.slug, me.slug ? me.slug : null, avatar, me.link);
    const result = { accountIdentity: identity };
    const name = index?.name ? decodeEntities(index.name) : null;
    if (name) {
        result.displayName = name;
    }
    const icon = index?.site_icon_url || avatar;
    if (icon) {
        result.icon = icon;
    }
    return result;
}

// This connector only writes. Following a site's posts is what Tapestry's own RSS connector is for, so there's
// nothing to load into the timeline.
async function load() {
    return [];
}

async function performAction(actionId, target, actionValue) {
    if (actionId == "newPost") {
        return composeDraft();
    }
    if (actionId == "send") {
        return sendDraft(target);
    }
    throw new Error(`Unknown action: ${actionId}`);
}

async function suggest(match) {
    if (match[0] != "#" || setting("hashtagsToTags", "on") == "off") {
        return [];
    }
    const query = match.slice(1);
    if (query.length == 0) {
        return [];
    }
    const tags = await api("GET", "/wp/v2/tags", {
        params: { search: query, per_page: 10, orderby: "count", order: "desc" },
        auth: false
    });
    return tags
        .map(tag => ({ name: decodeEntities(tag.name), count: tag.count }))
        .filter(tag => /^[\p{L}\p{N}_]+$/u.test(tag.name))   // only tags that can be typed as one #word
        .map(tag => ({ value: "#" + tag.name, description: tag.count == 1 ? "1 post" : `${tag.count} posts` }));
}

async function uploadAttachment(file, attachedAs) {
    if (attachedAs != "image") {
        throw userError("Only photos can be added for now.");
    }
    const fitted = await fitImage(file);
    const media = await uploadImage(fitted);
    return UploadedAsset.create(fitted, { id: String(media.id), url: media.source_url });
}

// ---------------------------------------------------------------------------------------------------------------
// Composing

async function composeDraft() {
    authHeaders();   // fail now, with a clear message, rather than after the user has written the post

    const canPublish = getItem("canPublish") != "no";
    const wantsPublished = setting("defaultStatus", "Draft") == "Published";
    const statusChoices = [
        canPublish
            ? { value: "publish", label: "Publish", description: "Goes live on your site when you post", icon: "globe" }
            : { value: "pending", label: "Submit for Review", description: "An editor publishes it", icon: "paperplane" },
        { value: "draft", label: "Draft", description: "Saved in WordPress for you to finish", icon: "doc" }
    ];
    const defaultStatus = (wantsPublished && canPublish) ? "publish" : "draft";

    const attributes = [
        {
            name: "status",
            label: "Status",
            defaultValue: defaultStatus,
            icon: defaultStatus == "publish" ? "globe" : "doc",
            choices: statusChoices
        }
    ];

    const categories = await loadCategories();
    if (categories.length > 0) {
        attributes.push({
            name: "category",
            label: "Category",
            defaultValue: "default",
            icon: "folder",
            choices: [{ value: "default", label: "Site default" }]
                .concat(categories.map(category => ({ value: String(category.id), label: category.name })))
        });
    }

    const draft = Draft.create();
    draft.header = "New post";
    draft.metadata = { idempotencyKey: crypto.randomUUID() };
    draft.rules = {
        characterUnit: "graphemes",
        fields: {
            title: { availability: "optional", placeholder: "Title", characterLimit: { maxLength: 200 } },
            body: { availability: "always", placeholder: "What's on your mind?" }
        },
        attributes: attributes,
        suggestions: setting("hashtagsToTags", "on") == "off" ? [] : ["#"],
        attachments: {
            slots: { media: [{ allow: ["image"], max: MAX_IMAGES }] },
            combinations: [["media"]]
        },
        media: {
            upload: "eager",
            supportsAltText: ["image"],
            altTextCharacterLimit: { maxLength: 1000 },
            preferredFormats: { image: ["jpeg", "png"] }
        }
    };
    draft.actions.add("send");
    return draft;
}

async function loadCategories() {
    try {
        const categories = await api("GET", "/wp/v2/categories", {
            params: { per_page: 100, orderby: "count", order: "desc", hide_empty: "false" },
            auth: false
        });
        return categories.map(category => ({ id: category.id, name: decodeEntities(category.name) }));
    } catch (error) {
        console.log(`Couldn't read categories: ${error}`);
        return [];
    }
}

async function sendDraft(draft) {
    const text = (draft.body ?? "").trim();
    const title = (draft.title ?? "").trim();
    const mediaAttachments = (draft.attachments ?? []).filter(attachment => attachment.kind == "media");
    if (text.length == 0 && title.length == 0 && mediaAttachments.length == 0) {
        throw userError("Write something first.");
    }

    const values = draft.attributeValues ?? {};
    const status = ["publish", "draft", "pending"].includes(values.status) ? values.status : "draft";
    const key = draft.metadata?.idempotencyKey ?? null;

    // Photos: already uploaded while composing (eager mode); upload here only if that somehow didn't happen. Alt text
    // is applied now, from its final value, because the user can still change it after the upload.
    const images = [];
    for (const attachment of mediaAttachments) {
        let id = attachment.metadata?.id;
        let url = attachment.metadata?.url;
        if (!id) {
            const media = await uploadImage(await fitImage(attachment.file));
            id = String(media.id);
            url = media.source_url;
        }
        const alt = (attachment.text ?? "").trim();
        if (alt.length > 0) {
            await api("POST", `/wp/v2/media/${id}`, { json: { alt_text: alt } });
        }
        images.push({ id: Number(id), url: url, alt: alt });
    }

    const payload = {
        title: title,
        content: buildContent(text, images),
        status: status
    };
    if (setting("hashtagsToTags", "on") != "off") {
        const tagIds = await tagIdsFor(findHashtags(text));
        if (tagIds.length > 0) {
            payload.tags = tagIds;
        }
    }
    if (values.category && values.category != "default" && /^\d+$/.test(values.category)) {
        payload.categories = [Number(values.category)];
    }
    if (images.length > 0) {
        payload.featured_media = images[0].id;
    }

    // WordPress has no idempotency key. If an earlier attempt at this same draft failed (for example the connection
    // dropped after the server saved the post), look for that post before creating another one.
    if (key != null && attemptedSends.has(key)) {
        const existing = await findRecentMatch(payload);
        if (existing != null) {
            attemptedSends.delete(key);
            return [];
        }
    }

    try {
        await api("POST", "/wp/v2/posts", { json: payload });
    } catch (error) {
        if (key != null) {
            attemptedSends.add(key);
        }
        throw error;
    }

    // Nothing goes back to the timeline: this connector only writes, so the composer just closes.
    return [];
}

async function findRecentMatch(payload) {
    try {
        const recent = await api("GET", "/wp/v2/posts", {
            params: {
                author: getItem("userId"),
                status: "publish,draft,pending,future,private",
                context: "edit",
                per_page: 5,
                orderby: "date",
                order: "desc"
            }
        });
        return recent.find(post => post.content?.raw == payload.content && (post.title?.raw ?? "") == payload.title) ?? null;
    } catch (ignored) {
        return null;
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Media

async function fitImage(file) {
    return imageTransform(file, ["jpeg", "png"], { maxBytes: IMAGE_MAX_BYTES, maxPixels: IMAGE_MAX_PIXELS });
}

async function uploadImage(file) {
    return api("POST", "/wp/v2/media", {
        body: file,
        headers: { "Content-Disposition": `attachment; filename="${mediaFilename(file)}"` }
    });
}

function mediaFilename(file) {
    const extensions = { "image/jpeg": "jpg", "image/png": "png", "image/heic": "heic", "image/gif": "gif" };
    const extension = extensions[file?.mimeType] ?? "jpg";
    const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
    return `tapestry-${stamp}-${crypto.randomUUID().slice(0, 8)}.${extension}`;
}

// ---------------------------------------------------------------------------------------------------------------
// Turning the composer's plain text into WordPress blocks

// Paragraphs are separated by a blank line; a single line break stays a line break. Links become real links. A link
// from a known media site that stands alone on its own line (YouTube, Instagram and the like) becomes an embed block,
// so WordPress shows the playable video or post; a link inside a sentence stays an ordinary link. Photos follow the
// text as image blocks, so the post opens cleanly in the block editor.
function buildContent(text, images) {
    const blocks = [];
    for (const paragraph of text.split(/\n\s*\n/)) {
        let lines = [];
        const flush = () => {
            const joined = lines.join("\n").trim();
            if (joined.length > 0) {
                blocks.push(`<!-- wp:paragraph -->\n<p>${formatInline(joined)}</p>\n<!-- /wp:paragraph -->`);
            }
            lines = [];
        };
        for (const line of paragraph.split(/\r?\n/)) {
            const embed = embedForLine(line);
            if (embed != null) {
                flush();
                blocks.push(embedBlock(embed));
            } else {
                lines.push(line);
            }
        }
        flush();
    }
    for (const image of images) {
        blocks.push(
            `<!-- wp:image {"id":${image.id},"sizeSlug":"large","linkDestination":"none"} -->\n` +
            `<figure class="wp-block-image size-large"><img src="${escapeAttribute(image.url ?? "")}" ` +
            `alt="${escapeAttribute(image.alt)}" class="wp-image-${image.id}"/></figure>\n` +
            `<!-- /wp:image -->`
        );
    }
    return blocks.join("\n\n");
}

// Sites WordPress can embed, with the block attributes its editor saves for each. Only these become embeds: any other
// link on its own line (an article, say) stays a link, because WordPress would otherwise try to embed whatever the
// site offers, which for most news sites is nothing useful. Instagram needs help on a self-hosted site (see README).
const EMBED_PROVIDERS = [
    { slug: "youtube", type: "video", aspect: true, hosts: ["youtube.com", "youtu.be"] },
    { slug: "vimeo", type: "video", aspect: true, hosts: ["vimeo.com"] },
    { slug: "tiktok", type: "video", aspect: false, hosts: ["tiktok.com"] },
    { slug: "instagram", type: "rich", aspect: false, hosts: ["instagram.com", "instagr.am"] },
    { slug: "spotify", type: "rich", aspect: false, hosts: ["spotify.com"] },
    { slug: "soundcloud", type: "rich", aspect: false, hosts: ["soundcloud.com"] },
    { slug: "flickr", type: "photo", aspect: false, hosts: ["flickr.com", "flic.kr"] },
    { slug: "reddit", type: "rich", aspect: false, hosts: ["reddit.com"] }
];

function embedForLine(line) {
    const trimmed = line.trim();
    if (trimmed.length == 0) {
        return null;
    }
    const links = linksIn(trimmed);
    if (links.length != 1 || links[0].start != 0 || links[0].length != trimmed.length) {
        return null;   // not a link standing alone
    }
    const url = links[0].url;
    const host = (/^https?:\/\/([^\/?#:]+)/i.exec(url)?.[1] ?? "").toLowerCase();
    const provider = EMBED_PROVIDERS.find(candidate =>
        candidate.hosts.some(name => host == name || host.endsWith("." + name)));
    return provider ? { url: url, provider: provider } : null;
}

function embedBlock(embed) {
    const { url, provider } = embed;
    const attributes = { url: url, type: provider.type, providerNameSlug: provider.slug, responsive: true };
    let classes = `wp-block-embed is-type-${provider.type} is-provider-${provider.slug} wp-block-embed-${provider.slug}`;
    if (provider.aspect) {
        attributes.className = "wp-embed-aspect-16-9 wp-has-aspect-ratio";
        classes += " wp-embed-aspect-16-9 wp-has-aspect-ratio";
    }
    // JSON in a block comment must not contain "--", and WordPress escapes these characters the same way.
    const json = JSON.stringify(attributes)
        .replace(/--/g, "\\u002d\\u002d").replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026");
    return `<!-- wp:embed ${json} -->\n` +
        `<figure class="${classes}"><div class="wp-block-embed__wrapper">\n${escapeHtml(url)}\n</div></figure>\n` +
        `<!-- /wp:embed -->`;
}

function formatInline(raw) {
    let html = "";
    let position = 0;
    for (const link of linksIn(raw)) {
        if (link.start < position) {
            continue;
        }
        html += escapeHtml(raw.slice(position, link.start));
        const visible = raw.slice(link.start, link.start + link.length);
        html += `<a href="${escapeAttribute(link.url)}">${escapeHtml(visible)}</a>`;
        position = link.start + link.length;
    }
    html += escapeHtml(raw.slice(position));
    return html.replace(/\r?\n/g, "<br>");
}

function linksIn(text) {
    // extractLinks is Tapestry's own link detection (the same the composer uses for link cards).
    return typeof extractLinks == "function" ? extractLinks(text) : [];
}

// #words outside of links, in order, without repeats (case-insensitive). A tag needs at least one letter, so "#1"
// isn't one.
function findHashtags(text) {
    let scrubbed = text;
    for (const link of linksIn(text)) {
        scrubbed = scrubbed.slice(0, link.start) + " ".repeat(link.length) + scrubbed.slice(link.start + link.length);
    }
    const names = [];
    const seen = new Set();
    const pattern = /(^|[^\p{L}\p{N}_&#\/])#([\p{L}\p{N}_]*\p{L}[\p{L}\p{N}_]*)/gu;
    let match;
    while ((match = pattern.exec(scrubbed)) != null) {
        const name = match[2];
        if (!seen.has(name.toLowerCase())) {
            seen.add(name.toLowerCase());
            names.push(name);
        }
        if (names.length >= MAX_TAGS) {
            break;
        }
    }
    return names;
}

async function tagIdsFor(names) {
    const ids = [];
    for (const name of names) {
        const found = await api("GET", "/wp/v2/tags", { params: { search: name, per_page: 20 }, auth: false });
        const lower = name.toLowerCase();
        const match = found.find(tag => decodeEntities(tag.name).toLowerCase() == lower || tag.slug == lower);
        if (match) {
            ids.push(match.id);
            continue;
        }
        try {
            const created = await api("POST", "/wp/v2/tags", { json: { name: name } });
            ids.push(created.id);
        } catch (error) {
            if (error.wpCode == "term_exists" && error.wpData?.term_id) {
                ids.push(Number(error.wpData.term_id));
            } else {
                throw error;
            }
        }
    }
    return ids;
}

// ---------------------------------------------------------------------------------------------------------------
// Accounts

function pickAvatar(urls) {
    if (urls == null) {
        return null;
    }
    return urls["96"] ?? urls["48"] ?? urls["24"] ?? null;
}

// ---------------------------------------------------------------------------------------------------------------
// Text helpers

function escapeHtml(text) {
    return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeAttribute(text) {
    return escapeHtml(text).replace(/"/g, "&quot;");
}

function stripTags(html) {
    return String(html).replace(/<[^>]*>/g, "");
}

function decodeEntities(text) {
    const named = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: "\u00a0", hellip: "\u2026", ndash: "\u2013", mdash: "\u2014" };
    return String(text).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, entity) => {
        if (entity[0] == "#") {
            const code = entity[1].toLowerCase() == "x" ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
            return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
        }
        return named[entity.toLowerCase()] ?? whole;
    });
}
