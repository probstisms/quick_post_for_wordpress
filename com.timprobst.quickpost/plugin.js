// com.timprobst.quickpost
//
// Write posts to a self-hosted WordPress site from Tapestry's composer, and edit them. Made for people who use
// WordPress as a microblog: short text posts, photos, embeds, link cards, quoted Mastodon and Bluesky posts, and
// links with commentary. The feed shows the user's own recent posts, each with an Edit button.
//
// How it fits Tapestry (API 2.1):
//   * `load()` returns the user's newest published posts as timeline items;
//   * the `feeds` action "New Post" (role `compose`) opens an empty composer, and the `items` action "Edit" (also
//     `compose`) opens one filled in from that post;
//   * the composer's submit buttons are `drafts` actions: "send" creates the post through WordPress's REST API
//     (/wp/v2/posts), "saveEdit" updates the edited one (/wp/v2/posts/<id>);
//   * photos are pre-uploaded to the Media Library while the user is still writing (`uploadAttachment`);
//   * the composer's link card for a link in the text becomes a card in the post.
//
// Sign-in: WordPress application passwords over HTTP Basic auth. The user name and the application password come
// from ui-config.json; the password input is the "password" type, so Tapestry keeps it in the keychain. The header is
// only ever sent to the feed's own https host.

const IMAGE_MAX_BYTES = 8000000;      // a safe ceiling for shared hosting upload limits
const IMAGE_MAX_PIXELS = 2560;        // WordPress scales anything bigger down to 2560 px anyway
const MAX_IMAGES = 10;
const MAX_TAGS = 20;
const RECENT_POSTS = 10;             // how many of the user's own posts the feed shows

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

// The user's own newest published posts, each with an Edit button. Only their posts, not the whole site's: following
// the site is what Tapestry's RSS connector is for. An item's address is the post's permalink, the same one the
// site's RSS feed gives, so Tapestry's Crosstalk can match the two copies.
async function load() {
    const posts = await api("GET", "/wp/v2/posts", {
        params: { author: await currentUserId(), per_page: RECENT_POSTS, orderby: "date", order: "desc", _embed: "author" },
        auth: false
    });
    return (Array.isArray(posts) ? posts : []).map(itemForPost).filter(item => item != null);
}

function itemForPost(post) {
    const uri = safeHttpUrl(post?.link);
    if (uri == null || post.status != null && post.status != "publish") {
        return null;
    }
    const stamp = post.date_gmt ? `${post.date_gmt}Z` : post.date;
    const date = new Date(stamp);
    const item = Item.createWithUriDate(uri, isNaN(date.getTime()) ? new Date() : date);
    const title = decodeEntities(stripTags(post.title?.rendered ?? "")).trim();
    if (title.length > 0) {
        item.title = title;
    }
    item.body = post.content?.rendered ?? "";
    const author = Array.isArray(post._embedded?.author) ? post._embedded.author[0] : null;
    if (author?.name) {
        item.author = Identity.create(decodeEntities(author.name), author.slug || null, pickAvatar(author.avatar_urls), safeHttpUrl(author.link));
    }
    item.metadata = { postId: String(post.id) };
    item.actions.add("edit");
    return item;
}

