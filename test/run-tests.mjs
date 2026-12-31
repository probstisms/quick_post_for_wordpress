// Runs the connector's plugin.js in a stand-in for Tapestry's JavaScript environment, against a fake WordPress
// site held in memory. Nothing here touches the network. Run with:  node test/run-tests.mjs
//
// The stand-in covers only what this connector uses: fetch (with .json() / .response()), Item, Identity, Draft,
// UploadedAsset, imageTransform, extractLinks, getItem/setItem, crypto.randomUUID, btoa and TextEncoder. It follows
// the Tapestry API document; the real app is still the final test.

import vm from "node:vm";
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginSource = fs.readFileSync(path.join(here, "..", "com.timprobst.quickpost", "plugin.js"), "utf8");

// ---------------------------------------------------------------------------------------------------------------
// A fake WordPress site

function fakeWordPress({ host = "blog.example.com", pretty = true, user = "sam", password = "abcd efgh ijkl mnop", canPublish = true } = {}) {
    const state = {
        requests: [],
        posts: [{ id: 1, status: "publish", link: `https://${host}/hello/`, date_gmt: "2026-12-01T15:00:00",
                  title: { rendered: "Hello &#8217;world&#8217;", raw: "Hello 'world'" },
                  content: { rendered: "<p>First post</p>", raw: "<p>First post</p>" }, author: 7,
                  modified_gmt: "2026-12-01T15:00:00", tags: [], categories: [1], featured_media: 0 }],
        tags: [{ id: 30, name: "WordPress", slug: "wordpress", count: 12 }, { id: 31, name: "open web", slug: "open-web", count: 3 }],
        categories: [{ id: 2, name: "Technology" }, { id: 3, name: "Photos" }],
        media: [],
        nextId: 100,
        dropNextPostResponse: false
    };
    const expectedAuth = "Basic " + Buffer.from(`${user}:${password}`).toString("base64");
    const me = { id: 7, name: "Sam", slug: "sam", link: `https://${host}/author/sam/`,
                 avatar_urls: { "96": "https://gravatar.example/sam96.png" },
                 capabilities: { edit_posts: true, publish_posts: canPublish } };

    function reply(status, body) { return { status, body }; }
    function wpError(status, code, message, data) { return reply(status, { code, message, data: Object.assign({ status }, data ?? {}) }); }

    function route(method, url, headers, body) {
        const parsed = new URL(url);
        if (parsed.host != host) return reply(404, "not here");
        let restPath, query = parsed.searchParams;
        if (pretty && parsed.pathname.startsWith("/wp-json")) {
            restPath = parsed.pathname.slice("/wp-json".length) || "/";
        } else if (query.has("rest_route")) {
            restPath = query.get("rest_route");
        } else {
            return reply(404, "<html>not found</html>");
        }
        const authed = headers["Authorization"] == expectedAuth;
        const needsAuth = (method != "GET") || query.get("context") == "edit" || restPath == "/wp/v2/users/me";
        if (needsAuth && !authed) {
            return headers["Authorization"] ? wpError(401, "incorrect_password", "The provided password is an invalid application password.")
                                           : wpError(401, "rest_not_logged_in", "You are not currently logged in.");
        }
        if (restPath == "/" || restPath == "") {
            return reply(200, { name: "Notes &amp; Links", site_icon_url: `https://${host}/icon.png`, namespaces: ["wp/v2", "oembed/1.0"] });
        }
        if (restPath == "/wp/v2/users/me") return reply(200, me);
        if (restPath == "/wp/v2/categories") return reply(200, state.categories);
        if (restPath == "/wp/v2/tags" && method == "GET") {
            const search = (query.get("search") ?? "").toLowerCase();
            return reply(200, state.tags.filter(tag => tag.name.toLowerCase().includes(search)));
        }
        if (restPath == "/wp/v2/tags" && method == "POST") {
            const name = body.name;
            const existing = state.tags.find(tag => tag.name.toLowerCase() == name.toLowerCase());
            if (existing) return wpError(400, "term_exists", "A term with the name provided already exists.", { term_id: existing.id });
            const tag = { id: state.nextId++, name, slug: name.toLowerCase(), count: 0 };
            state.tags.push(tag);
            return reply(201, tag);
        }
        if (restPath == "/wp/v2/media" && method == "POST") {
            const item = { id: state.nextId++, source_url: `https://${host}/wp-content/uploads/${headers["Content-Disposition"].match(/filename="([^"]+)"/)[1]}`,
                           alt_text: "", file: body };
            state.media.push(item);
            return reply(201, item);
        }
        let match;
        if ((match = /^\/wp\/v2\/media\/(\d+)$/.exec(restPath)) && method == "POST") {
            const item = state.media.find(m => m.id == Number(match[1]));
            Object.assign(item, body);
            return reply(200, item);
        }
        if (restPath == "/wp/v2/posts" && method == "GET") {
            let list = state.posts.slice().reverse();
            const statuses = query.get("context") == "edit" ? (query.get("status") ?? "publish").split(",") : ["publish"];
            list = list.filter(p => statuses.includes(p.status));
            const withAuthor = list.map(p => Object.assign({}, p, { _embedded: { author: [me] } }));
            return reply(200, withAuthor.slice(0, Number(query.get("per_page") ?? 10)));
        }
        if (restPath == "/wp/v2/posts" && method == "POST") {
            const id = state.nextId++;
            const post = { id, status: body.status, link: body.status == "publish" ? `https://${host}/p${id}/` : `https://${host}/?p=${id}`,
                           date_gmt: body.status == "publish" ? "2026-12-20T02:30:00" : null,
                           title: { rendered: body.title, raw: body.title }, content: { rendered: body.content, raw: body.content },
                           tags: body.tags ?? [], categories: body.categories ?? [], featured_media: body.featured_media ?? 0, author: 7,
                           modified_gmt: `2026-12-20T02:30:${String(state.nextId).padStart(2, "0")}` };
            state.posts.push(post);
            if (state.dropNextPostResponse) {
                state.dropNextPostResponse = false;
                return { dropped: true };
            }
            return reply(201, post);
        }
        if ((match = /^\/wp\/v2\/posts\/(\d+)$/.exec(restPath)) && method == "POST") {
            const post = state.posts.find(p => p.id == Number(match[1]));
            if (!post) return wpError(404, "rest_post_invalid_id", "Invalid post ID.");
            if (body.title !== undefined) post.title = { rendered: body.title, raw: body.title };
            if (body.content !== undefined) post.content = { rendered: body.content, raw: body.content };
            for (const key of ["status", "tags", "categories", "featured_media"]) if (body[key] !== undefined) post[key] = body[key];
            post.modified_gmt = `2026-12-21T09:00:${String(state.nextId++).padStart(2, "0")}`;
            state.updates = (state.updates ?? 0) + 1;
            return reply(200, post);
        }
        if ((match = /^\/wp\/v2\/posts\/(\d+)$/.exec(restPath)) && method == "GET") {
            const post = state.posts.find(p => p.id == Number(match[1]));
            return post ? reply(200, Object.assign({}, post, { _embedded: { author: [me] } })) : wpError(404, "rest_post_invalid_id", "Invalid post ID.");
        }
        return wpError(404, "rest_no_route", "No route was found matching the URL and request method.");
    }

    return { state, route, host };
}

