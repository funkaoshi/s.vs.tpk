# Posting from iOS

Write in iA Writer, share the file to a Shortcut, and the Shortcut commits it
to `master` through the GitHub contents API. The push triggers
`.github/workflows/deploy.yml`, which builds and rsyncs to prod. No git client
on the phone.

```
iA Writer ──share──▶ "Post to SvTPK" ──PUT /contents──▶ master ──▶ deploy.yml ──▶ prod
```

The Shortcut only ever creates files. It never overwrites, so it can't
clobber an existing post. To fix a post after the fact, edit it in the GitHub
web editor in Safari (that also deploys on commit).

## 1. The token

GitHub → Settings → Developer settings → Fine-grained tokens → Generate new.

| Setting            | Value                                    |
|--------------------|------------------------------------------|
| Resource owner     | funkaoshi                                |
| Expiration         | Custom, one year out (put it in a calendar) |
| Repository access  | Only select repositories → `s.vs.tpk`    |
| Permissions        | Repository → **Contents: Read and write** (Metadata: read is added automatically). Nothing else. |

The token lives in the Shortcut, which syncs through iCloud. That's why it is
scoped to one repo and one permission: the worst it can do is commit to this
blog. Commits made with a personal token *do* trigger workflows (unlike ones
made with the workflow's own `GITHUB_TOKEN`), which is the point.

When it expires the Shortcut will show GitHub's `Bad credentials` message.
Generate a new one and paste it into step 1 of the Shortcut.

## 2. The iA Writer template

Keep [`ia-writer-template.md`](ia-writer-template.md) in iA Writer and duplicate
it for each post. **The file name becomes the URL slug**, so name the file
before sharing: `Dragonmeet 2026.md` → `/microblog/dragonmeet-2026/`.

```markdown
---
title: ""
section: microblog   # blog | review | play-report
draft: false
img:
bluesky:
tag:
-
---
```

- `section` defaults to microblog. Delete the line and it's still microblog.
  The Shortcut strips this line before committing; Hugo works out the section
  from the folder.
- `date` is filled in by the Shortcut with the phone's current time and UTC
  offset. Write one yourself to backdate or schedule a post.
- `draft: true` commits the file but Hugo skips it (the workflow builds with
  bare `hugo`, no `-D`). Use it to test, or to park a post you'll finish on the
  laptop. Flip it to `false` later in the GitHub web editor to publish.
- An empty `tag:` list item (`-` on its own) is fine, Hugo ignores it.

## 3. The Shortcut

Shortcuts → + → name it **Post to SvTPK**. In its details: **Show in Share
Sheet** on, and set it to receive **Files** and **Text**. If there's no input:
**Stop and respond**.

Every "Match Text" below is a regular expression (ICU syntax, which is what
Shortcuts uses). Copy them exactly. Each `Stop` is *Show Alert* with the
message, then *Stop This Shortcut*, so nothing is sent unless every check
passes.

### Inputs

1. **Text** — paste the token. Rename the output variable `Token`.
2. **Get Text from** *Shortcut Input* → set variable `Post`.
3. **Get Details of Files** — *Name* of *Shortcut Input* → set variable `FileName`.
   If you shared text rather than a file this is empty, and the slug check
   below catches it.

### Slug from the file name

4. **Change Case** of `FileName` to *lowercase*.
5. **Replace Text** (Regular Expression on), applied in a chain, each taking
   the previous result:

   | Find                       | Replace with |
   |----------------------------|--------------|
   | `\.(md\|markdown\|txt)$`   | *(empty)*    |
   | `[\s_]+`                   | `-`          |
   | `[^a-z0-9-]`               | *(empty)*    |
   | `-+`                       | `-`          |
   | `^-\|-$`                   | *(empty)*    |

   (In the Shortcut the pipes are plain `|`; they're escaped here for the table.)
   Set variable `Slug`.
6. **If** `Slug` *does not have any value* → Stop: *"Name the file first — the
   file name becomes the URL."*
7. **If** `Slug` *is* `untitled` → same Stop. (iA's default name.)

### Front matter checks

8. **Match Text** `\A---\n([\s\S]*?)\n---\n` in `Post`.
   **If** *Matches does not have any value* → Stop: *"No front matter. Start
   from the template."*
   Otherwise **Get Group At Index 1** → set variable `FM`.

9. **Section.** **Match Text** `(?m)^section:\s*([a-z-]+)` in `FM`.
   If it has a value, **Get Group At Index 1** → `Section`; otherwise **Text**
   `microblog` → `Section`.
   Then **Match Text** `^(microblog|blog|review|play-report)$` in `Section`.
   **If** no match → Stop: *"Unknown section: [Section]"*.

10. **Title.** **Match Text** `(?m)^title:\s*["']?([^"'\s].*?)["']?\s*$` in `FM`.
    **If** no match → Stop: *"Title is empty."* (The template's `""` trips this
    on purpose.) Otherwise **Get Group At Index 1** → `Title`.

11. **Draft.** **Match Text** `(?m)^draft:(?!\s*(true|false)\s*$)` in `FM`.
    **If** it *has* a value → Stop: *"draft must be true or false."*

12. **Date.** **Match Text** `(?m)^date:` in `FM`.
    - **If** it has a value: **Match Text**
      `(?m)^date:\s*\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2})?([+-]\d{2}:\d{2}|Z)?)?\s*$`
      in `FM`. If *no* match → Stop: *"date isn't ISO 8601 (2026-11-28 or
      2026-11-28T10:30:00+00:00)."*
    - **Otherwise**: **Format Date** *Current Date*, Custom format
      `yyyy-MM-dd'T'HH:mm:ssZZZZZ` → `Now`. Then **Replace Text** in `Post`,
      regex `\A---\n` → `---⏎date: [Now]⏎` (⏎ = a real newline; type it in the
      field). Set variable `Post` to the result.

### Commit

13. **Replace Text** in `Post`, regex `(?m)^section:.*\n` → *(empty)*. Set `Post`.
14. **Base64 Encode** `Post`, **Line Breaks: None**. (GitHub rejects wrapped
    base64.) → `Content`.
15. **Get Contents of URL**
    - URL: `https://api.github.com/repos/funkaoshi/s.vs.tpk/contents/content/[Section]/[Slug].md`
    - Method: **PUT**
    - Headers:
      - `Authorization` → `Bearer [Token]`
      - `Accept` → `application/vnd.github+json`
      - `X-GitHub-Api-Version` → `2022-11-28`
    - Request Body: **JSON**
      - `message` (Text) → `[Section]: [Title]`
      - `content` (Text) → `[Content]`
      - `branch` (Text) → `master`

### Result

Get Contents of URL doesn't fail on an HTTP error, it just returns GitHub's
JSON, so check what came back:

16. **Get Dictionary Value** for key `commit.html_url` in *Contents of URL*.
17. **If** it has a value → **Show Notification** *"Posted: [Title]"* (and
    optionally **Open URLs** the commit, or
    `https://github.com/funkaoshi/s.vs.tpk/actions` to watch the deploy).
18. **Otherwise** → **Get Dictionary Value** `message` → **Show Alert**
    *"GitHub said: [Dictionary Value]"*.

Errors you'll actually see:

| GitHub says                               | Meaning |
|-------------------------------------------|---------|
| `"sha" wasn't supplied` (HTTP 422)        | A post with that slug already exists. Rename the file. |
| `Bad credentials`                         | Token expired or pasted wrong. |
| `Resource not accessible by personal access token` | Token is missing Contents: write, or isn't scoped to this repo. |
| `Not Found`                               | Usually a typo in the URL, or a token that can't see the repo. |

## 4. Testing a change to any of this

1. Post with `draft: true`. Expect: a notification, a commit on `master`, a
   green run under Actions, and nothing new on the site.
2. Delete that test file in the GitHub web editor (also deploys; harmless).
3. Post for real.

The checks above are a guard rail, not a parser. If something odd gets past
them, Hugo is the final word: a bad front matter fails the build, the deploy
step never runs, and the live site stays as it was. You'll get the usual
GitHub failure email.
