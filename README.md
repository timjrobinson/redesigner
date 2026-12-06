# Redesigner

Give it your website URL and what you want from a new version. It researches your site, sends the same brief to every OpenRouter model you pick, and each one builds a complete single-file front page. Compare them side by side, then hand your favorite (or the best parts of several) to your coding agent.

## Setup

```bash
cp .env.example .env      # then add your OpenRouter key: https://openrouter.ai/keys
npm start                 # opens on http://localhost:4477
```

Needs Node 20.12+. No dependencies to install.

## How it works

1. **Research.** Redesigner fetches your homepage and up to 7 of its most important internal pages (about, pricing, features, …) plus the stylesheets. It extracts the real copy, navigation, image URLs, colours and fonts into a brief, saved as `runs/<run>/research.md`.
2. **Generate.** The brief, your wishes and the instructions in `prompt.md` go to every selected model in parallel. Each reply is saved as `runs/<run>/<model>.html`.
3. **Compare.** Live thumbnails of every design. Click one to view it full size, switch between desktop, tablet and phone widths, and flip through designs with the arrow keys.
4. **Hand off.** Star favorites and jot down what you like about each design. **Agent prompt** turns that into a prompt with the file paths, ready to paste into Claude Code, Cursor, etc. inside your site's repo.

You can also retry failed models, or tick more models and press **Add selected models** to run them against the same research without crawling again.

## Customising

- Edit `prompt.md` to change what the models are told. `{{url}}`, `{{features}}` and `{{research}}` are filled in per run.
- `PORT` in `.env` changes the port.

## Good to know

- Sites that render entirely with JavaScript give the crawler little text to read. You will see a warning on the run; describing the site in the "what do you want" box helps.
- Cost depends on the models: each receives the brief (roughly 5–15k tokens) and writes a page (roughly 5–20k tokens). The run header shows what was actually spent.
- Generated pages are untrusted model output, so they are served sandboxed and cannot touch the Redesigner API. The server only listens on localhost.
