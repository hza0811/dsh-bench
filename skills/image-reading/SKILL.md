---
name: image-reading
description: Inspect images, screenshots, ranking charts and tables found on web pages or attachments. Covers image discovery, large-size variants, referer rules and careful visual reading.
whenToUse: The answer is shown in a picture, ranking chart, screenshot, poster, or a page embeds a table/chart image.
---

# Image Reading

1. Discover images with `extract_images` (not just page text). It extracts lazy-load attributes, srcset, og:image and background images, and upgrades Sina/Weibo thumbnails (`/thumbnail/`, `/middle/`) to `/large/`.
2. If the page itself is blocked (403 / visitor system), call `open_page` first; it may reach a mirror with images, then run `extract_images` on the final URL shown in the result.
3. Download the best candidate with `download_file` (it retries desktop/mobile user agents and referer/no-referer). For hotlink-protected CDNs pass `referer` such as `https://weibo.com/` or the page URL.
4. Call `read_image` on the saved path and actually read the image:
   - For ranking charts, find the exact rank/column requested (for example “first place”, “highest”, “top 5”), and transcribe the name and number character by character.
   - If text is small/blurry, download the `/large/` or original variant, or inspect a different image from the same post (carousel pages).
   - Do not answer from the filename or alt text alone.
5. If the image contradicts a search snippet, trust what the original image/page shows, and seek a second source for dates/names when time allows.