---
name: deep-web-research
description: Multi-round, multi-source web retrieval playbook for hard fact-finding questions (social posts, rankings, chart images, long-tail foreign sites). Use when a simple search misses the answer or a target site is blocked.
whenToUse: The question asks for a specific person/number/date/name from a webpage, social post, video page, or ranking image, or the first search results are off-topic/blocked.
---

# Deep Web Research

## 1. Search before opening
- Call `web_search` once with up to 10 queries, typically 4–6 diverse variants:
  - exact entity + requested fact; shorter keyword-only variant;
  - Chinese translation if the source may be a Chinese platform;
  - platform name (微博 / 抖音 / 知乎 / B站 / 新浪新闻) or `"2026"` only when useful;
  - one query guessing the exact phrasing of the post (for example “9月互动榜单”).
- Check whether titles/snippets actually match the entity. If not, do NOT trust them; rewrite with fewer words or `"quoted phrases"`.

## 2. Open the source, not just snippets
- Prefer `open_page` over plain `web_fetch` for social/news/official pages: it retries user agents, extracts text + links + images, and falls back to mirrors.
- Weibo links from search often fail with a visitor system. `open_page` rewrites:
  - `m.weibo.cn/detail/<mid>` → `https://www.sina.cn/news/detail/<mid>.html`
  - `weibo.com/u/<uid>` → `https://www.sina.cn/media/<uid>`
  The mirror page contains the full post text and image list. On a user timeline, scan the text/dates to find the specific month's post, then call `open_page` on its `/news/detail/...` link.
- If a page is JS-only or 403, search for the same title on sina.cn / qq.com / 163.com / sohu.com, or search the official account name plus the month/event. Do not conclude “cannot verify” after only one blocked fetch.

## 3. Read chart/table images
- If the answer is likely in a ranking chart, screenshot, or table:
  1. `extract_images` on the page URL.
  2. Pick the content image (not avatars/logos), `download_file` it, then `read_image` on the saved path.
  3. Weibo image URLs from `extract_images` are already upgraded to `/large/`. If names/numbers are blurry, check other images in the post (multi-page carousel) or open the original post image URL directly.
  4. Read the row for the requested rank/name exactly; do not guess from memory. Cross-check the number/name against the post text if it is repeated there.

## 4. Budget and final answer
- Aim for 4–5 tool rounds; each `web_search` call should batch queries. Do not loop on the same failing query.
- When time is nearly up, give one concise plain-text answer with the single best-supported value. Never output tool-call markup.