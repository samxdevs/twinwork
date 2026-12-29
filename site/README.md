# twinwork website

Plain HTML, CSS and one small script. There is no build step and nothing is loaded from other websites.

```sh
python3 -m http.server 5368 --bind 127.0.0.1 --directory site/dist
node --test site/verify.mjs
```

| File | What it is |
|---|---|
| `dist/index.html` | Home page |
| `dist/privacy.html`, `terms.html`, `security.html` | Update these, and their date, whenever twinwork stores or sends something new |
| `dist/404.html` | GitHub Pages shows this for unknown addresses. Its home link is `/twinwork/`, so it works only once published |
| `dist/assets/social.png` | The picture shown when someone shares the link |

The header and footer are repeated in the four main pages, so change them together.

**The run on the home page is real.** The times, tasks and quotes come from the log of a run by ChatGPT (Codex) and Claude Code on 25 December 2026 (UTC). If you change it, use another real log. The screenshot shows the same log in the panel, with the temporary folder's path removed.

**The install command uses the `main` branch on GitHub**, so the page should only describe what is on `main`.

The Barlow font is used under the [SIL Open Font License](dist/assets/barlow-license.txt).

## Publish

The `gh-pages` branch holds only the contents of `dist`, and GitHub Pages serves it at https://samxdevs.github.io/twinwork/. After committing a change to `dist`, from the repository root:

```sh
git fetch origin gh-pages
git push origin "$(git commit-tree HEAD:site/dist -p origin/gh-pages -m 'Update the website')":refs/heads/gh-pages
```