// ---------------------------------------------------------------------------------------------------------------
// A stand-in Tapestry environment

function tapestry(wp, variables, remote = null) {
    const store = new Map();
    const log = [];

    class HTTPError extends Error {
        constructor(status, body, url) {
            super(`HTTP ${status} for ${url}`);
            this.name = "HTTPError";
            this.status = status;
            this.userMessage = (body && typeof body == "object" && body.message) ? body.message : null;
            this.response = { status, ok: false, json: async () => body, text: async () => JSON.stringify(body) };
        }
    }

    function fetch(url, options = {}) {
        const allowed = new Set(["method", "headers", "params", "body", "json", "form", "multipart", "base64", "authorizedField"]);
        for (const key of Object.keys(options)) if (!allowed.has(key)) throw new TypeError(`unknown option ${key}`);
        const method = (options.method ?? "GET").toUpperCase();
        const headers = Object.assign({}, options.headers ?? {});
        const body = options.json !== undefined ? options.json : options.body;
        wp.state.requests.push({ method, url, headers, body });
        const result = Promise.resolve((remote && remote(method, url, headers)) || wp.route(method, url, headers, body));
        const ok = r => r.status >= 200 && r.status < 300;
        return {
            json: async () => {
                const r = await result;
                if (r.dropped) throw new Error("The network connection was lost.");
                if (!ok(r)) throw new HTTPError(r.status, r.body, url);
                if (typeof r.body != "object") throw new SyntaxError("not JSON");
                return JSON.parse(JSON.stringify(r.body));
            },
            response: async () => {
                const r = await result;
                if (r.dropped) throw new Error("The network connection was lost.");
                return { status: r.status, ok: ok(r), json: async () => { if (typeof r.body != "object") throw new SyntaxError("not JSON"); return r.body; } };
            }
        };
    }

    const context = {
        console: { log: message => log.push(String(message)) },
        fetch,
        TextEncoder,
        TextDecoder,
        btoa: s => Buffer.from(s, "latin1").toString("base64"),
        crypto: { randomUUID: () => globalThis.crypto.randomUUID() },
        getItem: key => store.get(key),
        setItem: (key, value) => value == null ? store.delete(key) : store.set(key, String(value)),
        extractLinks: text => {
            const links = [];
            const pattern = /\bhttps?:\/\/[^\s]*[^\s.,;:!?)\]}]/g;
            let m;
            while ((m = pattern.exec(text)) != null) links.push({ url: m[0], start: m.index, length: m[0].length });
            return links;
        },
        imageTransform: async (file, formats, options) => Object.assign({}, file, { fitted: true, mimeType: "image/jpeg" }),
        Item: { createWithUriDate: (uri, date) => ({ kind: "item", uri, date, actions: new Set() }),
                delete: uri => ({ kind: "removal", uri }) },
        Identity: { create: (name, username, avatar, uri) => ({ kind: "identity", name, username, avatar, uri }) },
        Draft: { create: () => ({ kind: "draft", actions: new Set(), attachments: [], metadata: {}, attributeValues: {} }) },
        UploadedAsset: { create: (file, metadata) => ({ file, metadata }) }
    };
    Object.assign(context, variables);
    vm.createContext(context);
    vm.runInContext(pluginSource, context, { filename: "plugin.js" });
    return { context, store, log };
}

const defaults = { site: "https://blog.example.com", username: "sam", appPassword: "abcd efgh ijkl mnop",
                   defaultStatus: "Draft", hashtagsToTags: "on" };

// ---------------------------------------------------------------------------------------------------------------
// Tests

// The plugin runs in its own realm, so compare plain copies rather than objects from two realms.
const same = (actual, expected, message) => assert.deepEqual(JSON.parse(JSON.stringify(actual)), JSON.parse(JSON.stringify(expected)), message);

const tests = [];
function test(name, body) { tests.push({ name, body }); }

test("verify signs in and names the feed after the site", async () => {
    const wp = fakeWordPress();
    const { context, store } = tapestry(wp, defaults);
    const result = await context.verify();
    assert.equal(result.displayName, "Notes & Links");
    assert.equal(result.icon, "https://blog.example.com/icon.png");
    assert.equal(result.accountIdentity.name, "Sam");
    assert.equal(store.get("canPublish"), "yes");
    const signedIn = wp.state.requests.filter(r => r.headers.Authorization);
    assert.ok(signedIn.length > 0);
    assert.ok(signedIn.every(r => new URL(r.url).host == "blog.example.com"));
});

