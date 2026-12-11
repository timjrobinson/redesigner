# Redesigner

Give it your website URL and what you want from a new version. It researches your site, sends the same brief to every OpenRouter model you pick, and each one builds a complete single-file front page. Compare them side by side, then hand your favorite (or the best parts of several) to your coding agent.

![The Redesigner dashboard after a run: ten models' front page redesigns of the same site, shown as thumbnails with time and cost](docs/dashboard.png)

- **Bring your own key.** One [OpenRouter](https://openrouter.ai) key gives you every model they list.
- **Runs on your machine.** A small local Node server with no dependencies and no build step.
- **Real content.** Models are given your site's actual copy, links, images, colours and fonts, and are told not to invent the rest.

## Setup

```bash
git clone https://github.com/timjrobinson/redesigner.git
cd redesigner
cp .env.example .env      # then add your OpenRouter key: https://openrouter.ai/keys
npm start                 # opens on http://localhost:4477
```

Needs Node 20.12+. No dependencies to install.

## How it works

1. **Research.** Redesigner fetches your homepage and up to 7 of its most important internal pages (about, pricing, features, …) plus the stylesheets. It extracts the real copy, navigation, image URLs, colours and fonts into a brief, saved as `runs/<run>/research.md`.
2. **Generate.** The brief, your wishes and the instructions in `prompt.md` go to every selected model in parallel. Each model also gets its own random "creative seed" to take its design direction from, which stops them all converging on the same safe layout. Each reply is saved as `runs/<run>/<model>.html`.
3. **Compare.** Live thumbnails of every design. Click one to view it full size, switch between desktop, tablet and phone widths, and flip through designs with the arrow keys.
4. **Critique.** Press **Critic mode**, rate each design from 1 to 5 and write what works and what doesn't (you can also do this while viewing a design full size). **Submit critique** sends every model all of your ratings and comments, together with the source of the designs they refer to, and they build a new round from it. Repeat as often as you like; earlier rounds stay available as tabs and later rounds are saved as `runs/<run>/r2-<model>.html`, `r3-…` and so on.
5. **Hand off.** Star your favorites. **Agent prompt** turns your favorites (or, failing that, the designs you rated 4 or 5) and your notes into a prompt with the file paths, ready to paste into Claude Code, Cursor, etc. inside your site's repo.

You can also retry failed models, or tick more models and press **Add selected models** to run them against the same research without crawling again.

## Customising

- Edit `prompt.md` to change what the models are told. `{{url}}`, `{{features}}` and `{{research}}` are filled in per run.
- `prompt-seed.md` is the creative seed instruction added in the first round (delete its contents to turn seeds off). `prompt-critique.md` tells models how to use your critique in later rounds.
- `MAX_OUTPUT_TOKENS` and `CRITIQUE_SOURCE_CHARS` in `.env` change the output cap per model and how much source of earlier designs a critique round carries (default 300,000 characters).
- `PORT` in `.env` changes the port.

## Good to know

- Sites that render entirely with JavaScript give the crawler little text to read. You will see a warning on the run; describing the site in the "what do you want" box helps.
- Cost depends on the models: each receives the brief (roughly 5–15k tokens) and writes a page (roughly 5–20k tokens), plus whatever it spends thinking. Critique rounds cost more to send, because each model also reads the earlier designs you gave feedback on. The run header shows what was actually spent.
- Generated pages are untrusted model output, so they are served sandboxed and cannot touch the Redesigner API. The server only listens on localhost.
- Your OpenRouter key stays in `.env` on your machine and is only sent to OpenRouter. The content crawled from the site you enter, and your notes, are sent to OpenRouter and on to the providers of the models you select.
- The crawler makes about a dozen ordinary requests per run. Point it at sites you own or have permission to work on.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE)
