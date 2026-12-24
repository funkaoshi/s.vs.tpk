#!/usr/bin/env python3
"""Save the latest post from each blog in blogroll.opml to data/blogroll.json.

Hugo renders the blogroll page from that file, so the page is as fresh as the
last time this ran. A feed that can't be read keeps the post saved before, and
never fails the build. Standard library only, so there is nothing to patch.
"""

import html
import json
import queue
import re
import sys
import threading
import time
import urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import urljoin, urlsplit

ROOT = Path(__file__).resolve().parent.parent
OPML = ROOT / "static/grab-bag/blogroll.opml"
OUT = ROOT / "data/blogroll.json"
TIMEOUT = 10  # seconds for any one read
DEADLINE = 60  # seconds for all the feeds together
MAX_BYTES = 10_000_000
EXCERPT_LENGTH = 220
OLDEST = datetime.min.replace(tzinfo=timezone.utc)


class TextOnly(HTMLParser):
    def __init__(self):
        super().__init__()
        self.parts, self.skipping = [], 0

    def handle_starttag(self, tag, attrs):
        self.skipping += tag in ("script", "style")
        self.parts.append(
            " " if tag in ("p", "br", "div", "li", "h1", "h2", "h3") else ""
        )

    def handle_endtag(self, tag):
        if tag in ("script", "style") and self.skipping:
            self.skipping -= 1

    def handle_data(self, data):
        if not self.skipping:
            self.parts.append(data)


def plain(markup, limit):
    parser = TextOnly()
    parser.feed(markup)
    parser.close()
    text = re.sub(r"\s+", " ", "".join(parser.parts)).strip()
    if len(text) <= limit:
        return text
    return (text[:limit].rsplit(" ", 1)[0]).rstrip(" ,.;:") + "…"


def parse_date(text):
    # Python before 3.11 (such as the one macOS ships) can't read a trailing Z.
    text = re.sub(r"Z$", "+00:00", text.strip())
    for parse in (parsedate_to_datetime, datetime.fromisoformat):
        try:
            date = parse(text)
        except (TypeError, ValueError):
            continue
        # Unset dates (year 1, 1970) aren't real, and Hugo can't read years < 1000.
        if date.year < 1990:
            return None
        if date.tzinfo is None:
            date = date.replace(tzinfo=timezone.utc)
        return date.astimezone(timezone.utc)
    return None


def parse_post(entry, base):
    """Turn an RSS <item> or Atom <entry> into a post, or None if unusable."""
    fields, link = {}, ""
    for child in entry:
        name = child.tag.rsplit("}", 1)[-1]
        if name == "link" and child.get("href"):
            if child.get("rel", "alternate") == "alternate":
                link = link or child.get("href")
        elif name not in fields:
            # Atom's type="xhtml" nests real elements, hence itertext.
            fields[name] = "".join(child.itertext())
    guid = fields.get("guid", "")
    url = link or fields.get("link", "") or (guid if guid.startswith("http") else "")
    url = urljoin(base, url.strip()) if url.strip() else ""
    if urlsplit(url).scheme not in ("http", "https"):
        return None
    date = None
    for name in ("pubDate", "published", "date", "updated"):
        date = date or parse_date(fields.get(name, ""))
    body = next(
        (
            fields[n]
            for n in ("description", "summary", "encoded", "content")
            if fields.get(n, "").strip()
        ),
        "",
    )
    return {
        "title": plain(fields.get("title", ""), 200) or "Untitled",
        "url": url,
        "date": date,
        "excerpt": plain(body, EXCERPT_LENGTH),
    }


def try_parse_post(entry, base):
    """One malformed entry must not hide the rest of its feed."""
    try:
        return parse_post(entry, base)
    except (ValueError, OverflowError) as e:
        print(f"  skipped an entry in {base}: {e}", file=sys.stderr)
        return None


def latest_post(xml, base):
    now = datetime.now(timezone.utc)
    entries = [
        e
        for e in ET.fromstring(xml).iter()
        if e.tag.rsplit("}", 1)[-1] in ("item", "entry")
    ]
    # A future date is a scheduled post or a mistake; don't let it stick on top.
    posts = [
        p
        for p in (try_parse_post(e, base) for e in entries)
        if p and (p["date"] is None or p["date"] <= now)
    ]
    if not posts:
        raise ValueError("no usable posts")
    post = max(posts, key=lambda p: p["date"] or OLDEST)
    post["date"] = post["date"].strftime("%Y-%m-%dT%H:%M:%SZ") if post["date"] else ""
    return post


def download(url):
    request = urllib.request.Request(
        url, headers={"User-Agent": "Mozilla/5.0 (compatible; blogroll-fetch)"}
    )
    with urllib.request.urlopen(request, timeout=TIMEOUT) as response:
        xml = response.read(MAX_BYTES + 1)
    if len(xml) > MAX_BYTES:
        raise ValueError("feed too large")
    return xml


def download_all(urls):
    """Yield (url, xml, error) as downloads finish, until DEADLINE.

    TIMEOUT only limits each read, so a server that trickles data could go on
    forever. Daemon threads let the script finish without waiting for it.
    """
    done = queue.Queue()

    def work(url):
        try:
            done.put((url, download(url), None))
        except Exception as e:
            done.put((url, None, e))

    end = time.monotonic() + DEADLINE
    waiting = set(urls)
    for url in urls:
        threading.Thread(target=work, args=(url,), daemon=True).start()
    while waiting:
        try:
            result = done.get(timeout=max(0, end - time.monotonic()))
        except queue.Empty:
            break
        waiting.remove(result[0])
        yield result
    for url in waiting:
        yield url, None, TimeoutError(f"not finished after {DEADLINE} seconds")


def main():
    feeds = {
        o.get("xmlUrl"): html.unescape(o.get("title") or o.get("xmlUrl"))
        for o in ET.parse(OPML).iter("outline")
        if o.get("xmlUrl")
    }
    try:
        saved = json.loads(OUT.read_text())
    except (OSError, ValueError):
        saved = {}
    old = saved.get("posts", {})

    fetched = dict.fromkeys(feeds)  # keeps the OPML's order
    for url, xml, error in download_all(feeds):
        try:
            if error:
                raise error
            fetched[url] = latest_post(xml, url)
        except Exception as e:  # one bad feed must never stop the rest
            note = "keeping the saved post" if url in old else "no saved post"
            print(f"  failed: {feeds[url]}: {e} ({note})", file=sys.stderr)
    count = sum(1 for post in fetched.values() if post)
    print(f"Fetched {count} of {len(feeds)} feeds.")
    if not count:
        print("Nothing fetched; leaving the saved posts alone.", file=sys.stderr)
        return

    posts = {url: post or old.get(url) for url, post in fetched.items()}
    OUT.parent.mkdir(exist_ok=True)
    temp = OUT.with_suffix(".tmp")
    temp.write_text(
        json.dumps(
            {
                "fetched": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
                "posts": {url: post for url, post in posts.items() if post},
            },
            indent=2,
            ensure_ascii=False,
        )
        + "\n"
    )
    temp.replace(OUT)


if __name__ == "__main__":
    main()