test("verify explains a rejected application password", async () => {
    const wp = fakeWordPress();
    const { context } = tapestry(wp, Object.assign({}, defaults, { appPassword: "wrong" }));
    await assert.rejects(context.verify(), error => /didn't accept/.test(error.userMessage));
});

test("an http:// address is refused before anything is sent", async () => {
    const wp = fakeWordPress();
    const { context } = tapestry(wp, Object.assign({}, defaults, { site: "http://blog.example.com" }));
    await assert.rejects(context.verify(), error => /https/.test(error.userMessage));
    assert.equal(wp.state.requests.length, 0);
});

test("missing password gives a clear message", async () => {
    const wp = fakeWordPress();
    const { context } = tapestry(wp, Object.assign({}, defaults, { appPassword: "" }));
    await assert.rejects(context.performAction("newPost", null), error => /application password/.test(error.userMessage));
});

test("sites without pretty permalinks work through ?rest_route=", async () => {
    const wp = fakeWordPress({ pretty: false });
    const { context, store } = tapestry(wp, defaults);
    await context.verify();
    assert.equal(store.get("restBase"), "https://blog.example.com/?rest_route=");
    const draft = await context.performAction("newPost", null);
    draft.body = "Posted through rest_route";
    draft.attributeValues = { status: "publish" };
    await context.performAction("send", draft);
    assert.equal(wp.state.posts.at(-1).content.raw.includes("Posted through rest_route"), true);
});

test("the feed shows your own published posts, each with an Edit button", async () => {
    const wp = fakeWordPress();
    wp.state.posts.push({ id: 2, status: "draft", link: "https://blog.example.com/?p=2", date_gmt: "2026-12-02T15:00:00",
                          title: { rendered: "", raw: "" }, content: { rendered: "<p>Unfinished</p>", raw: "" }, author: 7 });
    const { context } = tapestry(wp, defaults);
    await context.verify();
    const items = await context.load();
    assert.equal(items.length, 1, "drafts aren't shown");
    const [item] = items;
    assert.equal(item.uri, "https://blog.example.com/hello/");
    assert.equal(item.title, "Hello \u2019world\u2019");
    assert.equal(item.body, "<p>First post</p>");
    assert.equal(item.date.toISOString(), "2026-12-01T15:00:00.000Z");
    assert.equal(item.author.name, "Sam");
    same(item.metadata, { postId: "1" });
    assert.deepEqual([...item.actions], ["edit"]);
    const request = wp.state.requests.at(-1).url;
    assert.match(request, /author=7/);
    assert.match(request, /per_page=10/);
    assert.equal(wp.state.requests.at(-1).headers.Authorization, undefined, "reading published posts needs no password");
});

test("there is no Refresh action on timeline items", async () => {
    const wp = fakeWordPress();
    const { context } = tapestry(wp, defaults);
    await assert.rejects(context.performAction("refresh", { metadata: { id: "1" } }), /Unknown action/);
});

test("New Post opens a composer with status and category choices", async () => {
    const wp = fakeWordPress();
    const { context } = tapestry(wp, defaults);
    const draft = await context.performAction("newPost", null);
    assert.ok(draft.actions.has("send"));
    assert.equal(draft.rules.fields.body.availability, "always");
    assert.equal(draft.rules.fields.title.availability, "optional");
    const status = draft.rules.attributes.find(a => a.name == "status");
    assert.equal(status.defaultValue, "draft");
    const category = draft.rules.attributes.find(a => a.name == "category");
    same(category.choices.map(c => c.label), ["Site default", "Technology", "Photos"]);
    assert.ok(draft.metadata.idempotencyKey);
});

test("defaultStatus Published starts the composer on Publish", async () => {
    const wp = fakeWordPress();
    const { context } = tapestry(wp, Object.assign({}, defaults, { defaultStatus: "Published" }));
    const draft = await context.performAction("newPost", null);
    assert.equal(draft.rules.attributes.find(a => a.name == "status").defaultValue, "publish");
});

test("a user who can't publish gets Submit for Review instead", async () => {
    const wp = fakeWordPress({ canPublish: false });
    const { context } = tapestry(wp, Object.assign({}, defaults, { defaultStatus: "Published" }));
    await context.verify();
    const draft = await context.performAction("newPost", null);
    const status = draft.rules.attributes.find(a => a.name == "status");
    assert.equal(status.defaultValue, "draft");
    same(status.choices.map(c => c.value), ["pending", "draft"]);
});

test("Post publishes text, links, tags, category and a photo", async () => {
    const wp = fakeWordPress();
    const { context } = tapestry(wp, defaults);
    await context.verify();
    const draft = await context.performAction("newPost", null);
    const uploaded = await context.uploadAttachment({ mimeType: "image/heic", byteSize: 1000 }, "image");
    draft.title = "Trying Tapestry";
    draft.body = "Posting from #Tapestry to my #wordpress blog <3 & more.\nSecond line.\n\nSee https://usetapestry.com/docs. #Tapestry #1";
    draft.attributeValues = { status: "publish", category: "2" };
    draft.attachments = [{ kind: "media", mediaType: "image", text: "A \"test\" photo", metadata: uploaded.metadata, file: uploaded.file }];
    const result = await context.performAction("send", draft);

    const created = wp.state.posts.at(-1);
    assert.equal(created.status, "publish");
    assert.equal(created.title.raw, "Trying Tapestry");
    same(created.categories, [2]);
    const tapestryTag = wp.state.tags.find(t => t.name == "Tapestry");
    assert.ok(tapestryTag, "a new tag was created for #Tapestry");
    same(created.tags.sort(), [30, tapestryTag.id].sort(), "#wordpress reused the existing tag; #1 isn't a tag");
    const media = wp.state.media[0];
    assert.equal(created.featured_media, media.id);
    assert.equal(media.alt_text, "A \"test\" photo");
    assert.match(media.source_url, /tapestry-\d{14}-[0-9a-f-]{8}\.jpg$/);
    const content = created.content.raw;
    assert.match(content, /<p>Posting from #Tapestry to my #wordpress blog &lt;3 &amp; more\.<br>Second line\.<\/p>/);
    assert.match(content, /<a href="https:\/\/usetapestry\.com\/docs">https:\/\/usetapestry\.com\/docs<\/a>\. #Tapestry #1<\/p>/);
    assert.match(content, new RegExp(`<!-- wp:image \\{"id":${media.id},`));
    assert.match(content, /alt="A &quot;test&quot; photo"/);
    assert.equal((content.match(/<!-- wp:paragraph -->/g) ?? []).length, 2);
    same(result, [], "the composer just closes; nothing is added to the timeline");
});

test("Categories is a multiple choice, with Site default on its own", async () => {
    const wp = fakeWordPress();
    const { context } = tapestry(wp, defaults);
    const draft = await context.performAction("newPost", null);
    const category = draft.rules.attributes.find(a => a.name == "category");
    assert.equal(category.type, "multiple");
    assert.equal(category.defaultValue, "default");
    assert.equal(category.requireSelection, true);
    assert.equal(category.choices[0].exclusive, true);
});

test("a post can be filed in several categories", async () => {
    const wp = fakeWordPress();
    const { context } = tapestry(wp, defaults);
    const draft = await context.performAction("newPost", null);
    draft.body = "Two topics at once";
    draft.attributeValues = { status: "publish", category: "2,3" };
    await context.performAction("send", draft);
    same(wp.state.posts.at(-1).categories, [2, 3]);
    for (const [value, expected] of [["default", []], ["3", [3]], ["3, 2,3", [3, 2]], ["default,x,2", [2]], [undefined, []]]) {
        same(context.categoryIdsFrom(value), expected, String(value));
    }
});

test("a draft is saved in WordPress but not put in the timeline", async () => {
    const wp = fakeWordPress();
    const { context } = tapestry(wp, defaults);
    const draft = await context.performAction("newPost", null);
    draft.body = "Just a note";
    draft.attributeValues = { status: "draft", category: "default" };
    const result = await context.performAction("send", draft);
    same(result, []);
    const created = wp.state.posts.at(-1);
    assert.equal(created.status, "draft");
    same(created.categories, []);
});

test("an empty post is refused", async () => {
    const wp = fakeWordPress();
    const { context } = tapestry(wp, defaults);
    const draft = await context.performAction("newPost", null);
    draft.body = "   ";
    await assert.rejects(context.performAction("send", draft), error => /Write something/.test(error.userMessage));
});

test("retrying after a lost connection doesn't post twice", async () => {
    const wp = fakeWordPress();
    const { context } = tapestry(wp, defaults);
    await context.verify();
    const draft = await context.performAction("newPost", null);
    draft.body = "Only once, please";
    draft.attributeValues = { status: "publish", category: "default" };
    wp.state.dropNextPostResponse = true;
    await assert.rejects(context.performAction("send", draft));
    const before = wp.state.posts.length;
    const result = await context.performAction("send", draft);
    assert.equal(wp.state.posts.length, before, "no second post was created");
    same(result, []);
});

test("hashtags inside links are left alone, and the switch turns tags off", async () => {
    const wp = fakeWordPress();
    const { context } = tapestry(wp, Object.assign({}, defaults, { hashtagsToTags: "off" }));
    same(Array.from(context.findHashtags("see https://example.com/page#section and #real")), ["real"]);
    const draft = await context.performAction("newPost", null);
    same(Array.from(draft.rules.suggestions), []);
    draft.body = "No #tags here";
    draft.attributeValues = { status: "publish" };
    await context.performAction("send", draft);
    assert.equal(wp.state.posts.at(-1).tags.length, 0);
});

test("suggest offers existing one-word tags for #", async () => {
    const wp = fakeWordPress();
    const { context } = tapestry(wp, defaults);
    const rows = await context.suggest("#wor");
    same(rows.map(r => r.value), ["#WordPress"]);
    same(await context.suggest("@sam"), []);
});

test("a YouTube link on its own line becomes an embed between paragraphs", async () => {
    const wp = fakeWordPress();
    const { context } = tapestry(wp, defaults);
    const html = context.buildContent("Watch this:\nhttps://www.youtube.com/watch?v=abc123&t=42\nSo good.", []);
    const blocks = html.split("\n\n");
    assert.equal(blocks.length, 3);
    assert.match(blocks[0], /^<!-- wp:paragraph -->\n<p>Watch this:<\/p>/);
    assert.match(blocks[1], /^<!-- wp:embed \{"url":"https:\/\/www\.youtube\.com\/watch\?v=abc123\\u0026t=42","type":"video","providerNameSlug":"youtube","responsive":true,"className":"wp-embed-aspect-16-9 wp-has-aspect-ratio"\} -->/);
    assert.match(blocks[1], /<figure class="wp-block-embed is-type-video is-provider-youtube wp-block-embed-youtube wp-embed-aspect-16-9 wp-has-aspect-ratio"><div class="wp-block-embed__wrapper">\nhttps:\/\/www\.youtube\.com\/watch\?v=abc123&amp;t=42\n<\/div><\/figure>\n<!-- \/wp:embed -->$/);
    assert.match(blocks[2], /<p>So good\.<\/p>/);
});

test("Instagram, youtu.be and other known sites embed; articles and in-sentence links stay links", async () => {
    const wp = fakeWordPress();
    const { context } = tapestry(wp, defaults);
    const instagram = context.buildContent("https://www.instagram.com/p/C0deXyZ/", []);
    assert.match(instagram, /"providerNameSlug":"instagram"/);
    assert.match(instagram, /is-type-rich is-provider-instagram/);
    assert.doesNotMatch(instagram, /wp-embed-aspect/);
    assert.match(context.buildContent("  https://youtu.be/abc123  ", []), /"providerNameSlug":"youtube"/);
    assert.match(context.buildContent("https://m.youtube.com/watch?v=x1", []), /"providerNameSlug":"youtube"/);
    assert.match(context.buildContent("https://open.spotify.com/track/123", []), /"providerNameSlug":"spotify"/);
    const article = context.buildContent("Worth reading.\nhttps://www.nytimes.com/2026/12/19/tech/story.html", []);
    assert.doesNotMatch(article, /wp:embed/);
    assert.match(article, /<p>Worth reading\.<br><a href="https:\/\/www\.nytimes\.com\/2026\/12\/19\/tech\/story\.html">/);
    const inline = context.buildContent("Great clip at https://www.youtube.com/watch?v=x1 today", []);
    assert.doesNotMatch(inline, /wp:embed/);
    assert.match(inline, /<a href="https:\/\/www\.youtube\.com\/watch\?v=x1">/);
});

test("a post with commentary, an embed and a photo keeps that order", async () => {
    const wp = fakeWordPress();
    const { context } = tapestry(wp, defaults);
    const draft = await context.performAction("newPost", null);
    const uploaded = await context.uploadAttachment({ mimeType: "image/jpeg", byteSize: 10 }, "image");
    draft.body = "My take on this #music video:\n\nhttps://youtu.be/abc123";
    draft.attributeValues = { status: "publish" };
    draft.attachments = [{ kind: "media", mediaType: "image", metadata: uploaded.metadata, file: uploaded.file }];
    await context.performAction("send", draft);
    const content = wp.state.posts.at(-1).content.raw;
    const order = ["wp:paragraph", "wp:embed", "wp:image"].map(name => content.indexOf(`<!-- ${name}`));
    assert.ok(order[0] >= 0 && order[0] < order[1] && order[1] < order[2], content);
});

// ---------------------------------------------------------------------------------------------------------------
// Mastodon quote cards

function fakeMastodon(statuses) {
    const calls = [];
    const handler = (method, url, headers) => {
        const parsed = new URL(url);
        if (parsed.host == "blog.example.com") return null;   // not ours: the fake WordPress site answers
        calls.push({ method, url, headers });
        const match = /^\/api\/v1\/statuses\/(\d+)$/.exec(parsed.pathname);
        const status = match ? statuses[`${parsed.host}/${match[1]}`] : undefined;
        if (status === "html") return { status: 200, body: "<html>not an API</html>" };
        return status ? { status: 200, body: status } : { status: 404, body: { error: "Record not found" } };
    };
    return { handler, calls };
}

function sampleStatus(overrides = {}) {
    return Object.assign({
        id: "113000000000000001",
        url: "https://mastodon.social/@alex/113000000000000001",
        uri: "https://mastodon.social/users/alex/statuses/113000000000000001",
        created_at: "2026-12-19T16:30:00.000Z",
        visibility: "public",
        sensitive: false,
        spoiler_text: "",
        content: '<p>Big news for the <a href="https://mastodon.social/tags/openweb" class="mention hashtag" rel="tag">#<span>openweb</span></a> today.</p><p>Read more: <a href="https://example.org/story" rel="nofollow noopener" target="_blank"><span class="invisible">https://</span><span class="">example.org/story</span></a><br />Thanks &amp; enjoy</p>',
        account: { username: "alex", acct: "alex", display_name: "Alex <Rivera>", url: "https://mastodon.social/@alex" },
        media_attachments: []
    }, overrides);
}

async function postWith(context, body) {
    const draft = await context.performAction("newPost", null);
    draft.body = body;
    draft.attributeValues = { status: "publish" };
    await context.performAction("send", draft);
}

test("a Mastodon link on its own line becomes a quote card", async () => {
    const wp = fakeWordPress();
    const mastodon = fakeMastodon({ "mastodon.social/113000000000000001": sampleStatus() });
    const { context } = tapestry(wp, defaults, mastodon.handler);
    await postWith(context, "Worth a read:\nhttps://mastodon.social/@alex/113000000000000001\nAgreed.");
    const content = wp.state.posts.at(-1).content.raw;
    assert.match(content, /<!-- wp:quote -->\n<blockquote class="wp-block-quote">/);
    assert.match(content, /<p>Big news for the <a href="https:\/\/mastodon\.social\/tags\/openweb">#openweb<\/a> today\.<\/p>/);
    assert.match(content, /<p>Read more: <a href="https:\/\/example\.org\/story">https:\/\/example\.org\/story<\/a><br>Thanks &amp; enjoy<\/p>/);
    assert.match(content, /<cite><a href="https:\/\/mastodon\.social\/@alex">Alex &lt;Rivera&gt;<\/a> \(@alex@mastodon\.social\), <a href="https:\/\/mastodon\.social\/@alex\/113000000000000001">December 19, 2026<\/a><\/cite><\/blockquote>/);
    assert.doesNotMatch(content, /<span|class="mention|target=|<script|<iframe/);
    const order = ["Worth a read:", "wp:quote", "Agreed."].map(piece => content.indexOf(piece));
    assert.ok(order[0] < order[1] && order[1] < order[2], content);
    assert.equal(mastodon.calls.length, 1);
    assert.equal(mastodon.calls[0].url, "https://mastodon.social/api/v1/statuses/113000000000000001");
    assert.equal(mastodon.calls[0].headers.Authorization, undefined, "no password goes to the Mastodon server");
});

test("a post the server won't give out stays a plain link", async () => {
    const wp = fakeWordPress();
    const mastodon = fakeMastodon({
        "fosstodon.org/2": sampleStatus({ visibility: "private" }),
        "notmastodon.example/3": "html"
    });
    const { context } = tapestry(wp, defaults, mastodon.handler);
    await postWith(context, "https://mastodon.social/@alex/1\n\nhttps://fosstodon.org/@sam/2\n\nhttps://notmastodon.example/@who/3");
    const content = wp.state.posts.at(-1).content.raw;
    assert.doesNotMatch(content, /wp:quote/);
    assert.match(content, /<a href="https:\/\/mastodon\.social\/@alex\/1">/);
    assert.match(content, /<a href="https:\/\/fosstodon\.org\/@sam\/2">/);
    assert.match(content, /<a href="https:\/\/notmastodon\.example\/@who\/3">/);
    assert.equal(wp.state.posts.at(-1).status, "publish", "the post still goes out");
});

test("a Mastodon link inside a sentence isn't fetched or quoted", async () => {
    const wp = fakeWordPress();
    const mastodon = fakeMastodon({ "mastodon.social/113000000000000001": sampleStatus() });
    const { context } = tapestry(wp, defaults, mastodon.handler);
    await postWith(context, "As https://mastodon.social/@alex/113000000000000001 said, yes.");
    assert.equal(mastodon.calls.length, 0);
    assert.doesNotMatch(wp.state.posts.at(-1).content.raw, /wp:quote/);
});

test("quote cards carry photos with alt text, a content warning, and other servers' posts", async () => {
    const wp = fakeWordPress();
    const remotePost = sampleStatus({
        url: "https://social.example/@kim/99",
        spoiler_text: "Spoilers for the finale",
        account: { username: "kim", acct: "kim@social.example", display_name: "", url: "https://social.example/@kim" },
        media_attachments: [
            { type: "image", url: "https://files.mastodon.social/a.jpg", description: "A \"red\" door" },
            { type: "video", url: "https://files.mastodon.social/b.mp4", description: null }
        ]
    });
    const mastodon = fakeMastodon({ "mastodon.social/114": remotePost });
    const { context } = tapestry(wp, defaults, mastodon.handler);
    await postWith(context, "https://mastodon.social/@kim@social.example/114");
    const content = wp.state.posts.at(-1).content.raw;
    assert.match(content, /<p><em>Content warning: Spoilers for the finale<\/em><\/p>/);
    assert.match(content, /<img src="https:\/\/files\.mastodon\.social\/a\.jpg" alt="A &quot;red&quot; door"\/>/);
    assert.match(content, /<a href="https:\/\/social\.example\/@kim\/99">See 1 more attachment on Mastodon<\/a>/);
    assert.match(content, /<cite><a href="https:\/\/social\.example\/@kim">kim<\/a> \(@kim@social\.example\)/);
});

test("sensitive photos aren't shown in a quote card", async () => {
    const wp = fakeWordPress();
    const mastodon = fakeMastodon({ "mastodon.social/5": sampleStatus({
        sensitive: true,
        media_attachments: [{ type: "image", url: "https://files.mastodon.social/c.jpg", description: "x" }]
    }) });
    const { context } = tapestry(wp, defaults, mastodon.handler);
    await postWith(context, "https://mastodon.social/users/alex/statuses/5");
    const content = wp.state.posts.at(-1).content.raw;
    assert.doesNotMatch(content, /<img/);
    assert.match(content, /See 1 more attachment on Mastodon/);
});

test("unsafe links in a quoted post are dropped", async () => {
    const wp = fakeWordPress();
    const mastodon = fakeMastodon({ "mastodon.social/6": sampleStatus({
        content: '<p><a href="javascript:alert(1)">click</a> <script>bad()</script>ok</p>'
    }) });
    const { context } = tapestry(wp, defaults, mastodon.handler);
    await postWith(context, "https://mastodon.social/@alex/6");
    const content = wp.state.posts.at(-1).content.raw;
    assert.doesNotMatch(content, /javascript:|<script/);
    assert.match(content, /<p>click bad\(\)ok<\/p>/);
});

// ---------------------------------------------------------------------------------------------------------------
// Link cards

function articleCard(overrides = {}) {
    return Object.assign({
        kind: "link",
        url: "https://news.example.org/2026/12/story",
        title: "A <big> story & more",
        subtitle: "What happened,\n and why it matters.",
        siteName: "Example News",
        image: "https://news.example.org/images/story.jpg"
    }, overrides);
}

async function postDraft(context, body, attachments = [], extra = {}) {
    const draft = await context.performAction("newPost", null);
    draft.body = body;
    draft.attachments = attachments;
    draft.attributeValues = Object.assign({ status: "publish" }, extra);
    await context.performAction("send", draft);
}

test("the composer offers a link card beside photos", async () => {
    const { context } = tapestry(fakeWordPress(), defaults);
    const draft = await context.performAction("newPost", null);
    same(draft.rules.attachments, {
        slots: { media: [{ allow: ["image"], max: 10 }], link: [{ allow: ["link"] }] },
        combinations: [["media", "link"]]
    });
});

test("a link card takes the place of its link on a line of its own", async () => {
    const wp = fakeWordPress();
    const { context } = tapestry(wp, defaults);
    await postDraft(context, "Worth reading.\nhttps://news.example.org/2026/12/story\nMy take: yes.", [articleCard()]);
    const content = wp.state.posts.at(-1).content.raw;
    assert.match(content, /<!-- wp:group \{"className":"quickpost-link-card","style":\{"border":\{"width":"1px","style":"solid","radius":"12px","color":"#8080804d"\}/);
    assert.match(content, /<div class="wp-block-group quickpost-link-card has-border-color" style="border-color:#8080804d;border-style:solid;border-width:1px;border-radius:12px;/);
    assert.match(content, /<!-- wp:media-text \{"linkDestination":"custom","mediaType":"image","mediaWidth":30,"verticalAlignment":"center"\} -->/);
    assert.match(content, /<figure class="wp-block-media-text__media"><a href="https:\/\/news\.example\.org\/2026\/12\/story"><img src="https:\/\/news\.example\.org\/images\/story\.jpg" alt="A &lt;big&gt; story &amp; more"\/><\/a><\/figure>/);
    assert.match(content, /<p><strong><a href="https:\/\/news\.example\.org\/2026\/12\/story">A &lt;big&gt; story &amp; more<\/a><\/strong><br>What happened, and why it matters\.<\/p>/);
    assert.match(content, /<p class="has-small-font-size">Example News<\/p>/);
    const order = ["Worth reading.", "quickpost-link-card", "My take: yes."].map(piece => content.indexOf(piece));
    assert.ok(order[0] < order[1] && order[1] < order[2], content);
    assert.equal((content.match(/news\.example\.org\/2026\/12\/story/g) ?? []).length, 2, "the link isn't repeated as text");
    assert.equal(wp.state.media.length, 0, "the card's picture isn't copied into the Media Library");
});

test("a card for a link inside a sentence follows the text, before the photos", async () => {
    const wp = fakeWordPress();
    const { context } = tapestry(wp, defaults);
    const photo = await context.uploadAttachment({ name: "a.jpg", mimeType: "image/jpeg" }, "image");
    const media = { kind: "media", mediaType: "image", file: photo.file, metadata: photo.metadata, text: "" };
    await postDraft(context, "Good read at https://www.news.example.org/2026/12/story/ today.", [articleCard({ siteName: null, subtitle: "", image: null }), media]);
    const content = wp.state.posts.at(-1).content.raw;
    const order = ["Good read at", "quickpost-link-card", "wp-image-"].map(piece => content.indexOf(piece));
    assert.ok(order[0] >= 0 && order[0] < order[1] && order[1] < order[2], content);
    assert.match(content, /<p class="has-small-font-size">news\.example\.org<\/p>/, "the site name falls back to the address");
    assert.doesNotMatch(content, /wp:media-text/, "a card with no picture has no picture column");
});

test("no card for an embedded or quoted link, an empty card, or an unsafe one", async () => {
    const wp = fakeWordPress();
    const mastodon = fakeMastodon({ "mastodon.social/113000000000000001": sampleStatus() });
    const { context } = tapestry(wp, defaults, mastodon.handler);
    await postDraft(context, "https://www.youtube.com/watch?v=abc123", [articleCard({ url: "https://www.youtube.com/watch?v=abc123" })]);
    await postDraft(context, "https://mastodon.social/@alex/113000000000000001", [articleCard({ url: "https://mastodon.social/@alex/113000000000000001" })]);
    await postDraft(context, "https://news.example.org/x", [{ kind: "link", url: "https://news.example.org/x" }]);
    await postDraft(context, "javascript:alert(1)", [articleCard({ url: "javascript:alert(1)" })]);
    for (const post of wp.state.posts.slice(-4)) {
        assert.doesNotMatch(post.content.raw, /quickpost-link-card/);
    }
    await postDraft(context, "https://news.example.org/y", [articleCard({ url: "https://news.example.org/y", image: "javascript:alert(1)" })]);
    const content = wp.state.posts.at(-1).content.raw;
    assert.match(content, /quickpost-link-card/);
    assert.doesNotMatch(content, /<img|javascript:/);
});

// ---------------------------------------------------------------------------------------------------------------
// Bluesky quote cards

function fakeBluesky({ handles = {}, posts = {} } = {}) {
    const calls = [];
    const handler = (method, url, headers) => {
        const parsed = new URL(url);
        if (parsed.host != "public.api.bsky.app") return null;
        calls.push({ method, url, headers });
        if (parsed.pathname == "/xrpc/com.atproto.identity.resolveHandle") {
            const did = handles[parsed.searchParams.get("handle")];
            return did ? { status: 200, body: { did } } : { status: 400, body: { error: "InvalidRequest", message: "Unable to resolve handle" } };
        }
        if (parsed.pathname == "/xrpc/app.bsky.feed.getPosts") {
            const post = posts[parsed.searchParams.get("uris")];
            return { status: 200, body: { posts: post ? [post] : [] } };
        }
        return { status: 404, body: {} };
    };
    return { handler, calls };
}

function either(...handlers) {
    return (method, url, headers) => {
        for (const handler of handlers) {
            const result = handler(method, url, headers);
            if (result) return result;
        }
        return null;
    };
}

function sampleSkeet(overrides = {}) {
    const text = "Café 👋 news from example.com/story and @jo.bsky.social #openweb\n\nSecond paragraph";
    const at = needle => {
        const bytes = new TextEncoder().encode(text);
        const target = new TextEncoder().encode(needle);
        for (let i = 0; i <= bytes.length - target.length; i++) {
            if (target.every((b, j) => bytes[i + j] == b)) return { byteStart: i, byteEnd: i + target.length };
        }
        throw new Error("no " + needle);
    };
    return Object.assign({
        uri: "at://did:plc:abc123/app.bsky.feed.post/3kxyz",
        cid: "bafy",
        author: { did: "did:plc:abc123", handle: "pat.example.com", displayName: "Pat <Q>", labels: [] },
        record: {
            $type: "app.bsky.feed.post",
            text,
            createdAt: "2026-12-18T20:00:00.000Z",
            facets: [
                { index: at("example.com/story"), features: [{ $type: "app.bsky.richtext.facet#link", uri: "https://example.com/story" }] },
                { index: at("@jo.bsky.social"), features: [{ $type: "app.bsky.richtext.facet#mention", did: "did:plc:jo999" }] },
                { index: at("#openweb"), features: [{ $type: "app.bsky.richtext.facet#tag", tag: "openweb" }] }
            ]
        },
        embed: {
            $type: "app.bsky.embed.images#view",
            images: [{ thumb: "https://cdn.bsky.app/t/1.jpg", fullsize: "https://cdn.bsky.app/f/1.jpg", alt: "A \"blue\" sky" }]
        },
        labels: []
    }, overrides);
}

test("a Bluesky link on its own line becomes a quote card", async () => {
    const wp = fakeWordPress();
    const bluesky = fakeBluesky({ handles: { "pat.example.com": "did:plc:abc123" },
                                  posts: { "at://did:plc:abc123/app.bsky.feed.post/3kxyz": sampleSkeet() } });
    const { context } = tapestry(wp, defaults, bluesky.handler);
    await postDraft(context, "So true:\nhttps://bsky.app/profile/Pat.example.com/post/3kxyz");
    const content = wp.state.posts.at(-1).content.raw;
    assert.match(content, /<blockquote class="wp-block-quote"><!-- wp:paragraph -->\n<p>Café 👋 news from <a href="https:\/\/example\.com\/story">example\.com\/story<\/a> and <a href="https:\/\/bsky\.app\/profile\/did:plc:jo999">@jo\.bsky\.social<\/a> <a href="https:\/\/bsky\.app\/hashtag\/openweb">#openweb<\/a><\/p>/);
    assert.match(content, /<p>Second paragraph<\/p>/);
    assert.match(content, /<img src="https:\/\/cdn\.bsky\.app\/f\/1\.jpg" alt="A &quot;blue&quot; sky"\/>/);
    assert.match(content, /<cite><a href="https:\/\/bsky\.app\/profile\/pat\.example\.com">Pat &lt;Q&gt;<\/a> \(@pat\.example\.com\), <a href="https:\/\/bsky\.app\/profile\/pat\.example\.com\/post\/3kxyz">December 18, 2026<\/a><\/cite>/);
    assert.equal(bluesky.calls.length, 2);
    assert.ok(bluesky.calls.every(call => call.headers.Authorization === undefined), "no password goes to Bluesky");
    same(findHashtagTags(wp), [], "a hashtag inside the quoted post doesn't become a tag on the site");
});

function findHashtagTags(wp) {
    return wp.state.posts.at(-1).tags ?? [];
}

test("Bluesky: hidden authors stay links, adult pictures are left out, did: links need no lookup", async () => {
    const wp = fakeWordPress();
    const bluesky = fakeBluesky({
        handles: { "private.example.com": "did:plc:priv" },
        posts: {
            "at://did:plc:priv/app.bsky.feed.post/1aa": sampleSkeet({ author: { did: "did:plc:priv", handle: "private.example.com", labels: [{ val: "!no-unauthenticated" }] } }),
            "at://did:plc:abc123/app.bsky.feed.post/2bb": sampleSkeet({ uri: "at://did:plc:abc123/app.bsky.feed.post/2bb", labels: [{ val: "sexual" }] })
        }
    });
    const { context } = tapestry(wp, defaults, bluesky.handler);
    await postDraft(context, "https://bsky.app/profile/private.example.com/post/1aa\n\nhttps://bsky.app/profile/did:plc:abc123/post/2bb\n\nhttps://bsky.app/profile/nobody.example.com/post/3cc");
    const content = wp.state.posts.at(-1).content.raw;
    assert.equal((content.match(/<!-- wp:quote -->/g) ?? []).length, 1, "only the readable, public post is quoted");
    assert.match(content, /<p><a href="https:\/\/bsky\.app\/profile\/private\.example\.com\/post\/1aa">/);
    assert.match(content, /<p><a href="https:\/\/bsky\.app\/profile\/nobody\.example\.com\/post\/3cc">/);
    assert.doesNotMatch(content, /<img/);
    assert.match(content, /See 1 more attachment on Bluesky/);
    assert.ok(!bluesky.calls.some(call => call.url.includes("resolveHandle?handle=did")), "a did: link isn't looked up");
});

// ---------------------------------------------------------------------------------------------------------------
// Editing the latest post

async function writeRichPost(wp, context) {
    const photo = await context.uploadAttachment({ name: "a.jpg", mimeType: "image/jpeg" }, "image");
    const draft = await context.performAction("newPost", null);
    draft.title = "Weekend links";
    draft.body = "Morning reading for #coffee lovers.\nhttps://www.youtube.com/watch?v=abc123\n\nhttps://mastodon.social/@alex/113000000000000001\n\nGood piece: https://news.example.org/2026/12/story";
    draft.attachments = [{ kind: "media", mediaType: "image", file: photo.file, metadata: photo.metadata, text: "A cup" }, articleCard()];
    draft.attributeValues = { status: "publish", category: "2,3" };
    await context.performAction("send", draft);
    return wp.state.posts.at(-1);
}

async function editNewest(context) {
    const [item] = await context.load();
    return { item, draft: await context.performAction("edit", item) };
}

test("Edit opens a post as it was written", async () => {
    const wp = fakeWordPress();
    const mastodon = fakeMastodon({ "mastodon.social/113000000000000001": sampleStatus() });
    const { context } = tapestry(wp, defaults, mastodon.handler);
    await context.verify();
    const post = await writeRichPost(wp, context);
    const { item, draft } = await editNewest(context);
    assert.equal(item.uri, post.link);
    assert.equal(draft.header, "Edit post");
    assert.equal(draft.title, "Weekend links");
    assert.equal(draft.body, "Morning reading for #coffee lovers.\n\nhttps://www.youtube.com/watch?v=abc123\n\nhttps://mastodon.social/@alex/113000000000000001\n\nGood piece: https://news.example.org/2026/12/story");
    assert.deepEqual([...draft.actions], ["saveEdit"]);
    const [photo, card] = draft.attachments;
    same({ kind: photo.kind, text: photo.text, id: photo.metadata.id }, { kind: "media", text: "A cup", id: String(post.featured_media) });
    assert.match(photo.url, /^https:\/\/blog\.example\.com\/wp-content\/uploads\//);
    same(card, { kind: "link", url: "https://news.example.org/2026/12/story", title: "A <big> story & more",
                 subtitle: "What happened, and why it matters.", siteName: "Example News", image: "https://news.example.org/images/story.jpg" });
    const values = Object.fromEntries(draft.rules.attributes.map(a => [a.name, a.defaultValue]));
    same(values, { status: "publish", category: "2,3" });
    assert.ok(!draft.rules.attributes[1].choices.some(choice => choice.value == "default"), "no Site default when editing");

    // Saving it unchanged leaves the post exactly as it was, without reading the quoted post again.
    draft.attributeValues = { status: "publish", category: "2,3" };
    const fetchesBefore = mastodon.calls.length;
    const result = await context.performAction("saveEdit", draft);
    const saved = wp.state.posts.find(p => p.id == post.id);
    assert.equal(saved.content.raw, post.content.raw);
    assert.equal(mastodon.calls.length, fetchesBefore);
    assert.equal(wp.state.posts.length, 2, "edited in place, not posted again");
    assert.equal(result.length, 1);
    assert.equal(result[0].uri, post.link, "the timeline item is updated in place");
});

test("saving an edit updates text, tags, alt text, photos and status", async () => {
    const wp = fakeWordPress();
    const mastodon = fakeMastodon({ "mastodon.social/113000000000000001": sampleStatus() });
    const { context } = tapestry(wp, defaults, mastodon.handler);
    await context.verify();
    const post = await writeRichPost(wp, context);
    const coffeeTag = post.tags[0];
    const { draft } = await editNewest(context);
    draft.body = "Morning reading for #tea lovers.\n\nhttps://news.example.org/2026/12/story";
    draft.attachments[0].text = "A cup of tea";
    draft.attributeValues = { status: "publish", category: "3" };
    await context.performAction("saveEdit", draft);
    const saved = wp.state.posts.find(p => p.id == post.id);
    same(saved.categories, [3]);
    assert.ok(!saved.tags.includes(coffeeTag), "the #coffee tag went with its hashtag");
    assert.ok(saved.tags.some(id => wp.state.tags.find(tag => tag.id == id)?.name == "tea"));
    assert.equal(wp.state.media.find(m => m.id == post.featured_media).alt_text, "A cup of tea");
    assert.doesNotMatch(saved.content.raw, /wp:embed|wp:quote/);
    assert.match(saved.content.raw, /quickpost-link-card/, "the card took the place of its link again");
    assert.equal(saved.featured_media, post.featured_media);

    // Take the photo out and make it a draft: the featured image goes, and so does the timeline item.
    const again = await editNewest(context);
    again.draft.attachments = again.draft.attachments.filter(item => item.kind != "media");
    again.draft.attributeValues = { status: "draft", category: "3" };
    const result = await context.performAction("saveEdit", again.draft);
    const unpublished = wp.state.posts.find(p => p.id == post.id);
    assert.equal(unpublished.featured_media, 0);
    assert.equal(unpublished.status, "draft");
    same(result, [{ kind: "removal", uri: again.item.uri }]);
});

test("an edit isn't saved over changes made in WordPress meanwhile", async () => {
    const wp = fakeWordPress();
    const { context } = tapestry(wp, defaults);
    await context.verify();
    await postDraft(context, "First version");
    const { draft } = await editNewest(context);
    wp.state.posts.at(-1).modified_gmt = "2026-12-21T10:00:00";
    draft.body = "Second version";
    await assert.rejects(context.performAction("saveEdit", draft), /changed in WordPress after you opened it/);
    assert.match(wp.state.posts.at(-1).content.raw, /First version/);
});

test("Edit leaves other formatting, scheduled posts and classic posts to WordPress", async () => {
    const wp = fakeWordPress();
    const { context } = tapestry(wp, defaults);
    await context.verify();
    const [classic] = await context.load();
    await assert.rejects(context.performAction("edit", classic), /formatting that Quick Post can't edit/, "a classic-editor post");
    await postDraft(context, "Plain");
    const [item] = await context.load();
    wp.state.posts.at(-1).content.raw = "<!-- wp:paragraph -->\n<p>Some <strong>bold</strong> text</p>\n<!-- /wp:paragraph -->";
    await assert.rejects(context.performAction("edit", item), /formatting that Quick Post can't edit/);
    wp.state.posts.at(-1).content.raw = "<!-- wp:paragraph -->\n<p>See <a href=\"https://example.com\">this page</a></p>\n<!-- /wp:paragraph -->";
    await assert.rejects(context.performAction("edit", item), /formatting that Quick Post can't edit/);
    wp.state.posts.at(-1).status = "future";
    await assert.rejects(context.performAction("edit", item), /This post is scheduled/);
});

test("Edit reads a link card from the first version 2 format too", async () => {
    const wp = fakeWordPress();
    const { context } = tapestry(wp, defaults);
    await context.verify();
    await postDraft(context, "Placeholder");
    const [item] = await context.load();
    wp.state.posts.at(-1).content.raw = '<!-- wp:paragraph -->\n<p>My take.</p>\n<!-- /wp:paragraph -->\n\n' +
        '<!-- wp:group {"className":"quickpost-link-card"} -->\n<div class="wp-block-group quickpost-link-card"><!-- wp:image {"sizeSlug":"large","linkDestination":"custom"} -->\n' +
        '<figure class="wp-block-image size-large"><a href="https://news.example.org/a"><img src="https://news.example.org/a.jpg" alt="Big news"/></a></figure>\n<!-- /wp:image -->\n\n' +
        '<!-- wp:paragraph -->\n<p><strong><a href="https://news.example.org/a">Big news</a></strong><br>What it says.<br><em>Example News</em></p>\n<!-- /wp:paragraph --></div>\n<!-- /wp:group -->';
    const draft = await context.performAction("edit", item);
    assert.equal(draft.body, "My take.\n\nhttps://news.example.org/a");
    same(draft.attachments, [{ kind: "link", url: "https://news.example.org/a", title: "Big news", subtitle: "What it says.",
                               siteName: "Example News", image: "https://news.example.org/a.jpg" }]);
    draft.attributeValues = { status: "publish" };
    await context.performAction("saveEdit", draft);
    assert.match(wp.state.posts.at(-1).content.raw, /quickpost-link-card has-border-color/, "saving moves it to the framed card");
});

test("Edit refuses someone else's post", async () => {
    const wp = fakeWordPress();
    const { context } = tapestry(wp, defaults);
    await context.verify();
    await postDraft(context, "Mine");
    const [item] = await context.load();
    wp.state.posts.at(-1).author = 8;
    await assert.rejects(context.performAction("edit", item), /only edits your own posts/);
});

let failed = 0;
for (const { name, body } of tests) {
    try {
        await body();
        console.log(`ok    ${name}`);
    } catch (error) {
        failed++;
        console.log(`FAIL  ${name}\n      ${error.stack?.split("\n").slice(0, 4).join("\n      ")}`);
    }
}
console.log(`\n${tests.length - failed} of ${tests.length} passed`);
process.exit(failed == 0 ? 0 : 1);