async function performAction(actionId, target, actionValue) {
    switch (actionId) {
        case "newPost":
            return composeDraft();
        case "send":
            return sendDraft(target);
        case "edit":
            return composeEdit(target);
        case "saveEdit":
            return saveEdit(target);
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
    const status = (wantsPublished && canPublish) ? "publish" : "draft";

    const draft = Draft.create();
    draft.header = "New post";
    draft.metadata = { idempotencyKey: crypto.randomUUID() };
    draft.rules = composerRules(await composerAttributes(status, null));
    draft.actions.add("send");
    return draft;
}

// The Status and Categories choices. `categoryIds` is null for a new post, which starts on "Site default", or the
// post's current categories when editing. An edit has no "Site default": WordPress only applies it to new posts.
async function composerAttributes(status, categoryIds) {
    const canPublish = getItem("canPublish") != "no";
    const statusChoices = [];
    if (canPublish || status == "publish") {
        statusChoices.push({ value: "publish", label: "Publish", description: "Goes live on your site when you post", icon: "globe" });
    }
    if (!canPublish || status == "pending") {
        statusChoices.push({ value: "pending", label: "Submit for Review", description: "An editor publishes it", icon: "paperplane" });
    }
    statusChoices.push({ value: "draft", label: "Draft", description: "Saved in WordPress for you to finish", icon: "doc" });
    const icons = { publish: "globe", pending: "paperplane", draft: "doc" };

    const attributes = [
        {
            name: "status",
            label: "Status",
            defaultValue: status,
            icon: icons[status] ?? "doc",
            choices: statusChoices
        }
    ];

    const categories = await loadCategories();
    if (categories.length > 0) {
        // Pick one or more categories. On a new post, "Site default" stands alone: picking it clears the others, and
        // picking a category clears it. The composer hands back the chosen values comma-joined.
        const editing = categoryIds != null;
        const known = new Set(categories.map(category => String(category.id)));
        const choices = editing ? [] :
            [{ value: "default", label: "Site default", description: "WordPress picks the category", exclusive: true }];
        attributes.push({
            name: "category",
            label: "Categories",
            type: "multiple",
            defaultValue: editing ? categoryIds.map(String).filter(id => known.has(id)).join(",") : "default",
            requireSelection: true,
            icon: "folder",
            choices: choices.concat(categories.map(category => ({ value: String(category.id), label: category.name })))
        });
    }
    return attributes;
}

function composerRules(attributes) {
    return {
        characterUnit: "graphemes",
        fields: {
            title: { availability: "optional", placeholder: "Title", characterLimit: { maxLength: 200 } },
            body: { availability: "always", placeholder: "What's on your mind?" }
        },
        attributes: attributes,
        suggestions: setting("hashtagsToTags", "on") == "off" ? [] : ["#"],
        attachments: {
            // Up to 10 photos, and one link card beside them. Offering the link slot turns on the composer's own
            // link previews: it attaches a card for a link as it's typed, and the user can take the card off.
            slots: { media: [{ allow: ["image"], max: MAX_IMAGES }], link: [{ allow: ["link"] }] },
            combinations: [["media", "link"]]
        },
        media: {
            upload: "eager",
            supportsAltText: ["image"],
            altTextCharacterLimit: { maxLength: 1000 },
            preferredFormats: { image: ["jpeg", "png"] }
        }
    };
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

// What New Post and Edit both send: the title, the status, and the content built from the text, the
// photos, the link card and any quote cards. Photos added while composing are already in the Media Library (eager
// mode); their alt text is applied here, from its final value, because the user can change it after the upload.
// `keptQuotes` maps a post link to the quote card already in the post being edited, so an edit keeps the card as it
// was rather than reading the quoted post again.
async function postFrom(draft, keptQuotes) {
    const text = (draft.body ?? "").trim();
    const title = (draft.title ?? "").trim();
    const attachments = draft.attachments ?? [];
    const mediaAttachments = attachments.filter(attachment => attachment.kind == "media");
    const card = linkCardFrom(attachments);
    if (text.length == 0 && title.length == 0 && mediaAttachments.length == 0 && card == null) {
        throw userError("Write something first.");
    }

    const values = draft.attributeValues ?? {};
    const status = ["publish", "draft", "pending"].includes(values.status) ? values.status : "draft";

    const images = [];
    for (const attachment of mediaAttachments) {
        const metadata = attachment.metadata ?? {};
        let id = metadata.id;
        let url = metadata.url ?? attachment.url;
        if (!id) {
            if (attachment.file == null) {
                throw userError("One of the photos couldn't be read. Remove it and add it again.");
            }
            const media = await uploadImage(await fitImage(attachment.file));
            id = String(media.id);
            url = media.source_url;
        }
        const alt = (attachment.text ?? "").trim();
        // A photo that was already in the post being edited carries its old alt text; change it only if it changed.
        const changed = metadata.alt !== undefined ? alt != metadata.alt : alt.length > 0;
        if (changed) {
            await api("POST", `/wp/v2/media/${id}`, { json: { alt_text: alt } });
        }
        images.push({ id: Number(id), url: url, alt: alt });
    }

    // A Mastodon or Bluesky post link on a line of its own becomes a quote card. Read those posts now.
    const quotes = await readQuotes(text, keptQuotes ?? {});

    const payload = {
        title: title,
        content: buildContent(text, images, { quotes: quotes, card: card }),
        status: status
    };
    const categoryIds = categoryIdsFrom(values.category);
    if (categoryIds.length > 0) {
        payload.categories = categoryIds;
    }
    if (images.length > 0) {
        payload.featured_media = images[0].id;
    }
    return { payload, text, images };
}

async function sendDraft(draft) {
    const key = draft.metadata?.idempotencyKey ?? null;
    const { payload, text } = await postFrom(draft, {});
    if (setting("hashtagsToTags", "on") != "off") {
        const tagIds = await tagIdsFor(findHashtags(text));
        if (tagIds.length > 0) {
            payload.tags = tagIds;
        }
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

    // Nothing to hand back: Tapestry only re-saves items it already has, so the new post shows on the next refresh.
    return [];
}

// The categories the composer's Categories choice holds: a comma-joined list of ids, or "default" (or nothing) for the
// site's default category. Anything that isn't a category id is ignored.
function categoryIdsFrom(value) {
    const ids = [];
    for (const part of String(value ?? "").split(",")) {
        const trimmed = part.trim();
        if (/^\d+$/.test(trimmed) && !ids.includes(Number(trimmed))) {
            ids.push(Number(trimmed));
        }
    }
    return ids;
}

async function findRecentMatch(payload) {
    try {
        const recent = await api("GET", "/wp/v2/posts", {
            params: {
                author: await currentUserId(),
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

async function currentUserId() {
    const stored = getItem("userId");
    if (typeof stored == "string" && /^\d+$/.test(stored)) {
        return stored;
    }
    const me = await api("GET", "/wp/v2/users/me", { params: { context: "edit" } });
    setItem("userId", String(me.id));
    return String(me.id);
}

// ---------------------------------------------------------------------------------------------------------------
// Editing a post
//
// A post's Edit button opens the composer on that post, turned back into the plain text Quick Post writes from: paragraphs, embeds and quote cards become their links again, photos and the link card become
// attachments. Only posts made of those blocks can go back and forth without losing anything, so a post with other
// formatting (a list, a heading, bold text, a link with its own wording) is left for the WordPress editor.

async function composeEdit(item) {
    authHeaders();
    const id = String(item?.metadata?.postId ?? "");
    if (!/^\d+$/.test(id)) {
        throw userError("Couldn't tell which post this is.");
    }
    const post = await api("GET", `/wp/v2/posts/${id}`, { params: { context: "edit" } });
    if (String(post.author) != await currentUserId()) {
        throw userError("Quick Post only edits your own posts. Open this one in WordPress to change it.");
    }
    if (!["publish", "draft", "pending"].includes(post.status)) {
        const what = post.status == "future" ? "scheduled" : post.status == "private" ? "private" : "in the trash";
        throw userError(`This post is ${what} now. Open it in WordPress to change it.`);
    }
    const parts = postToComposer(post.content?.raw ?? "");
    if (parts == null) {
        throw userError("This post has formatting that Quick Post can't edit without losing it. Open it in WordPress " +
            "to change it.");
    }

    const draft = Draft.create();
    draft.header = "Edit post";
    draft.title = post.title?.raw ?? "";
    draft.body = parts.text;
    draft.attachments = parts.attachments;
    draft.metadata = {
        postId: String(post.id),
        itemUri: String(item.uri ?? ""),
        modified: String(post.modified_gmt ?? ""),
        keptQuotes: JSON.stringify(parts.quotes),
        hashtags: JSON.stringify(findHashtags(parts.text)),
        photos: JSON.stringify(parts.attachments.filter(item => item.kind == "media").map(item => item.metadata.id))
    };
    draft.rules = composerRules(await composerAttributes(post.status, Array.isArray(post.categories) ? post.categories : []));
    draft.actions.add("saveEdit");
    return draft;
}

async function saveEdit(draft) {
    const metadata = draft.metadata ?? {};
    const id = String(metadata.postId ?? "");
    if (!/^\d+$/.test(id)) {
        throw userError("Couldn't tell which post this is. Close the composer and tap Edit on the post again.");
    }
    // Someone may have changed the post in WordPress since the composer opened; don't overwrite that.
    const current = await api("GET", `/wp/v2/posts/${id}`, { params: { context: "edit" } });
    if (String(current.modified_gmt ?? "") != String(metadata.modified ?? "")) {
        throw userError("This post changed in WordPress after you opened it here. Close the composer and tap Edit " +
            "on the post again, so those changes aren't lost.");
    }

    const { payload, text, images } = await postFrom(draft, keptQuotesFrom(metadata.keptQuotes));

    // Tags: keep the post's tags, drop the ones whose #hashtag was taken out of the text, add new #hashtags.
    if (setting("hashtagsToTags", "on") != "off") {
        const now = findHashtags(text);
        const nowLower = now.map(name => name.toLowerCase());
        const removed = parseJson(metadata.hashtags, []).filter(name => !nowLower.includes(String(name).toLowerCase()));
        const removedIds = await tagIdsFor(removed, { create: false });
        const tags = (Array.isArray(current.tags) ? current.tags : []).filter(tag => !removedIds.includes(tag));
        for (const tag of await tagIdsFor(now)) {
            if (!tags.includes(tag)) {
                tags.push(tag);
            }
        }
        payload.tags = tags;
    }

    // With every photo taken out, a featured image that was one of them goes too.
    const oldPhotos = parseJson(metadata.photos, []).map(Number);
    if (images.length == 0 && oldPhotos.includes(Number(current.featured_media))) {
        payload.featured_media = 0;
    }

    const updated = await api("POST", `/wp/v2/posts/${id}`, { json: payload, params: { _embed: "author" } });

    // The timeline shows the edit. A post taken back to a draft or to review leaves the timeline.
    const item = updated?.status == "publish" ? itemForPost(updated) : null;
    if (item != null) {
        return [item];
    }
    const oldUri = safeHttpUrl(metadata.itemUri);
    return oldUri ? [Item.delete(oldUri)] : [];
}

function keptQuotesFrom(json) {
    const kept = {};
    const parsed = parseJson(json, {});
    if (parsed && typeof parsed == "object" && !Array.isArray(parsed)) {
        for (const [url, markup] of Object.entries(parsed)) {
            if (safeHttpUrl(url) && typeof markup == "string" && markup.startsWith("<!-- wp:quote")) {
                kept[url] = markup;
            }
        }
    }
    return kept;
}

function parseJson(value, fallback) {
    try {
        return JSON.parse(String(value)) ?? fallback;
    } catch (ignored) {
        return fallback;
    }
}

// Post content back into composer text and attachments, or null if it holds anything that wouldn't survive the trip.
function postToComposer(content) {
    const blocks = topLevelBlocks(content);
    if (blocks == null) {
        return null;
    }
    const parts = [];     // { text } for a line or paragraph, { card } for where the link card stood
    const photos = [];
    const quotes = {};
    let card = null;
    for (const block of blocks) {
        if (block.name == "image") {
            const photo = photoFromBlock(block);
            if (photo == null) {
                return null;
            }
            photos.push(photo);
            continue;
        }
        if (photos.length > 0) {
            return null;   // Quick Post puts photos after everything else; anything after them came from elsewhere
        }
        if (block.name == "paragraph") {
            const text = paragraphText(block);
            if (text == null) {
                return null;
            }
            parts.push({ text });
        } else if (block.name == "embed") {
            const url = safeHttpUrl(block.attrs?.url);
            if (url == null || embedForLine(url) == null) {
                return null;
            }
            parts.push({ text: url });
        } else if (block.name == "quote") {
            const url = quotedPostLink(block);
            if (url == null) {
                return null;
            }
            quotes[url] = block.raw;
            parts.push({ text: url });
        } else if (block.name == "group" && block.attrs?.className == "quickpost-link-card" && card == null) {
            card = cardFromBlock(block);
            if (card == null) {
                return null;
            }
            parts.push({ card });
        } else {
            return null;
        }
    }

    // A card that stood in for a link on its own line gets that line back; a card for a link inside the text doesn't.
    const texts = parts.filter(part => part.text != null).map(part => part.text);
    const lines = [];
    for (const part of parts) {
        if (part.text != null) {
            lines.push(part.text);
        } else if (!texts.some(text => linksIn(text).some(link => sameLink(link.url, part.card.url)))) {
            lines.push(part.card.url);
        }
    }
    return { text: lines.join("\n\n"), attachments: card ? photos.concat([card]) : photos, quotes };
}

// The top-level blocks of post content, each with its name, attributes, the markup between its comments and its whole
// markup. Null when anything sits outside a block or the comments don't pair up (a post from the classic editor).
function topLevelBlocks(content) {
    const pattern = /<!--\s+(\/?)wp:([a-z][a-z0-9_-]*(?:\/[a-z][a-z0-9_-]*)?)(?:\s+(\{[\s\S]*?\}))?\s+(\/?)-->/g;
    const blocks = [];
    let open = null;
    let depth = 0;
    let position = 0;
    let match;
    while ((match = pattern.exec(content)) != null) {
        const [whole, closing, name, json, selfClosing] = match;
        if (depth == 0) {
            if (closing || content.slice(position, match.index).trim() != "") {
                return null;
            }
            let attrs = {};
            if (json) {
                try {
                    attrs = JSON.parse(json);
                } catch (ignored) {
                    return null;
                }
            }
            if (selfClosing) {
                blocks.push({ name, attrs, inner: "", raw: whole });
                position = pattern.lastIndex;
            } else {
                open = { name, attrs, start: match.index, innerStart: pattern.lastIndex };
                depth = 1;
            }
        } else if (closing) {
            depth--;
            if (depth == 0) {
                if (name != open.name) {
                    return null;
                }
                blocks.push({ name: open.name, attrs: open.attrs, inner: content.slice(open.innerStart, match.index),
                              raw: content.slice(open.start, pattern.lastIndex) });
                position = pattern.lastIndex;
            }
        } else if (!selfClosing) {
            depth++;
        }
    }
    if (depth != 0 || content.slice(position).trim() != "") {
        return null;
    }
    return blocks;
}

function hasNoAttributes(block) {
    return block.attrs == null || Object.keys(block.attrs).length == 0;
}

// A plain paragraph's text: line breaks and links whose text is their own address, nothing else.
function paragraphText(block) {
    const match = /^\s*<p>([\s\S]*)<\/p>\s*$/.exec(block.inner);
    if (!hasNoAttributes(block) || match == null) {
        return null;
    }
    const html = match[1];
    let out = "";
    let position = 0;
    const pattern = /<a href="([^"<>]*)">([^<]*)<\/a>|<br\s*\/?>|<[^>]*>/gi;
    let tag;
    while ((tag = pattern.exec(html)) != null) {
        out += decodeEntities(html.slice(position, tag.index));
        if (/^<br/i.test(tag[0])) {
            out += "\n";
        } else if (tag[1] !== undefined) {
            const href = decodeEntities(tag[1]);
            const label = decodeEntities(tag[2]);
            const links = linksIn(label);
            const isOwnAddress = label == href ||
                (links.length == 1 && links[0].start == 0 && links[0].length == label.length && links[0].url == href);
            if (!isOwnAddress) {
                return null;
            }
            out += label;
        } else {
            return null;   // bold, italics, a styled span: formatting the composer can't show
        }
        position = tag.index + tag[0].length;
    }
    return out + decodeEntities(html.slice(position));
}

// A photo Quick Post added: an image block with its Media Library id, no link and no caption.
function photoFromBlock(block) {
    const id = Number(block.attrs?.id);
    if (!Number.isInteger(id) || id <= 0 || /<figcaption|<a\s/i.test(block.inner)) {
        return null;
    }
    const image = /<img\s[^>]*?src="([^"]*)"[^>]*?\balt="([^"]*)"/i.exec(block.inner);
    const url = image ? safeHttpUrl(decodeEntities(image[1])) : null;
    if (url == null) {
        return null;
    }
    const alt = decodeEntities(image[2]);
    return { kind: "media", mediaType: "image", url: url, text: alt, metadata: { id: String(id), url: url, alt: alt } };
}

// A quote card's own link: the last link in its citation (the date, linked to the quoted post).
function quotedPostLink(block) {
    if (!hasNoAttributes(block)) {
        return null;
    }
    const cite = /<cite>([\s\S]*)<\/cite>\s*<\/blockquote>\s*$/.exec(block.inner);
    if (cite == null) {
        return null;
    }
    const links = [...cite[1].matchAll(/<a href="([^"<>]*)">/g)];
    return links.length > 0 ? safeHttpUrl(decodeEntities(links.at(-1)[1])) : null;
}

// The link card's link, title, description, site name and picture. Reads both the framed card and the first
// version-2 card (a plain group with the site name in italics on the last line of the paragraph).
function cardFromBlock(block) {
    const heading = /<strong><a href="([^"<>]*)">([^<]*)<\/a><\/strong>/.exec(block.inner);
    const url = heading ? safeHttpUrl(decodeEntities(heading[1])) : null;
    if (url == null) {
        return null;
    }
    const card = { kind: "link", url: url, title: decodeEntities(heading[2]) };
    const paragraphs = [...block.inner.matchAll(/<p(?:\s[^>]*)?>([\s\S]*?)<\/p>/g)].map(match => match[1]);
    const lines = (paragraphs[0] ?? "").split("<br>");
    let siteName = null;
    if (paragraphs.length >= 2) {
        siteName = paragraphs[1];
        if (lines.length >= 2) {
            card.subtitle = decodeEntities(stripTags(lines.slice(1).join(" ")));
        }
    } else {
        const site = /^<em>([^<]*)<\/em>$/.exec(lines.at(-1) ?? "");
        siteName = site ? site[1] : null;
        if (lines.length == 3) {
            card.subtitle = decodeEntities(stripTags(lines[1]));
        }
    }
    if (siteName != null) {
        card.siteName = decodeEntities(stripTags(siteName));
    }
    const image = /<img\s[^>]*?src="([^"]*)"/.exec(block.inner);
    const imageUrl = image ? safeHttpUrl(decodeEntities(image[1])) : null;
    if (imageUrl) {
        card.image = imageUrl;
    }
    return card;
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
// ---------------------------------------------------------------------------------------------------------------
// Turning the composer's plain text into WordPress blocks

// Paragraphs are separated by a blank line; a single line break stays a line break. Links become real links. A link
// from a known media site that stands alone on its own line (YouTube, Instagram and the like) becomes an embed block,
// so WordPress shows the playable video or post; a link inside a sentence stays an ordinary link. Photos follow the
// text as image blocks, so the post opens cleanly in the block editor.
//
// `extras.quotes` maps a Mastodon or Bluesky post link that stands alone on its line to that post's quote card (see
// readQuotes). `extras.card` is the composer's link card: it takes the place of its link when the link stands alone
// on a line, and otherwise follows the text. A card for a link that's already embedded or quoted is left out.
function buildContent(text, images, extras = {}) {
    const quotes = extras.quotes ?? {};
    const card = extras.card ?? null;
    let cardDone = card == null;
    const blocks = [];
    for (const paragraph of text.split(/\n\s*\n/)) {
        let lines = [];
        const flush = () => {
            const joined = lines.join("\n").trim();
            if (joined.length > 0) {
                blocks.push(paragraphBlock(formatInline(joined)));
            }
            lines = [];
        };
        for (const line of paragraph.split(/\r?\n/)) {
            const url = standaloneLink(line);
            const isCardLink = !cardDone && url != null && sameLink(url, card.url);
            const quote = url != null ? quotes[url] : null;
            if (quote != null) {
                flush();
                blocks.push(quote);
                cardDone = cardDone || isCardLink;
                continue;
            }
            const embed = embedForLine(line);
            if (embed != null) {
                flush();
                blocks.push(embedBlock(embed));
                cardDone = cardDone || isCardLink;
            } else if (isCardLink) {
                flush();
                blocks.push(linkCardBlock(card));
                cardDone = true;
            } else {
                lines.push(line);
            }
        }
        flush();
    }
    if (!cardDone) {
        blocks.push(linkCardBlock(card));   // the link is inside the text, so the card follows it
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

function paragraphBlock(html) {
    return `<!-- wp:paragraph -->\n<p>${html}</p>\n<!-- /wp:paragraph -->`;
}

// ---------------------------------------------------------------------------------------------------------------
// Link cards
//
// When the composer shows a preview card for a link (its title, description, picture and site name, read from the
// page's Open Graph tags), the post gets the same card: a framed group block holding a Media & Text block, with a
// small picture beside the linked title and description (stacked on phones), and the site name in small type. The
// picture stays on the article's own site (nothing is copied into the Media Library). The markup is what the block
// editor itself saves for these blocks, so the card opens there without warnings. The group carries the class
// quickpost-link-card, so a theme can restyle it.

const CARD_FRAME = '{"className":"quickpost-link-card","style":{"border":{"width":"1px","style":"solid","radius":"12px",' +
    '"color":"#8080804d"},"spacing":{"padding":{"top":"12px","right":"12px","bottom":"12px","left":"12px"}}}}';
const CARD_FRAME_STYLE = "border-color:#8080804d;border-style:solid;border-width:1px;border-radius:12px;" +
    "padding-top:12px;padding-right:12px;padding-bottom:12px;padding-left:12px";

function linkCardFrom(attachments) {
    const link = attachments.find(attachment => attachment.kind == "link");
    const url = safeHttpUrl(link?.url);
    if (url == null) {
        return null;
    }
    const card = {
        url: url,
        title: oneLine(link.title, 200),
        subtitle: oneLine(link.subtitle, 300),
        siteName: oneLine(link.siteName, 100),
        image: safeHttpUrl(link.image)
    };
    // A card the composer couldn't fill in (the page had no preview) adds nothing to the link itself.
    return (card.title || card.image) ? card : null;
}

function linkCardBlock(card) {
    const href = escapeAttribute(card.url);
    const title = card.title || hostLabel(card.url);
    let text = `<strong><a href="${href}">${escapeHtml(title)}</a></strong>`;
    if (card.subtitle) {
        text += `<br>${escapeHtml(card.subtitle)}`;
    }
    const words = paragraphBlock(text) + "\n\n" +
        `<!-- wp:paragraph {"fontSize":"small"} -->\n` +
        `<p class="has-small-font-size">${escapeHtml(card.siteName || hostLabel(card.url))}</p>\n` +
        `<!-- /wp:paragraph -->`;
    let inner = words;
    if (card.image) {
        inner = `<!-- wp:media-text {"linkDestination":"custom","mediaType":"image","mediaWidth":30,"verticalAlignment":"center"} -->\n` +
            `<div class="wp-block-media-text is-stacked-on-mobile is-vertically-aligned-center" style="grid-template-columns:30% auto">` +
            `<figure class="wp-block-media-text__media"><a href="${href}"><img src="${escapeAttribute(card.image)}" ` +
            `alt="${escapeAttribute(title)}"/></a></figure><div class="wp-block-media-text__content">${words}</div></div>\n` +
            `<!-- /wp:media-text -->`;
    }
    return `<!-- wp:group ${CARD_FRAME} -->\n` +
        `<div class="wp-block-group quickpost-link-card has-border-color" style="${CARD_FRAME_STYLE}">${inner}</div>\n` +
        `<!-- /wp:group -->`;
}

// Two addresses for the same page, give or take https, www and a trailing slash.
function sameLink(a, b) {
    const key = url => String(url ?? "").trim().replace(/^https?:\/\//i, "").replace(/^www\./i, "").replace(/\/+$/, "").toLowerCase();
    return key(a).length > 0 && key(a) == key(b);
}

function hostLabel(url) {
    return (/^https?:\/\/(?:www\.)?([^\/?#:]+)/i.exec(url)?.[1] ?? String(url)).toLowerCase();
}

// Plain text on one line, cut to `max` characters.
function oneLine(value, max) {
    const characters = Array.from(String(value ?? "").replace(/\s+/g, " ").trim());
    return characters.length <= max ? characters.join("") : characters.slice(0, max - 1).join("").trimEnd() + "\u2026";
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

// The link on this line when it's the line's only content, or null.
function standaloneLink(line) {
    const trimmed = line.trim();
    if (trimmed.length == 0) {
        return null;
    }
    const links = linksIn(trimmed);
    if (links.length != 1 || links[0].start != 0 || links[0].length != trimmed.length) {
        return null;
    }
    return links[0].url;
}

function embedForLine(line) {
    const url = standaloneLink(line);
    if (url == null) {
        return null;   // not a link standing alone
    }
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

// The tag ids for these names, creating any tag that doesn't exist yet (unless `create` is false).
async function tagIdsFor(names, { create = true } = {}) {
    const ids = [];
    for (const name of names) {
        const found = await api("GET", "/wp/v2/tags", { params: { search: name, per_page: 20 }, auth: false });
        const lower = name.toLowerCase();
        const match = found.find(tag => decodeEntities(tag.name).toLowerCase() == lower || tag.slug == lower);
        if (match) {
            ids.push(match.id);
            continue;
        }
        if (!create) {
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
// Quote cards for Mastodon and Bluesky posts
//
// A link to a Mastodon or Bluesky post that stands alone on its line is read through that service's public API (no
// sign-in) and written into the WordPress post as a quote: the post's text, its photos, and a citation with the
// author's name and handle and the date, linked back to the original. It's plain blockquote markup with no scripts or
// frames, so it reads well on the site and wherever the post is shared from there (ActivityPub, Bluesky, RSS). If the
// post can't be read (deleted, private, not what the link looked like), the link simply stays a link.

const MAX_QUOTED_IMAGES = 4;

// Post link -> quote card markup, for each Mastodon or Bluesky post link that stands alone on a line and could be read.
// `kept` holds cards already in a post being edited, used as they are.
async function readQuotes(text, kept = {}) {
    const quotes = {};
    const seen = new Set();
    for (const line of text.split(/\r?\n/)) {
        const url = standaloneLink(line);
        if (url == null || seen.has(url)) {
            continue;
        }
        seen.add(url);
        let card = null;
        if (typeof kept[url] == "string") {
            card = kept[url];
        } else if (mastodonPostRef(url) != null) {
            const status = await readMastodonPost(mastodonPostRef(url));
            card = status ? mastodonQuoteBlock(status) : null;
        } else if (blueskyPostRef(url) != null) {
            const post = await readBlueskyPost(blueskyPostRef(url));
            card = post ? blueskyQuoteBlock(post) : null;
        }
        if (card != null) {
            quotes[url] = card;
        }
    }
    return quotes;
}

// One quote card. `paragraphs` are already-safe HTML; `warning`, the image alt text and `more.text` are plain text.
function quoteCardBlock({ warning, paragraphs, images, more, citation }) {
    const inner = [];
    if (warning) {
        inner.push(paragraphBlock(`<em>Content warning: ${escapeHtml(warning)}</em>`));
    }
    for (const paragraph of paragraphs) {
        inner.push(paragraphBlock(paragraph));
    }
    for (const image of images) {
        inner.push(
            `<!-- wp:image {"sizeSlug":"large","linkDestination":"none"} -->\n` +
            `<figure class="wp-block-image size-large"><img src="${escapeAttribute(image.url)}" ` +
            `alt="${escapeAttribute(image.alt)}"/></figure>\n` +
            `<!-- /wp:image -->`
        );
    }
    if (more) {
        inner.push(paragraphBlock(`<a href="${escapeAttribute(more.url)}">${escapeHtml(more.text)}</a>`));
    }
    return `<!-- wp:quote -->\n<blockquote class="wp-block-quote">${inner.join("\n\n")}<cite>${citation}</cite></blockquote>\n<!-- /wp:quote -->`;
}

function moreAttachments(count, service) {
    return count == 1 ? `See 1 more attachment on ${service}` : `See ${count} more attachments on ${service}`;
}

// "Name (@handle), Date" with the name linked to the profile and the date to the post.
function citationFor(name, handle, profileUrl, postUrl, createdAt, service) {
    const who = (profileUrl ? `<a href="${escapeAttribute(profileUrl)}">${escapeHtml(name)}</a>` : escapeHtml(name)) +
        (handle ? ` (${escapeHtml(handle)})` : "");
    const date = formatDate(createdAt);
    const when = postUrl ? `<a href="${escapeAttribute(postUrl)}">${date ?? "on " + service}</a>` : (date ?? "");
    return when.length > 0 ? `${who}, ${when}` : who;
}

// --- Mastodon

// The server and post id in a Mastodon post link: https://server/@user/123 (also @user@other.server, from a server
// showing another server's post) or https://server/users/user/statuses/123. Null for anything else.
function mastodonPostRef(url) {
    const match = /^https:\/\/([a-z0-9.-]+\.[a-z]{2,})(?::\d+)?\/(?:@[^\/\s]+|users\/[^\/\s]+\/statuses)\/(\d+)\/?$/i.exec(url);
    return match ? { host: match[1].toLowerCase(), id: match[2] } : null;
}

async function readMastodonPost(ref) {
    try {
        // A public read: no credentials go to the Mastodon server (the password header is only ever added for the
        // WordPress site's own address, in api()).
        const status = await fetch(`https://${ref.host}/api/v1/statuses/${ref.id}`).json();
        if (status == null || typeof status != "object" || typeof status.content != "string" || status.account == null) {
            return null;
        }
        if (status.visibility != "public" && status.visibility != "unlisted") {
            return null;   // only quote what anyone can already see
        }
        return status;
    } catch (error) {
        console.log(`Couldn't read the Mastodon post ${ref.host}/${ref.id}: ${error}`);
        return null;
    }
}

function mastodonQuoteBlock(status) {
    const postUrl = safeHttpUrl(status.url ?? status.uri);
    const media = Array.isArray(status.media_attachments) ? status.media_attachments : [];
    const images = status.sensitive === true ? [] :
        media.filter(item => item.type == "image" && safeHttpUrl(item.url)).slice(0, MAX_QUOTED_IMAGES);
    const notShown = media.length - images.length;
    const account = status.account;
    return quoteCardBlock({
        warning: decodeEntities((status.spoiler_text ?? "").trim()),
        paragraphs: mastodonParagraphs(status.content),
        images: images.map(image => ({ url: safeHttpUrl(image.url), alt: image.description ?? "" })),
        more: (notShown > 0 && postUrl) ? { url: postUrl, text: moreAttachments(notShown, "Mastodon") } : null,
        citation: citationFor(
            decodeEntities((account.display_name ?? "").trim() || account.username || "Someone"),
            mastodonHandle(account, status),
            safeHttpUrl(account.url),
            postUrl,
            status.created_at,
            "Mastodon")
    });
}

// "@user@server" from the post's account; Mastodon gives only "user" for its own local accounts.
function mastodonHandle(account, status) {
    const acct = String(account.acct ?? account.username ?? "");
    if (acct.includes("@")) {
        return "@" + acct;
    }
    const host = (/^https?:\/\/([^\/]+)/i.exec(account.url ?? status.url ?? "")?.[1] ?? "").toLowerCase();
    return host ? `@${acct}@${host}` : "@" + acct;
}

// Mastodon post HTML reduced to plain paragraphs: line breaks and links kept, everything else (spans, classes,
// attributes) dropped. Links keep their visible text and only http(s) addresses.
function mastodonParagraphs(html) {
    const paragraphs = [];
    const parts = String(html).split(/<\/p\s*>/i);
    for (const part of parts) {
        const inner = part.replace(/<p(\s[^>]*)?>/gi, "");
        let out = "";
        let position = 0;
        const linkPattern = /<a\s[^>]*?href\s*=\s*("([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a\s*>/gi;
        let match;
        while ((match = linkPattern.exec(inner)) != null) {
            out += cleanText(inner.slice(position, match.index));
            const href = safeHttpUrl(decodeEntities(match[2] ?? match[3] ?? ""));
            const label = cleanText(match[4]);
            out += href ? `<a href="${escapeAttribute(href)}">${label}</a>` : label;
            position = match.index + match[0].length;
        }
        out += cleanText(inner.slice(position));
        out = out.trim();
        if (out.length > 0) {
            paragraphs.push(out);
        }
    }
    return paragraphs;
}

// Text between tags: keep line breaks, drop any other tag, and re-escape so nothing in it can become markup.
function cleanText(fragment) {
    return fragment
        .split(/<br\s*\/?>/i)
        .map(piece => escapeHtml(decodeEntities(stripTags(piece))))
        .join("<br>");
}

// --- Bluesky

const BLUESKY_API = "https://public.api.bsky.app/xrpc";
// Labels that keep a quoted post's pictures out of the card (adult content and graphic media).
const BLUESKY_HIDDEN_LABELS = ["porn", "sexual", "nudity", "graphic-media", "gore"];

// The author (a handle or a did:) and record key in a Bluesky post link: https://bsky.app/profile/name/post/key.
function blueskyPostRef(url) {
    const match = /^https:\/\/bsky\.app\/profile\/([a-z0-9.-]+\.[a-z0-9-]+|did:[a-z]+:[a-z0-9._:%-]+)\/post\/([a-z0-9]+)\/?$/i.exec(url);
    return match ? { actor: match[1], rkey: match[2] } : null;
}

async function readBlueskyPost(ref) {
    try {
        // Public reads through Bluesky's own app view; nothing is signed in and no credentials are sent.
        let did = ref.actor;
        if (!did.toLowerCase().startsWith("did:")) {
            const resolved = await fetch(`${BLUESKY_API}/com.atproto.identity.resolveHandle?handle=${encodeURIComponent(ref.actor.toLowerCase())}`).json();
            did = resolved?.did;
        }
        if (!/^did:[a-z]+:[A-Za-z0-9._:%-]+$/.test(String(did ?? ""))) {
            return null;
        }
        const uri = `at://${did}/app.bsky.feed.post/${ref.rkey}`;
        const result = await fetch(`${BLUESKY_API}/app.bsky.feed.getPosts?uris=${encodeURIComponent(uri)}`).json();
        const post = Array.isArray(result?.posts) ? result.posts[0] : null;
        if (post == null || typeof post.record?.text != "string" || !/^did:[a-z]+:[A-Za-z0-9._:%-]+$/.test(String(post.author?.did ?? ""))) {
            return null;
        }
        // Someone who asked Bluesky not to show their posts to people who aren't signed in doesn't get quoted.
        const authorLabels = Array.isArray(post.author.labels) ? post.author.labels : [];
        if (authorLabels.some(label => label?.val == "!no-unauthenticated")) {
            return null;
        }
        return post;
    } catch (error) {
        console.log(`Couldn't read the Bluesky post ${ref.actor}/${ref.rkey}: ${error}`);
        return null;
    }
}

function blueskyQuoteBlock(post) {
    const author = post.author;
    const handle = typeof author.handle == "string" && author.handle != "handle.invalid" && /^[a-z0-9.-]+$/i.test(author.handle)
        ? author.handle.toLowerCase() : null;
    const profileUrl = `https://bsky.app/profile/${handle ?? author.did}`;
    const rkey = /\/app\.bsky\.feed\.post\/([a-z0-9]+)$/i.exec(String(post.uri ?? ""))?.[1];
    const postUrl = rkey ? `${profileUrl}/post/${rkey}` : null;

    const labels = [].concat(post.labels ?? [], author.labels ?? []).map(label => String(label?.val ?? ""));
    const hidePictures = labels.some(value => BLUESKY_HIDDEN_LABELS.includes(value));
    const media = blueskyMedia(post.embed);
    const shown = hidePictures ? [] :
        media.images.filter(image => safeHttpUrl(image?.fullsize)).slice(0, MAX_QUOTED_IMAGES);
    const notShown = media.images.length - shown.length + media.videos;

    const paragraphs = blueskyParagraphs(post.record.text, post.record.facets);
    if (media.external) {
        const label = oneLine(media.external.title, 200) || media.external.uri;
        paragraphs.push(`<a href="${escapeAttribute(media.external.uri)}">${escapeHtml(label)}</a>`);
    }

    return quoteCardBlock({
        warning: "",
        paragraphs: paragraphs,
        images: shown.map(image => ({ url: safeHttpUrl(image.fullsize), alt: String(image.alt ?? "") })),
        more: (notShown > 0 && postUrl) ? { url: postUrl, text: moreAttachments(notShown, "Bluesky") } : null,
        citation: citationFor(oneLine(author.displayName, 100) || handle || "Someone", handle ? "@" + handle : null,
            profileUrl, postUrl, post.record.createdAt, "Bluesky")
    });
}

// The pictures, videos and link card a Bluesky post carries (its embed "view"), including beside a quoted post.
function blueskyMedia(embed) {
    const result = { images: [], videos: 0, external: null };
    const visit = view => {
        const type = String(view?.$type ?? "");
        if (type.startsWith("app.bsky.embed.images")) {
            result.images.push(...(Array.isArray(view.images) ? view.images : []));
        } else if (type.startsWith("app.bsky.embed.video")) {
            result.videos++;
        } else if (type.startsWith("app.bsky.embed.external")) {
            const uri = safeHttpUrl(view.external?.uri);
            if (uri) {
                result.external = { uri: uri, title: view.external.title };
            }
        } else if (type.startsWith("app.bsky.embed.recordWithMedia")) {
            visit(view.media);
        }
    };
    visit(embed);
    return result;
}

// A Bluesky post's text as paragraphs, with its links, mentions and hashtags linked. Bluesky marks these as "facets"
// at UTF-8 byte offsets into the text.
function blueskyParagraphs(text, facets) {
    const bytes = new TextEncoder().encode(String(text));
    const decode = (start, end) => new TextDecoder().decode(bytes.slice(start, end));
    const usable = (Array.isArray(facets) ? facets : [])
        .filter(facet => Number.isInteger(facet?.index?.byteStart) && Number.isInteger(facet?.index?.byteEnd) &&
            facet.index.byteStart >= 0 && facet.index.byteStart < facet.index.byteEnd && facet.index.byteEnd <= bytes.length)
        .sort((a, b) => a.index.byteStart - b.index.byteStart);
    let html = "";
    let position = 0;
    for (const facet of usable) {
        const { byteStart, byteEnd } = facet.index;
        if (byteStart < position) {
            continue;
        }
        html += escapeHtml(decode(position, byteStart));
        const label = escapeHtml(decode(byteStart, byteEnd));
        const href = blueskyFacetLink(facet.features);
        html += href ? `<a href="${escapeAttribute(href)}">${label}</a>` : label;
        position = byteEnd;
    }
    html += escapeHtml(decode(position, bytes.length));
    return html.split(/\n\s*\n/)
        .map(paragraph => paragraph.trim())
        .filter(paragraph => paragraph.length > 0)
        .map(paragraph => paragraph.replace(/\r?\n/g, "<br>"));
}

function blueskyFacetLink(features) {
    for (const feature of Array.isArray(features) ? features : []) {
        const type = String(feature?.$type ?? "");
        if (type == "app.bsky.richtext.facet#link") {
            const uri = safeHttpUrl(feature.uri);
            if (uri) {
                return uri;
            }
        } else if (type == "app.bsky.richtext.facet#mention" && /^did:[a-z]+:[A-Za-z0-9._:%-]+$/.test(String(feature.did ?? ""))) {
            return `https://bsky.app/profile/${feature.did}`;
        } else if (type == "app.bsky.richtext.facet#tag" && typeof feature.tag == "string" && feature.tag.length > 0) {
            return `https://bsky.app/hashtag/${encodeURIComponent(feature.tag)}`;
        }
    }
    return null;
}

// --- Shared

function safeHttpUrl(url) {
    const value = String(url ?? "").trim();
    return /^https?:\/\/[^\s"'<>]+$/i.test(value) ? value : null;
}

function formatDate(iso) {
    const date = new Date(iso);
    if (isNaN(date.getTime())) {
        return null;
    }
    const months = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October",
        "November", "December"];
    return `${months[date.getUTCMonth()]} ${date.getUTCDate()}, ${date.getUTCFullYear()}`;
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
