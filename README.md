# Quick Post for WordPress

A [Tapestry](https://usetapestry.com) connector for people who use a self-hosted WordPress site as a microblog. It adds
a **New Post** button to your WordPress feed in Tapestry, so you can write a post in Tapestry's composer and publish it
straight to your site. The feed shows your 10 newest published posts, each with an **Edit** button.

It shows only your own posts. To follow the whole site, add its RSS feed with Tapestry's built-in feed connector, as
you would for any blog. If you follow your own RSS feed as well, Tapestry's Crosstalk feature can spot the same post in
both feeds, since the connector gives each post the same address the RSS feed does.

## What it does

- **Text posts**: the title is optional. A blank line starts a new paragraph, and links become real links. Posts are
  saved as normal WordPress blocks, so they open cleanly in the block editor.
- **Photos**: up to 10 per post, with alt text. They upload to your Media Library while you write. The first photo
  becomes the featured image, and all of them appear after the text.
- **Embeds**: a YouTube, Vimeo, TikTok, Instagram, Spotify, SoundCloud, Flickr or Reddit link on a line of its own
  becomes a WordPress embed, so the post shows the playable video or the post itself. Write your commentary above or
  below it.
- **Mastodon and Bluesky posts**: a link to a Mastodon or Bluesky post on a line of its own becomes a quote card: the
  post's text and photos, with the author's name and handle and the date, linked back to the original. It's plain
  quote markup, so it reads well on your site and wherever your post is shared from there. If the post is private,
  deleted or can't be read, the link stays a link.
- **Link cards**: when Tapestry's composer shows a preview card for a link you typed, the post gets the same card: a
  framed box with the article's picture beside its linked title and description (stacked on phones), and the site
  name in small type. A card for a link on a line of its own takes that line's place; a card for a link inside a
  sentence follows your text. Remove the card in the composer to keep just the link. The card is made of the block
  editor's own Group and Media & Text blocks, so it opens there without warnings, and the group has the class
  `quickpost-link-card` for your theme's CSS.
- **Edit**: the Edit button on one of your posts opens it in the composer, with its title, text, photos, link card,
  status and categories, and saves your changes to the same post. Change the status to Draft to take it off your
  site. Tags follow your #hashtags:
  remove one and its tag goes, add one and it's tagged. A post with formatting the composer can't show, such as bold
  text, a list or a link with its own wording, is left for the WordPress editor, so nothing is lost. If the post was
  changed in WordPress after you opened it, the save stops so those changes aren't overwritten.
- **Links with commentary**: a link inside a sentence stays an ordinary link, with its card after the text.
- **Status**: each post has a Publish or Draft choice in the composer. New posts start as drafts unless you change the
  feed setting "New Posts Start As". A user who can't publish gets "Submit for Review" instead.
- **Categories**: pick one or more of your site's categories, or use the site default.
- **Tags**: words written as #hashtags become WordPress tags. Existing tags are reused and new ones are created, and
  typing `#` suggests your existing tags. A feed setting turns this off.

## What you need

- Tapestry 2.1 or later.
- A self-hosted WordPress site served over `https://`, with its REST API turned on (it is unless a security plugin turns
  it off). Sites on WordPress.com aren't supported yet.
- A WordPress user who can write posts, and an application password for that user. Application passwords have been
  part of WordPress since version 5.6.

## Install

You don't need a Mac or any developer tools. Everything is done in Tapestry on your iPhone, iPad or Mac.

1. **Make an application password.** In your site's admin, open Users > Profile > Application Passwords. Name it
   "Tapestry" and copy the password it shows. You can revoke it there at any time.
2. **Add the connector.** Download `Quick-Post-for-WordPress.tapestry` from the latest release on the
   [Releases page](../../releases/latest). In Tapestry, go to Settings > Connectors > Add a Connector and pick the file.
3. **Add a feed.** In Tapestry, add a feed and choose Quick Post for WordPress. Enter your site's address, your WordPress
   user name and the application password. The password is kept in your keychain.
4. **Write a test post as a Draft first.** It won't go public, and you can delete it in WordPress afterward.

You can change the feed's two settings later in Tapestry: New Posts Start As, and Turn #hashtags into Tags. The feed
shows your 10 newest published posts. Drafts aren't shown, so open those in WordPress.

## For developers

The `.tapestry` file is built from the `com.timprobst.quickpost` folder with
[Tapestry Loom](https://apps.apple.com/app/tapestry-loom/id6578414736), Iconfactory's free Mac app: open the folder,
then use File > Save Plugin. Loom is also where you can test changes before building a new file. For each release,
raise `version` in `plugin-config.json`, build the file, and attach it to a new GitHub release.

## Troubleshooting

- **"WordPress didn't accept the user name and application password"** when both are right: some web hosts remove the
  `Authorization` header before WordPress sees it. Adding this line to your site's `.htaccess` file usually fixes it:
  `SetEnvIf Authorization "(.*)" HTTP_AUTHORIZATION=$1`
- **"Couldn't find WordPress's REST API"**: check the site address. The connector tries `/wp-json` first and then
  `?rest_route=`, so sites without pretty permalinks work too. A security plugin may be blocking the REST API.
- **Instagram links show as plain links**: WordPress removed Instagram from its built-in embeds in 2020. Turn on
  Jetpack's Shortcode Embeds feature (off by default; Jetpack > My Jetpack > Features), or install Meta's free Meta
  Embeds plugin, which needs no access token. Without either, Instagram links still appear as working links.

## Styling link cards

Link cards look like cards in any theme. For a little more polish (the whole card clickable, a soft background on
hover, rounded pictures, long text cut to four lines), paste `extras/link-card.css` into your theme's Additional CSS.

## Worth knowing

- **Publishing may share the post beyond your site.** If your site runs plugins such as ActivityPub, ATmosphere or
  Jetpack Social, a published post goes out through them exactly as a post from the WordPress editor does. Drafts aren't
  shared.
- **Your password only goes to your own site.** The connector sends it only to your site's own `https://` address,
  never over plain http and never to another site.
- **No double posts.** If a post fails because the connection dropped, trying again first checks whether WordPress
  already saved it.
- **Quoted posts are a copy.** A Mastodon or Bluesky post's text is copied into your post when you publish, and editing
  your post later keeps the copy as it was. Its photos still load from Mastodon or Bluesky, so they disappear if the
  original is deleted. Photos marked sensitive or adult aren't shown; the card links to them instead. Bluesky users
  who've asked not to be shown to signed-out visitors aren't quoted, so their links stay links.
- **Link card pictures load from the article's site.** Nothing is copied into your Media Library, so the picture
  disappears if the site removes it.
- **Discarded photos stay in the Media Library**, because they upload while you write.
- **Sharing from other apps**: Tapestry's documentation doesn't describe taking shares from another app's share sheet,
  so copy the link and paste it into the composer.

## Files

- `com.timprobst.quickpost/`: the connector (`plugin-config.json`, `ui-config.json`, `actions.json`, `plugin.js`, and
  the `README.md` that Tapestry shows in its settings).
- `extras/link-card.css`: optional CSS for link cards (see Styling link cards).
- `LICENSE`: the MIT license.
- `test/run-tests.mjs`: runs `plugin.js` in a stand-in for Tapestry's JavaScript environment against a fake WordPress
  site held in memory. Run `node test/run-tests.mjs` (Node 18 or later). It makes no network requests.

## How it works

Since version 2.0, Tapestry lets a connector open its own composer: a `feeds` action with the `compose` role returns a
draft, and the composer's Post button is a `drafts` action that receives the finished post. Edit is an `items` action
with the same role, which returns a draft already filled in from the post. See Tapestry's
[API documentation](https://github.com/TheIconfactory/Tapestry/blob/main/Documentation/API.md#composing). The connector
signs in to WordPress's REST API with HTTP Basic authentication and an application password, creates the post at
`/wp/v2/posts`, saves edits at `/wp/v2/posts/<id>`, uploads photos to `/wp/v2/media`, and looks up or creates tags at
`/wp/v2/tags`. Mastodon posts are read from the post's own server (`/api/v1/statuses/<id>`), and Bluesky posts from
Bluesky's public API (`public.api.bsky.app`), without signing in to either.

## Ideas for later versions

- Video uploads, scheduled posts, and post formats such as status, aside and link.

## Trademarks

WordPress is a trademark of the WordPress Foundation. This project isn't affiliated with or endorsed by the
WordPress Foundation or Automattic. Tapestry is made by the Iconfactory, which also isn't affiliated with this project.

## License

MIT. See `LICENSE`.
